import type { Knex } from 'knex';
import { runWithTenant, getConnection, tenantDb, resolveEffectiveTimeZone } from '@alga-psa/db';
import { publishEvent } from '@alga-psa/event-bus/publishers';
import { IHourBlock } from '@alga-psa/types';
import { toCalendarDateString, toCalendarDateStringInTimeZone } from '@alga-psa/core';
import { Temporal } from '@js-temporal/polyfill';
import { blockOwnerAtDate } from '@alga-psa/shared/billingClients/hourBlockService';
import { getDefaultCreditExpirationNotificationDays } from '@alga-psa/shared/billingClients/billingSettingsDefaults';

export interface ExpiringHourBlocksNotificationJobData extends Record<string, unknown> {
  tenantId: string;
  clientId?: string; // Optional: process only a specific client
}

const tenantScopedTable = (knex: Knex, table: string, tenant: string) =>
  tenantDb(knex, tenant).table(table);

/**
 * Job handler for sending notifications about hour blocks that will expire
 * soon. Reuses the credit notification lead-time settings
 * (default_billing_settings.credit_expiration_notification_days) — v1 has no
 * dedicated settings UI. Emits a HOUR_BLOCK_EXPIRING event per client; the
 * server-side hourBlockExpiringSubscriber sends the email.
 */
export async function expiringHourBlocksNotificationHandler(
  data: ExpiringHourBlocksNotificationJobData,
): Promise<void> {
  const { tenantId, clientId } = data;

  if (!tenantId) {
    throw new Error('Tenant ID is required for expiring hour blocks notification job');
  }

  await runWithTenant(tenantId, async () => {
    const knex = await getConnection(tenantId);

    console.log(`Processing expiring hour blocks notifications for tenant ${tenantId}${clientId ? ` and client ${clientId}` : ''}`);

    try {
      // "Today" for the notification window is the TENANT's calendar date (same
      // invariant as the auto-expiration handler): expiration_date is stored as a
      // tenant-local calendar date, and the threshold window must be built on the
      // tenant's calendar regardless of the worker host's timezone.
      // resolveEffectiveTimeZone falls back to UTC when the tenant has no
      // timezone configured.
      const timeZone = await resolveEffectiveTimeZone(knex, tenantId);

      const defaultSettings = await tenantScopedTable(knex, 'default_billing_settings', tenantId)
        .first();

      const notificationThresholds: number[] | null | undefined = defaultSettings
        ? defaultSettings.credit_expiration_notification_days
        : getDefaultCreditExpirationNotificationDays();

      if (!notificationThresholds || !notificationThresholds.length) {
        console.log('No notification thresholds configured, skipping hour block notifications');
        return;
      }

      for (const daysBeforeExpiration of notificationThresholds) {
        await processNotificationsForThreshold(knex, tenantId, timeZone, daysBeforeExpiration, clientId);
      }
    } catch (error: any) {
      console.error(`Error processing expiring hour blocks notifications: ${error.message}`, error);
      throw error; // Re-throw to let pg-boss handle the failure
    }
  });
}

async function processNotificationsForThreshold(
  knex: Knex,
  tenant: string,
  timeZone: string,
  daysBeforeExpiration: number,
  clientId?: string,
): Promise<void> {
  // Target the exact TENANT-LOCAL calendar date, never a host-time or UTC
  // round-trip. expiration_date is a DATE column holding the calendar date the
  // user picked, so the window is tenant-today + N calendar days (Temporal
  // PlainDate arithmetic keeps it calendar-based). A DATE column spans one day,
  // so equality on YYYY-MM-DD is the correct predicate.
  const today = toCalendarDateStringInTimeZone(new Date(), timeZone);
  const targetDate = Temporal.PlainDate.from(today).add({ days: daysBeforeExpiration }).toString();

  // Activation stores the successor immediately, but ownership changes only on its start date.
  // Use the same tenant-business-date owner as the portal and prepaid balance alerts.
  let query = (tenantScopedTable(knex, 'hour_blocks as hb', tenant) as Knex.QueryBuilder<IHourBlock, IHourBlock[]>)
    .select('hb.*', knex.raw('? as contract_line_id', [blockOwnerAtDate(knex, tenant, today, 'contract_line_id')]))
    .where('status', 'active')
    .whereNotNull('expiration_date')
    .where('remaining_minutes', '>', 0)
    .where('expiration_date', targetDate);

  if (clientId) {
    query = query.where('client_id', clientId);
  }

  const expiringBlocks: IHourBlock[] = await query;

  if (!expiringBlocks.length) {
    console.log(`No hour blocks expiring in ${daysBeforeExpiration} days`);
    return;
  }

  const blocksByClient: Record<string, IHourBlock[]> = {};
  for (const block of expiringBlocks) {
    if (!blocksByClient[block.client_id]) {
      blocksByClient[block.client_id] = [];
    }
    blocksByClient[block.client_id].push(block);
  }

  // Contract blocks carry their contract's name so the notice can say which
  // contract the hours belong to.
  const contractLineIds = Array.from(new Set(
    expiringBlocks
      .map((block) => (block as IHourBlock & { contract_line_id?: string | null }).contract_line_id)
      .filter((id): id is string => Boolean(id)),
  ));
  const contractNameByLineId: Record<string, string> = {};
  if (contractLineIds.length > 0) {
    const db = tenantDb(knex, tenant);
    const nameQuery = db.table('contract_lines as cl')
      .whereIn('cl.contract_line_id', contractLineIds)
      .select('cl.contract_line_id', 'c.contract_name');
    db.tenantJoin(nameQuery, 'contracts as c', 'c.contract_id', 'cl.contract_id');
    for (const row of await nameQuery) {
      contractNameByLineId[row.contract_line_id] = row.contract_name;
    }
  }

  for (const [client, blocks] of Object.entries(blocksByClient)) {
    await publishExpiringEvent(knex, tenant, client, blocks, daysBeforeExpiration, contractNameByLineId);
  }
}

async function publishExpiringEvent(
  knex: Knex,
  tenant: string,
  clientId: string,
  blocks: IHourBlock[],
  daysBeforeExpiration: number,
  contractNameByLineId: Record<string, string> = {},
): Promise<void> {
  try {
    await publishEvent({
      eventType: 'HOUR_BLOCK_EXPIRING',
      payload: {
        tenantId: tenant,
        clientId,
        daysBeforeExpiration,
        occurredAt: new Date().toISOString(),
        blocks: blocks.map((block) => ({
          blockId: block.block_id,
          remainingMinutes: Number(block.remaining_minutes),
          expirationDate: toCalendarDateString(block.expiration_date) ?? '',
          contractName: contractNameByLineId[
            (block as IHourBlock & { contract_line_id?: string | null }).contract_line_id ?? ''
          ] ?? null,
        })),
      },
    });

    console.log(`Published HOUR_BLOCK_EXPIRING event for client ${clientId} (${blocks.length} blocks, ${daysBeforeExpiration} days)`);
  } catch (error: any) {
    console.error(`Error publishing hour block expiration event for ${clientId}: ${error.message}`);
    throw error;
  }
}
