// The local export finishes before compilation. Carry the actual child
// exit across the intervening artifact upload, including signals and crashes.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

const { RUNNER_TEMP, GITHUB_RUN_ID: run, GITHUB_RUN_ATTEMPT: attempt, GITHUB_SHA: revision, EDITION_NAME: edition } = process.env;
assert.match(revision, /^[0-9a-f]{40}$/);
assert.match(run, /^[1-9]\d*$/);
assert.equal(attempt, '1');
assert.ok(['community', 'enterprise'].includes(edition));
const id = { run, attempt, revision, edition, service: edition === 'community' ? 'server' : 'server-ee' };
const directory = join(RUNNER_TEMP, 'server-compiler');
const path = name => join(directory, name);
const read = name => JSON.parse(readFileSync(path(name), 'utf8'));

function save(name, data) {
  writeFileSync(path(name + '.tmp'), JSON.stringify({ id, ...data }), { flag: 'wx' });
  renameSync(path(name + '.tmp'), path(name));
}

function check(name) {
  const result = read(name);
  assert.deepEqual(result.id, id);
  return result;
}

function finished(pid) {
  if (!existsSync(path('exit'))) {
    try {
      process.kill(pid, 0);
      return false;
    } catch (error) {
      if (error.code !== 'ESRCH' || !existsSync(path('exit'))) throw error;
    }
  }
  const result = check('exit');
  assert.equal(result.pid, pid);
  assert.equal(result.signal, null);
  assert.equal(result.code, 0);
  return true;
}

const operation = process.argv[2];
if (operation === 'start') {
  mkdirSync(directory, { mode: 0o700 });
  const fd = openSync(path('build.log'), 'wx', 0o600);
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), 'compile'], {
    stdio: ['ignore', fd, fd], detached: true,
  });
  closeSync(fd);
  await new Promise((resolve, reject) => {
    child.once('spawn', resolve);
    child.once('error', reject);
  });
  child.unref();
  save('started', { pid: child.pid, start: Date.now() });
} else if (operation === 'compile') {
  const child = spawn('scripts/build-production-server.sh', [edition], { stdio: ['ignore', 1, 2] });
  const result = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => resolve({ code, signal }));
  });
  save('exit', { pid: process.pid, ...result });
  if (result.code !== 0) process.exitCode = 1;
} else {
  const { pid, start } = check('started');
  assert.ok(Number.isSafeInteger(pid) && pid > 1 && Number.isSafeInteger(start) && start <= Date.now());
  if (operation === 'receipt') {
    finished(pid);
    const metadata = read('metadata.json');
    const manifest = metadata['containerimage.digest'];
    const config = metadata['containerimage.config.digest'];
    for (const digest of [manifest, config]) assert.match(digest, /^sha256:[0-9a-f]{64}$/);
    save('warm.json', { kind: 'local-runtime-dependencies', start, finished: Date.now(), config, manifest });
  } else if (operation === 'join') {
    while (!finished(pid)) await sleep(1000);
  } else {
    throw new Error('Unexpected compiler operation');
  }
}
