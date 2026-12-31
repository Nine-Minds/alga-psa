import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { toTenantLocalDate } from '@alga-psa/event-bus/workflow/dateDomainEvents';
import { NEW_TENANT_ASSET_CHECKOUT_SETTINGS_DEFAULTS } from '@alga-psa/shared/models/assetCheckoutSettingsModel';
import type { DateOccurrence, DateTriggerSource } from '../types';

const MS_PER_DAY = 86_400_000;

/** Calendar-day arithmetic on YYYY-MM-DD (UTC, so daylight saving never moves a day). */
export const addDaysToLicenseDate = (date: string, days: number): string =>
  new Date(Date.parse(`${date}T00:00:00.000Z`) + days * MS_PER_DAY).toISOString().slice(0, 10);

export type LicenseExpirationRow = {
  license_id: string;
  client_id: string | null;
  client_name?: string | null;
  name: string;
  seats?: number | null;
  expiration_date: Date | string;
  termination_date?: Date | string | null;
};

/**
 * The occurrences of one license: its expiration date, and (when the tenant has a reminder lead time)
 * the date `leadDays` before it. A license terminated on or before an occurrence's date emits nothing
 * for that date: it can no longer expire or need renewing then. Only occurrences inside [fromDate, toDate]
 * are returned, so the launcher's fire key (which includes occursOn) dedupes each one.
 */
export function buildLicenseExpirationOccurrences(
  row: LicenseExpirationRow,
  timezone: string,
  leadDays: number | null,
  fromDate: string,
  toDate: string,
): DateOccurrence[] {
  const expirationDate = toTenantLocalDate(row.expiration_date, timezone);
  const terminatedOn = row.termination_date ? toTenantLocalDate(row.termination_date, timezone) : null;
  const candidates: Array<{ trigger: 'expiration' | 'reminder'; occursOn: string; daysUntil: number }> = [
    { trigger: 'expiration', occursOn: expirationDate, daysUntil: 0 },
  ];
  if (leadDays !== null) candidates.push({ trigger: 'reminder', occursOn: addDaysToLicenseDate(expirationDate, -leadDays), daysUntil: leadDays });

  return candidates
    .filter((c) => c.occursOn >= fromDate && c.occursOn <= toDate && !(terminatedOn && terminatedOn <= c.occursOn))
    .map((c) => ({
      entityId: row.license_id,
      clientId: row.client_id ?? '',
      occursOn: c.occursOn,
      // Distinct per trigger; a changed lead time moves the reminder's occursOn, so it is a new fire key.
      cycleKey: `${expirationDate}:${c.trigger}`,
      payload: {
        licenseId: row.license_id,
        licenseName: row.name,
        clientId: row.client_id ?? undefined,
        clientName: row.client_name ?? undefined,
        expirationDate,
        trigger: c.trigger,
        reminderLeadDays: leadDays,
        daysUntilExpiration: c.daysUntil,
        ...(row.seats != null ? { seats: row.seats } : {}),
      },
    }));
}

// Fires twice per license: on the tenant-local expiration date (`trigger: 'expiration'`) and on the date
// `asset_checkout_settings.reminder_lead_days` before it (`trigger: 'reminder'`). A tenant with no settings row
// uses the checkout defaults; a NULL lead time means no reminder. The query widens the expiration window by
// the lead time so reminders whose own date is in range are found; each occurrence is then filtered on its own date.
export const licenseExpirationSource: DateTriggerSource = {
  id: 'license.expiration',
  async findOccurrences(knex: Knex, tenant: string, fromDate: string, toDate: string) {
    const tz = "COALESCE(ts.settings->>'timezone', 'UTC')";
    // No settings row => default lead; a row with NULL lead => no reminder (lead stays NULL).
    const lead = 'CASE WHEN acs.tenant IS NULL THEN ?::int ELSE acs.reminder_lead_days END';
    const expLocal = `((sl.expiration_date AT TIME ZONE ${tz})::date)`;
    const rows = await tenantDb(knex, tenant).table('software_licenses as sl')
      .leftJoin('clients as c', function joinClient() { this.on('c.client_id', '=', 'sl.client_id').andOn('c.tenant', '=', 'sl.tenant'); })
      .leftJoin('tenant_settings as ts', 'ts.tenant', 'sl.tenant')
      .leftJoin('asset_checkout_settings as acs', 'acs.tenant', 'sl.tenant')
      .select('sl.license_id', 'sl.client_id', 'sl.name', 'sl.seats', 'sl.expiration_date', 'sl.termination_date', 'c.client_name', 'ts.settings')
      .select(knex.raw(`${lead} AS lead_days`, [NEW_TENANT_ASSET_CHECKOUT_SETTINGS_DEFAULTS.reminder_lead_days]))
      .whereNotNull('sl.expiration_date')
      // Parenthesised whole: knex does not wrap whereRaw, and the OR must not escape the tenant predicate.
      .whereRaw(
        `((${expLocal} BETWEEN ?::date AND ?::date) OR (${lead} IS NOT NULL AND ${expLocal} - ${lead} BETWEEN ?::date AND ?::date))`,
        [fromDate, toDate, NEW_TENANT_ASSET_CHECKOUT_SETTINGS_DEFAULTS.reminder_lead_days, NEW_TENANT_ASSET_CHECKOUT_SETTINGS_DEFAULTS.reminder_lead_days, fromDate, toDate],
      )
      .orderBy('sl.license_id', 'asc');
    return (rows as any[]).flatMap((r) => {
      const timezone = typeof r.settings?.timezone === 'string' ? r.settings.timezone : 'UTC';
      const leadDays = r.lead_days === null || r.lead_days === undefined ? null : Number(r.lead_days);
      return buildLicenseExpirationOccurrences(r, timezone, leadDays, fromDate, toDate);
    });
  },
};
