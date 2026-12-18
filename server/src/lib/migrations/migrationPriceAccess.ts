import type { MigrationConversionNote } from './types';
import { hasPermission } from '@alga-psa/auth';
import type { getCurrentUser } from '@alga-psa/user-composition/actions';
import { isMigrationSourceType } from '@alga-psa/jobs/lib/migrations/sourceTypes';
import { connectWiseFiles, mspManagerFeeds } from '@alga-psa/migration-connectors/recordTypeSelection';

type Actor = Awaited<ReturnType<typeof getCurrentUser>>;

/** The grant the deferred price download asks for also covers rates at their source. */
export async function canReadPrices(user: Actor): Promise<boolean> {
  return Boolean(user && await hasPermission(user, 'billing', 'read'));
}

// HaloPSA files that carry no price or cost column. Every other Halo file
// (Items, ItemSuppliers, Contracts, or a name this list does not know) does.
const haloPsaFilesWithoutPrices = new Set([
  'clients.csv', 'sites.csv', 'users.csv', 'agents.csv',
  'tickets.csv', 'actions.csv', 'attachments.csv', 'assets.csv',
]);

// Use the stored source type even before staging supplies a manifest. Only
// known non-billing feeds are safe. A workbook can contain the entire export.
export function sourceContainsPrices(job: Record<string, unknown>, originalName = ''): boolean {
  if (job.price_book_id) return true;
  const name = originalName.toLowerCase().replace(/\.part\d+$/, '');
  // AMP packages can include prices before validation, after rejection,
  // or under a custom manifest source. Older jobs may lack source_type.
  if (job.source_type === 'amp' || name.endsWith('.amp') || (!job.source_type && !job.source_system)) return true;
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
  if (job.source_type === 'halopsa-rest' || job.source_system === 'halopsa') {
    return !haloPsaFilesWithoutPrices.has(name);
  }
  // A source type this build does not know may hold prices.
  return Boolean(job.source_type) && !isMigrationSourceType(job.source_type);
}

// Persisted connector prose can quote the original rate or cost. Keep the
// location and code for the translated warning, including on older jobs.
const moneyWarnings = new Set(['CSV_MONEY_DROPPED', 'CSV_MISSING_CURRENCY', 'CSV_INVALID_MONEY']);

export async function visibleConversionNotes(user: Actor, notes: MigrationConversionNote[]) {
  if (!notes.some(note => moneyWarnings.has(note.code)) || await canReadPrices(user)) return notes;
  return notes.map(note => {
    if (!moneyWarnings.has(note.code)) return note;
    const { code, severity, entityType, sourceRow, params } = note;
    return {
      code, severity, entityType, sourceRow, message: code,
      params: { feed: params?.feed ?? '', column: params?.column ?? '' },
    };
  });
}
