/**
 * Worker-thread half of the conversion benchmark: runs the ConnectWise
 * connector inside a thread whose `resourceLimits` are the memory ceiling under
 * test, and reports back instead of throwing across the thread boundary.
 *
 * Plain `.mjs`, not TypeScript: a worker thread does not inherit its parent's
 * module customization hooks, so the parent's loader (`loaderModule`) is
 * imported here before the connector module is. A compiled host passes neither
 * and imports plain JavaScript.
 */
import { parentPort, workerData } from 'node:worker_threads';

async function run() {
  const { connectorModule, loaderModule, inputDir, outputPath, namespace } = workerData;
  try {
    if (loaderModule) await import(loaderModule);
    const { connectwisePsaCsvConnector } = await import(connectorModule);
    const result = await connectwisePsaCsvConnector.produce({ inputDir, outputPath, namespace });
    const rows = Object.values(result.rowCounts).reduce((sum, count) => sum + count, 0);
    parentPort?.postMessage({ ok: true, detail: `${rows} rows` });
  } catch (error) {
    parentPort?.postMessage({ ok: false, detail: error instanceof Error ? error.message : String(error) });
  }
}

void run();
