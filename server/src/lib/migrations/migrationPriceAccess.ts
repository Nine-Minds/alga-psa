import { hasPermission } from '@alga-psa/auth';
import type { getCurrentUser } from '@alga-psa/user-composition/actions';
import { connectWiseFiles, mspManagerFeeds } from '@alga-psa/migration-connectors/recordTypeSelection';

type Actor = NonNullable<Awaited<ReturnType<typeof getCurrentUser>>>;

export async function missingPricePermission(user: Actor) {
  if (!(await hasPermission(user, 'import_export', 'manage'))) return 'import_export:manage';
  if (!(await hasPermission(user, 'billing', 'read'))) return 'billing:read';
  return null;
}

// Use the stored source type even before staging supplies a manifest. Only
// known non-billing feeds are safe. A workbook can contain the entire export.
export function sourceContainsPrices(job: Record<string, unknown>, originalName: string): boolean {
  if (job.price_book_id) return true;
  const name = originalName.toLowerCase().replace(/\.part\d+$/, '');
  if (job.source_type === 'connectwise-psa-csv' || job.source_system === 'connectwise-psa') {
    const type = connectWiseFiles[name];
    return !type || type === 'products' || type === 'contracts';
  }
  if (job.source_type === 'mspmanager-odata' || job.source_system === 'nable-msp-manager') {
    const base = name.replace(/\.(csv|xlsx|json)$/, '');
    if (base === 'users') return false;
    const feed = Object.keys(mspManagerFeeds).find(key => key.toLowerCase() === base);
    return !feed || mspManagerFeeds[feed] === 'contracts';
  }
  return false;
}
