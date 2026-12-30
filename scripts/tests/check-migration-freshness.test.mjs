import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { checkMigrationFreshness } from '../ci/check-migration-freshness.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const CHECK = path.resolve(here, '../ci/check-migration-freshness.mjs');

const NEWEST = 'server/migrations/20240315120000_newest_on_main.cjs';

/** A repo whose main holds NEWEST, checked out on a `pr` branch cut from it. */
function scratchRepo(t) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'migration-freshness-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const git = (...args) => {
    const r = spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
    assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
    return r.stdout.trim();
  };
  const write = (file, source = `// ${file}\nexports.up = async () => {};\n`) => {
    fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    fs.writeFileSync(path.join(repo, file), source);
  };
  const commit = (msg) => { git('add', '-A'); git('commit', '-q', '--allow-empty', '-m', msg); return git('rev-parse', 'HEAD'); };
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'ci@example.com');
  git('config', 'user.name', 'ci');
  git('config', 'commit.gpgsign', 'false');
  write(NEWEST);
  commit('main');
  git('switch', '-q', '-c', 'pr');
  const cli = (...args) => spawnSync('node', [CHECK, '--repo', repo, '--base', 'main', '--head', 'pr', ...args], { encoding: 'utf8' });
  const check = () => checkMigrationFreshness({ repo, base: 'main', head: 'pr' });
  return { repo, git, write, commit, cli, check };
}

const summary = ({ problems }) => problems.map(({ kind, file }) => ({ kind, file }));

test('a stale migration fails and the message names the file and the fix', (t) => {
  const r = scratchRepo(t);
  const file = 'ee/server/migrations/20240201120000_old.cjs';
  r.write(file);
  r.commit('pr');
  const out = r.cli();
  assert.equal(out.status, 1, out.stderr);
  assert.ok(out.stdout.includes(file), out.stdout);
  assert.ok(out.stdout.includes(`43 days behind ${NEWEST}`), out.stdout);
  assert.match(out.stdout, /rename it to a timestamp later than 20240315120000/);
  assert.match(out.stdout, /Update anything that refers to the old filename/);
  assert.match(out.stdout, /Never rename a migration that has already merged/);
  assert.ok(out.stdout.includes(`base main (${r.git('rev-parse', 'main')})`), out.stdout);
});

test('a current migration passes', (t) => {
  const r = scratchRepo(t);
  r.write('server/migrations/20240316000000_current.cjs');
  r.commit('pr');
  const out = r.cli();
  assert.equal(out.status, 0, out.stdout + out.stderr);
  assert.match(out.stdout, /OK: 1 new migration/);
});

test('a PR without migrations passes; helpers in subfolders and edits do not count', async (t) => {
  const r = scratchRepo(t);
  r.write('feature.txt', 'work\n');
  r.write('server/migrations/utils/20200101000000_helper.cjs');
  r.write('server/migrations/__tests__/20200101000000_case.js');
  r.write(NEWEST, '// edited\nexports.up = async () => {};\n');
  r.commit('pr');
  assert.deepEqual((await r.check()).checked, []);
  const out = r.cli();
  assert.equal(out.status, 0, out.stdout + out.stderr);
  assert.match(out.stdout, /OK: no new migrations/);
});

test('two new migrations in one PR with the same timestamp fail, across CE and EE', async (t) => {
  const r = scratchRepo(t);
  r.write('ee/server/migrations/20240316000000_first.cjs');
  r.write('server/migrations/20240316000000_second.cjs');
  r.commit('pr');
  assert.deepEqual(summary(await r.check()), [{ kind: 'duplicate', file: 'server/migrations/20240316000000_second.cjs' }]);
  const out = r.cli();
  assert.equal(out.status, 1);
  assert.match(out.stdout, /also used by ee\/server\/migrations\/20240316000000_first\.cjs/);
});

test('sharing a timestamp with a migration on main is not a duplicate', async (t) => {
  const r = scratchRepo(t);
  r.write('ee/server/migrations/20240315120000_same_stamp.cjs');
  r.commit('pr');
  assert.deepEqual(summary(await r.check()), []);
});

test('boundary: exactly 14 days behind passes, one second older fails', async (t) => {
  const r = scratchRepo(t);
  r.write('server/migrations/20240301120000_exactly.cjs');
  r.commit('pr');
  assert.deepEqual(summary(await r.check()), []);
  r.write('server/migrations/20240301115959_too_old.cjs');
  r.commit('pr again');
  assert.deepEqual(summary(await r.check()), [{ kind: 'stale', file: 'server/migrations/20240301115959_too_old.cjs' }]);
  assert.match(r.cli().stdout, /14 days, 1 second behind/);
});

test('a branch that was current when cut goes stale once main moves on', async (t) => {
  const r = scratchRepo(t);
  const file = 'server/migrations/20240316000000_was_current.cjs';
  r.write(file);
  r.commit('pr');
  assert.deepEqual(summary(await r.check()), []);
  r.git('switch', '-q', 'main');
  r.write('server/migrations/20240501000000_main_moved_on.cjs');
  r.commit('main advances');
  // The working tree is now main, without the PR's file: the check reads refs only.
  assert.deepEqual(summary(await r.check()), [{ kind: 'stale', file }]);
});

test('a migration already on main at the same path is not new', async (t) => {
  const r = scratchRepo(t);
  const file = 'server/migrations/20240201000000_landed_elsewhere.cjs';
  r.write(file);
  r.commit('pr');
  r.git('switch', '-q', 'main');
  r.write(file);
  r.commit('the same file lands through another PR');
  const result = await r.check();
  assert.deepEqual(result.checked, []);
  assert.deepEqual(result.problems, []);
});

test('renaming a migration on main to a stale name advises restoring it', (t) => {
  const r = scratchRepo(t);
  r.git('mv', NEWEST, 'server/migrations/20240101000000_newest_on_main.cjs');
  r.commit('rename');
  const out = r.cli();
  assert.equal(out.status, 1, out.stdout + out.stderr);
  assert.ok(out.stdout.includes(`restore the original name, ${NEWEST}`), out.stdout);
  assert.doesNotMatch(out.stdout, /rename it to a timestamp/);
});

test('a rename rewritten too heavily for git to pair still advises restoring it', (t) => {
  const r = scratchRepo(t);
  r.git('rm', '-q', NEWEST);
  r.write('server/migrations/20240101000000_newest_on_main.cjs', 'exports.up = async (knex) => knex.schema.dropTable("x");\n');
  r.commit('rename and rewrite');
  const out = r.cli();
  assert.equal(out.status, 1, out.stdout + out.stderr);
  assert.ok(out.stdout.includes(`restore the original name, ${NEWEST}`), out.stdout);
});

const NEWER = 'server/migrations/20240401000000_newest_on_main.cjs';

function assertRenameRefused(out) {
  assert.equal(out.status, 1, out.stdout + out.stderr);
  assert.ok(out.stdout.includes(`\n${NEWER}\n`), out.stdout);
  assert.ok(out.stdout.includes(`restore the original name, ${NEWEST}, and put any further schema change in a new migration`), out.stdout);
  assert.match(out.stdout, /Databases that already ran it would break/);
  assert.doesNotMatch(out.stdout, /rename it to a timestamp/);
  assert.match(out.stdout, /1 problem\(s\) in 1 new migration/);
}

test('renaming a migration on main to a newer, unique timestamp is refused', (t) => {
  const r = scratchRepo(t);
  r.git('mv', NEWEST, NEWER);
  r.commit('rename');
  assertRenameRefused(r.cli());
});

test('a newer rename rewritten too heavily for git to pair is refused', (t) => {
  const r = scratchRepo(t);
  r.git('rm', '-q', NEWEST);
  r.write(NEWER, 'exports.up = async (knex) => knex.schema.dropTable("x");\n');
  r.commit('rename and rewrite');
  assert.match(r.git('diff', '--name-status', '-M', 'main', 'pr'), /^D\t/m);
  assertRenameRefused(r.cli());
});

test('the rule 6 annotation does not excuse renaming a migration on main', (t) => {
  const r = scratchRepo(t);
  r.git('mv', NEWEST, NEWER);
  r.write(NEWER, `// migration-lint: allow 6 - wanted a later slot\n// ${NEWEST}\nexports.up = async () => {};\n`);
  r.commit('rename');
  const out = r.cli();
  assertRenameRefused(out);
  assert.doesNotMatch(out.stdout, /ALLOWED/);
});

test('a PR may move its own unmerged migration to a newer timestamp', async (t) => {
  const r = scratchRepo(t);
  r.write('server/migrations/20240101000000_mine.cjs');
  r.commit('pr adds a stale one');
  r.git('mv', 'server/migrations/20240101000000_mine.cjs', 'server/migrations/20240316000000_mine.cjs');
  r.commit('follow the advice');
  const result = await r.check();
  assert.deepEqual(result.checked, ['server/migrations/20240316000000_mine.cjs']);
  assert.deepEqual(result.problems, []);
});

test('a heavily rewritten move between CE and EE that keeps the filename is not refused', async (t) => {
  const r = scratchRepo(t);
  r.git('rm', '-q', NEWEST);
  r.write(`ee/${NEWEST}`, 'exports.up = async (knex) => knex.schema.dropTable("x");\n');
  r.commit('move and rewrite');
  assert.match(r.git('diff', '--name-status', '-M', 'main', 'pr'), /^D\t/m);
  assert.deepEqual((await r.check()).problems, []);
  assert.equal(r.cli().status, 0);
});

const REWORDED = 'server/migrations/20240315120000_reworded.cjs';
const REWRITTEN = 'exports.up = async (knex) => knex.schema.dropTable("x");\n';

function assertSameTimestampRenameRefused(out) {
  assert.equal(out.status, 1, out.stdout + out.stderr);
  assert.ok(out.stdout.includes(`\n${REWORDED}\n`), out.stdout);
  assert.ok(out.stdout.includes(`restore the original name, ${NEWEST}, and put any further schema change in a new migration`), out.stdout);
  assert.match(out.stdout, /1 problem\(s\) in 1 new migration/);
}

test('a rename that keeps the timestamp is refused', (t) => {
  const r = scratchRepo(t);
  r.git('mv', NEWEST, REWORDED);
  r.commit('rename');
  assert.match(r.git('diff', '--name-status', '-M', 'main', 'pr'), /^R100\t/m);
  assertSameTimestampRenameRefused(r.cli());
});

test('a same-timestamp rename rewritten too heavily for git to pair is refused', (t) => {
  const r = scratchRepo(t);
  r.git('rm', '-q', NEWEST);
  r.write(REWORDED, REWRITTEN);
  r.commit('rename and rewrite');
  assert.match(r.git('diff', '--name-status', '-M', 'main', 'pr'), /^D\t/m);
  assertSameTimestampRenameRefused(r.cli());
});

test('a plain move between CE and EE is not refused', async (t) => {
  const r = scratchRepo(t);
  fs.mkdirSync(path.join(r.repo, 'ee/server/migrations'), { recursive: true });
  r.git('mv', NEWEST, `ee/${NEWEST}`);
  r.commit('move');
  assert.deepEqual((await r.check()).problems, []);
  assert.equal(r.cli().status, 0);
});

test('moving two migrations that share a timestamp is not a rename of one into the other', async (t) => {
  const r = scratchRepo(t);
  const other = 'server/migrations/20240315120000_other.cjs';
  r.write(other);
  r.commit('main gets a second one with the same timestamp');
  r.git('branch', '-f', 'main', 'HEAD');
  r.git('rm', '-q', NEWEST, other);
  r.write(`ee/${NEWEST}`, REWRITTEN);
  r.write(`ee/${other}`, 'exports.down = async (knex) => knex.raw("select 2");\n');
  r.commit('move and rewrite both');
  assert.doesNotMatch(r.git('diff', '--name-status', '-M', 'main', 'pr'), /^R/m);
  assert.deepEqual((await r.check()).problems, []);
  assert.equal(r.cli().status, 0);
});

test('a new migration may share the timestamp of one that only changed folders', async (t) => {
  const r = scratchRepo(t);
  r.git('rm', '-q', NEWEST);
  r.write(`ee/${NEWEST}`, REWRITTEN);
  r.write(REWORDED, 'exports.down = async (knex) => knex.raw("select 2");\n');
  r.commit('move one, add another');
  const result = await r.check();
  assert.deepEqual(result.checked, [REWORDED]);
  assert.deepEqual(result.problems, []);
});

test('the lint annotation for rule 6 is honoured', (t) => {
  const r = scratchRepo(t);
  r.write('server/migrations/20240101000000_backdated.cjs', '// migration-lint: allow 6 - must run before the seed step\nexports.up = async () => {};\n');
  r.commit('pr');
  const out = r.cli();
  assert.equal(out.status, 0, out.stdout + out.stderr);
  assert.match(out.stdout, /ALLOWED by migration-lint annotation - must run before the seed step/);
});

test('could not decide: missing base or head ref, no common commit, bad arguments', (t) => {
  const r = scratchRepo(t);
  const missingBase = r.cli('--base', 'origin/nope');
  assert.equal(missingBase.status, 2);
  assert.match(missingBase.stderr, /base ref origin\/nope not found/);
  const missingHead = r.cli('--head', 'nope');
  assert.equal(missingHead.status, 2);
  assert.match(missingHead.stderr, /head ref nope not found/);
  r.git('switch', '-q', '--orphan', 'unrelated');
  r.commit('unrelated root');
  const unrelated = r.cli('--head', 'unrelated');
  assert.equal(unrelated.status, 2);
  assert.match(unrelated.stderr, /no common commit/);
  assert.equal(r.cli('--bogus').status, 2);
  assert.equal(r.cli('--head').status, 2);
});

test('could not decide, rather than "stale", when the lint library cannot load', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'migration-freshness-bare-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'ci'));
  fs.copyFileSync(CHECK, path.join(dir, 'ci/check.mjs'));
  const out = spawnSync('node', [path.join(dir, 'ci/check.mjs')], { encoding: 'utf8' });
  assert.equal(out.status, 2, out.stdout + out.stderr);
});
