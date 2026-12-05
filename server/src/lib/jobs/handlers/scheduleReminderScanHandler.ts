import type { Knex } from 'knex';
import { hasPermission } from '@alga-psa/authorization/rbac';
import { createScheduleEntryReadScope, unreadableScheduleEntryIds } from '@alga-psa/authorization/scheduleEntryReadAuthorization';
import { buildScheduleEntryLink } from '@alga-psa/core';
import logger from '@alga-psa/core/logger';
import { normalizeLocale } from '@alga-psa/core/i18n/config';
import { resolveEffectiveTimeZone, runWithTenant, tenantDb, withTransaction, type TenantDb } from '@alga-psa/db';
import { getScheduleReminderLeadMinutesForUsers } from '@alga-psa/db/models/scheduleReminderPreferences';
import { createNotificationFromTemplateInternal } from '@alga-psa/notifications/actions/internal-notification-actions/internalNotificationActions';
import { getUserLocale } from '@alga-psa/notifications/actions/internal-notification-actions/createNotificationCore';
import { resolveCalendarAccess } from '@alga-psa/scheduling/lib/calendarAccess';
import { scheduleSeam } from '@alga-psa/scheduling/lib/sharedWorkScheduling';
import {
  describeScheduleWorkItems,
  scheduleWorkItemKey,
  type FoundScheduleWorkItem,
  type ScheduleWorkItemRef,
} from '@alga-psa/scheduling/lib/scheduleWorkItemDescriptor';
import {
  claimDelivery,
  finishDelivery,
  SCHEDULE_REMINDER_LEDGER,
  scheduleReminderKey,
} from '@alga-psa/shared/lib/deliveryLedger';
import {
  constrainScheduleRecurrenceMasters,
  expandScheduleEntryOccurrences,
  getScheduleRecurrenceHolidays,
  scheduleSeriesHasRemainingOccurrence,
} from '@alga-psa/shared/models/scheduleEntry';
import { SCHEDULE_REMINDER_SCAN_SCHEDULE, type IScheduleEntry } from '@alga-psa/types';
import { getServerTranslation } from '@alga-psa/ui/lib/i18n/serverOnly';
import { canReadReminderWorkItem } from './scheduleReminderWorkItemAccess';

const MINUTE_MS = 60_000;
const RETENTION_MS = 30 * 24 * 60 * MINUTE_MS;
const SUPPRESSED = new Error('Schedule reminder suppressed');
const { jobName } = SCHEDULE_REMINDER_SCAN_SCHEDULE;

function scanWindow(now: Date) {
  return {
    from: new Date(now.getTime() - 5 * MINUTE_MS),
    through: new Date(now.getTime() + 70 * MINUTE_MS),
  };
}

function eligibleAssignments(db: TenantDb, entries: Knex.QueryBuilder) {
  db.tenantJoin(entries, 'schedule_entry_assignees as a', 'e.entry_id', 'a.entry_id');
  db.tenantJoin(entries, 'users as u', 'a.user_id', 'u.user_id');
  return entries
    .where('u.user_type', 'internal')
    .where('u.is_inactive', false)
    .whereNotNull('e.scheduled_start')
    .where('e.is_all_day', false)
    .whereNotIn('e.status', ['closed', 'completed', 'cancelled']);
}

function constrainStandaloneEntries(query: Knex.QueryBuilder, from: Date, through: Date) {
  return query
    .whereNull('e.original_entry_id')
    .whereRaw('e.is_recurring IS NOT TRUE')
    .whereBetween('e.scheduled_start', [from, through]);
}

export async function selectScheduleReminderTenants(db: TenantDb, now: Date): Promise<Array<{ tenant: string }>> {
  const { from, through } = scanWindow(now);
  const entries = db.unscoped('schedule_entries as e', 'reminder fan-out discovers tenants with eligible schedule entries');
  const eligible = eligibleAssignments(db, entries);
  const [standalone, masters] = await Promise.all([
    constrainStandaloneEntries(eligible.clone(), from, through).distinct('e.tenant'),
    constrainScheduleRecurrenceMasters(eligible, 'e', from, through)
      .distinct('e.tenant', 'e.scheduled_start', 'e.recurrence_pattern'),
  ]);
  const tenants = new Set<string>(standalone.map(({ tenant }) => tenant));
  for (const master of masters) {
    if (!tenants.has(master.tenant) && scheduleSeriesHasRemainingOccurrence(master, from)) {
      tenants.add(master.tenant);
    }
  }
  return [...tenants].map((tenant) => ({ tenant }));
}

export async function purgeExpiredScheduleReminderDeliveries(knex: Knex, discovery: TenantDb, now: Date): Promise<void> {
  const { table } = SCHEDULE_REMINDER_LEDGER;
  const cutoff = new Date(now.getTime() - RETENTION_MS);
  const expiredTenants = await discovery.unscoped<{ tenant: string }>(table, 'find tenants with expired reminder claims')
    .where('created_at', '<', cutoff)
    .distinct('tenant');

  for (const { tenant } of expiredTenants) {
    try {
      await tenantDb(knex, tenant).table(table).where('created_at', '<', cutoff).delete();
    } catch (error) {
      logger.warn('[maintenance] Schedule reminder retention failed', { jobName, tenant, error });
    }
  }
}

interface ReminderScheduleEntry extends IScheduleEntry {
  recurrence_series_id: string | null;
  recurrence_occurrence_start: Date | null;
}

interface Occurrence {
  entry: ReminderScheduleEntry;
  start: Date;
  ref: ScheduleWorkItemRef;
  due: Array<{ userId: string; leadMinutes: number }>;
}

export async function scanScheduleReminders(knex: Knex, tenant: string, now = new Date()): Promise<void> {
  const { from, through } = scanWindow(now);
  const db = tenantDb(knex, tenant);
  const rows: Array<ReminderScheduleEntry & { assignee_id: string }> = await eligibleAssignments(db, db.table('schedule_entries as e'))
    .andWhere(function () {
      this.where((query) => constrainStandaloneEntries(query, from, through))
        .orWhere((query) => constrainScheduleRecurrenceMasters(query, 'e', from, through));
    })
    .select('e.*', { assignee_id: 'a.user_id' });
  if (rows.length === 0) return;

  const entries = new Map<string, { entry: ReminderScheduleEntry; assignees: string[] }>();
  for (const row of rows) {
    const assigned = entries.get(row.entry_id);
    if (assigned) assigned.assignees.push(row.assignee_id);
    else entries.set(row.entry_id, { entry: row, assignees: [row.assignee_id] });
  }
  const [leadsByUser, holidays] = await Promise.all([
    getScheduleReminderLeadMinutesForUsers(knex, tenant, rows.map((row) => row.assignee_id)),
    rows.some((row) => row.is_recurring) ? getScheduleRecurrenceHolidays(knex, tenant, from, through) : [],
  ]);

  const nowMs = now.getTime();
  const earliestFire = nowMs - 10 * MINUTE_MS;
  const occurrences: Occurrence[] = [];
  for (const { entry, assignees } of entries.values()) {
    const starts = entry.is_recurring
      ? expandScheduleEntryOccurrences(entry, from, through, holidays)
      : [new Date(entry.scheduled_start)];
    for (const start of starts) {
      if (start < from || start > through) continue;
      const due = assignees.flatMap((userId) => (leadsByUser.get(userId) ?? []).flatMap((leadMinutes) => {
        const fireAt = start.getTime() - leadMinutes * MINUTE_MS;
        return fireAt >= earliestFire && fireAt <= nowMs ? [{ userId, leadMinutes }] : [];
      }));
      if (due.length === 0) continue;
      occurrences.push({
        entry, start, due,
        ref: {
          entry_id: entry.entry_id,
          entry_title: entry.title,
          work_item_type: entry.work_item_type,
          work_item_id: entry.work_item_id,
          occurrence: entry.is_recurring ? start : undefined,
        },
      });
    }
  }
  if (occurrences.length === 0) return;

  const descriptors = await describeScheduleWorkItems(knex, tenant, occurrences.map(({ ref }) => ref));
  const reminders = occurrences.flatMap((occurrence) => {
    const work = descriptors.get(scheduleWorkItemKey(occurrence.ref));
    return work && !work.missing && !work.done ? [{ occurrence, work }] : [];
  });
  const ticketRef = (ticketId: string) => ({ work_item_type: 'ticket', work_item_id: ticketId });
  const tickets = await describeScheduleWorkItems(knex, tenant, reminders.flatMap(({ work }) =>
    work.workItemType !== 'ticket' && work.ticketId ? [ticketRef(work.ticketId)] : [],
  ));

  const failures: unknown[] = [];
  for (const { occurrence, work } of reminders) {
    const ticket = work.ticketId ? tickets.get(scheduleWorkItemKey(ticketRef(work.ticketId))) : undefined;
    for (const { userId, leadMinutes } of occurrence.due) {
      try {
        await deliverReminder(knex, tenant, occurrence, work, userId, leadMinutes, ticket && !ticket.missing ? ticket : undefined);
      } catch (error) {
        if (error === SUPPRESSED) continue;
        logger.warn('[maintenance] Schedule reminder delivery failed', {
          jobName, tenant, entryId: occurrence.entry.entry_id, userId, leadMinutes, error,
        });
        failures.push(error);
      }
    }
  }
  if (failures.length) throw new AggregateError(failures, 'Schedule reminder deliveries failed');
}

async function deliverReminder(
  knex: Knex,
  tenant: string,
  { entry, start }: Occurrence,
  work: FoundScheduleWorkItem,
  userId: string,
  leadMinutes: number,
  linkedTicket?: FoundScheduleWorkItem,
): Promise<void> {
  const entryId = entry.entry_id;
  const occurrenceStart = start.toISOString();
  // An extracted entry shares the original slot's key until moved to another start.
  // At a different start it can coexist with another occurrence of its series.
  const originalSlot = entry.recurrence_occurrence_start;
  const deliveryEntryId = !originalSlot || new Date(originalSlot).getTime() === start.getTime()
    ? entry.recurrence_series_id ?? entryId : entryId;
  const key = scheduleReminderKey({ entryId: deliveryEntryId, occurrenceStart, userId, leadMinutes });
  await runWithTenant(tenant, () => withTransaction(knex, async (trx) => {
    if (!await claimDelivery(trx, SCHEDULE_REMINDER_LEDGER, tenant, key)) return;
    if (!await canReadReminderEntry(trx, tenant, userId, entry)) throw SUPPRESSED;
    if (!await canReadReminderWorkItem(trx, tenant, userId, work, entry.work_item_id)) throw SUPPRESSED;

    const readableTicket = work.workItemType === 'ticket' ? work
      : linkedTicket && await canReadReminderWorkItem(trx, tenant, userId, linkedTicket, linkedTicket.ticketId ?? null)
        ? linkedTicket : undefined;
    const linkedWork = work.workItemType === 'interaction' && readableTicket ? readableTicket : work;
    const link = work.workItemType === 'interaction' && work.ticketId && !readableTicket
      ? buildScheduleEntryLink(entryId, entry.is_recurring ? start : undefined)
      : work.link;
    const ticketId = readableTicket?.ticketId;

    const [locale, timeZone] = await Promise.all([
      getUserLocale(trx, tenant, userId),
      resolveEffectiveTimeZone(trx, tenant, userId),
    ]);
    const { t } = await getServerTranslation(normalizeLocale(locale) ?? 'en', 'msp/schedule');
    const label = (descriptor: FoundScheduleWorkItem) => descriptor.labelKey
      ? t(descriptor.labelKey, { defaultValue: descriptor.label })
      : descriptor.label;
    const leadLabel = new Intl.NumberFormat(locale, {
      style: 'unit',
      unit: leadMinutes === 60 ? 'hour' : 'minute',
    }).format(leadMinutes === 60 ? 1 : leadMinutes);
    const notification = await createNotificationFromTemplateInternal(trx, {
      tenant,
      user_id: userId,
      template_name: leadMinutes === 0 ? 'schedule-entry-reminder-now' : 'schedule-entry-reminder',
      category: 'schedule',
      link,
      ...(ticketId ? { ticketAudience: {
        ticketId, audience: work.workItemType === 'ticket' ? 'shared_it' : 'organization_private',
      } } : {}),
      data: {
        workLabel: label(work),
        entryTitle: entry.title,
        leadMinutes,
        leadLabel,
        startTime: new Intl.DateTimeFormat(locale, { timeZone, timeStyle: 'short' }).format(start),
        linkedRecord: `${label(linkedWork)} ${linkedWork.title || entry.title}`,
      },
      metadata: {
        entryId,
        occurrenceStart,
        leadMinutes,
        workItemType: entry.work_item_type,
        workItemId: entry.work_item_id,
        ...(ticketId ? { ticketId } : {}),
      },
    });
    // The notification helper applies tenant/user enablement and recipient
    // admission. Roll back the claim on suppression so a later scan can retry.
    if (!notification) throw SUPPRESSED;
    const finished = await finishDelivery(trx, SCHEDULE_REMINDER_LEDGER, tenant, key, 'sent', {
      notificationId: notification.internal_notification_id,
    });
    if (finished !== 1) throw new Error('Could not finish claimed schedule reminder');
  }));
}

async function canReadReminderEntry(trx: Knex.Transaction, tenant: string, userId: string, entry: IScheduleEntry): Promise<boolean> {
  const admission = await scheduleSeam.delegate(tenant, (provider) => provider.canReadScheduleReminder(trx, tenant, userId, entry));
  if (admission.handled && !admission.allowed) return false;

  const user = { tenant, user_id: userId, user_type: 'internal' as const };
  if (!await hasPermission(user, 'user_schedule', 'read', trx)) return false;
  const scope = await createScheduleEntryReadScope(trx, tenant, user);
  if ((await unreadableScheduleEntryIds(trx, scope, [entry.entry_id])).size > 0) return false;

  if (entry.calendar_id) {
    const calendar = await tenantDb(trx, tenant).table('calendars')
      .where({ calendar_id: entry.calendar_id, calendar_type: 'group', is_archived: true })
      .first('calendar_id');
    if (calendar) {
      const canUpdate = await hasPermission(user, 'user_schedule', 'update', trx);
      const access = await resolveCalendarAccess(trx, tenant, user, canUpdate);
      return !access.hiddenCalendarIds.includes(entry.calendar_id);
    }
  }
  return true;
}
