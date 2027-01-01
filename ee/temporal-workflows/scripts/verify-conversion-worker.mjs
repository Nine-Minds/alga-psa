/**
 * Build-time guard for the migration conversion thread.
 *
 * `migration_prepare` runs natively in this worker, and the CPU-bound half of
 * it runs in a thread that loads `@alga-psa/migration-connectors` from the
 * sources this image carries under /app/packages. Two things can be missing in
 * an image and nowhere else: the thread entry file, and a runtime dependency of
 * the connector packages (file: dependencies install as symlinks without their
 * own dependencies, which has shipped as a production ERR_MODULE_NOT_FOUND
 * before). Both are checked here so the build fails instead of a tenant's
 * import.
 *
 * Run from `ee/temporal-workflows`, like the other verify scripts.
 */
import { Worker } from 'node:worker_threads';
import { existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

const root = resolve(process.cwd(), '../..');
const entry = resolve(root, 'packages/migration-connectors/worker/conversionWorker.mjs');
const loader = resolve(root, 'packages/migration-connectors/worker/registerSourceLoader.mjs');

for (const file of [entry, loader]) {
  if (!existsSync(file)) {
    throw new Error(`conversion worker file is missing from this image: ${file}`);
  }
}

const message = await new Promise((resolvePromise, reject) => {
  const worker = new Worker(entry, {
    workerData: { task: { kind: 'probe' } },
    execArgv: ['--import', pathToFileURL(loader).href],
  });
  worker.once('message', resolvePromise);
  worker.once('error', reject);
  worker.once('exit', (code) => reject(new Error(`conversion worker exited ${code} without reporting`)));
});

if (!message?.ok || !message.result?.probe) {
  throw new Error(`conversion worker could not load the connectors: ${JSON.stringify(message)}`);
}
console.log('conversion worker thread loads the migration connectors');
