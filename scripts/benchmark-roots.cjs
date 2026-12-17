// Audit the stock root search on copies of the actual induced graph. Never
// return a replay result to Webpack or replace its module ordering.
const { createHash } = require('node:crypto');
const assert = require('node:assert/strict');
const hash = x => createHash('sha256').update(JSON.stringify(x)).digest('hex');
const graphs = new WeakMap();
const indices = new WeakMap();
const ident = new WeakMap();
function key(m) {
  if (!ident.has(m)) ident.set(m,hash(m.identifier()));
  return ident.get(m);
}
function observe(members, neighbors, find) {
  if (members.size < 2 || members.size > 512) return find(members,neighbors);
  const edges = new Map();
  const roots = find(members, m => {
    const out = neighbors(m);
    edges.set(m,[...out].filter(x=>members.has(x)));
    return out;
  });
  const nodes=[...members];
  assert.equal(edges.size,nodes.length);
  const ids=nodes.map(key);
  assert.equal(new Set(ids).size,ids.length);
  const rootKey = result => hash([...result].map(key).sort());
  const original=rootKey(roots);
  const replay = (list,reverse) => rootKey(find(list,m => reverse?[...edges.get(m)].reverse():edges.get(m)));
  assert.equal(replay(nodes,false),original);
  const found = new Set([original]);
  const opposite = [...nodes].reverse();
  for (const rev of [true,false]) {
    found.add(replay(opposite,rev));
    if (rev) found.add(replay(nodes,true));
  }
  const shape = nodes.map(m=>[key(m),edges.get(m).map(key)]);
  const order=hash(shape);
  for (const [,list] of shape) list.sort();
  shape.sort(([a],[b])=>a<b?-1:a>b?1:0);
  graphs.set(members,{shape:hash(shape),order,root:original,alternatives:[...found].sort()});
  return roots;
}
function moduleAttempt(mod,id,graph) {
  if (!indices.has(mod)) indices.set(mod,{first:id,pre:graph.getPreOrderIndex(mod),attempts:0});
  indices.get(mod).attempts++;
}
function summarize(a,b) {
  const out={checked:0,unstable:0,shapeChanges:0,permutations:0,rootChanges:0,alternateReproduced:0,
    conflictingModules:0,changedPreorder:0,matchingFirstOnChanged:0};
  for(const c of a.chunks) {
    const x=c.allocation?.audit;
    if(!x)continue;
    out.checked++;
    if(x.alternatives.length>1)out.unstable++;
    const y=b.chunks.find(t=>t.signature===c.signature&&t.allocation?.audit)?.allocation.audit;
    if(!y||x.shape!==y.shape) {out.shapeChanges++;continue;}
    if(x.order!==y.order)out.permutations++;
    if(x.root!==y.root) {
      out.rootChanges++;
      if(x.alternatives.includes(y.root))out.alternateReproduced++;
    }
  }
  for(const [id,x] of Object.entries(a.modules)){
    const y=b.modules[id];
    if(!x.choice||!y?.choice)continue;
    if(x.choice.attempts>1)out.conflictingModules++;
    if(x.choice.pre!==y.choice.pre)out.changedPreorder++;
    if(x.id!==y.id&&x.choice.first===y.choice.first)out.matchingFirstOnChanged++;
  }
  return out;
}
module.exports={graphs,indices,observe,moduleAttempt,summarize};
