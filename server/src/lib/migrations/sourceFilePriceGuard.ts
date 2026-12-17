import { isMigrationSourceType } from '@alga-psa/jobs/lib/migrations/sourceTypes';

// HaloPSA files that carry no price or cost column. Every other Halo file
// (Items, ItemSuppliers, Contracts, or a name this list does not know) does.
const HALOPSA_FILES_WITHOUT_PRICES = new Set([
  'clients.csv', 'sites.csv', 'users.csv', 'agents.csv',
  'tickets.csv', 'actions.csv', 'attachments.csv', 'assets.csv',
]);

/**
 * Whether a job's source file can reveal prices or costs, so that downloading
 * it also needs `billing:read`. Fails safe: a HaloPSA file outside the known
 * price-free set, and any source type this build does not know, count as
 * containing prices. Sources that predate this rule keep their behaviour
 * until the record-type rules (migrationPriceAccess) replace this check.
 */
export function sourceFileRevealsPrices(
  job: { source_type?: unknown; source_system?: unknown },
  originalName: string,
): boolean {
  const name = originalName.toLowerCase().replace(/\.part\d+$/, '');
  if (job.source_type === 'halopsa-rest' || job.source_system === 'halopsa') {
    return !HALOPSA_FILES_WITHOUT_PRICES.has(name);
  }
  if (job.source_type == null || job.source_type === '') return false;
  return !isMigrationSourceType(job.source_type);
}
