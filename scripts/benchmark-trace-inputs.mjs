import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';

const [mode, file, id] = process.argv.slice(2);
let source = readFileSync(file, 'utf8');
function change(needle, replacement) {
  assert.equal(source.split(needle).length, 2, 'Unexpected source for ' + needle);
  source = source.replace(needle, () => replacement);
}

if (mode === 'id') {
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
    ['setup', 'const result = await (0, _nft.nodeFileTrace)(chunksToTrace, {'],
    ['nft', 'const reasons = result.reasons;'],
    ['merge', 'const parentFilesMap = (0, _nexttraceentrypointsplugin.getFilesMapFromReasons)(fileList, reasons);'],
    ['ancestors', 'const cachedLookupIgnore = new Map();'],
    ['servers', 'const cachedLookupIgnoreRoutes = new Map();'],
    ['routes', 'const moduleTypes = ['],
    ['manifests', 'const includeExcludeSpan = nextBuildSpan.traceChild('],
  ]) change(needle, "mark('" + key + "');\n" + needle);
  const nftStart = 'const result = await (0, _nft.nodeFileTrace)(chunksToTrace, {';
  change(nftStart, `
    const { Session } = require('node:inspector/promises');
    const session = new Session();
    session.connect();
    await session.post('Profiler.enable');
    await session.post('Profiler.setSamplingInterval', { interval: 3000 });
    await session.post('Profiler.start');
    ` + nftStart);
  change("mark('nft');", `
    const { profile } = await session.post('Profiler.stop');
    session.disconnect();
    const writeStart = performance.now();
    require('node:fs').writeFileSync(process.env.TRACE_NFT, JSON.stringify(profile), { flag: 'wx' });
    last += performance.now() - writeStart;
    mark('nft');`);
  const end = 'debug(`finished build tracing ';
  change(end, `
    mark('includeExclude');
    require('node:fs').writeFileSync(process.env.TRACE_TIMES, JSON.stringify(elapsed), {flag: 'wx'});
    ` + end);
}
writeFileSync(file, source);
