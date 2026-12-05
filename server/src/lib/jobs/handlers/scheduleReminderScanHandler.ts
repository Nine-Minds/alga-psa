import type { Knex } from 'knex';
import { hasPermission } from '@alga-psa/authorization/rbac';
import { projectReadableRecord } from '@alga-psa/authorization/recordProjection';
import { createScheduleEntryReadScope, unreadableScheduleEntryIds } from '@alga-psa/authorization/scheduleEntryReadAuthorization';
import { createTicketReadScope, narrowTicketQueryToReadable } from '@alga-psa/authorization/ticketReadAuthorization';
import logger from '@alga-psa/core/logger';
import { normalizeLocale } from '@alga-psa/core/i18n/config';
import { resolveEffectiveTimeZone, runWithTenant, tenantDb, withTransaction, type TenantDb } from '@alga-psa/db';
import { getScheduleReminderLeadMinutesForUsers } from '@alga-psa/db/models/scheduleReminderPreferences';
import User from '@alga-psa/db/models/user';
import { createNotificationFromTemplateInternal } from '@alga-psa/notifications/actions/internal-notification-actions/internalNotificationActions';
import { getUserLocale } from '@alga-psa/notifications/actions/internal-notification-actions/createNotificationCore';
import { resolveCalendarAccess } from '@alga-psa/scheduling/lib/calendarAccess';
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
import { expandScheduleEntryOccurrences, getScheduleRecurrenceHolidays } from '@alga-psa/shared/models/scheduleEntry';
import { SCHEDULE_REMINDER_SCAN_SCHEDULE, type IScheduleEntry } from '@alga-psa/types';
import { getServerTranslation } from '@alga-psa/ui/lib/i18n/serverOnly';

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

function eligibleAssignments(db: TenantDb, entries: Knex.QueryBuilder, from: Date, through: Date) {
  db.tenantJoin(entries, 'schedule_entry_assignees as a', 'e.entry_id', 'a.entry_id');
  db.tenantJoin(entries, 'users as u', 'a.user_id', 'u.user_id');
  return entries
    .where('u.user_type', 'internal')
    .where('u.is_inactive', false)
    .whereNotNull('e.scheduled_start')
    .where('e.is_all_day', false)
    .whereNull('e.original_entry_id')
    .whereNotIn('e.status', ['closed', 'completed', 'cancelled'])
    .andWhere(function () {
      this.where(function () {
        this.whereRaw('e.is_recurring IS NOT TRUE').whereBetween('e.scheduled_start', [from, through]);
      }).orWhere(function () {
        this.where('e.is_recurring', true)
          .whereNotNull('e.recurrence_pattern')
          .where('e.scheduled_start', '<=', through)
          .andWhere(function () {
            this.whereRaw("(e.recurrence_pattern->>'endDate') IS NULL")
              .orWhereRaw("LEFT(e.recurrence_pattern->>'endDate', 10) >= ?", [from.toISOString().slice(0, 10)]);
          });
      });
    });
}

export async function selectScheduleReminderTenants(db: TenantDb, now: Date): Promise<Array<{ tenant: string }>> {
  const { from, through } = scanWindow(now);
  const entries = db.unscoped('schedule_entries as e', 'reminder fan-out discovers tenants with eligible schedule entries');
  return eligibleAssignments(db, entries, from, through).distinct({ tenant: 'e.tenant' });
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

interface Occurrence {
  entry: IScheduleEntry;
  start: Date;
  ref: ScheduleWorkItemRef;
  due: Array<{ userId: string; leadMinutes: number }>;
}

export async function scanScheduleReminders(knex: Knex, tenant: string, now = new Date()): Promise<void> {
  const { from, through } = scanWindow(now);
  const db = tenantDb(knex, tenant);
  const rows: Array<IScheduleEntry & { assignee_id: string }> = await eligibleAssignments(db, db.table('schedule_entries as e'), from, through)
    .select('e.*', { assignee_id: 'a.user_id' });
  if (rows.length === 0) return;

  const entries = new Map<string, { entry: IScheduleEntry; assignees: string[] }>();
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
    work.workItemType === 'interaction' && work.ticketId ? [ticketRef(work.ticketId)] : [],
  ));

  const failures: unknown[] = [];
  for (const { occurrence, work } of reminders) {
    const ticket = work.ticketId && tickets.get(scheduleWorkItemKey(ticketRef(work.ticketId)));
    for (const { userId, leadMinutes } of occurrence.due) {
      try {
        await deliverReminder(knex, tenant, occurrence, work, userId, leadMinutes, ticket && !ticket.missing ? ticket : work);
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
  linkedWork: FoundScheduleWorkItem,
): Promise<void> {
  const entryId = entry.entry_id;
  const occurrenceStart = start.toISOString();
  const key = scheduleReminderKey({ entryId, occurrenceStart, userId, leadMinutes });
  await runWithTenant(tenant, () => withTransaction(knex, async (trx) => {
    if (!await claimDelivery(trx, SCHEDULE_REMINDER_LEDGER, tenant, key)) return;
    if (!await canReadReminderEntry(trx, tenant, userId, entry)) throw SUPPRESSED;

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
    const canReadLinkedTicket = linkedWork.ticketId && linkedWork.workItemType === 'ticket' &&
      await canReadReminderTicket(trx, tenant, userId, linkedWork.ticketId);
    const notification = await createNotificationFromTemplateInternal(trx, {
      tenant,
      user_id: userId,
      template_name: leadMinutes === 0 ? 'schedule-entry-reminder-now' : 'schedule-entry-reminder',
      category: 'schedule',
      link: work.link,
      data: {
        workLabel: label(work),
        entryTitle: entry.title,
        leadMinutes,
        leadLabel,
        startTime: new Intl.DateTimeFormat(locale, { timeZone, timeStyle: 'short' }).format(start),
        linkedRecord: `${label(linkedWork)} ${canReadLinkedTicket ? linkedWork.title : entry.title}`,
      },
      metadata: {
        entryId,
        occurrenceStart,
        leadMinutes,
        workItemType: entry.work_item_type,
        workItemId: entry.work_item_id,
        ...(work.ticketId ? { ticketId: work.ticketId } : {}),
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

async function canReadReminderTicket(trx: Knex.Transaction, tenant: string, userId: string, ticketId: string): Promise<boolean> {
  const user = await User.getUserWithRoles(trx, userId);
  if (!user || !await hasPermission(user, 'ticket', 'read', trx)) return false;
  const scope = await createTicketReadScope(trx, tenant, user);
  // The descriptor combines the title and number. Use the schedule title if
  // policy can hide either field from this recipient.
  const summaryFields = projectReadableRecord('ticket', { ticket_id: ticketId, title: true, ticket_number: true },
    scope.rules.flatMap((rule) => rule.redactedFields ?? []));
  if (!summaryFields?.title || !summaryFields.ticket_number) return false;

  const ticket = tenantDb(trx, tenant).table('tickets as t').where('t.ticket_id', ticketId);
  await narrowTicketQueryToReadable(trx, scope, ticket);
  return Boolean(await ticket.first('t.ticket_id'));
}
