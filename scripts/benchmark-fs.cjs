// Count repeated filesystem requests without changing or caching their answers.
const {relative,isAbsolute,sep}=require('node:path');
module.exports = root => {
  const reads = new Map();
  const counts = {};
  const note = (op,p) => {
    const key=op+'|'+p;
    const previous=reads.get(key);
    if (previous) {
      ++previous.total;
      return;
    }
    const name=relative(root,p);
    const kind=name==='..'||name.startsWith('..'+sep)||isAbsolute(name) ? 'outside'
      : name.includes('.next/') ? 'output' : name.includes('node_modules/') ? 'installed' : 'other';
    const field=op+'-'+kind;
    const item=counts[field]??={total:0, unique:0};
    ++item.total;
    ++item.unique;
    reads.set(key,item);
  };
  return {note,counts};
};
