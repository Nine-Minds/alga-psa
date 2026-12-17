const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const { join, resolve } = require('node:path');
const sha = x => createHash('sha256').update(x).digest('hex');
const audit = process.env.TRACE_AUDIT;
const report = (name, stats) => fs.writeFileSync(join(audit,name+'.json'),JSON.stringify({
  revision:process.env.GITHUB_SHA,edition:process.env.EDITION_NAME,part:name,...stats
}),{flag:'wx'});

function describe(entries) {
  const digest = createHash('sha256');
  const content=createHash('sha256');
  let edges=0;
  for(const [name,files] of entries) {
    edges+=files.size;
    const raw=[...files];
    digest.update(JSON.stringify([name,raw]));
    raw.sort(([x],[y])=>x<y?-1:x>y?1:0);
    content.update(JSON.stringify([name,raw]));
  }
  return {entries:entries.size,edges,content:content.digest('hex'),digest:digest.digest('hex')};
}

// Each unmodified plugin consumes its own live NFT result. Replay it on
// the other plugin as well, preserving order, types and parent relations.
const { AsyncLocalStorage }=require('node:async_hooks');
function digestGraph({fileList,esmFileList,reasons,warnings},sort) {
  const order=a=>sort?a.sort():a;
  const entries=order([...reasons.keys()]).map(path=>{
    const r=reasons.get(path);
    return [path,order([...r.type]),order([...r.parents]),r.ignored];
  });
  return sha(JSON.stringify([order([...fileList]),order([...esmFileList]),entries,
    order([...warnings].map(e=>JSON.stringify([e.name,e.code,e.message]))) ]));
}
function probe(nft) {
  const ctx=new AsyncLocalStorage();
  const descriptor=Object.getOwnPropertyDescriptor(nft,'nodeFileTrace');
  const original=nft.nodeFileTrace;
  async function intercepted(inputs,options) {
    const call=ctx.getStore();
    if (!call) return original(inputs,options);
    assert.equal(++call.calls,1);
    const signature=sha(JSON.stringify([inputs,Object.entries(options).map(([key,value])=>
      [key,typeof value==='function'?String(value):value])]));
    const record=call.record;
    if(call.replay) {
      assert.equal(signature,record.signature);
      assert.equal(digestGraph(record.result,false),record.ordered);
      return record.result;
    }
    const result=await original(inputs,options);
    record.signature=signature;
    record.ordered=digestGraph(result,false);
    record.graph=digestGraph(result,true);
    record.result={fileList:new Set(result.fileList),esmFileList:new Set(result.esmFileList),
      reasons:structuredClone(result.reasons),warnings:new Set(result.warnings)};
    return result;
  }
  Object.defineProperty(nft,'nodeFileTrace',{value:intercepted,configurable:true});
  return {
    async run(record,replay,work) {
      const call={record,replay,calls:0};
      await ctx.run(call,work);
      assert.equal(call.calls,1);
    },
    close(){ Object.defineProperty(nft,'nodeFileTrace',descriptor); }
  };
}

function pairPlugin(stock, Trial, nft=require('next/dist/compiled/@vercel/nft')) {
  const other=new Trial({...stock,outputFileTracingRoot:stock.tracingRoot});
  const tap=stock.tapfinishModules;
  stock.tapfinishModules=function(compilation,...args) {
    function register(fn,receiver) {
      let handler;
      const view = Object.create(compilation,{hooks:{value:{finishModules:{tapAsync(name,action) {
        assert.equal(name,'TraceEntryPointsPlugin');assert(!handler);handler=action;
      }}}}});
      fn.call(receiver,view,...args);
      assert.equal(typeof handler,'function');
      return input=>new Promise((yes,no)=>Promise.resolve(handler(input,err=>err?no(err):yes())).catch(no));
    }
    const reference=register(tap,stock);
    const candidate=register(other.tapfinishModules,other);
    async function compare(input) {
      const auditTrace=probe(nft);
      async function pass(first, second, owner, peer) {
        const record={};
        await auditTrace.run(record,false,()=>first(input));
        const live=describe(owner.entryTraces);
        owner.entryTraces.clear();
        await auditTrace.run(record,true,()=>second(input));
        const paired=describe(peer.entryTraces);
        const {signature,graph,ordered}=record;
        return {signature,graph,ordered,live,paired};
      }
      try {
        const x=await pass(reference,candidate,stock,other);
        assert.deepStrictEqual(stock.buildTraceContext,other.buildTraceContext);
        other.entryTraces.clear();
        const y=await pass(candidate,reference,other,stock);
        report('entries',{x,y});
        assert.deepStrictEqual(stock.buildTraceContext,other.buildTraceContext);
        assert.equal(x.signature,y.signature);
        assert.equal(x.graph,y.graph);
        for(const v of [x,y]){
          assert(v.live.entries>0&&v.live.edges>0);
          assert.deepStrictEqual(v.live,v.paired);
        }
        // Stable names and complete dependency values must also agree across
        // the two independent source traces, even when insertion order varies.
        assert.equal(x.live.content,y.live.content);
        if(x.ordered===y.ordered)assert.deepStrictEqual(x.live,y.live);
      } finally { auditTrace.close(); }
    }
    compilation.hooks.finishModules.tapAsync('TraceEntryPointsPlugin',(input,cb)=>compare(input).then(()=>cb(),cb));
  };
  const original=stock.createTraceAssets;
  stock.createTraceAssets=async function(compilation,span) {
    const files=new Map();
    const capture=publish=>Object.create(compilation,{emitAsset:{value(name,source,...args) {
      assert(name.endsWith('.nft.json'));
      const bytes=sha(source.buffer());
      if(!publish){
        assert(!files.has(name));files.set(name,bytes);
      }else{
        assert.equal(files.get(name),bytes);
        files.delete(name);
        compilation.emitAsset(name,source,...args);
      }
    }}});
    other.entryTraces=stock.entryTraces;
    await other.createTraceAssets(capture(false),span);
    const count=files.size;
    const digest=sha(JSON.stringify([...files].sort()));
    await original.call(stock,capture(true),span);
    assert(count>0 && files.size===0);
    assert.deepStrictEqual(stock.buildTraceContext,other.buildTraceContext);
    report('assets',{count,digest});
  };
}
function install(plugins) {
  const matches=plugins.filter(p=>p?.constructor?.name==='TraceEntryPointsPlugin');
  assert.equal(matches.length,1);
  pairPlugin(matches[0],require('next/dist/build/webpack/plugins/trial-entries').TraceEntryPointsPlugin);
}
const names=dist=>fs.readdirSync(dist,{recursive:true}).filter(file=>file.endsWith('.nft.json')).sort();
function measure(dist) {
  const paths=names(dist);
  for (const base of ['next-server','next-minimal-server']) assert(paths.includes(base+'.js.nft.json'));
  let files=0;
  const manifest=sha(JSON.stringify(paths.map(file=>{
    const raw=fs.readFileSync(join(dist,file));
    const entry=JSON.parse(raw);
    assert(Array.isArray(entry.files));
    files+=entry.files.length;
    return [file,sha(raw)];
  })));
  return {count:paths.length,files,manifest};
}

async function compare(opts, stock, trial) {
  const dist=resolve(opts.distDir);
  assert.equal(dist,resolve(opts.dir,'.next'));
  const saved=join(audit,'original');
  fs.mkdirSync(saved);
  const paths=names(dist);
  assert(paths.length>0);
  for(const [i,file]of paths.entries()) fs.copyFileSync(join(dist,file),join(saved,i+'.raw'));
  const input=sha(JSON.stringify(opts.buildTraceContext));
  await trial(opts);
  const candidate=measure(dist);
  assert.equal(input,sha(JSON.stringify(opts.buildTraceContext)));
  const allowed=new Set([...paths,'next-server.js.nft.json','next-minimal-server.js.nft.json']);
  assert.deepStrictEqual(names(dist),[...allowed].sort());
  for(const file of allowed) if(!paths.includes(file)) fs.unlinkSync(join(dist,file));
  for(const [i,file]of paths.entries()) fs.copyFileSync(join(saved,i+'.raw'),join(dist,file));
  assert.deepStrictEqual(names(dist),paths);
  await stock(opts);
  const reference=measure(dist);
  assert.equal(input,sha(JSON.stringify(opts.buildTraceContext)));
  report('worker',{input,candidate,reference});
  assert.deepStrictEqual(reference,candidate);
}
async function collectBuildTraces(options) {
  const stock=require('next/dist/build/collect-build-traces');
  const trial=require('next/dist/build/trial-collector');
  return compare(options,stock.collectBuildTraces,trial.collectBuildTraces);
}
module.exports={install,collectBuildTraces,measure,pairPlugin,compare};
