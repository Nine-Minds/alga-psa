import { createRequire } from 'node:module';
import type { Knex } from 'knex';

/**
 * Migrations leave `asset_software` staged for the drained cutover. Disposable
 * test databases have no old writers, so activate them and let suites exercise
 * the installation-aware schema. Does nothing before the expansion or after activation.
 */
export async function activateSoftwareInstallations(adminKnex: Knex): Promise<void> {
  const { rows: [inventory] } = await adminKnex.raw(`
    SELECT EXISTS (
      SELECT FROM pg_constraint WHERE conrelid = to_regclass('public.asset_software')
        AND conname = 'asset_software_legacy_writers_check'
    ) AS staged
  `);
  if (!inventory.staged) return;
  const { cutoverSoftwareInstallations } = createRequire(import.meta.url)('../migrations/utils/softwareInstallationCutover.cjs');
  await cutoverSoftwareInstallations(adminKnex);
}
