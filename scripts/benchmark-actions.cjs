// Experimental input control only. No action or dependency is read back from the
// first build. Consume this build's action objects, in the original build's order.
const assert = require('node:assert/strict');
const {createHash} = require('node:crypto');
const {existsSync,readFileSync,readdirSync,writeFileSync} = require('node:fs');
const {join} = require('node:path');
const sha = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
function observe(entries, identity, root = process.env.ACTION_ORDER_DIR) {
  const key = sha(identity);
  const path = join(root,'inputs',key);
  const replay = existsSync(join(root,'replay'));
  const rows = entries.map(([file,actions]) => [sha(file),actions.map(sha)]);
  if (!replay) {
    writeFileSync(path, JSON.stringify({rows, hash:sha(entries)}), {flag:'wx'});
    return entries;
  }
  const expected = JSON.parse(readFileSync(path));
  assert.equal(rows.length,expected.rows.length);
  const inputs = new Map(rows.map(([k],i)=>[k,i]));
  assert.equal(inputs.size,rows.length);
  let filesMoved = 0, actionsMoved = 0;
  const ordered = expected.rows.map(([file,actionIds],index)=>{
    const i=inputs.get(file);
    assert(inputs.delete(file),'Unknown or repeated action module');
    if (i!==index) ++filesMoved;
    const [currentFile,actions]=entries[i];
    const current=new Map(rows[i][1].map((k,j)=>[k,j]));
    assert.equal(current.size,actions.length);
    const result=actionIds.map((id,j)=>{
      const k=current.get(id);
      assert(current.delete(id),'Unknown or repeated action definition');
      if (k!==j) ++actionsMoved;
      return actions[k];
    });
    assert.equal(current.size,0);
    return [currentFile,result];
  });
  assert.equal(inputs.size,0);
  assert.equal(sha(ordered),expected.hash);
  writeFileSync(join(root,'verified',key), JSON.stringify({
    files:rows.length,actions:rows.reduce((n,row)=>n+row[1].length,0),
    filesMoved, actionsMoved, changed:sha(entries)!==expected.hash,
    client:!!identity.fromClient, edge:!!identity.isEdgeServer
  }), {flag:'wx'});
  return ordered;
}

function report(root) {
  const names=readdirSync(join(root,'inputs')).sort();
  assert(names.length>0);
  assert.deepEqual(names,readdirSync(join(root,'verified')).sort());
  const counts = {entries:names.length,actions:0,files:0,filesMoved:0,actionsMoved:0,
    changed:0,clientChanged:0,edgeChanged:0};
  for (const key of names) {
    const row=JSON.parse(readFileSync(join(root,'verified',key)));
    for (const field of ['actions','files','filesMoved','actionsMoved']) counts[field]+=row[field];
    if (row.changed) {
      ++counts.changed;
      if (row.client) ++counts.clientChanged;
      if (row.edge) ++counts.edgeChanged;
    }
  }
  return counts;
}
module.exports = {observe,report};
