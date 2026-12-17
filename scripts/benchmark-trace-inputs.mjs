import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';

const [mode, file, id] = process.argv.slice(2);
let source = readFileSync(file, 'utf8');
function change(needle, replacement) {
  assert.equal(source.split(needle).length, 2, 'Unexpected source for ' + needle);
  source = source.replace(needle, () => replacement);
}

if (mode === 'allocator') {
  change('return Array.from(He(v,(v=>{const P=new Set;const addDependencies=',
    'const audit=globalThis[Symbol.for("experiment.chunkIds")];const roots=(items,fn)=>audit?audit.observe(items,fn,He):He(items,fn);return Array.from(roots(v,(v=>{const P=new Set;const addDependencies=');
  change('((v,I)=>{const R=Ce.size;Ce.add(',
    '((v,K)=>{globalThis[Symbol.for("experiment.chunkIds")]?.moduleAttempt(v,K,I.moduleGraph);const R=Ce.size;Ce.add(');
  change('Ce.add(`${I}`);if(R===Ce.size){ve++;return false}P.setModuleId(v,I);',
    'Ce.add(`${K}`);if(R===Ce.size){ve++;return false}P.setModuleId(v,K);');
  change('(I=>$(I,K,ae,v.root)),be,((v,I)=>{const P=xe.size;',
    '(I=>{const name=$(I,K,ae,v.root);globalThis[Symbol.for("experiment.chunkIds")]?.name(I,name,K);return name}),be,((v,I)=>{globalThis[Symbol.for("experiment.chunkIds")]?.attempt(v,I);const P=xe.size;');
} else if (mode === 'flight') {
  change('const actionsArray = Array.from(actions.entries());', `
        const actionsArray = require(process.env.TRACE_TOOL_DIR + '/benchmark-actions.cjs')
          .observe(Array.from(actions.entries()),{entryName,bundlePath,fromClient,isEdgeServer:this.isEdgeServer});
  `);
} else if (mode === 'id') {
  change("webpack: (config, { isServer, dev }) => {", "webpack: (config, { isServer, dev, nextRuntime }) => {");
  change("config.plugins.push(new EditionBuildDiagnosticsPlugin());", `
    config.plugins.push(new EditionBuildDiagnosticsPlugin());
    if (!dev && nextRuntime === 'nodejs') {
      const { ObserveStock } = require('../scripts/benchmark-chunks.cjs');
      config.plugins.push(new ObserveStock());
    }`);
  // Both disposable builds use the same timestamp. Production still uses Date.now().
  assert(/^build-[0-9]{13}$/.test(id));
  change("return 'build-' + Date.now();", "return '" + id + "';");
} else {
  assert.equal(mode, 'time');
  assert(!source.includes('process.env.TRACE_TIMES'));
  change("debug('starting build traces');", `
    debug('starting build traces');
    const elapsed = {};
    let last = performance.now();
    const mark = key => {
      const now = performance.now();
      elapsed[key] = (now - last) / 1000;
      last = now;
    };`);
  for (const [key, needle] of [
    ['setup', 'const result = await (0, _nft.nodeFileTrace)(chunksToTrace,'],
    ['nft', 'const reasons = result.reasons;'],
    ['merge', 'const parentFilesMap = (0, _nexttraceentrypointsplugin.getFilesMapFromReasons)(fileList, reasons);'],
    ['ancestors', 'const cachedLookupIgnore = new Map();'],
    ['servers', 'const cachedLookupIgnoreRoutes = new Map();'],
    ['routes', 'const moduleTypes = ['],
    ['manifests', 'const includeExcludeSpan = nextBuildSpan.traceChild('],
  ]) change(needle, "mark('" + key + "');\n" + needle);
  change("mark('setup');", `
    const observedIO = {readFile:0,readlink:0,stat:0};
    mark('setup');`);
  for (const op of ['readlink','stat','readFile']) {
    const start = 'async '+op+' (p) {';
    change(start, start + " ++observedIO." + op + ";");
  }
  change("mark('nft');", `
    mark('nft');
    require('node:fs').writeFileSync(process.env.TRACE_COUNTS, JSON.stringify(observedIO), {flag:'wx'});`);
  const end = 'debug(`finished build tracing ';
  change(end, `
    mark('includeExclude');
    require('node:fs').writeFileSync(process.env.TRACE_TIMES, JSON.stringify(elapsed), {flag: 'wx'});
    ` + end);
}
writeFileSync(file, source);
