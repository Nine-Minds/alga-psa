// Isolated public-page compiler timing only. Never use these outputs in CI gates.
import assert from 'node:assert/strict';
import { setDefaultResultOrder } from 'node:dns';
import { spawn, execFileSync } from 'node:child_process';
import { existsSync, readFileSync, renameSync, mkdirSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';

assert.equal(process.cwd(), '/app/server');
assert.equal(process.env.COMPILER_FIXTURE, 'offline');
assert(!existsSync('/app/.git'));
setDefaultResultOrder('ipv4first');
const route = 'src/app/auth/msp/signin/page.tsx';
const source = readFileSync(route, 'utf8');
const marker = randomUUID();
// The edge middleware refuses to render public pages without a signing key.
// Only this network-isolated synthetic process uses this random value.
const fixtureKey = randomUUID();
const dist = '.next/teams-development';
const cache = 'dev/cache/turbopack';

async function sample(trial, edited = false) {
  const start = performance.now();
  const child = spawn(process.execPath,
    ['/app/node_modules/next/dist/bin/next', 'dev', '--disable-source-maps', '-H', '127.0.0.1', '-p', '3000'],
    { env: { ...process.env, NEXT_DIST_DIR: dist, NODE_ENV: 'development',
      NODE_OPTIONS: '--max-old-space-size=12288', E2E_SKIP_APP_INIT: 'true',
      NEXTAUTH_SECRET: fixtureKey, NEXTAUTH_URL: 'http://localhost:3000',
      EDITION: 'enterprise', NEXT_PUBLIC_EDITION: 'enterprise', E2E_TEAMS_DEVELOPMENT: 'true',
      TEAMS_EMULATOR_MODE: 'true', NEXT_TELEMETRY_DISABLED: '1', NEXT_PUBLIC_APP_URL: 'http://localhost:3000' },
    stdio: ['ignore', 'pipe', 'pipe'] });
  let diagnostics = '';
  for (const output of [child.stdout,child.stderr]) output.on('data', chunk => {
    diagnostics = (diagnostics + chunk).slice(-200000);
  });
  const stopped = new Promise(resolve => child.once('exit', (code, signal) => resolve({code,signal})));
  let ready, status;
  const samples = [];
  function cacheSize() {
    const directory = dist+'/'+cache;
    return existsSync(directory) ? Number(execFileSync('du',['-sb',directory],{encoding:'utf8'}).split('\t')[0]) : 0;
  }
  try {
    const deadline = AbortSignal.timeout(210000);
    let response;
    while (!response) {
      deadline.throwIfAborted();
      assert.equal(child.exitCode, null);
      try {
        response = await fetch('http://localhost:3000/auth/msp/signin', { signal: deadline, redirect: 'manual' });
      } catch (error) {
        if (error.cause?.code !== 'ECONNREFUSED') throw error;
        await delay(200);
      }
    }
    status = response.status;
    const body = await response.text();
    ready = performance.now();
    if (status !== 200) {
      const summary = diagnostics.replaceAll(fixtureKey,'[fixture]').split('\n')
        .filter(line => /Error:|not found|not configured|is required|cannot resolve|failed to|Missing|not defined/i.test(line))
        .map(line => line.replace(/[^a-zA-Z0-9 ./:_@-]/g,' ').slice(0,160)).slice(-6);
      const target = response.headers.get('location');
      console.log('Diagnostic '+JSON.stringify({summary, redirect:target && new URL(target,response.url).pathname}));
    }
    assert.equal(status, 200);
    assert(body.includes('<html') && !/__next_error__|data-nextjs-error|NEXT_HTTP_ERROR_FALLBACK|\$RX\(/.test(body));
    assert.equal(body.includes(marker), edited);
    // Give idle cache persistence a chance to finish on the first two starts.
    // Every second here must fit inside acquisition to count as free preparation.
    for (const idle of (trial === 'cold' || trial === 'warm' ? [3, 6, 12, 24, 48] : [3])) {
      await delay(Math.max(0, idle*1000 - (performance.now()-ready)));
      samples.push([idle,cacheSize()]);
    }
  } finally {
    child.kill('SIGTERM');
    const guard = setTimeout(() => child.kill('SIGKILL'), 30000);
    const exit = await stopped;
    clearTimeout(guard);
    const done = performance.now();
    const bytes = cacheSize();
    console.log('MEASURE '+JSON.stringify({trial, status, seconds: ready && (ready-start)/1000,
      total: (done-start)/1000, exit, bytes, samples, edited,
      errors: [...new Set(diagnostics.match(/(?:[a-zA-Z]+Error|MODULE_NOT_FOUND|ECONNREFUSED|EACCES|ENOSPC|ENOMEM|EADDRINUSE)/g))]}));
    assert.equal(exit.code, 0);
  }
}

// Keep only compiler cache files. Never carry forward rendered pages, route
// output, a running application or browser state. Every trial boots a new CLI.
function rotate(trial, reuse) {
  const previous = '.next/completed-'+trial;
  renameSync(dist, previous);
  if (reuse) {
    mkdirSync(dist+'/dev/cache',{recursive:true});
    renameSync(previous+'/'+cache, dist+'/'+cache);
  }
}
await sample('cold');
rotate('cold',true);
await sample('warm');
rotate('warm',true);
const changed = source.replace("title: t('auth.msp.signin.title'", "other: { 'x-fixture': '"+marker+"' }, title: t('auth.msp.signin.title'");
assert.notEqual(changed,source);
try {
  writeFileSync(route, changed);
  await sample('edited',true);
} finally {
  writeFileSync(route, source);
}
rotate('edited',true);
await sample('reverted');
rotate('reverted',false);
await sample('second-cold');
