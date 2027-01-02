import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import type { Knex } from 'knex';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildAppointmentRequestReviewPath, buildScheduleEntryLink } from '@alga-psa/core';
import { registerCapabilityParticipation } from '@alga-psa/core/capability';
import { retainBuiltinResolverSubject } from '@alga-psa/authorization/subject';
import { CO_MANAGED_SEAT_RESOLVER_ID } from '@alga-psa/co-managed/seatAuthority';
import { tenantDb } from '@alga-psa/db';
import { setScheduleReminderLeadMinutes } from '@alga-psa/db/models/scheduleReminderPreferences';
import * as deliveryLedger from '@alga-psa/shared/lib/deliveryLedger';
import ScheduleEntry, { constrainScheduleRecurrenceMasters, expandScheduleEntryOccurrences } from '@alga-psa/shared/models/scheduleEntry';
import { deleteInteractionScheduleEntries, syncInteractionScheduleEntries } from '@alga-psa/clients/actions/interactionCreateHelper';
import { IEditScope, recordPath, type IInteraction, type IRecurrencePattern } from '@alga-psa/types';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';
import { createClient, createTenant, createUser } from '../../../test-utils/testDataFactory';
import {
  scanScheduleReminders,
  selectScheduleReminderTenants,
} from '../../lib/jobs/handlers/scheduleReminderScanHandler';

const { broadcast, publishWorkflow, subscribe } = vi.hoisted(() => ({
  broadcast: vi.fn(async (_notification: { internal_notification_id: string }) => undefined),
  publishWorkflow: vi.fn(async () => undefined),
  subscribe: vi.fn(async (_type: string, _handler: (event: unknown) => Promise<void>) => undefined),
}));

vi.mock('@alga-psa/notifications/realtime/internalNotificationBroadcaster', () => ({
  broadcastNotification: broadcast,
  broadcastNotificationRead: vi.fn(),
  broadcastAllNotificationsRead: vi.fn(),
  broadcastUnreadCount: vi.fn(),
}));
vi.mock('@alga-psa/event-bus/publishers', async (importOriginal) => ({
  ...await importOriginal<typeof import('@alga-psa/event-bus/publishers')>(),
  publishWorkflowEvent: publishWorkflow,
  publishEvent: async (event: object) => {
    const [type, handler] = subscribe.mock.calls[0];
    expect(event).toMatchObject({ eventType: type });
    await handler({ id: randomUUID(), timestamp: new Date().toISOString(), ...event });
  },
}));
vi.mock('../../lib/eventBus/index', () => ({
  getEventBus: () => ({ subscribe, unsubscribe: vi.fn() }),
}));
vi.mock('../../lib/eventBus/subscribers/maintenanceJobLock', () => ({
  acquireMaintenanceJobLock: async () => ({ release: async () => undefined }),
}));
vi.mock('@alga-psa/shared/lib/deliveryLedger', async (importOriginal) => {
  const real = await importOriginal<typeof deliveryLedger>();
  return { ...real, finishDelivery: vi.fn(real.finishDelivery) };
});

const START = new Date('2027-01-04T15:00:00.000Z');
const shift = (date: Date, minutes: number) => new Date(date.getTime() + minutes * 60_000);
const leadTime = shift(START, -15);
const ledgerTable = 'schedule_entry_reminder_deliveries';

async function importNewYorkRecurrence(rule: string | string[], start: Date): Promise<IRecurrencePattern> {
  // Keep the CE build free of a project dependency on the EE calendar importer.
  const { convertRecurrenceLinesToPattern } = await import(fileURLToPath(new URL(
    '../../../../ee/packages/calendar/src/lib/utils/calendar/recurrenceConverter.ts', import.meta.url
  )));
  const imported = convertRecurrenceLinesToPattern(rule, start, 'America/New_York');
  if (!imported || !('pattern' in imported)) throw new Error('Expected an imported recurrence pattern');
  return imported.pattern;
}

/**
 * The server subscriber and the worker activity that publishes to it. The
 * subscriber and the registry it prepares on registration import the job
 * handlers. That takes longer than one test's timeout when no earlier file has
 * compiled them, so both are loaded in setup.
 */
async function loadMaintenanceDispatch() {
  const subscriber = await import('../../lib/eventBus/subscribers/maintenanceJobSubscriber');
  const { prepareMaintenanceRegistry } = await import('../../lib/jobs/runMaintenanceJobExclusive');
  await prepareMaintenanceRegistry();
  // Load the independently deployed worker as a test fixture. The CE build
  // must have no project dependency on the EE worker.
  const activityPath = fileURLToPath(new URL(
    '../../../../ee/temporal-workflows/src/activities/maintenance-fanout-activities.ts',
    import.meta.url,
  ));
  const { runMaintenanceJobActivity } = await import(activityPath);
  return { ...subscriber, runMaintenanceJobActivity };
}

describe('schedule entry reminder scan', () => {
  let db: Knex;
  let maintenance: Awaited<ReturnType<typeof loadMaintenanceDispatch>>;
  let tenant: string;
  let user: string;
  let scheduleRole: string;
  let tenants: string[];

  const table = (name: string, owner = tenant) => tenantDb(db, owner).table(name);
  const notifications = () => table('internal_notifications').where('category', 'schedule').select('*');
  const ledgers = (owner = tenant) => table(ledgerTable, owner).select('*').orderBy('occurrence_start');
  const selector = (now = leadTime) => selectScheduleReminderTenants(tenantDb(db, 'reminder-test-discovery'), now);
  const scan = (now = leadTime) => scanScheduleReminders(db, tenant, now);

  async function tenantFixture() {
    const id = await createTenant(db, 'Schedule reminder integration');
    tenants.push(id);
    return id;
  }

  async function grantRead(resource: string, roleId = scheduleRole) {
    const permissionId = randomUUID();
    await table('permissions').insert({ tenant, permission_id: permissionId, resource, action: 'read', msp: true, client: false });
    await table('role_permissions').insert({ tenant, role_id: roleId, permission_id: permissionId });
  }

  async function recipient() {
    const userId = await createUser(db, tenant);
    await table('user_roles').insert({ tenant, user_id: userId, role_id: scheduleRole });
    return userId;
  }

  beforeAll(async () => {
    wireLocalTestDbEnv();
    db = await createTestDbConnection({ recreate: false });
    maintenance = await loadMaintenanceDispatch();
  }, 900_000);
  beforeEach(async () => {
    tenants = [];
    tenant = await tenantFixture();
    scheduleRole = randomUUID();
    await table('roles').insert({ tenant, role_id: scheduleRole, role_name: 'Schedule technician', msp: true, client: false });
    await grantRead('user_schedule');
    user = await recipient();
    await table('users').where({ user_id: user }).update({ timezone: 'America/New_York' });
    broadcast.mockClear();
    publishWorkflow.mockClear();
  });
  afterEach(async () => {
    vi.useRealTimers();
    for (const owner of tenants) {
      for (const name of [
        ledgerTable, 'internal_notifications', 'user_internal_notification_preferences', 'user_preferences',
        'tenant_internal_notification_category_settings', 'tenant_internal_notification_subtype_settings',
        'schedule_entry_assignees', 'schedule_entries', 'calendar_shares', 'calendars', 'holidays',
        'interactions', 'appointment_requests', 'service_catalog', 'service_types', 'tickets',
        'project_tasks', 'project_phases', 'project_status_mappings', 'projects',
        'co_managed_seat_board_scopes', 'co_managed_seat_assignments', 'co_managed_seat_arrangements',
        'authorization_resolver_subjects', 'statuses', 'boards', 'user_roles', 'role_permissions', 'roles', 'permissions',
        'tenant_settings', 'clients', 'api_keys', 'users', 'tenants',
      ]) {
        await table(name, owner).delete();
      }
    }
  });
  afterAll(async () => {
    await db?.destroy();
  });

  async function entry(options: {
    owner?: string;
    start?: Date | null;
    users?: string[];
    status?: string;
    allDay?: boolean;
    calendarId?: string;
    workType?: string;
    workId?: string;
    pattern?: IRecurrencePattern;
    title?: string;
  } = {}) {
    const owner = options.owner ?? tenant;
    const start = options.start === undefined ? START : options.start;
    const entryId = randomUUID();
    await table('schedule_entries', owner).insert({
      tenant: owner,
      entry_id: entryId,
      title: options.title ?? 'Confirm VPN access',
      scheduled_start: start,
      scheduled_end: start && shift(start, options.allDay ? 1440 : 60),
      status: options.status ?? 'scheduled',
      is_all_day: options.allDay ?? false,
      is_private: true,
      calendar_id: options.calendarId ?? null,
      is_recurring: Boolean(options.pattern),
      recurrence_pattern: options.pattern ? JSON.stringify(options.pattern) : null,
      work_item_type: options.workType ?? 'ad_hoc',
      work_item_id: options.workId ?? null,
    });
    const users = options.users ?? [user];
    if (users.length) {
      await table('schedule_entry_assignees', owner).insert(users.map((user_id) => ({ tenant: owner, entry_id: entryId, user_id })));
    }
    return entryId;
  }

  async function interactionFixture(users = [user], ticketNumber = `TK-${randomUUID().slice(0, 8)}`) {
    const ticketId = randomUUID();
    const interactionId = randomUUID();
    const clientId = await createClient(db, tenant, `Client ${ticketId}`);
    await table('tickets').insert({ tenant, ticket_id: ticketId, client_id: clientId, ticket_number: ticketNumber, title: 'Reset VPN access' });
    const { type_id: typeId } = await db('system_interaction_types').where({ type_name: 'Call' }).first('type_id');
    const interaction = {
      tenant, interaction_id: interactionId, ticket_id: ticketId, client_id: clientId, user_id: user, type_id: typeId,
      title: 'Confirm VPN access', interaction_date: START.toISOString(), start_time: START.toISOString(),
      end_time: shift(START, 60).toISOString(),
    };
    await table('interactions').insert(interaction);
    const entryId = await entry({ workType: 'interaction', workId: interactionId, users });
    return { entryId, interactionId, ticketId, interaction: interaction as IInteraction };
  }

  it('T002 persists both bell items per assignee with ticket routing, metadata and localized messages', async () => {
    const french = await recipient();
    await grantRead('ticket');
    await grantRead('interaction');
    await table('tenant_settings').insert({ tenant, settings: { timezone: 'Europe/Paris' } });
    await table('user_preferences').insert({ tenant, user_id: french, setting_name: 'locale', setting_value: JSON.stringify('fr') });
    await setScheduleReminderLeadMinutes(db, tenant, user, [15, 0]);
    await setScheduleReminderLeadMinutes(db, tenant, french, [15, 0]);
    const { entryId, interactionId, ticketId } = await interactionFixture([user, french], 'TK-1042');
    const committed = new Map<string, Promise<unknown>>();
    broadcast.mockImplementation(async (item) => {
      committed.set(item.internal_notification_id, table(ledgerTable).where({ notification_id: item.internal_notification_id }).first().then((row) => row));
    });

    await scan();
    expect((await notifications()).map((row) => row.template_name)).toEqual(Array(2).fill('schedule-entry-reminder'));
    await scan(START);

    const rows = await notifications();
    expect(rows).toHaveLength(4);
    for (const [userId, locale, time, titles] of [
      [user, 'en', 'Starts at 10:00 AM', ['Call in 15 min: Confirm VPN access', 'Call starting now: Confirm VPN access']],
      [french, 'fr', 'Début à 16:00', ['Call dans 15\u00a0min : Confirm VPN access', 'Call commence maintenant : Confirm VPN access']],
    ] as const) {
      for (const [index, leadMinutes] of [15, 0].entries()) {
        const row = rows.find((item) => item.user_id === userId && item.metadata.leadMinutes === leadMinutes);
        expect(row).toMatchObject({ language_code: locale, link: recordPath('ticket', ticketId), title: titles[index] });
        expect(row.message).toBe(`${time}. Ticket TK-1042 – Reset VPN access`);
        expect(row.metadata).toEqual({
          entryId, occurrenceStart: START.toISOString(), leadMinutes, workItemType: 'interaction', workItemId: interactionId, ticketId,
        });
        await expect(committed.get(row.internal_notification_id)).resolves.toMatchObject({ state: 'sent', user_id: userId, lead_minutes: leadMinutes });
      }
    }
    expect(broadcast).toHaveBeenCalledTimes(4);
    expect(publishWorkflow).toHaveBeenCalledTimes(4);
    broadcast.mockReset().mockResolvedValue(undefined);
  });

  it('T003 commits exactly one notification and one sent claim across concurrent scans and retries', async () => {
    const entryId = await entry();
    await Promise.all([scan(), scan()]);
    await scan();
    const [notification] = await notifications();
    expect(await notifications()).toHaveLength(1);
    expect(await ledgers()).toMatchObject([{
      entry_id: entryId, user_id: user, occurrence_start: START, lead_minutes: 15, state: 'sent',
      attempts: 1, notification_id: notification.internal_notification_id,
    }]);
    expect(broadcast).toHaveBeenCalledOnce();
  });

  it('T003 rolls back the inserted notification and claim when finishing fails, then delivers on retry', async () => {
    await entry();
    const finish = vi.mocked(deliveryLedger.finishDelivery);
    finish.mockImplementationOnce(async (trx, _ledger, _tenant, _key, _state, outcome) => {
      const inserted = await tenantDb(trx, tenant).table('internal_notifications')
        .where({ internal_notification_id: outcome?.notificationId }).first();
      expect(inserted).toBeDefined();
      throw new Error('Injected ledger finish failure');
    });
    await expect(scan()).rejects.toMatchObject({ errors: [new Error('Injected ledger finish failure')] });
    expect(await notifications()).toEqual([]);
    expect(await ledgers()).toEqual([]);
    expect(broadcast).not.toHaveBeenCalled();
    await scan();
    expect(await notifications()).toHaveLength(1);
    expect(await ledgers()).toHaveLength(1);
    expect(broadcast).toHaveBeenCalledOnce();
  });

  it('holds the entry and recipient assignment through delivery commit', async () => {
    const entryId = await entry();
    const finish = vi.mocked(deliveryLedger.finishDelivery);
    const originalFinish = finish.getMockImplementation()!;
    finish.mockImplementationOnce(async (...args) => {
      for (const name of ['schedule_entries', 'schedule_entry_assignees']) {
        await expect(db.transaction((writer) => tenantDb(writer, tenant).table(name)
          .where('entry_id', entryId).forUpdate().noWait().first('entry_id')))
          .rejects.toMatchObject({ code: '55P03' });
      }
      expect(broadcast).not.toHaveBeenCalled();
      return originalFinish(...args);
    });
    await scan();
    const [notification] = await notifications();
    expect(await ledgers()).toMatchObject([{ state: 'sent', notification_id: notification.internal_notification_id }]);
    expect(broadcast).toHaveBeenCalledOnce();
  });

  it('defers delivery while a writer holds the assignment before changing the entry', async () => {
    const entryId = await entry();
    await db.transaction(async (writer) => {
      await tenantDb(writer, tenant).table('schedule_entry_assignees')
        .where({ entry_id: entryId, user_id: user }).forUpdate().first('entry_id');
      await scan();
      await ScheduleEntry.update(writer, tenant, entryId, { title: 'Updated during scan' });
    });
    expect(await notifications()).toEqual([]);
    expect(await ledgers()).toEqual([]);
    expect(broadcast).not.toHaveBeenCalled();
    await scan();
    await scan();
    const rows = await notifications();
    expect(rows).toMatchObject([{ title: expect.stringContaining('Updated during scan') }]);
    expect(await ledgers()).toMatchObject([{ state: 'sent', notification_id: rows[0].internal_notification_id }]);
    expect(broadcast).toHaveBeenCalledOnce();
  });

  it('T004 reads the interaction edit, reassignment, closure, deletion and missing work without events', async () => {
    await grantRead('interaction');
    const moved = await interactionFixture();
    const otherUser = await recipient();
    const newStart = shift(START, 180);
    await db.transaction(async (trx) => {
      await syncInteractionScheduleEntries(trx, tenant, {
        ...moved.interaction, interaction_date: newStart.toISOString(), start_time: newStart.toISOString(),
        end_time: shift(newStart, 60).toISOString(),
      });
      await ScheduleEntry.updateAssignees(trx, tenant, moved.entryId, [otherUser]);
    });
    const closed = await interactionFixture();
    const closedStatus = randomUUID();
    await table('statuses').insert({
      tenant, status_id: closedStatus, name: 'Done', status_type: 'interaction', is_closed: true, order_number: 10,
    });
    await table('interactions').where({ interaction_id: closed.interactionId }).update({ status_id: closedStatus });
    const deleted = await interactionFixture();
    await db.transaction((trx) => deleteInteractionScheduleEntries(trx, tenant, deleted.interactionId));
    await entry({ workType: 'interaction', workId: randomUUID() });

    await scan();
    expect(await notifications()).toEqual([]);
    expect(publishWorkflow).not.toHaveBeenCalled();
    await scan(shift(newStart, -15));
    expect(await notifications()).toMatchObject([{ user_id: otherUser, metadata: { entryId: moved.entryId, occurrenceStart: newStart.toISOString() } }]);
  });

  it.each(['delete occurrence', 'reschedule', 'reassign', 'change the work item'] as const)(
    'discards a candidate when a concurrent writer commits %s before delivery',
    async (edit) => {
      const masterStart = shift(START, -1440);
      const entryId = edit === 'change the work item'
        ? (await appointmentFixture({ preferredUserId: user })).appointmentEntryId
        : await entry(edit === 'delete occurrence' ? {
          start: masterStart,
          pattern: { startDate: masterStart, frequency: 'daily', interval: 1, timeZone: 'UTC' },
        } : {});
      const replacementUser = edit === 'reassign' ? await recipient() : user;
      const replacementStart = edit === 'reschedule' ? shift(START, 3) : START;
      // Both assignees have schedule-read permission and the entry is public.
      await table('schedule_entries').where({ entry_id: entryId }).update({ is_private: false });

      const transaction = db.transaction.bind(db);
      const selected = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      const pause = vi.spyOn(db, 'transaction').mockImplementationOnce(async (callback, config) => {
        selected.resolve();
        await resume.promise;
        return transaction(callback, config);
      });
      const scanning = scan();
      try {
        await Promise.race([
          selected.promise,
          scanning.then(() => { throw new Error('Scan completed before selecting a candidate'); }),
        ]);
        await db.transaction(async (trx) => {
          if (edit === 'delete occurrence') {
            expect(await ScheduleEntry.delete(trx, tenant, `${entryId}_${START.getTime()}`, IEditScope.SINGLE)).toBe(true);
          } else if (edit === 'reschedule') {
            await ScheduleEntry.update(trx, tenant, entryId, {
              scheduled_start: replacementStart, scheduled_end: shift(replacementStart, 60),
            });
          } else if (edit === 'reassign') {
            await ScheduleEntry.updateAssignees(trx, tenant, entryId, [replacementUser]);
          } else {
            await ScheduleEntry.update(trx, tenant, entryId, { work_item_type: 'ad_hoc', work_item_id: null });
          }
        });
      } finally {
        resume.resolve();
        await scanning.finally(() => pause.mockRestore());
      }

      expect(await notifications()).toEqual([]);
      expect(await ledgers()).toEqual([]);
      expect(broadcast).not.toHaveBeenCalled();
      const replacementDue = shift(replacementStart, -15);
      await scan(replacementDue);
      await scan(shift(replacementDue, 1));
      const rows = await notifications();
      if (edit === 'delete occurrence') {
        expect(rows).toEqual([]);
        expect(await ledgers()).toEqual([]);
        expect(broadcast).not.toHaveBeenCalled();
      } else {
        expect(rows).toMatchObject([{
          user_id: replacementUser, metadata: { entryId, occurrenceStart: replacementStart.toISOString(), leadMinutes: 15 },
        }]);
        expect(await ledgers()).toMatchObject([{
          entry_id: entryId, occurrence_start: replacementStart, user_id: replacementUser, lead_minutes: 15,
          state: 'sent', notification_id: rows[0].internal_notification_id,
        }]);
        expect(broadcast).toHaveBeenCalledOnce();
      }
    },
  );

  it('T005 delivers after rescheduling an already-reminded entry using the new occurrence key', async () => {
    const entryId = await entry();
    await scan();
    const newStart = shift(START, 30);
    await table('schedule_entries').where({ entry_id: entryId }).update({
      scheduled_start: newStart, scheduled_end: shift(newStart, 60),
    });
    await scan();
    await scan(START);
    expect(await notifications()).toHaveLength(1);
    await scan(shift(newStart, -15));
    expect((await ledgers()).map((row) => row.occurrence_start)).toEqual([START, newStart]);
    expect(await notifications()).toHaveLength(2);
  });

  it('keeps the sent claim when Edit All moves a series away and back within the catch-up window', async () => {
    const moved = shift(START, 3);
    const master = await entry({ pattern: {
      startDate: START, frequency: 'daily', interval: 1, timeZone: 'America/New_York',
    } });

    await scan();
    const [originalClaim] = await ledgers();
    await ScheduleEntry.update(db, tenant, `${master}_${START.getTime()}`, {
      scheduled_start: moved, scheduled_end: shift(moved, 60),
    }, IEditScope.ALL);
    await scan(shift(leadTime, 3));

    await ScheduleEntry.update(db, tenant, `${master}_${moved.getTime()}`, {
      scheduled_start: START, scheduled_end: shift(START, 60),
    }, IEditScope.ALL);
    for (const offset of [4, 5, 6]) await scan(shift(leadTime, offset));

    const claims = await ledgers();
    const rows = await notifications();
    expect(rows).toHaveLength(2);
    expect(claims.map(({ occurrence_start }) => occurrence_start)).toEqual([START, moved]);
    expect(claims[0]).toEqual(originalClaim);
    for (const claim of claims) {
      expect(claim).toMatchObject({ user_id: user, lead_minutes: 15, state: 'sent' });
      expect(rows.find((row) => row.internal_notification_id === claim.notification_id)).toMatchObject({
        user_id: user, link: buildScheduleEntryLink(master, claim.occurrence_start),
        metadata: { entryId: master, occurrenceStart: claim.occurrence_start.toISOString(), leadMinutes: 15 },
      });
    }
  });

  it.each([false, true])('keeps the delivered key when extracting an occurrence with explicit times %s', async (withTimes) => {
    const start = shift(START, 1440);
    const master = await entry({ pattern: { startDate: START, frequency: 'daily', interval: 1, timeZone: 'UTC' } });
    await scan(shift(start, -15));

    const extracted = await ScheduleEntry.update(db, tenant, `${master}_${start.getTime()}`, {
      title: 'Renamed', ...(withTimes ? { scheduled_start: start, scheduled_end: shift(start, 60) } : {}),
    }, IEditScope.SINGLE);
    expect(extracted?.scheduled_start).toEqual(start);
    await scan(shift(start, -14));
    expect(await notifications()).toMatchObject([{ metadata: { entryId: master, occurrenceStart: start.toISOString() } }]);

    const added = await recipient();
    await ScheduleEntry.update(db, tenant, extracted!.entry_id, { assigned_user_ids: [user, added] });
    await scan(shift(start, -13));
    expect(await notifications()).toHaveLength(2);
    expect(await notifications()).toContainEqual(expect.objectContaining({
      user_id: added, metadata: expect.objectContaining({ entryId: extracted!.entry_id, occurrenceStart: start.toISOString() }),
    }));

    const moved = shift(start, 30);
    await ScheduleEntry.update(db, tenant, extracted!.entry_id, { scheduled_start: moved, scheduled_end: shift(moved, 60) });
    await scan(shift(moved, -15));
    expect(await notifications()).toHaveLength(4);
    expect((await ledgers()).filter((row) => row.occurrence_start.getTime() === moved.getTime()).map((row) => row.user_id).sort())
      .toEqual([user, added].sort());
  });

  it.each(['Edit Future', 'delete by master ID'])('keeps converted recurring reminders independent after %s', async (replacement) => {
    const extractedStart = shift(START, 1440);
    const nextStart = shift(extractedStart, 1440);
    const pattern: IRecurrencePattern = { startDate: START, frequency: 'daily', interval: 1, timeZone: 'UTC', count: 4 };
    const master = await entry({ pattern });
    await scan(shift(extractedStart, -15));
    const [originalClaim] = await ledgers();

    const extracted = await ScheduleEntry.update(db, tenant, `${master}_${extractedStart.getTime()}`,
      { title: 'Extracted appointment' }, IEditScope.SINGLE);
    const extractedId = extracted!.entry_id;
    await ScheduleEntry.update(db, tenant, extractedId, {
      recurrence_pattern: { ...pattern, startDate: extractedStart },
    });
    await scan(shift(extractedStart, -14));
    expect(await ledgers()).toEqual([originalClaim]);

    if (replacement === 'Edit Future') {
      await ScheduleEntry.update(db, tenant, `${extractedId}_${extractedStart.getTime()}`,
        { title: 'Future appointment' }, IEditScope.FUTURE);
    } else {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(extractedStart);
      await expect(ScheduleEntry.delete(db, tenant, extractedId, IEditScope.SINGLE)).resolves.toBe(true);
      vi.useRealTimers();
    }
    await scan(shift(extractedStart, -13));
    expect(await ledgers()).toEqual([originalClaim]);

    const calendar = await ScheduleEntry.getAll(db, tenant, nextStart, nextStart);
    expect(calendar).toHaveLength(2);
    const replacementId = calendar.find((row) => row.original_entry_id !== master)?.original_entry_id;
    expect(replacementId).toBeTruthy();
    expect(replacementId).not.toBe(extractedId);

    const due = shift(nextStart, -15);
    for (const delay of [0, 1, 2]) await scan(shift(due, delay));
    const rows = await notifications();
    expect(rows).toHaveLength(3);
    const claims = await ledgers();
    expect(claims).toHaveLength(3);
    expect(claims).toContainEqual(originalClaim);
    for (const [entryId, deliveryId] of [[master, master], [replacementId!, extractedId]]) {
      const notification = rows.find((row) => row.metadata.entryId === entryId && row.metadata.occurrenceStart === nextStart.toISOString());
      expect(notification).toMatchObject({ user_id: user, link: buildScheduleEntryLink(entryId, nextStart) });
      expect(claims.find((claim) => claim.notification_id === notification!.internal_notification_id)).toMatchObject({
        entry_id: deliveryId, occurrence_start: nextStart, user_id: user, lead_minutes: 15, state: 'sent',
      });
    }
  });

  it.each([4, 3])('keeps sent keys and applies a Future split with requested COUNT %i', async (requestedCount) => {
    const day = (offset: number) => shift(START, offset * 1440);
    const pattern: IRecurrencePattern = { startDate: START, frequency: 'daily', interval: 1, timeZone: 'UTC', count: 4, exceptions: [day(1)] };
    const master = await entry({ pattern });
    const added = await recipient();
    await scan(shift(day(2), -15));

    const future = await ScheduleEntry.update(db, tenant, `${master}_${day(2).getTime()}`, {
      title: 'Renamed future', recurrence_pattern: { ...pattern, count: requestedCount }, assigned_user_ids: [user, added],
    }, IEditScope.FUTURE);
    await scan(shift(day(2), -14));
    await scan(shift(day(3), -15));
    await scan(shift(day(4), -15));
    await scan(shift(day(5), -15));

    const rows = await notifications();
    const expectedStarts = requestedCount === pattern.count
      ? [day(2), day(2), day(3), day(3)] : [day(2), day(2), day(3), day(3), day(4), day(4)];
    expect(rows).toHaveLength(expectedStarts.length);
    expect(rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ user_id: user, metadata: expect.objectContaining({ entryId: master, occurrenceStart: day(2).toISOString() }) }),
      expect.objectContaining({ user_id: added, metadata: expect.objectContaining({ entryId: future!.entry_id, occurrenceStart: day(2).toISOString() }) }),
    ]));
    expect((await ledgers()).map(({ occurrence_start }) => occurrence_start)).toEqual(expectedStarts);
  });

  it.each([
    { edit: 'Future', earlierDelivery: false },
    { edit: 'Future', earlierDelivery: true },
    { edit: 'Edit All after Future', earlierDelivery: false },
    { edit: 'Edit All after Future', earlierDelivery: true },
  ])('reminds for both overlapping segments after $edit (earlier delivery: $earlierDelivery)', async ({ edit, earlierDelivery }) => {
    const second = shift(START, 1440);
    const third = shift(second, 1440);
    const due = shift(second, -15);
    const master = await entry({ pattern: { startDate: START, frequency: 'daily', interval: 1, timeZone: 'UTC' } });
    if (earlierDelivery) await scan(due);

    const move = { scheduled_start: second, scheduled_end: shift(second, 60) };
    const future = await ScheduleEntry.update(db, tenant, `${master}_${third.getTime()}`,
      edit === 'Future' ? move : { title: 'Future segment' }, IEditScope.FUTURE);
    if (edit !== 'Future') {
      expect(future?.scheduled_start).toEqual(third);
      await ScheduleEntry.update(db, tenant, `${future!.entry_id}_${third.getTime()}`, move, IEditScope.ALL);
    }
    const segmentIds = [master, future!.entry_id];
    const overlapping = await ScheduleEntry.getAll(db, tenant, second, second);
    expect(overlapping.map(({ original_entry_id }) => original_entry_id).sort()).toEqual([...segmentIds].sort());

    await scan(due);
    await scan(shift(due, 1));
    const rows = await notifications();
    expect(rows).toHaveLength(2);
    const claims = await ledgers();
    expect(claims).toHaveLength(2);
    for (const entryId of segmentIds) {
      const notification = rows.find((row) => row.metadata.entryId === entryId);
      expect(notification).toMatchObject({
        user_id: user, link: buildScheduleEntryLink(entryId, second),
        metadata: { occurrenceStart: second.toISOString(), leadMinutes: 15 },
      });
      expect(claims.find((row) => row.notification_id === notification!.internal_notification_id)).toMatchObject({
        occurrence_start: second, user_id: user, lead_minutes: 15, state: 'sent',
      });
    }
    expect(new Set(claims.map((row) => row.entry_id)).size).toBe(2);

    await ScheduleEntry.update(db, tenant, `${future!.entry_id}_${second.getTime()}`, {
      ...move, title: 'Edited without moving',
    }, IEditScope.ALL);
    await scan(shift(due, 2));
    expect(await notifications()).toHaveLength(2);

    await ScheduleEntry.update(db, tenant, `${future!.entry_id}_${second.getTime()}`, {
      title: 'Renamed future segment',
    }, IEditScope.FUTURE);
    await scan(shift(due, 3));
    expect(await notifications()).toHaveLength(2);
    expect(await ledgers()).toHaveLength(2);
  });

  it.each([false, true])('delivers both overlapping occurrences after extending a split segment (prior delivery: %s)', async (priorDelivery) => {
    const second = shift(START, 1440);
    const third = shift(second, 1440);
    const pattern: IRecurrencePattern = { startDate: START, frequency: 'daily', interval: 1, timeZone: 'UTC' };
    const master = await entry({ pattern });
    const future = await ScheduleEntry.update(db, tenant, `${master}_${third.getTime()}`,
      { title: 'Future segment' }, IEditScope.FUTURE);
    const due = shift(third, -15);
    await scan(shift(second, -15));
    if (priorDelivery) await scan(due);
    const previousClaims = await ledgers();
    expect(previousClaims).toHaveLength(priorDelivery ? 2 : 1);

    const extended = await ScheduleEntry.update(db, tenant, `${master}_${second.getTime()}`, {
      scheduled_start: second,
      scheduled_end: shift(second, 60),
      recurrence_pattern: { ...pattern, endDate: shift(third, 1440), endDateKind: 'instant' },
    }, IEditScope.ALL);
    expect(extended?.scheduled_start).toEqual(START);
    const segmentIds = [master, future!.entry_id];
    const overlapping = await ScheduleEntry.getAll(db, tenant, third, third);
    expect(overlapping.map(({ original_entry_id }) => original_entry_id).sort()).toEqual([...segmentIds].sort());

    await scan(shift(second, -14));
    await scan(due);
    await scan(shift(due, 1));
    await scan(shift(due, 2));

    const rows = await notifications();
    expect(rows.filter((row) => row.metadata.occurrenceStart === second.toISOString())).toHaveLength(1);
    const overlappingRows = rows.filter((row) => row.metadata.occurrenceStart === third.toISOString());
    expect(overlappingRows).toHaveLength(2);
    const claims = await ledgers();
    expect(claims).toHaveLength(3);
    expect(claims).toEqual(expect.arrayContaining(previousClaims));
    const overlappingClaims = claims.filter((claim) => claim.occurrence_start.getTime() === third.getTime());
    expect(new Set(overlappingClaims.map((claim) => claim.entry_id)).size).toBe(2);
    for (const entryId of segmentIds) {
      const notification = overlappingRows.find((row) => row.metadata.entryId === entryId);
      expect(notification).toMatchObject({
        user_id: user, link: buildScheduleEntryLink(entryId, third), metadata: { leadMinutes: 15 },
      });
      expect(overlappingClaims.find((claim) => claim.notification_id === notification!.internal_notification_id))
        .toMatchObject({ user_id: user, lead_minutes: 15, state: 'sent' });
    }

    await ScheduleEntry.update(db, tenant, `${master}_${third.getTime()}`,
      { title: 'Split again' }, IEditScope.FUTURE);
    await ScheduleEntry.update(db, tenant, `${future!.entry_id}_${third.getTime()}`,
      { title: 'Extracted occurrence' }, IEditScope.SINGLE);
    await scan(shift(due, 3));
    const finalClaims = await ledgers();
    expect(finalClaims).toHaveLength(claims.length);
    expect(finalClaims).toEqual(expect.arrayContaining(claims));
    expect(await notifications()).toHaveLength(3);
  });

  it('preserves the original claim and delivers one overlapping slot after a moved Future split', async () => {
    const second = shift(START, 1440);
    const third = shift(second, 1440);
    const fourth = shift(third, 1440);
    const due = shift(fourth, -15);
    const pattern: IRecurrencePattern = { startDate: START, frequency: 'daily', interval: 1, timeZone: 'UTC' };
    const master = await entry({ pattern });
    await scan(due);
    const [originalClaim] = await ledgers();
    const [originalNotification] = await notifications();
    expect(await ledgers()).toMatchObject([{
      entry_id: master, occurrence_start: fourth, user_id: user, lead_minutes: 15,
      state: 'sent', notification_id: originalNotification.internal_notification_id,
    }]);

    const future = await ScheduleEntry.update(db, tenant, `${master}_${third.getTime()}`, {
      scheduled_start: fourth, scheduled_end: shift(fourth, 60),
    }, IEditScope.FUTURE);
    await ScheduleEntry.update(db, tenant, `${master}_${second.getTime()}`, {
      recurrence_pattern: { ...pattern, endDate: fourth, endDateKind: 'instant' },
    }, IEditScope.ALL);
    const segmentIds = [master, future!.entry_id].sort();
    expect((await ScheduleEntry.getAll(db, tenant, fourth, fourth))
      .map(({ original_entry_id }) => original_entry_id).sort()).toEqual(segmentIds);

    await scan(shift(due, 1));
    await scan(shift(due, 2));
    const claims = await ledgers();
    expect(claims).toContainEqual(originalClaim);
    expect(claims).toHaveLength(2);
    expect(new Set(claims.map(({ entry_id }) => entry_id))).toEqual(new Set(segmentIds));
    const rows = await notifications();
    expect(rows).toHaveLength(2);
    expect(rows).toContainEqual(originalNotification);
    const separate = rows.find((row) => row.internal_notification_id !== originalClaim.notification_id);
    expect(separate).toMatchObject({
      user_id: user, link: buildScheduleEntryLink(future!.entry_id, fourth),
      metadata: { entryId: future!.entry_id, occurrenceStart: fourth.toISOString(), leadMinutes: 15 },
    });
    expect(claims.find(({ notification_id }) => notification_id === separate!.internal_notification_id))
      .toMatchObject({ entry_id: future!.entry_id, state: 'sent', occurrence_start: fourth, user_id: user, lead_minutes: 15 });
    expect(broadcast).toHaveBeenCalledTimes(2);
  });

  it.each([
    {
      scope: IEditScope.SINGLE, count: 4, removed: 14, retained: [13, 15, 16],
      recurrence: ['RRULE:FREQ=DAILY;COUNT=4', 'EXDATE;VALUE=DATE:20270314'],
    },
    {
      scope: IEditScope.FUTURE, count: undefined, removed: 15, retained: [13, 14],
      recurrence: ['RRULE:FREQ=DAILY;UNTIL=20270314'],
    },
    {
      scope: IEditScope.FUTURE, count: 4, removed: 15, retained: [13, 14],
      recurrence: ['RRULE:FREQ=DAILY;UNTIL=20270314'],
    },
  ])('round-trips the Google all-day payload after a $scope deletion with count $count', async ({
    scope, count, removed, retained, recurrence,
  }) => {
    const day = (date: number) => new Date(Date.UTC(2027, 2, date));
    const start = day(13);
    const through = day(20);
    const entryId = await entry({
      start,
      allDay: true,
      pattern: { startDate: start, frequency: 'daily', interval: 1, timeZone: 'America/New_York', count },
    });
    expect(await ScheduleEntry.delete(db, tenant, `${entryId}_${day(removed).getTime()}`, scope)).toBe(true);
    const saved = await ScheduleEntry.get(db, tenant, entryId);
    const expected = retained.map(day);
    expect(expandScheduleEntryOccurrences(saved!, start, through, [])).toEqual(expected);

    const { mapScheduleEntryToExternalEvent, mapExternalEventToScheduleEntry } = await import(fileURLToPath(new URL(
      '../../../../ee/packages/calendar/src/lib/utils/calendar/eventMapping.ts', import.meta.url
    )));
    const { GoogleCalendarAdapter } = await import(fileURLToPath(new URL(
      '../../../../ee/packages/calendar/src/lib/services/calendar/providers/GoogleCalendarAdapter.ts', import.meta.url
    )));
    const adapter = new GoogleCalendarAdapter({
      tenant, user_id: user, provider_type: 'google', calendar_id: 'primary',
      provider_config: {
        accessToken: 'fixture-token', refreshToken: 'fixture-refresh', tokenExpiresAt: '2099-01-01T00:00:00Z',
      },
    });
    const insert = vi.spyOn(adapter.calendar.events, 'insert').mockImplementation(async ({ requestBody }) => ({
      data: { ...requestBody, id: 'google-all-day-series' },
    }));
    const event = await mapScheduleEntryToExternalEvent(saved!, 'google', new Map());
    const created = await adapter.createEvent(event);
    expect(insert).toHaveBeenCalledExactlyOnceWith({
      calendarId: 'primary',
      requestBody: expect.objectContaining({
        start: { date: '2027-03-13', timeZone: 'UTC' },
        end: { date: '2027-03-14', timeZone: 'UTC' },
        recurrence,
      }),
    });
    const imported = await mapExternalEventToScheduleEntry(created, tenant, 'google');
    expect(imported.is_all_day).toBe(true);
    expect(expandScheduleEntryOccurrences({
      scheduled_start: new Date(imported.scheduled_start!),
      is_all_day: imported.is_all_day,
      recurrence_pattern: imported.recurrence_pattern,
    }, start, through, [])).toEqual(expected);
  });

  it('keeps ordinal slots and their sent keys through an Edit All metadata change', async () => {
    const first = new Date('2027-01-07T15:00:00Z');
    const offRule = new Date('2027-01-14T15:00:00Z');
    const second = new Date('2027-02-04T15:00:00Z');
    const pattern = await importNewYorkRecurrence('FREQ=MONTHLY;BYDAY=1TH', first);
    const master = await entry({ start: first, pattern });
    const due = shift(first, -15);
    await scan(due);
    const claims = await ledgers();

    await ScheduleEntry.update(db, tenant, `${master}_${first.getTime()}`, {
      title: 'Renamed first-Thursday series', recurrence_pattern: pattern,
    }, IEditScope.ALL);
    await scan(shift(due, 1));
    await scan(shift(offRule, -15));
    await scan(shift(second, -15));

    expect((await ledgers()).map(({ occurrence_start }) => occurrence_start)).toEqual([first, second]);
    expect(await ledgers()).toContainEqual(claims[0]);
    expect(await notifications()).toHaveLength(2);
  });

  it('T006 expands the first and later weekly starts once, honoring schedule exceptions and holidays', async () => {
    const week = (offset: number) => shift(START, offset * 7 * 1440);
    const entryId = await entry({
      pattern: { startDate: START, frequency: 'weekly', interval: 1, timeZone: 'America/New_York', exceptions: [week(1)] },
    });
    await table('holidays').insert({ tenant, holiday_id: randomUUID(), holiday_date: '2027-01-18', holiday_name: 'Test holiday' });
    for (let i = 0; i < 4; i++) await scan(shift(week(i), -15));
    const schedule = await ScheduleEntry.getAll(db, tenant, shift(START, -15), shift(week(3), 15));
    expect(schedule.map((row) => [row.original_entry_id, row.scheduled_start])).toEqual([[entryId, START], [entryId, week(3)]]);
    const rows = await notifications();
    expect(rows).toHaveLength(2);
    for (const start of [START, week(3)]) {
      expect(rows.find((row) => row.metadata.occurrenceStart === start.toISOString())).toMatchObject({
        link: buildScheduleEntryLink(entryId, start), metadata: { entryId, workItemId: null },
      });
    }
    expect((await ledgers()).map((row) => [row.entry_id, row.occurrence_start])).toEqual([[entryId, START], [entryId, week(3)]]);
  });

  it.each([IEditScope.ALL, IEditScope.FUTURE])('keeps a deleted slot cancelled after a %s reschedule across DST', async (scope) => {
    // The deleted March 13 and following March 14 evening share a UTC date.
    const starts = [
      new Date('2027-03-12T00:30:00Z'),
      new Date('2027-03-13T00:30:00Z'),
      new Date('2027-03-14T00:30:00Z'),
      new Date('2027-03-14T23:30:00Z'),
    ];
    const [first, second, deleted, last] = starts;
    const pattern = await importNewYorkRecurrence('FREQ=DAILY;COUNT=4', first);
    const entryId = await entry({ start: first, pattern });
    await setScheduleReminderLeadMinutes(db, tenant, user, [0]);
    await ScheduleEntry.delete(db, tenant, `${entryId}_${deleted.getTime()}`, IEditScope.SINGLE);

    // The editor sends its recurrence pattern even when only the start time moved.
    const split = scope === IEditScope.FUTURE;
    const edited = split ? second : last;
    const moved = await ScheduleEntry.update(db, tenant, `${entryId}_${edited.getTime()}`, {
      scheduled_start: shift(edited, 60), scheduled_end: shift(edited, 120), recurrence_pattern: pattern,
    }, scope);
    const expected = [split ? first : shift(first, 60), shift(second, 60), shift(last, 60)];
    const schedule = await ScheduleEntry.getAll(db, tenant, first, shift(last, 61));
    expect(schedule.map((row) => row.scheduled_start)).toEqual(expected);
    for (const start of starts) {
      await scan(start);
      await scan(shift(start, 60));
    }
    const rows = await notifications();
    const claims = await ledgers();
    expect(rows).toHaveLength(3);
    expect(claims).toHaveLength(3);
    for (const [index, start] of expected.entries()) {
      const receivingEntryId = split && index > 0 ? moved!.entry_id : entryId;
      const notification = rows.find((row) => row.metadata.occurrenceStart === start.toISOString());
      expect(notification).toMatchObject({
        link: buildScheduleEntryLink(receivingEntryId, start), metadata: { entryId: receivingEntryId },
      });
      expect(claims[index]).toMatchObject({
        occurrence_start: start, state: 'sent', notification_id: notification!.internal_notification_id,
      });
    }
    expect(broadcast).toHaveBeenCalledTimes(3);
  });

  it('T007 includes both lateness boundaries and rejects early or stale fire times', async () => {
    await setScheduleReminderLeadMinutes(db, tenant, user, [0, 15]);
    const eightLate = await entry({ start: shift(START, 7) });
    const tenLate = await entry({ start: shift(START, 5) });
    const fiveStarted = await entry({ start: shift(START, -5) });
    const sixStarted = await entry({ start: shift(START, -6) });
    await entry({ start: shift(START, 3) }); // 12 minutes after fire_at
    await entry({ start: shift(START, 30) });
    await scan(START);
    expect((await ledgers()).map((row) => [row.entry_id, row.lead_minutes])).toEqual(expect.arrayContaining([
      [eightLate, 15], [tenLate, 15], [fiveStarted, 0],
    ]));
    expect(await ledgers()).toHaveLength(3);
    expect(await table(ledgerTable).where({ entry_id: sixStarted }).first()).toBeUndefined();
  });

  it('keeps the final New York calendar day eligible after UTC midnight and skips its local holiday', async () => {
    const master = new Date('2027-01-04T03:00:00Z');
    const finalStart = new Date('2027-01-05T03:00:00Z');
    await setScheduleReminderLeadMinutes(db, tenant, user, [0]);
    const entryId = await entry({
      start: master,
      pattern: {
        startDate: master, endDate: new Date('2027-01-04T00:00:00Z'), endDateKind: 'date',
        frequency: 'daily', interval: 1, timeZone: 'America/New_York',
      },
    });
    const getFinalOccurrence = () => ScheduleEntry.getAll(db, tenant, shift(finalStart, -1), shift(finalStart, 1));

    expect(await selector(finalStart)).toContainEqual({ tenant });
    expect(await getFinalOccurrence()).toMatchObject([{ original_entry_id: entryId, scheduled_start: finalStart }]);
    const holidayId = randomUUID();
    await table('holidays').insert({ tenant, holiday_id: holidayId, holiday_date: '2027-01-04', holiday_name: 'Local holiday' });
    expect(await getFinalOccurrence()).toEqual([]);
    await scan(finalStart);
    expect(await ledgers()).toEqual([]);

    await table('holidays').where({ holiday_id: holidayId }).delete();
    await scan(finalStart);
    expect(await notifications()).toMatchObject([{
      link: buildScheduleEntryLink(entryId, finalStart),
      metadata: { entryId, occurrenceStart: finalStart.toISOString(), leadMinutes: 0 },
    }]);
    expect(await selector(shift(finalStart, 6))).not.toContainEqual({ tenant });
  });

  it('delivers the occurrence at a floating New York UNTIL and stops at that instant', async () => {
    const first = new Date('2027-01-04T23:30:00Z');
    const last = new Date('2027-01-05T23:30:00Z');
    const beyond = new Date('2027-01-06T23:30:00Z');
    const pattern = await importNewYorkRecurrence('FREQ=DAILY;UNTIL=20270105T183000', first);
    await entry({ start: first, pattern });
    await scan(shift(last, -15));
    await scan(shift(beyond, -15));
    expect(await notifications()).toMatchObject([{ metadata: { occurrenceStart: last.toISOString() } }]);
  });

  it.each([
    'EXDATE;TZID=America/New_York:20270104T220000',
    'EXDATE:20270105T030000Z',
    'EXDATE;VALUE=DATE:20270104',
  ])('keeps the previous evening when an import excludes only %s', async (exdate) => {
    const surviving = new Date('2027-01-04T03:00:00Z');
    const cancelled = new Date('2027-01-05T03:00:00Z');
    const pattern = await importNewYorkRecurrence(['RRULE:FREQ=DAILY;COUNT=2', exdate], surviving);
    const entryId = await entry({ start: surviving, pattern });
    await setScheduleReminderLeadMinutes(db, tenant, user, [0]);

    const schedule = await ScheduleEntry.getAll(db, tenant, surviving, cancelled);
    expect(schedule.map((row) => row.scheduled_start)).toEqual([surviving]);
    await scan(surviving);
    await scan(cancelled);
    expect(await notifications()).toMatchObject([{ metadata: { entryId, occurrenceStart: surviving.toISOString() } }]);
    expect(await ledgers()).toMatchObject([{ entry_id: entryId, occurrence_start: surviving, state: 'sent' }]);
    expect(broadcast).toHaveBeenCalledOnce();
  });

  it.each([0, 1])('deletes only the targeted New York evening across spring DST (%s)', async (removedIndex) => {
    // Both dates are March 14 in UTC, but their New York dates are March 13 and 14.
    const starts = [new Date('2027-03-14T00:30:00Z'), new Date('2027-03-14T23:30:00Z')];
    const [master, last] = starts;
    const surviving = starts[1 - removedIndex];
    const pattern = await importNewYorkRecurrence('FREQ=DAILY;COUNT=2', master);
    const entryId = await entry({ start: master, pattern });
    await setScheduleReminderLeadMinutes(db, tenant, user, [0]);

    const occurrences = await ScheduleEntry.getAll(db, tenant, master, last);
    expect(occurrences.map((row) => row.scheduled_start)).toEqual(starts);
    await expect(ScheduleEntry.delete(db, tenant, occurrences[removedIndex].entry_id, IEditScope.SINGLE)).resolves.toBe(true);
    expect((await ScheduleEntry.getAll(db, tenant, master, last)).map((row) => row.scheduled_start)).toEqual([surviving]);
    for (const start of starts) await scan(start);
    expect(await notifications()).toMatchObject([{ metadata: { entryId, occurrenceStart: surviving.toISOString() } }]);
    expect(await ledgers()).toMatchObject([{ entry_id: entryId, occurrence_start: surviving, state: 'sent' }]);
    expect(broadcast).toHaveBeenCalledOnce();
  });

  it.each([
    { until: '20270104', legacy: false, delivers: true },
    { until: '20270104', legacy: true, delivers: true },
    { until: '20270104T000000Z', legacy: false, delivers: false },
    { until: '20270105T025959Z', legacy: false, delivers: false },
    { until: '20270105T025959Z', legacy: true, delivers: false },
    { until: '20270105T030000Z', legacy: false, delivers: true },
  ])('applies imported UNTIL=$until (legacy storage: $legacy)', async ({ until, legacy, delivers }) => {
    const master = new Date('2027-01-04T03:00:00Z');
    const finalStart = new Date('2027-01-05T03:00:00Z');
    const pattern = await importNewYorkRecurrence(`FREQ=DAILY;UNTIL=${until}`, master);
    if (legacy) delete pattern.endDateKind; // Reproduce the old serialized import.

    const entryId = await entry({ start: master, pattern });
    await setScheduleReminderLeadMinutes(db, tenant, user, [0]);
    const candidateQuery = constrainScheduleRecurrenceMasters(
      table('schedule_entries'), 'schedule_entries', shift(finalStart, -5), shift(finalStart, 70),
    ).pluck('entry_id');
    await entry({
      start: new Date('2025-01-01T00:00:00Z'),
      pattern: { frequency: 'daily', interval: 1, startDate: new Date('2025-01-01T00:00:00Z'), endDate: new Date('2025-01-31T00:00:00Z') },
    });
    expect(await candidateQuery).toEqual([entryId]);

    expect((await selector(finalStart)).some((candidate) => candidate.tenant === tenant)).toBe(delivers);
    const occurrences = await ScheduleEntry.getAll(db, tenant, shift(finalStart, -1), shift(finalStart, 1));
    if (delivers) {
      expect(occurrences).toMatchObject([{ original_entry_id: entryId, scheduled_start: finalStart }]);
    } else {
      expect(occurrences).toEqual([]);
    }

    await scan(finalStart);
    if (delivers) {
      expect(await notifications()).toMatchObject([{
        link: buildScheduleEntryLink(entryId, finalStart),
        metadata: { entryId, occurrenceStart: finalStart.toISOString(), leadMinutes: 0 },
      }]);
      expect(await ledgers()).toMatchObject([{ entry_id: entryId, occurrence_start: finalStart, state: 'sent' }]);
    } else {
      expect(await notifications()).toEqual([]);
      expect(await ledgers()).toEqual([]);
    }
  });

  it('T008 excludes ineligible entries and recipients and preserves enablement precedence', async () => {
    const empty = await createUser(db, tenant);
    const inactive = await createUser(db, tenant, { is_inactive: true });
    const disabled = await recipient();
    const client = await createUser(db, tenant, { user_type: 'client' });
    await setScheduleReminderLeadMinutes(db, tenant, empty, []);
    const { internal_notification_subtype_id: subtypeId, internal_category_id: categoryId } =
      await db('internal_notification_subtypes').where({ name: 'schedule-entry-reminder' }).first();
    await table('user_internal_notification_preferences').insert([
      { tenant, user_id: disabled, category_id: categoryId, subtype_id: subtypeId, is_enabled: false },
      { tenant, user_id: disabled, category_id: categoryId, subtype_id: null, is_enabled: true },
      { tenant, user_id: user, category_id: categoryId, subtype_id: null, is_enabled: false },
      { tenant, user_id: user, category_id: categoryId, subtype_id: subtypeId, is_enabled: true },
    ]);
    for (const status of ['closed', 'completed', 'cancelled']) await entry({ status });
    await entry({ start: null });
    await entry({ start: new Date('2027-01-04T00:00:00Z'), allDay: true });
    await entry({ users: [] });
    await entry({ status: 'closed', pattern: { startDate: START, frequency: 'daily', interval: 1 } });
    const entryId = await entry({ users: [user, empty, inactive, disabled, client] });
    await table('tenant_internal_notification_category_settings').insert({ tenant, category_id: categoryId, is_enabled: false });
    await scan();
    expect(await ledgers()).toEqual([]);
    await table('tenant_internal_notification_category_settings').where({ category_id: categoryId }).update({ is_enabled: true });
    await table('tenant_internal_notification_subtype_settings').insert({ tenant, subtype_id: subtypeId, is_enabled: false });
    await scan();
    expect(await ledgers()).toEqual([]);
    expect(await notifications()).toEqual([]);
    await table('tenant_internal_notification_subtype_settings').where({ subtype_id: subtypeId }).update({ is_enabled: true });
    await scan();
    expect(await notifications()).toMatchObject([{ user_id: user, metadata: { entryId, leadMinutes: 15 } }]);
    expect(await ledgers()).toMatchObject([{ user_id: user, entry_id: entryId, state: 'sent' }]);
  });

  it('T008 applies calendar visibility and omits linked ticket text the assignee cannot read', async () => {
    await grantRead('interaction');
    const calendarId = randomUUID();
    const manager = await recipient();
    const denied = await createUser(db, tenant);
    await table('calendars').insert({ tenant, calendar_id: calendarId, calendar_type: 'group', name: 'Archived', is_archived: true });
    await table('calendar_shares').insert({
      tenant, calendar_id: calendarId, grantee_type: 'user', grantee_id: manager, access_level: 'manage',
    });
    const archivedEntry = await entry({ calendarId, users: [user, manager] });
    const { entryId, ticketId } = await interactionFixture([user, denied]);
    await scan();

    const rows = await notifications();
    expect(rows).toHaveLength(2);
    expect(rows.find((row) => row.metadata.entryId === archivedEntry)).toMatchObject({ user_id: manager });
    const interaction = rows.find((row) => row.metadata.entryId === entryId);
    expect(interaction).toMatchObject({ user_id: user, link: buildScheduleEntryLink(entryId) });
    expect(JSON.stringify(interaction)).not.toContain('Reset VPN access');
    expect(JSON.stringify(interaction)).not.toContain(ticketId);
    expect(await ledgers()).toHaveLength(2);
  });

  it('delivers shared IT ticket reminders only to in-scope seat assignees', async () => {
    await grantRead('ticket');
    await grantRead('interaction');
    const staff = await recipient();
    const outOfScope = await recipient();
    const clientId = await createClient(db, tenant, 'Shared IT client');
    const otherClientId = await createClient(db, tenant, 'Other client');
    const boardId = randomUUID();
    const otherBoardId = randomUUID();
    await table('boards').insert([
      { tenant, board_id: boardId, board_name: 'Shared desk' },
      { tenant, board_id: otherBoardId, board_name: 'MSP only' },
    ]);
    for (const [userId, seatClientId] of [[user, clientId], [outOfScope, otherClientId]]) {
      const arrangementId = randomUUID();
      await table('co_managed_seat_arrangements').insert({
        tenant, arrangement_id: arrangementId, client_id: seatClientId, allocation_id: randomUUID(), state: 'active',
      });
      await db.transaction((trx) => retainBuiltinResolverSubject(trx, { tenant, userId }, CO_MANAGED_SEAT_RESOLVER_ID));
      await table('co_managed_seat_assignments').insert({
        tenant, assignment_id: randomUUID(), arrangement_id: arrangementId, user_id: userId, state: 'active',
      });
      await table('co_managed_seat_board_scopes').insert({ tenant, arrangement_id: arrangementId, board_id: boardId });
    }
    const ticketId = randomUUID();
    const privateTicketId = randomUUID();
    await table('tickets').insert([
      { tenant, ticket_id: ticketId, board_id: boardId, client_id: clientId, ticket_number: 'TK-503', title: 'Shared VPN repair' },
      { tenant, ticket_id: privateTicketId, board_id: otherBoardId, client_id: clientId, ticket_number: 'TK-504', title: 'Private VPN repair' },
    ]);
    const entryId = await entry({ workType: 'ticket', workId: ticketId, users: [user, outOfScope] });
    await entry({ workType: 'ticket', workId: privateTicketId });
    const interactionId = randomUUID();
    const privateTitle = 'MSP management discussion';
    const { type_id: typeId } = await db('system_interaction_types').where({ type_name: 'Call' }).first('type_id');
    await table('interactions').insert({
      tenant, interaction_id: interactionId, ticket_id: ticketId, client_id: clientId, user_id: staff, type_id: typeId,
      title: privateTitle, interaction_date: START.toISOString(),
    });
    const followUpId = await entry({ workType: 'interaction', workId: interactionId, title: privateTitle, users: [user, staff] });

    vi.stubEnv('FORCE_CAPABILITIES', '');
    registerCapabilityParticipation('co-managed-seat', async ({ tenantIds }) => tenantIds.filter((id) => id === tenant));
    try {
      await scan();
      await scan();
      const rows = await notifications();
      const seatRows = rows.filter((row) => row.user_id === user);
      expect(seatRows).toMatchObject([{ link: recordPath('ticket', ticketId), metadata: { entryId, ticketId } }]);
      expect(seatRows[0].message).toContain('Shared VPN repair');
      expect(JSON.stringify(seatRows)).not.toContain(privateTitle);
      expect(JSON.stringify(seatRows)).not.toContain(interactionId);
      expect(rows.filter((row) => row.user_id === staff)).toMatchObject([{
        title: expect.stringContaining(privateTitle), metadata: { entryId: followUpId, workItemId: interactionId },
      }]);
      expect(rows).toHaveLength(2);
      expect(await ledgers()).toHaveLength(2);
      expect(await ledgers()).toEqual(expect.arrayContaining([expect.objectContaining({
        user_id: user, entry_id: entryId, state: 'sent', notification_id: seatRows[0].internal_notification_id,
      })]));
      expect(broadcast).toHaveBeenCalledTimes(2);
    } finally {
      registerCapabilityParticipation('co-managed-seat', null);
      vi.unstubAllEnvs();
    }
  });

  it('delivers a task reminder only to an assignee who can read the project', async () => {
    const scheduleOnly = await recipient();
    const projectRole = randomUUID();
    await table('roles').insert({ tenant, role_id: projectRole, role_name: 'Project reader', msp: true, client: false });
    await grantRead('project', projectRole);
    await table('user_roles').insert({ tenant, user_id: user, role_id: projectRole });

    const clientId = await createClient(db, tenant);
    const projectId = randomUUID();
    const phaseId = randomUUID();
    const taskId = randomUUID();
    const statusId = randomUUID();
    const mappingId = randomUUID();
    await table('statuses').insert({ tenant, status_id: statusId, name: 'Active', status_type: 'project', order_number: 1 });
    await table('projects').insert({
      tenant, project_id: projectId, client_id: clientId, project_name: 'VPN rollout',
      status: statusId, project_number: 'P-123', wbs_code: '1',
    });
    await table('project_phases').insert({
      tenant, phase_id: phaseId, project_id: projectId, phase_name: 'Validation', status: 'active', order_number: 1, wbs_code: '1.1',
    });
    const taskStatus = randomUUID();
    await table('statuses').insert({ tenant, status_id: taskStatus, name: 'Ready', status_type: 'project_task', order_number: 1 });
    await table('project_status_mappings').insert({
      tenant, project_status_mapping_id: mappingId, project_id: projectId, phase_id: phaseId,
      status_id: taskStatus, display_order: 1, is_standard: false,
    });
    await table('project_tasks').insert({
      tenant, task_id: taskId, phase_id: phaseId, task_name: 'Run the staging VPN checklist',
      wbs_code: '1.1.1', project_status_mapping_id: mappingId,
    });
    await entry({ workType: 'project_task', workId: taskId, users: [user, scheduleOnly] });

    await scan();
    const rows = await notifications();
    const link = recordPath('project_task', taskId, { projectId, phaseId });
    expect(rows).toMatchObject([{
      user_id: user, link, message: expect.stringMatching(/Run the staging VPN checklist$/),
    }]);
  });

  async function appointmentFixture(options: { users?: string[]; ticketId?: string; preferredUserId?: string }) {
    const serviceTypeId = randomUUID();
    const serviceId = randomUUID();
    const requestId = randomUUID();
    await table('service_types').insert({
      tenant, id: serviceTypeId, name: 'Visit', is_active: true, order_number: 1,
    });
    await table('service_catalog').insert({
      tenant, service_id: serviceId, service_name: 'Onsite router replacement', billing_method: 'fixed',
      default_rate: 0, custom_service_type_id: serviceTypeId, unit_of_measure: 'each',
    });
    await table('appointment_requests').insert({
      tenant, appointment_request_id: requestId, service_id: serviceId, status: 'approved',
      ticket_id: options.ticketId, preferred_assigned_user_id: options.preferredUserId,
      requested_date: '2027-01-04', requested_time: '10:00', requested_duration: 60,
    });
    const appointmentEntryId = await entry({ workType: 'appointment_request', workId: requestId, users: options.users });
    return { appointmentEntryId, requestId };
  }

  it('uses the appointment descriptor even when an interaction on the same ticket is also due', async () => {
    await grantRead('ticket');
    await grantRead('interaction');
    const interaction = await interactionFixture();
    const { appointmentEntryId, requestId } = await appointmentFixture({ ticketId: interaction.ticketId });

    await scan();
    const rows = await notifications();
    expect(rows).toHaveLength(2);
    expect(rows.find((row) => row.metadata.entryId === interaction.entryId)).toMatchObject({
      link: recordPath('ticket', interaction.ticketId), message: expect.stringMatching(/Reset VPN access$/),
    });
    expect(rows.find((row) => row.metadata.entryId === appointmentEntryId)).toMatchObject({
      link: buildAppointmentRequestReviewPath(requestId), message: expect.stringMatching(/Onsite router replacement$/),
    });
  });

  it('uses the co-managed appointment read policy and retries after the recipient gains access', async () => {
    await table('tenants').update({ product_code: 'co_managed' });
    const other = await recipient();
    const { appointmentEntryId, requestId } = await appointmentFixture({
      users: [user, other], preferredUserId: user,
    });
    vi.stubEnv('FORCE_CAPABILITIES', 'co-managed:on');
    try {
      await import('@alga-psa/co-managed/schedulingRegistration');
      await scan();
      expect(await notifications()).toMatchObject([{
        user_id: user, link: buildAppointmentRequestReviewPath(requestId), metadata: { entryId: appointmentEntryId },
      }]);
      expect(await ledgers()).toMatchObject([{ user_id: user, state: 'sent' }]);

      await table('appointment_requests').where({ appointment_request_id: requestId }).update({
        preferred_assigned_user_id: other,
      });
      await scan();
      expect((await notifications()).map((row) => row.user_id).sort()).toEqual([user, other].sort());
      expect(await ledgers()).toHaveLength(2);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('waits behind a co-managed appointment edit and discards the original start', async () => {
    await table('tenants').update({ product_code: 'co_managed' });
    const { appointmentEntryId, requestId } = await appointmentFixture({ preferredUserId: user });
    await table('appointment_requests').where({ appointment_request_id: requestId }).update({ schedule_entry_id: appointmentEntryId });
    const apiKeyId = randomUUID();
    await table('api_keys').insert({ tenant, api_key_id: apiKeyId, api_key: randomUUID(), user_id: user });
    const updatePermission = randomUUID();
    await table('permissions').insert({ tenant, permission_id: updatePermission, resource: 'user_schedule', action: 'update', msp: true, client: false });
    await table('role_permissions').insert({ tenant, role_id: scheduleRole, permission_id: updatePermission });
    const { coManagedSchedulingProvider } = await import('@alga-psa/co-managed/schedulingRegistration');
    const replacement = shift(START, 180);

    // Hold the real writer precisely between its request lock and its entry
    // lock. All statements and locks still execute on the database.
    const writerAtEntry = Promise.withResolvers<void>();
    const readerAtRequest = Promise.withResolvers<void>();
    const releaseWriter = Promise.withResolvers<void>();
    const client = Object.getPrototypeOf(db.client);
    const execute = client._query;
    const gate = vi.spyOn(client, '_query').mockImplementation(async function (this: unknown, connection: unknown, query: unknown) {
      const { sql } = query as { sql: string };
      if (sql.includes('from "schedule_entries"') && sql.endsWith('for update')) {
        writerAtEntry.resolve();
        await releaseWriter.promise;
      }
      if (sql.includes('from "appointment_requests"') && sql.endsWith('for share')) readerAtRequest.resolve();
      return execute.call(this, connection, query);
    });
    vi.stubEnv('FORCE_CAPABILITIES', 'co-managed:on');
    const edit = coManagedSchedulingProvider.commandSchedule(db, tenant, {
      action: 'update', id: appointmentEntryId,
      data: { scheduled_start: replacement.toISOString(), scheduled_end: shift(replacement, 60).toISOString() },
    }, async () => ({ kind: 'api_key', tenant, userId: user, apiKeyId }), async () => undefined);
    let scanning: Promise<void> | undefined;
    try {
      await Promise.race([writerAtEntry.promise, edit.then(() => { throw new Error('Edit completed before waiting at the entry lock'); })]);
      scanning = scan();
      await Promise.race([readerAtRequest.promise, scanning.then(() => { throw new Error('Scan completed before waiting at the request lock'); })]);
      releaseWriter.resolve();
      await expect(edit).resolves.toMatchObject({ handled: true });
      await scanning;
      expect(await notifications()).toEqual([]);
      expect(await ledgers()).toEqual([]);
      expect(broadcast).not.toHaveBeenCalled();

      await scan(shift(replacement, -15));
      await scan(shift(replacement, -15));
      const delivered = await notifications();
      expect(delivered).toHaveLength(1);
      expect(delivered[0].metadata).toMatchObject({ entryId: appointmentEntryId, occurrenceStart: replacement.toISOString() });
      expect(await ledgers()).toMatchObject([{
        entry_id: appointmentEntryId, occurrence_start: replacement, state: 'sent',
        notification_id: delivered[0].internal_notification_id,
      }]);
      expect(broadcast).toHaveBeenCalledOnce();
    } finally {
      releaseWriter.resolve();
      await Promise.allSettled([edit, scanning]);
      gate.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it('T009 selects tenants with an eligible timed entry or active series across the inclusive horizon', async () => {
    const eligible = await tenantFixture();
    const ineligible = await tenantFixture();
    const other = await createUser(db, eligible);
    const excluded = await createUser(db, ineligible);
    const oldest = shift(leadTime, -5);
    const newest = shift(leadTime, 70);
    await entry({ start: oldest });
    await entry({ owner: eligible, users: [other], start: newest });
    await entry({ owner: ineligible, users: [excluded], start: new Date(oldest.getTime() - 1) });
    await entry({ owner: ineligible, users: [excluded], start: new Date(newest.getTime() + 1) });
    await entry({ owner: ineligible, users: [excluded], status: 'closed' });
    await entry({ owner: ineligible, users: [], start: START });
    await entry({ owner: ineligible, users: [excluded], start: null });
    const past = shift(START, -1440 * 20);
    await entry({ owner: ineligible, users: [excluded], start: past, pattern: {
      startDate: past, endDate: shift(past, 1440), frequency: 'daily', interval: 1,
    } });
    await entry({ owner: ineligible, users: [excluded], start: past, pattern: {
      startDate: past, count: 1, frequency: 'weekly', interval: 1,
    } });
    const series = await tenantFixture();
    await entry({ owner: series, users: [await createUser(db, series)], start: past, pattern: {
      startDate: past, frequency: 'daily', interval: 1,
    } });
    const countedSeries = await tenantFixture();
    await entry({ owner: countedSeries, users: [await createUser(db, countedSeries)], start: past, pattern: {
      startDate: past, count: 4, frequency: 'weekly', interval: 1,
    } });
    const selected = (await selector()).map((row) => row.tenant).filter((id) => tenants.includes(id));
    expect(new Set(selected)).toEqual(new Set([tenant, eligible, series, countedSeries]));
    expect(selected).toHaveLength(4);
  });

  it('dispatches the EE activity through the server subscriber and purges T003 retention even for former schedule tenants', async () => {
    const former = await tenantFixture();
    const formerUser = await createUser(db, former);
    const boundary = shift(leadTime, -30 * 1440);
    const expired = randomUUID();
    const retained = randomUUID();
    await table(ledgerTable, former).insert([expired, retained].map((entryId) => ({
      tenant: former, entry_id: entryId, occurrence_start: START, user_id: formerUser, lead_minutes: 15, state: 'sent',
      created_at: entryId === expired ? new Date(boundary.getTime() - 1) : boundary,
    })));
    const entryId = await entry();
    expect((await selector()).map((row) => row.tenant)).not.toContain(former);

    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(leadTime);
    await maintenance.registerMaintenanceJobSubscriber();
    try {
      await expect(maintenance.runMaintenanceJobActivity({ jobName: 'schedule-reminder-scan' })).resolves.toEqual({
        jobName: 'schedule-reminder-scan', requested: true,
      });
      expect(await notifications()).toMatchObject([{ user_id: user, metadata: { entryId, leadMinutes: 15 } }]);
      expect(await ledgers(former)).toMatchObject([{ entry_id: retained }]);
      expect(broadcast).toHaveBeenCalledOnce();
    } finally {
      await maintenance.unregisterMaintenanceJobSubscriber();
    }
  });
});
