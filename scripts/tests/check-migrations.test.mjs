import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { Undecided, changedMigrations } from '../ci/check-migrations.mjs';

function repository(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'check-migrations-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd, stdio: 'pipe' });
  const write = (file) => {
    fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
    fs.writeFileSync(path.join(cwd, file), `${Math.random()}\n`);
  };
  const commit = (...files) => { files.forEach(write); git('add', '.'); git('commit', '-qm', 'change'); };
  git('init', '-qb', 'main');
  commit('server/migrations/20260101000000_first.cjs', 'README.md');
  git('switch', '-qc', 'feature');
  return { cwd, git, write, commit };
}

test('a branch that changes no migration has nothing to check, whatever main did since', (t) => {
  const { cwd, git, commit } = repository(t);
  commit('server/src/app.ts');
  git('switch', '-q', 'main');
  commit('server/migrations/20260102000000_on_main.cjs');
  git('switch', '-q', 'feature');
  assert.deepEqual(changedMigrations(cwd, 'main'), []);
});

test('CE and EE migrations and their helpers all count as changes', (t) => {
  const { cwd, commit } = repository(t);
  const files = ['ee/server/migrations/20260103000000_ee.cjs', 'server/migrations/20260103000001_ce.cjs', 'server/migrations/utils/helper.cjs'];
  commit(...files);
  assert.deepEqual(changedMigrations(cwd, 'main'), files);
});

test('uncommitted migrations and an unknown base are refused, not passed', (t) => {
  const { cwd, write } = repository(t);
  assert.throws(() => changedMigrations(cwd, 'origin/main'), (error) => error instanceof Undecided && /git fetch origin main/.test(error.message));
  write('server/migrations/20260104000000_new.cjs');
  assert.throws(() => changedMigrations(cwd, 'main'), (error) => error instanceof Undecided && /20260104000000_new/.test(error.message));
});
