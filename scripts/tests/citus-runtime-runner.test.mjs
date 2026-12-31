import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { citusRuntimeFiles } from '../lib/citus-runtime-inventory.mjs';

test('Citus runner records actual Vitest collection and fails before execution when a required suite disappears', t => {
  const source = fileURLToPath(new URL('../../', import.meta.url));
  const root = mkdtempSync(path.join(tmpdir(), 'citus-runner-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (file, content) => { mkdirSync(path.dirname(path.join(root, file)), { recursive: true }); writeFileSync(path.join(root, file), content); };
  cpSync(path.join(source, 'scripts/lib'), path.join(root, 'scripts/lib'), { recursive: true });
  cpSync(path.join(source, 'scripts/run-citus-runtime-tests.mjs'), path.join(root, 'scripts/run-citus-runtime-tests.mjs'));
  for (const file of citusRuntimeFiles) write(file, "test('fixture arithmetic', () => expect(2 + 3).toBe(5));\n");
  write('.gitignore', 'node_modules/\ntest-results/\n');
  const configure = include => write('server/vitest.config.mjs', `export default ${JSON.stringify({ test: { globals: true, include, maxWorkers: 1, fileParallelism: false } })};`);
  configure(citusRuntimeFiles.map(file => path.relative('server', file)));
  symlinkSync(path.join(source, 'node_modules'), path.join(root, 'node_modules'), 'dir');
  const git = args => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git(['init', '-q']); git(['add', '.']); git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '--no-gpg-sign', '-qm', 'Fixture']);
  const run = (args = [], shard) => spawnSync(process.execPath, ['scripts/run-citus-runtime-tests.mjs', ...args], {
    cwd: root, encoding: 'utf8', timeout: 30000, env: { ...process.env, DB_TEST_SHARD: shard, TEST_DB_BACKEND: 'citus', CI: '1' },
  });
  const read = name => JSON.parse(readFileSync(path.join(root, `test-results/citus-runtime/${name}.json`), 'utf8'));
  const good = run(); assert.equal(good.status, 0, good.stdout + good.stderr);
  assert.equal(read('discovery').status, 'passed');
  assert.equal(read('evidence').counts.passed, citusRuntimeFiles.length);
  assert.equal(read('collected').length, citusRuntimeFiles.length);
  const assigned = ['1/2', '2/2'].flatMap(shard => {
    const result = run([], shard);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return read('evidence').executedFiles;
  });
  assert.deepEqual(assigned.sort(), [...citusRuntimeFiles].sort());
  configure([path.relative('server', citusRuntimeFiles[0])]);
  const missing = run(); assert.equal(missing.status, 1, missing.stdout + missing.stderr);
  assert.equal(read('collected').length, 1);
  assert.equal(read('discovery').status, 'failed');
  assert.equal(read('results'), null);
  assert.equal(read('evidence').status, 'failed');
  assert.equal(run(['one-file']).status, 1);
  assert.equal(read('collected'), null);
});

test('ensureSharedLibrariesBuilt builds workspace packages only when core dist is missing', async t => {
  const { ensureSharedLibrariesBuilt } = await import('../run-citus-runtime-tests.mjs');
  const root = mkdtempSync(path.join(tmpdir(), 'citus-shared-build-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (file, content = '') => {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), content);
  };
  write('packages/core/package.json', '{"name":"@alga-psa/core"}');
  write('node_modules/nx/dist/bin/nx.js', '// nx stub');

  const calls = [];
  const ran = ensureSharedLibrariesBuilt(root, (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    write('packages/core/dist/lib/formatters.js', 'export {};\n');
    return { status: 0 };
  });
  assert.equal(ran, true);
  assert.equal(calls.length, 1);
  assert.ok(calls[0].args.includes('run-many'));
  assert.match(calls[0].args.join(' '), /@alga-psa\/core/);
  assert.equal(calls[0].opts.env.NX_DAEMON, 'false');

  // Once core dist exists, subsequent runs skip the build cleanly.
  assert.equal(ensureSharedLibrariesBuilt(root, () => {
    throw new Error('should not rebuild when dist already exists');
  }), false);
});
