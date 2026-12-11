import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const serverEntry = fileURLToPath(new URL('../src/index.js', import.meta.url));

async function availablePort() {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return port;
}

function get(port, path) {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => resolve({
        status: response.statusCode,
        body: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    req.on('error', reject);
    req.end();
  });
}

// http.request rejects non-ASCII and some malformed targets client-side
// (ERR_UNESCAPED_CHARACTERS), so hostile targets are written over a raw socket.
function rawGet(port, target) {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1');
    const chunks = [];
    socket.on('data', (chunk) => chunks.push(chunk));
    socket.on('error', reject);
    socket.on('close', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const status = raw.match(/^HTTP\/1\.1 (\d{3})/)?.[1];
      resolve({ status: status ? Number(status) : null, raw });
    });
    socket.end(`GET ${target} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`, 'utf8');
  });
}

async function startGuide(t) {
  const evidenceDir = await mkdtemp(join(tmpdir(), 'review-guide-evidence-'));
  const port = await availablePort();
  const evidenceContents = 'ordinary evidence file';
  await writeFile(join(evidenceDir, 'report.txt'), evidenceContents);

  const child = spawn(process.execPath, [serverEntry], {
    env: { ...process.env, PORT: String(port), REVIEW_EVIDENCE_DIR: evidenceDir },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const guide = { child, port, evidenceContents, output: '' };
  child.stdout.on('data', (chunk) => { guide.output += chunk; });
  child.stderr.on('data', (chunk) => { guide.output += chunk; });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      await once(child, 'exit');
    }
    await rm(evidenceDir, { recursive: true, force: true });
  });

  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Review guide did not start. Output: ${guide.output}`)), 5000);
    child.stdout.on('data', (chunk) => {
      if (String(chunk).includes('review-guide: serving')) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Review guide exited during startup with ${code}. Output: ${guide.output}`));
    });
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
  return guide;
}

async function assertStillServing(guide, after) {
  // Give a crashing process time to actually exit before checking.
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(guide.child.exitCode, null, `Review guide exited after ${after}. Output: ${guide.output}`);

  const index = await get(guide.port, '/');
  assert.equal(index.status, 200);

  const evidence = await get(guide.port, '/evidence/report.txt');
  assert.equal(evidence.status, 200);
  assert.equal(evidence.body, guide.evidenceContents);
}

test('malformed evidence paths return 400 without stopping the review guide', async (t) => {
  const guide = await startGuide(t);

  const malformed = await get(guide.port, '/evidence/%ZZ');
  assert.equal(malformed.status, 400);
  await assertStillServing(guide, '/evidence/%ZZ');
});

test('unparseable request URLs return 400 without stopping the review guide', async (t) => {
  const guide = await startGuide(t);

  const invalidHost = await rawGet(guide.port, '//[');
  assert.equal(invalidHost.status, 400, `Expected 400 for //[, got: ${invalidHost.raw}`);
  await assertStillServing(guide, '//[');

  // U+0640 (ARABIC TATWEEL) inside the target; Node may reject it at the
  // parser (clean close / 400) or hand it to the handler (400 from URL parsing).
  const nonAscii = await rawGet(guide.port, '//\u0640[');
  assert.ok(
    nonAscii.status === 400 || nonAscii.status === null,
    `Expected 400 or a clean close for //\u0640[, got: ${nonAscii.raw}`,
  );
  await assertStillServing(guide, '//\u0640[');
});
