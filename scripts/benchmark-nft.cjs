const assert = require('node:assert/strict');
const {createHash} = require('node:crypto');
const {writeFileSync,readFileSync,readdirSync,promises} = require('node:fs');
const {relative,join} = require('node:path');
const digest = x=>createHash('sha256').update(x).digest('hex');

// The first settled request removes itself before any caller sees its result.
function sharePending(reader) {
  const active = new Map();
  return function(path) {
    let result = active.get(path);
    if (result === undefined) {
      result = reader.call(this,path).finally(() => {active.delete(path)});
      active.set(path,result);
    }
    return result;
  };
}

// Compare complete path multisets and dependency edges, including ignored files.
// Insertion order varies with the filesystem. Downstream manifests must match byte for byte.
function graph(result) {
  let edges=0;
  const reasons = [...result.reasons.keys()].sort().map(file=>{
    const {type,parents,ignored}=result.reasons.get(file);
    edges+=parents.size;
    return [file,[...type].sort(),[...parents].sort(),ignored];
  });
  const warnings=[...result.warnings].map(e=>JSON.stringify([e.name,e.code,e.message])).sort();
  return {files:result.fileList.size,esm:result.esmFileList.size,reasons:reasons.length,
    warnings:warnings.length, edges, digest:digest(JSON.stringify([
      [...result.fileList].sort(),[...result.esmFileList].sort(),reasons,warnings]))};
}
function counted(options, stats, share) {
  const selected={...options};
  for (const key of ['readlink','stat']) {
    const count=stats[key]={requests:0,physical:0};
    const read=function(p){ ++count.physical;return options[key].call(this,p); };
    const call=share?sharePending(read):read;
    selected[key]=function(p){++count.requests;return call.call(this,p);};
  }
  return selected;
}

async function compare(distDir,trace,emit) {
  const {EDITION_NAME:edition,GITHUB_SHA:revision,NFT_DIAGNOSTICS:dir}=process.env;
  const order=edition==='community'?['combined','stock']:['stock','combined'];
  const rows={revision,edition,order,stats:{},equivalent:false};
  const save=()=>writeFileSync(join(dir,'comparison.json'), JSON.stringify(rows));
  const results={}, inventories={};
  for (const mode of order) {
    const stats=rows.stats[mode]={};
    const start=performance.now();
    results[mode]=await trace(opts=>counted(opts,stats,mode==='combined'));
    stats.seconds=(performance.now()-start)/1000;
    stats.graph=graph(results[mode]);
    save();
  }
  for (const mode of ['combined','stock']) {
    const files=inventories[mode]=new Map();
    const stats=rows.stats[mode];
    stats.references=0;
    await emit(results[mode],async (file,content)=>{
      const name=relative(distDir,file);
      assert(name.endsWith('.nft.json')&&!name.startsWith('..')&&!files.has(name));
      const data=JSON.parse(content);
      assert(Array.isArray(data.files));
      stats.references+=data.files.length;
      files.set(name,digest(content));
      // Only the original collector writes the disposable build's traces.
      if (mode==='stock') await promises.writeFile(file,content);
    });
    assert(files.has('next-minimal-server.js.nft.json')&&files.has('next-server.js.nft.json'));
    stats.traces=files.size;
    stats.manifest=digest(JSON.stringify([...files.keys()].sort().map(key=>[key,files.get(key)])));
    save();
  }
  const {stock,combined}=rows.stats;
  rows.missing=[...inventories.stock.keys()].filter(x=>!inventories.combined.has(x)).length;
  rows.extra=[...inventories.combined.keys()].filter(x=>!inventories.stock.has(x)).length;
  rows.changed=[...inventories.stock].filter(([k,v])=>inventories.combined.has(k)&&inventories.combined.get(k)!==v).length;
  save();
  assert.deepEqual(stock.graph,combined.graph,'Different dependency graphs or warnings');
  assert(stock.graph.edges>0 && stock.references>0 && stock.traces>2);
  assert.equal(stock.manifest,combined.manifest,'Different trace bytes');
  assert.equal(stock.references,combined.references);
  assert.equal(stock.traces,combined.traces);
  rows.equivalent=true;
  save();
}

function verify(distDir, data) {
  const paths=readdirSync(distDir,{recursive:true}).filter(n=>n.endsWith('.nft.json')).sort();
  assert(data.equivalent && data.revision===process.env.GITHUB_SHA && data.edition===process.env.EDITION_NAME);
  assert.equal(paths.length,data.stats.stock.traces);
  const manifest=digest(JSON.stringify(paths.map(key=>[key,digest(readFileSync(join(distDir,key)))])));
  assert.equal(manifest,data.stats.stock.manifest);
  assert.equal(manifest,data.stats.combined.manifest);
  return manifest;
}
module.exports={compare,verify,sharePending,counted};
