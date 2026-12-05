import type { Knex } from 'knex';
import { hasPermission } from '@alga-psa/authorization/rbac';
import { createScheduleEntryReadScope, unreadableScheduleEntryIds } from '@alga-psa/authorization/scheduleEntryReadAuthorization';
import { buildScheduleEntryLink } from '@alga-psa/core';
import logger from '@alga-psa/core/logger';
import { normalizeLocale } from '@alga-psa/core/i18n/config';
import { resolveEffectiveTimeZone, runWithTenant, tenantDb, withTransaction, type TenantDb } from '@alga-psa/db';
import { getScheduleReminderLeadMinutes, getScheduleReminderLeadMinutesForUsers } from '@alga-psa/db/models/scheduleReminderPreferences';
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
  getScheduleOccurrenceDeliveryEntryId,
  getScheduleRecurrenceHolidays,
  scheduleSeriesHasRemainingOccurrence,
  type ScheduleOccurrenceIdentity,
} from '@alga-psa/shared/models/scheduleEntry';
import { resolveScheduleWeekStarts } from '@alga-psa/shared/utils/scheduleWeekStart';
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

function eligibleEntries<T extends Knex.QueryBuilder>(entries: T): T {
  entries
    .whereNull('e.original_entry_id')
    .whereNotNull('e.scheduled_start')
    .where('e.is_all_day', false)
    .whereNotIn('e.status', ['closed', 'completed', 'cancelled']);
  return entries;
}

function eligibleRecipients(users: Knex.QueryBuilder) {
  return users.where('u.user_type', 'internal').where('u.is_inactive', false);
}

function eligibleAssignments(db: TenantDb, entries: Knex.QueryBuilder) {
  db.tenantJoin(entries, 'schedule_entry_assignees as a', 'e.entry_id', 'a.entry_id');
  db.tenantJoin(entries, 'users as u', 'a.user_id', 'u.user_id');
  return eligibleRecipients(eligibleEntries(entries));
}

function constrainStandaloneEntries(query: Knex.QueryBuilder, from: Date, through: Date) {
  return query
    .whereRaw('e.is_recurring IS NOT TRUE')
    .whereBetween('e.scheduled_start', [from, through]);
}

export async function selectScheduleReminderTenants(knex: Knex, db: TenantDb, now: Date): Promise<Array<{ tenant: string }>> {
  const { from, through } = scanWindow(now);
  const entries = db.unscoped('schedule_entries as e', 'reminder fan-out discovers tenants with eligible schedule entries');
  const eligible = eligibleAssignments(db, entries);
  const [standalone, masters] = await Promise.all([
    constrainStandaloneEntries(eligible.clone(), from, through).distinct('e.tenant'),
    constrainScheduleRecurrenceMasters(eligible, 'e', from, through)
      .distinct('e.tenant', 'e.entry_id', 'e.scheduled_start', 'e.recurrence_pattern'),
  ]);
  const tenants = new Set<string>(standalone.map(({ tenant }) => tenant));
  const mastersByTenant = new Map<string, typeof masters>();
  for (const master of masters) {
    if (tenants.has(master.tenant)) continue;
    const group = mastersByTenant.get(master.tenant);
    if (group) group.push(master);
    else mastersByTenant.set(master.tenant, [master]);
  }
  for (const [tenant, group] of mastersByTenant) {
    const effective = await resolveScheduleWeekStarts(knex, tenant, group);
    if (effective.some((master) => scheduleSeriesHasRemainingOccurrence(master, from))) tenants.add(tenant);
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

type ReminderScheduleEntry = IScheduleEntry & ScheduleOccurrenceIdentity;

interface ReminderCandidate {
  source: Pick<IScheduleEntry, 'entry_id' | 'work_item_type' | 'work_item_id' | 'recurrence_pattern'>;
  start: Date;
  userId: string;
  leadMinutes: number;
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
  const [leadsByUser, holidays, effectiveEntries] = await Promise.all([
    getScheduleReminderLeadMinutesForUsers(knex, tenant, rows.map((row) => row.assignee_id)),
    rows.some((row) => row.is_recurring) ? getScheduleRecurrenceHolidays(knex, tenant, from, through) : [],
    resolveScheduleWeekStarts(knex, tenant, [...entries.values()].map(({ entry }) => entry)),
  ]);

  const nowMs = now.getTime();
  const earliestFire = nowMs - 10 * MINUTE_MS;
  const candidates: ReminderCandidate[] = [];
  for (const entry of effectiveEntries) {
    const { assignees } = entries.get(entry.entry_id)!;
    const starts = entry.is_recurring
      ? expandScheduleEntryOccurrences(entry, from, through, holidays)
      : [new Date(entry.scheduled_start)];
    for (const start of starts) {
      if (start < from || start > through) continue;
      for (const userId of assignees) {
        for (const leadMinutes of leadsByUser.get(userId) ?? []) {
          const fireAt = start.getTime() - leadMinutes * MINUTE_MS;
          if (fireAt >= earliestFire && fireAt <= nowMs) {
            candidates.push({ source: entry, start, userId, leadMinutes });
          }
        }
      }
    }
  }

  const failures: unknown[] = [];
  for (const candidate of candidates) {
    try {
      await deliverReminder(knex, tenant, candidate);
    } catch (error) {
      if (error === SUPPRESSED) continue;
      const { source, userId, leadMinutes } = candidate;
      logger.warn('[maintenance] Schedule reminder delivery failed', {
        jobName, tenant, entryId: source.entry_id, userId, leadMinutes, error,
      });
      failures.push(error);
    }
  }
  if (failures.length) throw new AggregateError(failures, 'Schedule reminder deliveries failed');
}

async function lockCurrentReminderEntry(trx: Knex.Transaction, tenant: string, candidate: ReminderCandidate) {
  const { source, start, userId, leadMinutes } = candidate;
  const entryId = source.entry_id;
  const db = tenantDb(trx, tenant);
  // Share locks keep this tenant's entry and assignment valid through commit.
  const entry = await eligibleEntries(db.table<ReminderScheduleEntry>('schedule_entries as e'))
    .where('e.entry_id', entryId).forShare().first('e.*');
  if (!entry || entry.work_item_type !== source.work_item_type || entry.work_item_id !== source.work_item_id) return;

  // Deletion paths can lock assignments before the entry. Defer to the next
  // scan if a writer already holds the assignment, avoiding a lock cycle.
  const assignment = await db.table('schedule_entry_assignees')
    .where({ entry_id: entryId, user_id: userId }).forShare().skipLocked().first('user_id');
  if (!assignment) return;
  const recipient = await eligibleRecipients(db.table('users as u'))
    .where('u.user_id', userId).first('u.user_id');
  if (!recipient || !(await getScheduleReminderLeadMinutes(trx, tenant, userId)).includes(leadMinutes)) return;

  if (!entry.is_recurring) {
    return new Date(entry.scheduled_start).getTime() === start.getTime() ? entry : undefined;
  }
  // A concurrent write can replace a recovered rule with a legacy one. Leave
  // recovery to the next scan so this transaction only uses the locked row.
  if (entry.recurrence_pattern?.frequency === 'weekly' && entry.recurrence_pattern.weekStartsOn == null &&
      source.recurrence_pattern?.weekStartsOn != null) return;
  const holidays = await getScheduleRecurrenceHolidays(trx, tenant, start, start);
  if (expandScheduleEntryOccurrences(entry, start, start, holidays)
    .some((occurrence) => occurrence.getTime() === start.getTime())) return entry;
}

async function describeReminderWorkItem(trx: Knex.Transaction, tenant: string, ref: ScheduleWorkItemRef) {
  const descriptors = await describeScheduleWorkItems(trx, tenant, [ref]);
  const work = descriptors.get(scheduleWorkItemKey(ref));
  return work && !work.missing ? work : undefined;
}

async function deliverReminder(
  knex: Knex,
  tenant: string,
  candidate: ReminderCandidate,
): Promise<void> {
  const { source, start, userId, leadMinutes } = candidate;
  const entryId = source.entry_id;
  const occurrenceStart = start.toISOString();
  await runWithTenant(tenant, () => withTransaction(knex, async (trx) => {
    // Co-managed writers lock the work item before the schedule row. Pass the
    // scan's source hint to that policy before acquiring any schedule locks.
    const admission = await scheduleSeam.delegate(tenant, (provider) =>
      provider.canReadScheduleReminder(trx, tenant, userId, source));
    if (admission.handled && !admission.allowed) return;
    const entry = await lockCurrentReminderEntry(trx, tenant, candidate);
    if (!entry) return;
    const key = scheduleReminderKey({
      entryId: getScheduleOccurrenceDeliveryEntryId(entry, start), occurrenceStart, userId, leadMinutes,
    });
    if (!await claimDelivery(trx, SCHEDULE_REMINDER_LEDGER, tenant, key)) return;
    if (!await canReadReminderEntry(trx, tenant, userId, entry)) throw SUPPRESSED;
    const work = await describeReminderWorkItem(trx, tenant, {
      entry_id: entryId,
      entry_title: entry.title,
      work_item_type: entry.work_item_type,
      work_item_id: entry.work_item_id,
      occurrence: entry.is_recurring ? start : undefined,
    });
    if (!work || work.done) throw SUPPRESSED;
    if (!await canReadReminderWorkItem(trx, tenant, userId, work, entry.work_item_id)) throw SUPPRESSED;

    const linkedTicket = work.workItemType !== 'ticket' && work.ticketId
      ? await describeReminderWorkItem(trx, tenant, { work_item_type: 'ticket', work_item_id: work.ticketId })
      : undefined;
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
