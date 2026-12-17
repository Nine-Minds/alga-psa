// Observer for two stock compilations. Keep detailed data on the ephemeral runner.
const { createHash } = require('node:crypto');
const { writeFileSync } = require('node:fs');
const hash = value => createHash('sha256').update(value).digest('hex');
const fingerprint = values => hash(JSON.stringify(values.sort()));

function kind(id) {
  for (const category of ['flight-action-entry','flight-client-entry','flight','app','route','barrel']) {
    if (id.includes('next-' + category + '-loader')) return category;
  }
  if (id.includes('webpack/runtime/')) return 'runtime';
  if (id.startsWith('external ')) return 'external';
  if (id.includes('node_modules/')) return 'vendor';
  return 'workspace';
}

function snapshot({ chunks, chunkGraph, moduleGraph }) {
  const inventory = [], modules = new Map(), identities = new WeakMap();
  const identify = mod => {
    if (!identities.has(mod)) identities.set(mod,hash(mod.identifier()));
    return identities.get(mod);
  };
  for (const chunk of chunks) {
    const members = [];
    for (const mod of chunkGraph.getChunkModulesIterable(chunk)) {
      const key = identify(mod);
      if (!modules.has(key)) {
        const edges = [];
        for (const link of moduleGraph.getOutgoingConnections(mod)) {
          if (link.module) edges.push(identify(link.module));
        }
        const original = mod.originalSource?.();
        modules.set(key, { kind:kind(mod.identifier()), id:chunkGraph.getModuleId(mod),
          source:original ? hash(original.buffer()) : null, edges:fingerprint(edges), degree:edges.length });
      }
      members.push(key);
    }
    const files = [...chunk.files].filter(f=>f.endsWith('.js')).sort();
    inventory.push({id:chunk.id, files, members:members.sort(), signature:fingerprint(members)});
  }
  return {chunks:inventory, modules:Object.fromEntries(modules)};
}

class ObserveStock {
  apply(compiler) {
    compiler.hooks.afterEmit.tap('ObserveStock', compilation => {
      writeFileSync(process.env.TRACE_INVENTORY, JSON.stringify(snapshot(compilation)), {flag:'wx'});
    });
  }
}
module.exports = { ObserveStock, snapshot };
