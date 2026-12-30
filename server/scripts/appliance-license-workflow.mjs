import crypto from 'node:crypto';
import { Client, Connection } from '@temporalio/client';

export function connectToTemporal(options, ConnectionClass = Connection) {
  // Temporal's static connect() calls this.lazy(), so it must retain its class receiver.
  return ConnectionClass.connect(options);
}

export async function runLicenseWorkflow({ workflowType, input, connect = connectToTemporal }) {
  const connection = await connect({ address: process.env.TEMPORAL_ADDRESS || 'temporal-frontend.msp.svc.cluster.local:7233' });
  try {
    const client = new Client({ connection, namespace: process.env.TEMPORAL_NAMESPACE || 'default' });
    const handle = await client.workflow.start(workflowType, {
      args: [input], taskQueue: process.env.TEMPORAL_TASK_QUEUE || 'tenant-workflows',
      workflowId: `${workflowType}-${crypto.randomUUID()}`,
    });
    return await handle.result();
  } finally { await connection.close().catch(() => {}); }
}

export async function readStdin(stream = process.stdin) {
  let value = '';
  for await (const chunk of stream) value += chunk;
  return JSON.parse(value || '{}');
}

export function workflowError(error) {
  // An activity's failure arrives as WorkflowFailedError -> ActivityFailure ->
  // ApplicationFailure; only the last one carries the stable code (`type`) and
  // the readable message.
  let typed = error;
  while (typed && !typed.type) typed = typed.cause;
  const cause = typed || error?.cause || error;
  return { ok: false, code: cause?.type || cause?.failure?.applicationFailureInfo?.type || 'workflow_failed', error: cause?.message || String(error) };
}
