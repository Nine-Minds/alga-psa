import type { Knex } from 'knex';
import { Temporal } from '@js-temporal/polyfill';
import { tenantDb } from '@alga-psa/db';
import { toTenantLocalDate } from '@alga-psa/event-bus/workflow/dateDomainEvents';
import { NEW_TENANT_ASSET_CHECKOUT_SETTINGS_DEFAULTS } from '@alga-psa/shared/models/assetCheckoutSettingsModel';
import { checkoutDueDate, checkoutOverdueAt, resolveCheckoutTimezone } from '@alga-psa/shared/models/assetCheckoutModel';
import { checkoutTimezoneLiteral } from '@alga-psa/shared/models/checkoutOverdue';
import { buildAssetCheckinDuePayload } from '@alga-psa/workflow-streams';
import type { DateOccurrence, DateTriggerScanContext, DateTriggerSource } from '../types';
import { defineDateDomainEvent } from '../defineDateDomainEvent';

// Fires for every open checkout (assets, licenses, products and loaners alike) that has an expected check-in:
//  - `reminder`: `asset_checkout_settings.reminder_lead_days` before the due date. A null/0 lead time (reminders off)
//    skips it; a tenant with no settings row gets the new-tenant default, which is what the settings screen shows.
//  - `due`: on the due date (see `checkoutDueDate`). The checkout is NOT overdue yet: a date-only checkout is due for
//    that whole tenant-local day.
//  - `overdue`: once the checkout is actually overdue (`checkoutOverdueAt`: the tenant-local midnight after a date-only
//    due date, or the timed deadline itself) and still open. With a scan clock (`context.now`) it is held back until
//    that instant, and it is also picked up on the day after its date, so a deadline after the day's last hourly scan
//    still fires once. Only this phase feeds the `checkout.overdue` webhook (server/src/lib/webhooks/eventRegistry.ts).
// reminder/due key on the due date and overdue on the exact expected instant, so editing the expected check-in is a
// new occurrence for every phase (re-arm), while an unchanged value never fires twice. Domain events are emitted for
// today's occurrences only (windowDays 0), so a date moved further into the past fires nothing.
// The overdue derivation itself lives in shared/models/checkoutOverdue.ts.

export interface CheckinDueRow {
  checkout_id: string;
  item_kind: string;
  item_id: string;
  asset_id: string | null;
  asset_name: string | null;
  client_id: string;
  client_name: string | null;
  holder_kind: string;
  holder_id: string;
  /** Display name of the holder, resolved for every holder kind; null when the holder record is gone or nameless. */
  holder_name?: string | null;
  expected_checkin_at: string | Date;
  /** `asset_checkout_settings.reminder_lead_days`; undefined when the tenant has no settings row. */
  reminder_lead_days: number | null | undefined;
  timezone: string;
}

const CHECKIN_DUE_DEFAULT_LEAD_DAYS = NEW_TENANT_ASSET_CHECKOUT_SETTINGS_DEFAULTS.reminder_lead_days;

export function resolveReminderLeadDays(configured: number | null | undefined): number {
  const lead = configured === undefined ? CHECKIN_DUE_DEFAULT_LEAD_DAYS : configured;
  return typeof lead === 'number' && Number.isInteger(lead) && lead > 0 ? lead : 0;
}

/**
 * The calendar date a checkout is due: a date-only value (stored as UTC midnight) is that date as entered, a timed one
 * is projected onto the tenant-local date. `checkoutDueDate` (shared/models/checkoutOverdue.ts) is the definition;
 * the `dueLocal` expression in `findOccurrences` is its SQL twin.
 */
export function checkinDueDate(instant: string | Date, timezone: string): string {
  const dueDate = checkoutDueDate(instant, timezone);
  if (!dueDate) throw new Error(`Invalid expected check-in instant: ${String(instant)}`);
  return dueDate;
}

const addDays = (date: string, days: number): string => Temporal.PlainDate.from(date).add({ days }).toString();

const trimmedOrNull = (value: unknown): string | null =>
  typeof value === 'string' && value.trim() ? value.trim() : null;

/**
 * SQL twin of `resolveHolderDisplayName` (shared/models/assetCheckoutModel.ts), one batched expression over the
 * holder joins in `findOccurrences`. Every branch is conditioned on `c.holder_kind`; blanks count as absent.
 * User names follow `formatUserDisplayName`: "first last" when either is set, else the username.
 */
const HOLDER_NAME_SQL = `(CASE c.holder_kind
  WHEN 'contact' THEN NULLIF(BTRIM(hc.full_name), '')
  WHEN 'user' THEN COALESCE(NULLIF(BTRIM(CONCAT_WS(' ', NULLIF(BTRIM(hu.first_name), ''), NULLIF(BTRIM(hu.last_name), ''))), ''), NULLIF(BTRIM(hu.username), ''))
  WHEN 'location' THEN NULLIF(BTRIM(hl.location_name), '')
  WHEN 'asset' THEN COALESCE(NULLIF(BTRIM(ha.name), ''), NULLIF(BTRIM(ha.asset_tag), ''))
  WHEN 'client' THEN NULLIF(BTRIM(hcl.client_name), '')
  ELSE NULL END)`;

export type CheckinDuePhase = 'reminder' | 'due' | 'overdue';

/**
 * The reminder, due and overdue occurrences of one open checkout, in that order; no filtering by scan window or clock.
 * The overdue occurrence is dated on the tenant-local day the checkout becomes overdue.
 */
export function checkinDueOccurrencesFor(row: CheckinDueRow): DateOccurrence[] {
  const dueDate = checkinDueDate(row.expected_checkin_at, row.timezone);
  const expectedCheckinAt = new Date(row.expected_checkin_at).toISOString();
  const overdueAt = checkoutOverdueAt(row.expected_checkin_at, row.timezone)!;
  const overdueOn = toTenantLocalDate(overdueAt, row.timezone);
  const lead = resolveReminderLeadDays(row.reminder_lead_days);
  const base = {
    checkoutId: row.checkout_id,
    itemKind: row.item_kind,
    itemId: row.item_id,
    ...(row.asset_id ? { assetId: row.asset_id, assetName: row.asset_name ?? undefined } : {}),
    clientId: row.client_id,
    clientName: row.client_name ?? undefined,
    holderKind: row.holder_kind,
    holderId: row.holder_id,
    ...(trimmedOrNull(row.holder_name) ? { holderName: trimmedOrNull(row.holder_name) } : {}),
    expectedCheckinAt,
    dueDate,
  };
  const occurrence = (phase: CheckinDuePhase, occursOn: string, daysUntilDue: number, cycle: string): DateOccurrence => ({
    entityId: row.checkout_id,
    clientId: row.client_id,
    occursOn,
    cycleKey: `${phase}:${cycle}`,
    payload: { ...base, phase, daysUntilDue, occursOn, ...(phase === 'overdue' ? { overdueAt: overdueAt.toISOString() } : {}) },
  });
  return [
    ...(lead > 0 ? [occurrence('reminder', addDays(dueDate, -lead), lead, dueDate)] : []),
    occurrence('due', dueDate, 0, dueDate),
    occurrence('overdue', overdueOn, 0, expectedCheckinAt),
  ];
}

/**
 * Whether an occurrence belongs in a scan over `fromDate..toDate`. reminder/due: their date is in the window.
 * overdue: its date is in the window or the day before it (catch-up), and with a scan clock it is held back while the
 * checkout is not yet overdue (it still fires on a later scan the same day). An overdue occurrence dated after the
 * scan's today (a workflow trigger set to fire N days before it) is not held back.
 */
export function isCheckinDueOccurrenceInScan(
  occurrence: DateOccurrence,
  fromDate: string,
  toDate: string,
  context?: Pick<DateTriggerScanContext, 'today' | 'now'>,
): boolean {
  const payload = occurrence.payload as { phase?: CheckinDuePhase; overdueAt?: string };
  if (payload.phase !== 'overdue') return occurrence.occursOn >= fromDate && occurrence.occursOn <= toDate;
  if (occurrence.occursOn < addDays(fromDate, -1) || occurrence.occursOn > toDate) return false;
  if (context?.now && occurrence.occursOn <= (context.today ?? toDate) && payload.overdueAt) {
    return context.now.getTime() >= Date.parse(payload.overdueAt);
  }
  return true;
}

export const assetCheckinDueSource: DateTriggerSource = {
  id: 'asset.checkin_due',
  domainEvent: defineDateDomainEvent({
    eventType: 'ASSET_CHECKIN_DUE',
    windowDays: 0,
    buildPayload: (occurrence) => {
      const p = occurrence.payload as Record<string, any>;
      return buildAssetCheckinDuePayload({
        checkoutId: p.checkoutId,
        itemKind: p.itemKind,
        itemId: p.itemId,
        assetId: p.assetId,
        clientId: occurrence.clientId,
        holderKind: p.holderKind,
        holderId: p.holderId,
        holderName: p.holderName,
        expectedCheckinAt: p.expectedCheckinAt,
        phase: p.phase,
        daysUntilDue: p.daysUntilDue,
      });
    },
  }),
  async findOccurrences(knex: Knex, tenant: string, fromDate: string, toDate: string, context?: DateTriggerScanContext) {
    // The tenant timezone, normalized exactly like the TypeScript rule (blank or unknown is UTC) so PostgreSQL never sees
    // a value AT TIME ZONE rejects. The Run dialog's asset options (workflowPickerServerActions) resolve it the same way.
    const timezone = await resolveCheckoutTimezone(knex, tenant);
    const tz = checkoutTimezoneLiteral(timezone);
    const dueLocal = `(CASE WHEN (c.expected_checkin_at AT TIME ZONE 'UTC')::time = TIME '00:00:00' THEN (c.expected_checkin_at AT TIME ZONE 'UTC')::date ELSE (c.expected_checkin_at AT TIME ZONE ${tz})::date END)`;
    const lead = `(CASE WHEN s.tenant IS NULL THEN ?::int ELSE COALESCE(s.reminder_lead_days, 0) END)`;
    const rows = await tenantDb(knex, tenant).table('checkouts as c')
      .leftJoin('assets as a', function joinAsset() {
        this.on('a.asset_id', '=', 'c.item_id').andOn('a.tenant', '=', 'c.tenant').andOn('c.item_kind', '=', knex.raw('?', ['asset']));
      })
      .leftJoin('clients as cl', function joinClient() { this.on('cl.client_id', '=', 'c.client_id').andOn('cl.tenant', '=', 'c.tenant'); })
      // Holder display name: one LEFT JOIN per holder kind, each tenant-scoped and gated on c.holder_kind.
      .leftJoin('contacts as hc', function joinHolderContact() {
        this.on('hc.contact_name_id', '=', 'c.holder_id').andOn('hc.tenant', '=', 'c.tenant').andOn('c.holder_kind', '=', knex.raw('?', ['contact']));
      })
      .leftJoin('users as hu', function joinHolderUser() {
        this.on('hu.user_id', '=', 'c.holder_id').andOn('hu.tenant', '=', 'c.tenant').andOn('c.holder_kind', '=', knex.raw('?', ['user']));
      })
      .leftJoin('client_locations as hl', function joinHolderLocation() {
        this.on('hl.location_id', '=', 'c.holder_id').andOn('hl.tenant', '=', 'c.tenant').andOn('c.holder_kind', '=', knex.raw('?', ['location']));
      })
      .leftJoin('assets as ha', function joinHolderAsset() {
        this.on('ha.asset_id', '=', 'c.holder_id').andOn('ha.tenant', '=', 'c.tenant').andOn('c.holder_kind', '=', knex.raw('?', ['asset']));
      })
      .leftJoin('clients as hcl', function joinHolderClient() {
        this.on('hcl.client_id', '=', 'c.holder_id').andOn('hcl.tenant', '=', 'c.tenant').andOn('c.holder_kind', '=', knex.raw('?', ['client']));
      })
      .leftJoin('asset_checkout_settings as s', 's.tenant', 'c.tenant')
      .select(
        'c.checkout_id', 'c.item_kind', 'c.item_id', 'c.client_id', 'c.holder_kind', 'c.holder_id', 'c.expected_checkin_at',
        'a.asset_id', 'a.name as asset_name', 'cl.client_name', 's.tenant as settings_tenant', 's.reminder_lead_days',
        knex.raw(`${HOLDER_NAME_SQL} as holder_name`),
      )
      .where('c.state', 'open')
      .whereNull('c.checked_in_at')
      .whereNotNull('c.expected_checkin_at')
      // Superset of the three phase dates: the due date, the due date minus the lead time, or the overdue date (the due
      // date or the day after it) inside the window or the overdue catch-up day before it. The exact per-occurrence
      // filter runs below on the same tenant-local dates.
      .whereRaw(`((${dueLocal} BETWEEN ?::date - 2 AND ?::date) OR (${lead} > 0 AND ${dueLocal} - ${lead} BETWEEN ?::date AND ?::date))`, [
        fromDate, toDate, CHECKIN_DUE_DEFAULT_LEAD_DAYS ?? 0, CHECKIN_DUE_DEFAULT_LEAD_DAYS ?? 0, fromDate, toDate,
      ])
      .orderBy('c.checkout_id', 'asc');
    return rows.flatMap((r: any) => checkinDueOccurrencesFor({
      checkout_id: r.checkout_id,
      item_kind: r.item_kind,
      item_id: r.item_id,
      asset_id: r.asset_id ?? null,
      asset_name: r.asset_name ?? null,
      client_id: r.client_id,
      client_name: r.client_name ?? null,
      holder_kind: r.holder_kind,
      holder_id: r.holder_id,
      holder_name: r.holder_name ?? null,
      expected_checkin_at: r.expected_checkin_at,
      reminder_lead_days: r.settings_tenant ? r.reminder_lead_days : undefined,
      timezone,
    })).filter((occurrence) => isCheckinDueOccurrenceInScan(occurrence, fromDate, toDate, context));
  },
};
