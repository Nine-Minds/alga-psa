import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { generateConnectWiseExport, INCIDENT_PROFILE } from '../scripts/benchmarkConversion';

// Explicit integration run: AMP_STREAM_MEMORY_TEST=1 npm test -- streamingMemory.
// Each size uses the production thread and its real 768 MB resource limit.
it.runIf(process.env.AMP_STREAM_MEMORY_TEST === '1')('T014 keeps a fixed heap bound as CSV grows past the former whole-file ceiling', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'amp-memory-mc3-'));
  try {
    for (const scale of [1, 4]) {
      const inputDir = join(directory, 'source');
      await generateConnectWiseExport(inputDir, Object.fromEntries(Object.entries(INCIDENT_PROFILE).map(([key, count]) => [key, count * scale])) as unknown as typeof INCIDENT_PROFILE);
      const sourceBytes = (await Promise.all(['companies', 'sites', 'contacts', 'service_tickets', 'ticket_notes', 'configurations'].map(async name => (await stat(join(inputDir, `${name}.csv`))).size))).reduce((a, b) => a + b, 0);
      // Vitest itself sets a process-global heap flag. A clean child ensures
      // that flag cannot silently replace the thread resource limit under test.
      const task = { kind: 'connector', connector: 'connectwise-psa-csv', inputDir, outputPath: join(directory, 'out.amp'), namespace: 'memory' };
      const script = `import { Worker } from 'node:worker_threads';
        const worker = new Worker(${JSON.stringify(fileURLToPath(new URL('../worker/conversionWorker.mjs', import.meta.url)))}, {
          execArgv: ['--import', ${JSON.stringify(new URL('../worker/registerSourceLoader.mjs', import.meta.url).href)}],
          resourceLimits: { maxOldGenerationSizeMb: 768 },
          workerData: { heapCeilingMb: 1408, task: ${JSON.stringify(task)} }
        });
        worker.once('message', result => console.log(JSON.stringify(result)));
        worker.once('error', error => { console.error(error); process.exitCode = 1; });`;
      const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', script], { env: { ...process.env, NODE_OPTIONS: '' }, maxBuffer: 1024 * 1024 });
      const result = JSON.parse(stdout.trim().split('\n').at(-1)!);
      expect(result.ok, JSON.stringify(result.failure)).toBe(true);
      expect(result.result.validation.valid).toBe(true);
      expect(result.result.processMemory.peakSampledHeapBytes).toBeLessThan(256 * 1024 * 1024);
      if (scale === 4) expect(sourceBytes).toBeGreaterThan(150 * 1024 * 1024);
      console.log(JSON.stringify({ scale, sourceBytes, ...result.result.processMemory }));
    }
  } finally { await rm(directory, { recursive: true, force: true }); }
}, 900_000);
