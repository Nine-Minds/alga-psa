import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { tier1Capacity } from '../size-tier1-integration.mjs';

test('worker count follows measured integration costs without counting the same test twice', t => {
  const root = mkdtempSync(path.join(tmpdir(), 'tier1-size-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (file, text) => {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), text);
  };
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  const dir = 'server/src/test/integration/';
  write(dir + 'tier1.manifest.json', JSON.stringify({ paths: ['src/test/integration/floor'] }));
  const source = 'server/src/amount.ts';
  write(source, 'export const amount = 5;');
  write('server/src/indirect.ts', "export { amount } from './amount';");
  const durationsMs = {};
  for (const name of ['floor/a.test.ts', 'floor/b.test.ts', 'floor/c.test.ts', 'extra.test.ts',
    'other.test.ts', 'exclude.db.test.ts', 'exclude.citus.integration.test.ts']) {
    const file = dir + name;
    const prefix = name.startsWith('floor/') ? '../../../' : '../../';
    write(file, name === 'other.test.ts' ? '' : `import { amount } from '${prefix}indirect';`);
    durationsMs[file] = name.startsWith('floor/') ? 480_000 : 900_000;
  }
  git('init', '-q');
  git('add', '.');
  assert.equal(tier1Capacity(root, [source]), 1, 'missing weights');
  const weights = () => write('scripts/integration-durations.json', JSON.stringify({ schemaVersion: 1, durationsMs }));
  weights();
  assert.equal(tier1Capacity(root, null), 1);
  assert.equal(tier1Capacity(root, ['server/src/unrelated.ts']), 1);
  assert.equal(tier1Capacity(root, [source]), 2);
  assert.equal(tier1Capacity(root, [dir + 'extra.test.ts']), 2);
  assert.equal(tier1Capacity(root, [source, dir + 'other.test.ts']), 3);
  durationsMs[dir + 'extra.test.ts'] = 9_000_000;
  weights();
  assert.equal(tier1Capacity(root, [source]), 3, 'four journals are reserved for full coverage');

  const commit = () => {
    git('add', '.');
    git('-c', 'user.email=ci@example.invalid', '-c', 'user.name=CI', 'commit', '-qm', 'fixture');
    return git('rev-parse', 'HEAD');
  };
  const base = commit();
  write(source, 'export const amount = 6;');
  const head = commit();
  const output = path.join(root, 'output');
  execFileSync(process.execPath, [fileURLToPath(new URL('../size-tier1-integration.mjs', import.meta.url))], {
    cwd: root, env: { ...process.env, TIER1_BASE_SHA: base, TIER1_HEAD_SHA: head, GITHUB_OUTPUT: output },
  });
  assert.equal(readFileSync(output, 'utf8'), 'shards=[1,2,3]\ntotal=3\n');
});
