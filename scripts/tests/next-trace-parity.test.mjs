import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { compileFunction } from 'node:vm';
import { test } from 'node:test';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prepare, plugin, collector } from '../../.github/ci/next-tracing/prepare.mjs';

const builds = prepare(process.cwd());

// Run both complete CommonJS modules with controlled dependencies. The real
// plugin and collector still resolve Next's helpers relative to their install.
function load(file, variant, overrides) {
  const entry = builds[file];
  const original = createRequire(entry.path);
  const request = name => overrides[name] ?? original(name);
  request.resolve = original.resolve;
  const exports = {};
  compileFunction(entry[variant].toString(), ['exports', 'require'], { filename: entry.path })(exports, request);
  return exports;
}

function graph(rows) {
  const reasons = new Map(rows.map(([file, type, ...parents]) => [file, { type: [type], parents: new Set(parents) }]));
  return { reasons, fileList: new Set(reasons.keys()), esmFileList: new Set() };
}

const span = { traceChild() { return this; }, async traceAsyncFn(fn) { return await fn(); } };
const route = 'pages/item';
const source = route + '.js';
const chunk = '.next/server/chunks/a.js';
const other = '.next/server/chunks/b.js';
const nft = 'next/dist/compiled/@vercel/nft';

async function trace(root, variant, bundled) {
  const distDir = join(root, '.next');
  const output = join(distDir, 'server/chunks');
  const routePath = join(distDir, 'server', source + '.nft.json');
  await fs.mkdir(join(distDir, 'server/pages'), { recursive: true });
  const input = () => graph([
    [source, 'initial'], ['ui.js', 'dependency', source], ['data.json', 'asset', 'ui.js', source],
    ['one.js', 'dependency', source, 'two.js'], ['two.js', 'dependency', 'one.js'],
  ]);
  const mod = load(plugin, variant, { [nft]: { nodeFileTrace: input } });
  const instance = new mod.TraceEntryPointsPlugin({ rootDir: root, pagesDir: join(root, 'pages'), compilerType: 'server' });
  let finish;
  const loader = file => ({ resource: join(root, file), loaders: ['webpack-loader'] });
  const entry = { resource: '', buildInfo: { route: { absolutePagePath: join(root, source) } },
    dependencies: [loader('data.json'), ...(bundled ? [loader('ui.js')] : [])] };
  const compilation = {
    entries: new Map([[route, { dependencies: [entry] }]]),
    moduleGraph: { getModule: dep => dep },
    hooks: { finishModules: { tapAsync(_name, cb) { finish = cb; } } },
    outputOptions: { path: output },
    entrypoints: new Map([[route, { name: route, getEntrypointChunk: () => ({
      getAllReferencedChunks: () => [{ files: ['../' + source, 'a.js', 'b.js'], auxiliaryFiles: ['a.js'] }],
    }) }]]),
    emitAsset(name, asset) {
      assert.equal(join(output, name), routePath);
      this.bytes = asset.source();
    },
  };
  instance.tapfinishModules(compilation, span);
  await new Promise((resolve, reject) => finish(null, error => error ? reject(error) : resolve()));
  const entries = [...instance.entryTraces.get(route)];
  await instance.createTraceAssets(compilation, span);
  await fs.writeFile(routePath, compilation.bytes);
  const files = JSON.parse(compilation.bytes).files;
  assert.ok(files.includes('../../../data.json'));
  assert.equal(files.includes('../../../ui.js'), !bundled);

  const calls = { stat: 0, readlink: 0 };
  const shared = join(root, 'shared');
  let phase;
  const io = { ...fs };
  for (const op of Object.keys(calls)) {
    io[op] = async path => {
      if (path !== shared) return fs[op](path);
      calls[op]++;
      if (phase === 'failure') throw new Error('transient');
      return phase;
    };
  }
  async function nodeFileTrace(paths, options) {
    assert.ok(paths.includes(join(root, chunk)));
    assert.equal(options.ignore(chunk), false);
    assert.equal(options.ignore('.next/server/chunks/missing.js'), true);
    for (const op of Object.keys(calls)) {
      phase = 'failure';
      const settled = await Promise.allSettled([options[op](shared), options[op](shared)]);
      assert.deepEqual(settled.map(result => result.reason.message), ['transient', 'transient']);
      phase = 'retry';
      assert.deepEqual(await Promise.all([options[op](shared), options[op](shared), options[op](shared + '-missing')]),
        ['retry', 'retry', null]);
      phase = 'changed';
      assert.equal(await options[op](shared), 'changed');
      assert.equal(calls[op], variant === 'candidate' ? 3 : 5);
    }
    await fs.writeFile(shared, 'first');
    assert.equal(await options.readFile(shared), 'first');
    await fs.writeFile(shared, 'second');
    assert.equal(await options.readFile(shared), 'second');
    return graph([
      ['.next/server/' + source, 'initial'], [chunk, 'initial'], [other, 'initial'],
      ['runtime.js', 'dependency', chunk, other, '.next/server/' + source],
      ['new.json', 'asset', 'runtime.js'], ['alias/../runtime.js', 'dependency', '.next/server/' + source],
    ]);
  }
  const worker = load(collector, variant, {
    [nft]: { nodeFileTrace }, 'fs/promises': io, './webpack/plugins/next-trace-entrypoints-plugin': mod,
  });
  await worker.collectBuildTraces({ dir: root, config: {}, distDir, edgeRuntimeRoutes: {}, staticPages: [],
    nextBuildSpan: span, buildTraceContext: instance.buildTraceContext, outputFileTracingRoot: root });
  const traces = await Promise.all([routePath, join(distDir, 'next-server.js.nft.json'),
    join(distDir, 'next-minimal-server.js.nft.json')].map(file => fs.readFile(file, 'utf8')));
  const result = JSON.parse(traces[0]).files;
  assert.equal(result.filter(file => file === '../../../runtime.js').length, 1);
  assert.ok(result.includes('../../../new.json'));
  return { entries, context: instance.buildTraceContext, bytes: compilation.bytes, traces };
}

test('ordered entry dependencies, emitted assets and trace bytes match stock with and without loaders',
  { skip: !builds }, async t => {
    const root = await fs.mkdtemp(join(await fs.realpath(tmpdir()), 'trace-parity-'));
    await fs.mkdir(join(root, 'pages'));
    await fs.writeFile(join(root, source), 'module.exports = {};');
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    for (const bundled of [true, false]) {
      const stock = await trace(root, 'stock', bundled);
      assert.deepEqual(await trace(root, 'candidate', bundled), stock);
    }
  });

test('the general dependency walker can ignore the same file for just one parent', { skip: !builds }, () => {
  const { getFilesMapFromReasons } = load(plugin, 'candidate', {});
  const { fileList, reasons } = graph([
    ['first', 'initial'], ['second', 'initial'], ['shared', 'dependency', 'first', 'second'],
  ]);
  const parents = getFilesMapFromReasons(fileList, reasons, (_, parent) => parent === 'first');
  assert.equal(parents.get('first').get('shared').ignored, true);
  assert.equal(parents.get('second').get('shared').ignored, false);
});

test('other Next versions keep their installed compiler and changed pinned inputs are rejected', async t => {
  const root = await fs.mkdtemp(join(tmpdir(), 'next-version-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const next = join(root, 'node_modules/next');
  await fs.mkdir(join(next, 'dist/build/webpack/plugins'), { recursive: true });
  const input = join(next, 'dist', plugin);
  await fs.writeFile(input, 'different');
  await fs.writeFile(join(next, 'package.json'), JSON.stringify({ version: '17.0.0' }));
  assert.equal(prepare(root), null);
  await fs.writeFile(join(next, 'package.json'), JSON.stringify({ version: '16.4.6' }));
  assert.throws(() => prepare(root), /Unexpected Next compiler input/);
  assert.equal(await fs.readFile(input, 'utf8'), 'different');
});
