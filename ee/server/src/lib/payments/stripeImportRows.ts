import type { AlgaProfileState, RowTarget } from './stripeImportClassifier';

/** A row as typed or uploaded by the operator: client / profile may be names or ids. */
export interface RawImportRow {
  client: string;
  profile?: string;
  customerId: string;
  /** The line as supplied, shown on the row when it does not resolve. */
  line: string;
}

/** Parses `client,profile,customer_id` CSV (profile optional; header optional). Quotes are honoured. */
export function parseImportCsv(text: string): RawImportRow[] {
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const split = (line: string): string[] => {
    const cells: string[] = [];
    let current = '';
    let quoted = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '"') {
        if (quoted && line[i + 1] === '"') { current += '"'; i++; } else quoted = !quoted;
      } else if (ch === ',' && !quoted) { cells.push(current.trim()); current = ''; } else current += ch;
    }
    cells.push(current.trim());
    return cells;
  };
  const rows = lines.map(split);
  if (rows.length === 0) return [];
  const header = rows[0].map((cell) => cell.toLowerCase().replace(/[\s-]+/g, '_'));
  const hasHeader = header.includes('customer_id') || header.includes('customer');
  const col = (names: string[], fallback: number) => {
    const idx = hasHeader ? header.findIndex((cell) => names.includes(cell)) : fallback;
    return idx;
  };
  const clientCol = col(['client', 'client_name', 'client_id'], 0);
  const profileCol = hasHeader ? col(['profile', 'billing_profile', 'billing_profile_name', 'billing_profile_id'], -1) : (rows[0].length >= 3 ? 1 : -1);
  const customerCol = hasHeader ? col(['customer_id', 'customer'], -1) : (rows[0].length >= 3 ? 2 : 1);
  return rows.map((cells, index) => ({
    client: cells[clientCol] ?? '',
    profile: profileCol >= 0 ? cells[profileCol] || undefined : undefined,
    customerId: cells[customerCol] ?? '',
    line: lines[index],
  })).slice(hasHeader ? 1 : 0);
}

/**
 * Turns the names/ids of one line into a row choice. Resolution only: it makes no import decisions.
 * A client that resolves without a profile is kept so only the profile is left to pick.
 * A client without a profile column resolves to its profile only when it has exactly one active one.
 */
export function resolveImportTarget(row: RawImportRow, profiles: AlgaProfileState[]): RowTarget {
  const norm = (value: string) => value.trim().toLowerCase();
  const clientMatches = profiles.filter((p) => p.clientId === row.client.trim() || norm(p.clientName) === norm(row.client));
  const clientIds = [...new Set(clientMatches.map((p) => p.clientId))];
  if (clientIds.length !== 1) return { kind: 'unset' };
  let candidates = clientMatches.filter((p) => p.isActive);
  if (row.profile) candidates = candidates.filter((p) => p.billingProfileId === row.profile!.trim() || norm(p.profileName) === norm(row.profile!));
  return candidates.length === 1
    ? { kind: 'profile', clientId: clientIds[0], billingProfileId: candidates[0].billingProfileId }
    : { kind: 'unset', clientId: clientIds[0] };
}
