import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { toISODate, toPlainDate } from '@alga-psa/core';
import type { IBillingCharge } from '@alga-psa/types';
import { profileBillingCycle } from '@alga-psa/shared/billingClients/clientCadenceFrequencyRule';
import { resolveInvoiceProfileForAttribution, type InvoiceProfileScope } from '@alga-psa/shared/billingClients/invoiceProfileScope';
import { resolveInvoiceProfileScope } from './billingProfileInvoiceScope';

interface BillingWindow {
  billing_cycle_id?: string;
  client_id: string;
  billing_profile_id?: string | null;
  is_active?: boolean;
  period_start_date: string;
  period_end_date: string;
}

export interface UnresolvedWork<TPeriod extends BillingWindow> {
  kind: 'time' | 'usage';
  recordId: string;
  charge: IBillingCharge;
  /** A window the record falls in. */
  period: TPeriod;
}

const dateOnly = (value: string | Date) => toISODate(toPlainDate(value));

function anyOverlap(windows: BillingWindow[]): boolean {
  const ranges = windows
    .map((window) => ({ start: dateOnly(window.period_start_date), end: dateOnly(window.period_end_date) }))
    .sort((a, b) => a.start.localeCompare(b.start));
  let latestEnd = '';
  return ranges.some(({ start, end }) => {
    const overlaps = start < latestEnd;
    if (end > latestEnd) latestEnd = end;
    return overlaps;
  });
}

/**
 * Profiles on different billing cycles, and a cycle change that retired its old
 * windows, leave a client with overlapping windows, so a record can fall in
 * several. Keep it once: in the window of the profile whose invoice it lands
 * on, an active one before a retired one. Another profile's window is the last
 * resort, so work is never left without a window.
 *
 * The chosen window may be outside the searched range; the record is then not
 * in the result, like the other work of that window.
 *
 * `invoiceBillingProfileId` is set where a profile sets a cycle of its own, and
 * for every client with `nameInvoiceProfiles`: a listing of one entry per invoice
 * must know which profile's invoice each record is on.
 */
export async function assignUnresolvedWorkToWindows<TPeriod extends BillingWindow>(
  conn: Knex | Knex.Transaction,
  tenant: string,
  work: UnresolvedWork<TPeriod>[],
  /** Every window `work` was read from, including the ones that had none. */
  searchedPeriods: readonly TPeriod[],
  options: { nameInvoiceProfiles?: boolean } = {},
): Promise<Array<UnresolvedWork<TPeriod> & { invoiceBillingProfileId?: string }>> {
  if (work.length === 0) return [];
  const db = tenantDb(conn, tenant);
  const clientIds = [...new Set(work.map((item) => item.period.client_id))];
  const windowQuery = db.table('client_billing_cycles as cbc');
  db.tenantJoin(windowQuery, 'invoices as i', 'i.billing_cycle_id', 'cbc.billing_cycle_id', { type: 'left' });
  const [windows, profiles] = await Promise.all([
    windowQuery
      .whereIn('cbc.client_id', clientIds)
      .whereNotNull('cbc.period_end_date')
      .whereNull('i.invoice_id')
      .select(
        'cbc.billing_cycle_id', 'cbc.client_id', 'cbc.billing_profile_id', 'cbc.is_active',
        'cbc.period_start_date', 'cbc.period_end_date',
      ) as Promise<BillingWindow[]>,
    db.table('client_billing_profiles')
      .whereIn('client_id', clientIds)
      .whereNotNull('billing_cycle')
      .where('is_active', true)
      .where((query) => query.where('is_default', true).orWhere('bills_separately', true))
      .select('client_id', 'billing_cycle') as Promise<Array<{ client_id: string; billing_cycle: string }>>,
  ]);
  const windowsByClient = new Map<string, BillingWindow[]>();
  for (const window of windows) {
    windowsByClient.set(window.client_id, [...(windowsByClient.get(window.client_id) ?? []), window]);
  }
  const clientsWithProfileCycle = new Set(
    profiles.filter((profile) => profileBillingCycle(profile.billing_cycle)).map((profile) => profile.client_id),
  );
  const overlappingClients = new Set(clientIds.filter((clientId) => anyOverlap(windowsByClient.get(clientId) ?? [])));
  const namesInvoiceProfile = (clientId: string) =>
    Boolean(options.nameInvoiceProfiles) || clientsWithProfileCycle.has(clientId);
  const scopes = new Map<string, InvoiceProfileScope>();
  for (const clientId of clientIds) {
    if (!overlappingClients.has(clientId) && !namesInvoiceProfile(clientId)) continue;
    scopes.set(clientId, await resolveInvoiceProfileScope(conn, tenant, clientId, null));
  }
  if (scopes.size === 0) return work;

  const keyOf = (item: Pick<UnresolvedWork<TPeriod>, 'kind' | 'recordId'>) => `${item.kind}:${item.recordId}`;
  const ambiguous = work.filter((item) => overlappingClients.has(item.period.client_id));
  const spans = await loadRecordSpans(conn, tenant, ambiguous);
  const listedIn = new Map<string, Set<string | undefined>>();
  for (const item of ambiguous) {
    listedIn.set(keyOf(item), (listedIn.get(keyOf(item)) ?? new Set()).add(item.period.billing_cycle_id));
  }
  const searched = new Set(searchedPeriods.map((period) => period.billing_cycle_id));

  const chosen = new Map<string, string | undefined>();
  const chooseWindow = (item: UnresolvedWork<TPeriod>, landingProfileId: string, defaultProfileId: string) => {
    const listed = listedIn.get(keyOf(item))!;
    const span = spans.get(keyOf(item));
    const rank = (window: BillingWindow) =>
      ((window.billing_profile_id ?? defaultProfileId) === landingProfileId ? 0 : 2) + (window.is_active === false ? 1 : 0);
    const [best] = (windowsByClient.get(item.period.client_id) ?? [])
      .filter((window) => listed.has(window.billing_cycle_id)
        || (!searched.has(window.billing_cycle_id) && span
          && span.start >= Date.parse(dateOnly(window.period_start_date))
          && span.end < Date.parse(dateOnly(window.period_end_date))))
      .sort((a, b) => rank(a) - rank(b)
        || dateOnly(b.period_start_date).localeCompare(dateOnly(a.period_start_date))
        || String(a.billing_cycle_id).localeCompare(String(b.billing_cycle_id)));
    return best?.billing_cycle_id ?? item.period.billing_cycle_id;
  };

  return work.flatMap((item) => {
    const clientId = item.period.client_id;
    const scope = scopes.get(clientId);
    if (!scope) return [item];
    const landingProfileId = resolveInvoiceProfileForAttribution(item.charge.billing_profile_id, scope);
    if (overlappingClients.has(clientId)) {
      const key = keyOf(item);
      if (!chosen.has(key)) chosen.set(key, chooseWindow(item, landingProfileId, scope.billingProfileId));
      if (chosen.get(key) !== item.period.billing_cycle_id) return [];
    }
    return [namesInvoiceProfile(clientId) ? { ...item, invoiceBillingProfileId: landingProfileId } : item];
  });
}

async function loadRecordSpans(
  conn: Knex | Knex.Transaction,
  tenant: string,
  work: Array<Pick<UnresolvedWork<BillingWindow>, 'kind' | 'recordId'>>,
): Promise<Map<string, { start: number; end: number }>> {
  const db = tenantDb(conn, tenant);
  const idsOf = (kind: 'time' | 'usage') => [...new Set(work.filter((item) => item.kind === kind).map((item) => item.recordId))];
  const [timeIds, usageIds] = [idsOf('time'), idsOf('usage')];
  const [entries, records] = await Promise.all([
    timeIds.length > 0
      ? db.table('time_entries').whereIn('entry_id', timeIds).select('entry_id', 'start_time', 'end_time')
      : [],
    usageIds.length > 0
      ? db.table('usage_tracking').whereIn('usage_id', usageIds).select('usage_id', 'usage_date')
      : [],
  ]);
  const ms = (value: string | Date) => new Date(value).getTime();
  return new Map([
    ...entries.map((entry: any) => [`time:${entry.entry_id}`, { start: ms(entry.start_time), end: ms(entry.end_time) }] as const),
    ...records.map((record: any) => [`usage:${record.usage_id}`, { start: ms(record.usage_date), end: ms(record.usage_date) }] as const),
  ]);
}
