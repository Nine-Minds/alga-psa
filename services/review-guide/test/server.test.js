import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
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

test('malformed evidence paths return 400 without stopping the review guide', async () => {
  const evidenceDir = await mkdtemp(join(tmpdir(), 'review-guide-evidence-'));
  const port = await availablePort();
  const evidenceContents = 'ordinary evidence file';
  await writeFile(join(evidenceDir, 'report.txt'), evidenceContents);

  const child = spawn(process.execPath, [serverEntry], {
    env: { ...process.env, PORT: String(port), REVIEW_EVIDENCE_DIR: evidenceDir },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk; });
  child.stderr.on('data', (chunk) => { output += chunk; });

  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Review guide did not start. Output: ${output}`)), 5000);
      child.stdout.on('data', (chunk) => {
        if (String(chunk).includes('review-guide: serving')) {
          clearTimeout(timer);
          resolve();
        }
      });
      child.once('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`Review guide exited during startup with ${code}. Output: ${output}`));
      });
      child.once('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
    });

    const malformed = await get(port, '/evidence/%ZZ');
    assert.equal(malformed.status, 400);
    assert.equal(child.exitCode, null, `Review guide exited after malformed path. Output: ${output}`);

    const guide = await get(port, '/');
    assert.equal(guide.status, 200);

    const evidence = await get(port, '/evidence/report.txt');
    assert.equal(evidence.status, 200);
    assert.equal(evidence.body, evidenceContents);
  } finally {
    if (child.exitCode === null) {
      child.kill('SIGTERM');
      await once(child, 'exit');
    }
    await rm(evidenceDir, { recursive: true, force: true });
  }
});
