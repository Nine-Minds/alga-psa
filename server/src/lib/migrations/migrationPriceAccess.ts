import type { MigrationConversionNote } from './types';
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
  return false;
}

// Older workers stored JSON.parse excerpts in job.error. Return only the
// feed name and the same diagnostic as a fresh conversion.
export function safeMigrationError(error: string | null | undefined): string | null {
  if (error?.startsWith('MSP Manager feed ') && error.includes(' is not valid JSON:')) {
    const path = error.slice('MSP Manager feed '.length, error.indexOf(' is not valid JSON:'));
    const feed = path.split(/[\\/]/).pop() || 'MSP Manager';
    return JSON.stringify({ code: 'MSP_MANAGER_INVALID_JSON', context: { feed } });
  }
  return error ?? null;
}

// Persisted connector prose can quote the original rate or cost. Keep the
// location and code for the translated warning, including on older jobs.
const moneyWarnings = new Set(['CSV_MONEY_DROPPED', 'CSV_MISSING_CURRENCY', 'CSV_INVALID_MONEY']);

export async function visibleConversionNotes(user: Actor, notes: MigrationConversionNote[]) {
  if (!notes.some(note => moneyWarnings.has(note.code)) || !(await missingPricePermission(user))) return notes;
  return notes.map(note => {
    if (!moneyWarnings.has(note.code)) return note;
    const { code, severity, entityType, sourceRow, params } = note;
    return {
      code, severity, entityType, sourceRow, message: code,
      params: { feed: params?.feed ?? '', column: params?.column ?? '' },
    };
  });
}
