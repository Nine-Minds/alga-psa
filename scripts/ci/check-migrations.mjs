#!/usr/bin/env node
// Everything CI checks about a branch's migrations, in one command to run before
// a push. A migration error found in CI costs a push and the builds that follow it.
//
//   npm run check:migrations [-- --base <ref>]     (default base: origin/main)
//
// A branch that changes no migration passes at once. Otherwise two things run
// side by side: the migration lint with its audit of main's newest migrations,
// and the whole CE+EE chain on a throwaway single-node Citus, followed by the
// table shape check. The database is a container of its own, so no environment
// variable or secret can point this at a real one. Needs Docker.
//
// Exit 0 clean, 1 a check failed, 2 could not decide (no base ref, uncommitted
// migrations, no dependencies, no Docker).

import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const MIGRATION_DIRS = ['server/migrations', 'ee/server/migrations'];
// The version production-like checks use; keep with .github/workflows/citus-migration-smoke.yml.
const CITUS_IMAGE = 'citusdata/citus:12.1';
const DATABASE = 'server';

export class Undecided extends Error {}

/** Migration files, helpers included, that HEAD changes relative to where it left the base. */
export function changedMigrations(cwd, base) {
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const dirty = git('status', '--porcelain', '--untracked-files=all', '--', ...MIGRATION_DIRS).trimEnd();
  if (dirty) throw new Undecided(`Commit these migrations first; the lint reads commits:\n${dirty}`);
  let fork;
  try {
    fork = git('merge-base', base, 'HEAD').trim();
  } catch {
    throw new Undecided(`No common commit with ${base}. Fetch it first, for example: git fetch origin main`);
  }
  return git('diff', '--name-only', fork, 'HEAD', '--', ...MIGRATION_DIRS).split('\n').filter(Boolean);
}

/** Runs a command quietly and resolves with its exit code and combined output. */
function run(command, args, options = {}) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], ...options });
    let output = '';
    child.stdout.on('data', (chunk) => { output += chunk; });
    child.stderr.on('data', (chunk) => { output += chunk; });
    child.on('error', (error) => resolve({ code: 1, output: `${output}${error.message}\n` }));
    child.on('close', (code) => resolve({ code: code ?? 1, output }));
  });
}

async function lint(base) {
  const [rules, change] = await Promise.all([
    run('npm', ['run', '--silent', 'test:migration-lint']),
    run(process.execPath, ['scripts/ci/migration-lint.mjs', '--base', base]),
  ]);
  return [
    { name: 'Lint rules and audit of the newest migrations', ...rules },
    { name: `Lint of this branch against ${base}`, ...change },
  ];
}

function docker(...args) {
  const result = spawnSync('docker', args, { encoding: 'utf8' });
  if (result.error || result.status !== 0) {
    throw new Undecided(`docker ${args[0]} failed: ${(result.error?.message ?? result.stderr).trim()}`);
  }
  return result.stdout.trim();
}

async function startCitus(container) {
  // Loopback only, and trusted because it holds nothing: a password file in
  // secrets/ would otherwise win over the one given here. Durability is off
  // because nothing outlives the container.
  docker('run', '--detach', '--rm', '--name', container, '--publish', '127.0.0.1::5432',
    '--env', 'POSTGRES_HOST_AUTH_METHOD=trust', CITUS_IMAGE,
    '-c', 'fsync=off', '-c', 'full_page_writes=off', '-c', 'synchronous_commit=off');
  // Over TCP: the image's init-time server listens on the socket only.
  for (const deadline = Date.now() + 120_000; ;) {
    if (spawnSync('docker', ['exec', container, 'pg_isready', '-h', '127.0.0.1', '-U', 'postgres']).status === 0) break;
    if (Date.now() > deadline) throw new Undecided('Citus did not start within two minutes');
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  const sql = (database, ...statements) => docker('exec', container, 'psql', '-v', 'ON_ERROR_STOP=1', '-qU', 'postgres',
    '-d', database, ...statements.flatMap((statement) => ['-c', statement]));
  sql('postgres', `CREATE DATABASE ${DATABASE}`, 'CREATE ROLE app_user WITH LOGIN');
  // Hundreds of distributed tables at the default 32 shards would make tens of thousands of relations.
  sql(DATABASE, 'CREATE EXTENSION citus', `ALTER DATABASE ${DATABASE} SET citus.shard_count = 4`);
  return docker('port', container, '5432/tcp').split('\n')[0].split(':').pop();
}

async function migrateCitus() {
  const container = `alga-check-migrations-${process.pid}`;
  const stop = () => spawnSync('docker', ['rm', '--force', '--volumes', container], { stdio: 'ignore' });
  const interrupted = () => { stop(); process.exit(130); };
  process.once('SIGINT', interrupted).once('SIGTERM', interrupted);
  try {
    const env = {
      ...process.env, DB_TYPE: 'postgres', DB_HOST: '127.0.0.1', DB_PORT: await startCitus(container), DB_NAME_SERVER: DATABASE,
      DB_USER_ADMIN: 'postgres', DB_PASSWORD_ADMIN: 'unused', DB_USER_SERVER: 'app_user', DB_PASSWORD_SERVER: 'unused',
    };
    const chain = { name: 'CE and EE migrations on Citus', ...await run(process.execPath, ['scripts/run-ee-migrations.js'], { cwd: path.join(ROOT, 'server'), env }) };
    if (chain.code) return [chain];
    return [chain, { name: 'Citus table shapes', ...await run(process.execPath, ['scripts/check-citus-shape.mjs'], { env }) }];
  } finally {
    stop();
    process.off('SIGINT', interrupted).off('SIGTERM', interrupted);
  }
}

async function main(argv) {
  if (argv.length && (argv.length !== 2 || argv[0] !== '--base')) throw new Undecided('usage: check-migrations.mjs [--base <ref>]');
  const base = argv[1] ?? 'origin/main';
  const changed = changedMigrations(ROOT, base);
  if (!changed.length) {
    console.log(`No migration changed since ${base}; nothing to check.`);
    return 0;
  }
  if (!fs.existsSync(path.join(ROOT, 'node_modules/knex'))) throw new Undecided('Dependencies are not installed. Run: npm ci --ignore-scripts');
  docker('version');
  console.log(`Checking ${changed.length} changed migration file(s) with the lint and on Citus. This takes several minutes:\n  ${changed.join('\n  ')}`);
  const outcomes = await Promise.allSettled([lint(base), migrateCitus()]);
  const checks = outcomes.flatMap((outcome) => outcome.value ?? []);
  for (const { name, code, output } of checks) {
    console.log(`${code ? 'FAILED' : 'passed'}: ${name}`);
    if (code) console.log(output.trimEnd().split('\n').slice(-60).map((line) => `  ${line}`).join('\n'));
  }
  if (checks.some((check) => check.code)) return 1;
  for (const outcome of outcomes) if (outcome.reason) throw outcome.reason;
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (error) => {
    console.error(error instanceof Undecided ? `Could not check the migrations. ${error.message}` : error);
    process.exitCode = 2;
  });
}
