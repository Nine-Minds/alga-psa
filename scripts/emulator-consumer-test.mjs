#!/usr/bin/env node
/**
 * Packs @alga-psa/emulator-host and @alga-psa/emulator-stripe, installs the
 * tarballs into a directory outside the checkout, then typechecks and runs a
 * consumer program against them. Needs `npm ci` at the repository root and
 * access to the npm registry.
 *
 * Usage: node scripts/emulator-consumer-test.mjs [--out <dir>]
 *   --out  keep the tested tarballs in <dir>
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const HOST = '@alga-psa/emulator-host';
const STRIPE = '@alga-psa/emulator-stripe';
const INSTALL_TIMEOUT_MS = 5 * 60 * 1000;

const { values } = parseArgs({ options: { out: { type: 'string' } } });

function run(command, args, options = {}) {
  console.log(`$ ${command} ${args.join(' ')}`);
  execFileSync(command, args, { cwd: root, stdio: 'inherit', ...options });
}

function capture(command, args) {
  return execFileSync(command, args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
}

function pack(workspace, destination) {
  const [result] = JSON.parse(capture('npm', ['pack', '--json', `--workspace=${workspace}`, `--pack-destination=${destination}`]));
  const tarball = join(destination, result.filename);
  const files = result.files.map((file) => file.path);
  const manifest = JSON.parse(capture('tar', ['-xOzf', tarball, 'package/package.json']));
  return { tarball, files, manifest };
}

function checkFiles({ files, manifest }, extra = []) {
  for (const required of ['dist/index.js', 'dist/index.d.ts', 'README.md', 'LICENSE', ...extra]) {
    assert.ok(files.includes(required), `${manifest.name} tarball is missing ${required}`);
  }
  const forbidden = files.filter((file) => /^(src|tests)\/|\.tsbuildinfo$/.test(file));
  assert.deepEqual(forbidden, [], `${manifest.name} tarball contains files that must not ship`);
}

/** True when `version` satisfies the caret range `range`. Other range forms are rejected. */
function satisfiesCaret(version, range) {
  const parse = (value) => /^(\d+)\.(\d+)\.(\d+)$/.exec(value)?.slice(1).map(Number);
  const wanted = range.startsWith('^') ? parse(range.slice(1)) : undefined;
  const actual = parse(version);
  if (!wanted || !actual) return false;
  // A caret pins everything up to the first non-zero part.
  const pinned = wanted[0] > 0 ? 1 : wanted[1] > 0 ? 2 : 3;
  if (actual.slice(0, pinned).some((part, index) => part !== wanted[index])) return false;
  const difference = actual.map((part, index) => part - wanted[index]).find((delta) => delta !== 0);
  return difference === undefined || difference > 0;
}

function checkManifests(host, stripe) {
  assert.equal(stripe.version, host.version, 'host and Stripe versions must match');
  for (const manifest of [host, stripe]) {
    assert.ok(!manifest.private, `${manifest.name} is marked private`);
  }
  const range = stripe.dependencies?.[HOST];
  assert.ok(
    range && satisfiesCaret(host.version, range),
    `${STRIPE} depends on ${HOST}@${range}, which must be a caret range accepting ${host.version}`,
  );
}

/** A directory whose parents cannot lend the install a package from somewhere else. */
function createConsumerDirectory() {
  const directory = mkdtempSync(join(tmpdir(), 'emulator-consumer-'));
  for (let parent = dirname(directory); ; parent = dirname(parent)) {
    for (const name of ['node_modules', 'package.json']) {
      assert.ok(!existsSync(join(parent, name)), `${join(parent, name)} would leak into the consumer install`);
    }
    if (parent === dirname(parent)) return directory;
  }
}

function typecheckConfig(compilerOptions) {
  return JSON.stringify({
    compilerOptions: { strict: true, skipLibCheck: false, target: 'es2022', types: ['node'], ...compilerOptions },
    files: ['consumer.ts'],
  }, null, 2);
}

function testInstall(directory, tarballs) {
  writeFileSync(join(directory, 'package.json'), JSON.stringify({ name: 'emulator-consumer', private: true, type: 'module' }));
  copyFileSync(join(root, 'scripts/fixtures/emulator-consumer/consumer.ts'), join(directory, 'consumer.ts'));
  writeFileSync(join(directory, 'tsconfig.nodenext.json'), typecheckConfig({ module: 'nodenext', moduleResolution: 'nodenext', outDir: 'build' }));
  writeFileSync(join(directory, 'tsconfig.bundler.json'), typecheckConfig({ module: 'esnext', moduleResolution: 'bundler', noEmit: true }));

  const inConsumer = { cwd: directory };
  // One install for both tarballs, so Stripe's host range resolves to the local one.
  run('npm', ['install', '--no-audit', '--no-fund', '--fetch-retries=5', ...tarballs, 'stripe@^19.1.0', 'typescript', '@types/node@22'], {
    ...inConsumer,
    timeout: INSTALL_TIMEOUT_MS,
  });

  const lock = JSON.parse(readFileSync(join(directory, 'package-lock.json'), 'utf8'));
  const hosts = Object.entries(lock.packages).filter(([path]) => path.endsWith(`node_modules/${HOST}`));
  assert.equal(hosts.length, 1, `expected one installed copy of ${HOST}, found ${hosts.map(([path]) => path).join(', ')}`);
  assert.match(hosts[0][1].resolved, /^file:/, `${HOST} came from the registry, not the packed tarball`);

  run('npx', ['--no-install', 'tsc', '-p', 'tsconfig.nodenext.json'], inConsumer);
  run('npx', ['--no-install', 'tsc', '-p', 'tsconfig.bundler.json'], inConsumer);
  run('node', ['build/consumer.js'], { ...inConsumer, timeout: 60_000 });
  run('npx', ['--no-install', 'algasim', '--help'], inConsumer);
}

const scratch = mkdtempSync(join(tmpdir(), 'emulator-tarballs-'));
try {
  const destination = values.out ? resolve(values.out) : scratch;
  mkdirSync(destination, { recursive: true });

  for (const workspace of [HOST, STRIPE]) run('npm', ['run', 'build', `--workspace=${workspace}`]);
  const host = pack(HOST, destination);
  const stripe = pack(STRIPE, destination);
  checkFiles(host, ['dist/cli.js', 'console/index.html']);
  checkFiles(stripe);
  checkManifests(host.manifest, stripe.manifest);
  for (const { manifest, files } of [host, stripe]) {
    console.log(`${manifest.name}@${manifest.version}: ${files.sort().join(' ')}`);
  }

  const consumer = createConsumerDirectory();
  try {
    testInstall(consumer, [host.tarball, stripe.tarball]);
  } catch (error) {
    console.error(`Consumer directory kept for inspection: ${consumer}`);
    throw error;
  }
  rmSync(consumer, { recursive: true, force: true });
  console.log('Emulator consumer test passed');
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
