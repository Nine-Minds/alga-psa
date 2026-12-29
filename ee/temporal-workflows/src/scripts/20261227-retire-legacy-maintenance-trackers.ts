import { Client, Connection } from '@temporalio/client';
import { destroyAdminConnection, getAdminConnection } from '@alga-psa/db/admin.js';
import * as dotenv from 'dotenv';
import {
  LEGACY_TRACKER_RETIREMENT_ENABLED,
  reconcileLegacyMaintenanceTrackers,
} from '../schedules/retireLegacyMaintenanceTrackers.js';

dotenv.config();

const usage = `Usage: npm run migrate:legacy-maintenance-trackers -- [--apply]
Set DB_NAME_SERVER, TEMPORAL_ADDRESS and TEMPORAL_NAMESPACE for the same deployment.
Dry-run is the default. Apply after fan-out is live and the legacy writers have stopped.
Before enabling ${LEGACY_TRACKER_RETIREMENT_ENABLED}, verify the hosted row shape, the
legacy execution timeout, and that the namespace has continuous scheduler history
subject to normal retention. The worker uses the same opt-in for its historical sweep.
Verified new schedule deletions are reconciled automatically.`;

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === '--help') {
    console.info(usage);
    return;
  }
  if (args.length > 1 || (args.length === 1 && args[0] !== '--apply')) throw new Error(usage);
  const apply = args[0] === '--apply';
  if (apply && process.env[LEGACY_TRACKER_RETIREMENT_ENABLED] !== 'true') {
    throw new Error(`Confirm hosted tracker shape and the matching Temporal namespace before setting ${LEGACY_TRACKER_RETIREMENT_ENABLED}=true.`);
  }
  const address = process.env.TEMPORAL_ADDRESS;
  const namespace = process.env.TEMPORAL_NAMESPACE;
  if (!address || !namespace || !process.env.DB_NAME_SERVER) throw new Error(usage);

  const connection = await Connection.connect({ address });
  try {
    const counts = await reconcileLegacyMaintenanceTrackers(await getAdminConnection(), new Client({ connection, namespace }), {
      apply,
      warn: (scheduleId, error) => console.warn('Legacy tracker deferred', scheduleId, error),
    });
    console.info(JSON.stringify({ namespace, apply, ...counts }));
    if (counts.failed > 0) process.exitCode = 1;
  } finally {
    await Promise.all([connection.close(), destroyAdminConnection()]);
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
