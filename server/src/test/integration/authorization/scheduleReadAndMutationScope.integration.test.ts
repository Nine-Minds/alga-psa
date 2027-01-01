import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { TestContext } from '../../../../test-utils/testContext';
import { createClient, createUser } from '../../../../test-utils/testDataFactory';
import { setUserClientPortfolio } from '@alga-psa/authorization/portfolios/service';
import {
  createAuthorizationBundle,
  createBundleAssignment,
  publishBundleRevision,
  upsertBundleRule,
} from '@alga-psa/authorization/bundles/service';
import { ActivityType } from '@alga-psa/types';
import { STARTER_AUTHORIZATION_BUNDLES } from '@alga-psa/authorization/bundles/starterBundles';
import {
  createScheduleEntryReadScope,
  isScheduleEntryReadable,
  unreadableScheduleEntryIds,
} from '@alga-psa/authorization/scheduleEntryReadAuthorization';
import { canReadScheduleEntry } from '@alga-psa/scheduling/lib/scheduleEntryReadMask';

/**
 * DB-backed integration tests covering T001, T002, T003, T010, and T011:
 *  - T001: Ticket templates (own_or_assigned, assigned, managed, selected_boards) mask denied ticket
 *    schedule entries to Busy blocks and preserve permitted ones.
 *  - T002: Client templates (same_client, client_portfolio, selected_clients) mask out-of-scope
 *    tickets; unrestricted users and tenants without published assignments pay no extra authz queries.
 *  - T003: Closed bundles not naming schedule_entry and direct schedule_entry 'assigned' rules apply
 *    consistently to ad_hoc, non_billable_category, and no-work-item entries on BOTH list and row paths.
 *  - T010: Native updateScheduleEntry by sole assignee/editor denies masked entries (including virtual
 *    recurrence occurrence IDs) without leaking data; permitted updates return projections matching
 *    getScheduleEntryById.
 *  - T011: Delegated updateScheduleEntry denies BEFORE the delegate runs; deleteScheduleEntry and
 *    scheduleTeamsMeeting (existing-entry mode) deny for masked entries and succeed for permitted ones.
 */

const harness = vi.hoisted(() => ({
  user: null as any,
  db: null as any,
  delegatedUpdateSpy: vi.fn(),
  useDelegatedUpdate: false,
  delegatedWorkItemId: null as string | null,
  graphCreateMeetingSpy: vi.fn(),
}));

vi.mock('@alga-psa/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/auth')>();
  return {
    ...actual,
    withAuth: (action: any) => async (...args: unknown[]) =>
      action(harness.user, { tenant: harness.user.tenant }, ...args),
    hasPermission: vi.fn(async () => true),
  };
});

vi.mock('next/cache', () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }));

vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return {
    ...actual,
    createTenantKnex: async () => ({ knex: harness.db, tenant: harness.user.tenant }),
  };
});

vi.mock('../../../../../packages/scheduling/src/lib/sharedWorkScheduling', async (importOriginal) => {
  const actual = await importOriginal<any>();
  return {
    ...actual,
    scheduleSeam: {
      ...actual.scheduleSeam,
      delegate: async (tenant: string, run: any) => {
        if (!harness.useDelegatedUpdate) {
          return actual.scheduleSeam.delegate(tenant, run);
        }
        return run({
          commandSchedule: async (db: unknown, tenantArg: string, input: any) => {
            harness.delegatedUpdateSpy(db, tenantArg, input);
            if (input.action === 'update') {
              const start = new Date('2032-05-10T10:00:00.000Z');
              return {
                handled: true,
                entry: {
                  entry_id: input.id,
                  title: input.data?.title ?? 'Delegated Updated',
                  scheduled_start: start,
                  scheduled_end: new Date(start.getTime() + 3_600_000),
                  status: 'scheduled',
                  work_item_type: 'ticket',
                  work_item_id: harness.delegatedWorkItemId,
                  assigned_user_ids: harness.user ? [harness.user.user_id] : [],
                  is_recurring: false,
                  is_private: false,
                  recurrence_pattern: null,
                },
              };
            }
            if (input.action === 'delete') {
              return { handled: true, entry: null };
            }
            return { handled: false };
          },
        });
      },
    },
  };
});

vi.mock('../../../../../packages/scheduling/src/lib/teamsMeetingService', async (importOriginal) => {
  const actual = await importOriginal<any>();
  return {
    ...actual,
    resolveTeamsMeetingService: async () => ({
      getTeamsMeetingCapability: async () => ({
        available: true,
        recordingsAvailable: false,
      }),
      createTeamsMeeting: (...args: unknown[]) => harness.graphCreateMeetingSpy(...args),
      deleteTeamsMeeting: vi.fn(async () => true),
      updateTeamsMeetingWithResult: vi.fn(async () => ({ status: 'skipped', reason: 'not_configured' })),
    }),
  };
});

vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishEvent: vi.fn(async () => undefined),
  publishWorkflowEvent: vi.fn(async () => undefined),
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
  publishStoredWorkflowEvent: vi.fn(async () => undefined),
  publishBuiltWorkflowPayload: vi.fn(async () => undefined),
  publishNonCatalogEventByName: vi.fn(async () => undefined),
  publishUnregisteredEventType: vi.fn(async () => undefined),
}));

const helpers = TestContext.createHelpers();
const HOOK_TIMEOUT = 120_000;

describe('schedule read & mutation record-scope authorization (T001, T002, T003, T010, T011)', () => {
  let ctx: TestContext;
  let clientA: string;
  let clientB: string;
  let boardA: string;
  let boardB: string;
  let colleague: string;
  let managedUser: string;
  let otherUser: string;

  const day = new Date('2032-05-10T10:00:00.000Z');
  const range = {
    start: new Date('2032-05-10T00:00:00.000Z'),
    end: new Date('2032-05-12T00:00:00.000Z'),
  };

  beforeAll(async () => {
    ctx = await helpers.beforeAll({
      cleanupTables: [
        'online_meetings',
        'schedule_entry_assignees',
        'schedule_entries',
        'tickets',
        'boards',
        'user_client_portfolios',
        'authorization_bundle_assignments',
        'authorization_bundles',
      ],
    });
  }, HOOK_TIMEOUT);

  afterAll(async () => {
    await helpers.afterAll();
  }, HOOK_TIMEOUT);

  beforeEach(async () => {
    ctx = await helpers.beforeEach();
    clientA = await createClient(ctx.db, ctx.tenantId, 'Scope Client A');
    clientB = await createClient(ctx.db, ctx.tenantId, 'Scope Client B');

    boardA = randomUUID();
    boardB = randomUUID();
    await ctx.db('boards').insert([
      { tenant: ctx.tenantId, board_id: boardA, board_name: 'Board A' },
      { tenant: ctx.tenantId, board_id: boardB, board_name: 'Board B' },
    ]);

    colleague = await createUser(ctx.db, ctx.tenantId);
    managedUser = await createUser(ctx.db, ctx.tenantId);
    otherUser = await createUser(ctx.db, ctx.tenantId);
    await ctx.db('users')
      .where({ tenant: ctx.tenantId, user_id: managedUser })
      .update({ reports_to: ctx.userId });

    harness.db = ctx.db;
    harness.user = {
      ...ctx.user,
      tenant: ctx.tenantId,
      user_type: 'internal',
      client_id: clientA,
      roles: [],
    };
    harness.useDelegatedUpdate = false;
    harness.delegatedWorkItemId = null;
    harness.delegatedUpdateSpy.mockReset();
    harness.graphCreateMeetingSpy.mockReset().mockResolvedValue({
      joinWebUrl: 'https://teams.microsoft.com/l/meetup-join/test-meeting',
      meetingId: 'graph-meeting-id-1',
      organizerUpn: 'organizer@example.com',
      organizerUserId: 'organizer-user-id-1',
      eventId: 'graph-event-id-1',
    });
    const { hasPermission } = await import('@alga-psa/auth');
    vi.mocked(hasPermission).mockResolvedValue(true);
  }, HOOK_TIMEOUT);

  afterEach(async () => {
    await helpers.afterEach();
  }, HOOK_TIMEOUT);

  async function seedTicket(opts: {
    title: string;
    clientId?: string;
    boardId?: string;
    assignedTo?: string | null;
    enteredBy?: string | null;
  }): Promise<string> {
    const ticketId = randomUUID();
    await ctx.db('tickets').insert({
      tenant: ctx.tenantId,
      ticket_id: ticketId,
      ticket_number: `T-${ticketId.slice(0, 8)}`,
      title: opts.title,
      client_id: opts.clientId ?? clientA,
      board_id: opts.boardId ?? boardA,
      assigned_to: opts.assignedTo ?? null,
      entered_by: opts.enteredBy ?? null,
    });
    return ticketId;
  }

  async function seedEntry(opts: {
    title: string;
    notes?: string;
    workItemType?: string | null;
    workItemId?: string | null;
    assignees?: string[];
    start?: Date;
    end?: Date;
    isRecurring?: boolean;
    recurrencePattern?: Record<string, unknown> | null;
    calendarId?: string | null;
  }): Promise<string> {
    const start = opts.start ?? day;
    const end = opts.end ?? new Date(start.getTime() + 3_600_000);
    const [row] = await ctx.db('schedule_entries')
      .insert({
        tenant: ctx.tenantId,
        title: opts.title,
        notes: opts.notes ?? `Secret notes for ${opts.title}`,
        status: 'scheduled',
        work_item_type: opts.workItemType === undefined ? 'ad_hoc' : opts.workItemType,
        work_item_id: opts.workItemId ?? null,
        scheduled_start: start,
        scheduled_end: end,
        is_recurring: opts.isRecurring ?? false,
        recurrence_pattern: opts.recurrencePattern ? JSON.stringify(opts.recurrencePattern) : null,
        calendar_id: opts.calendarId ?? null,
      })
      .returning('entry_id');
    const entryId = String(row.entry_id);
    for (const userId of opts.assignees ?? [colleague]) {
      await ctx.db('schedule_entry_assignees').insert({
        tenant: ctx.tenantId,
        entry_id: entryId,
        user_id: userId,
      });
    }
    return entryId;
  }

  async function assignBundle(opts: {
    baseline?: 'open' | 'closed';
    rules: Array<{
      resourceType: string;
      action: string;
      templateKey: string;
      config?: Record<string, unknown>;
    }>;
  }): Promise<void> {
    const created = await createAuthorizationBundle(ctx.db, {
      tenant: ctx.tenantId,
      name: `Bundle-${randomUUID()}`,
      actorUserId: ctx.userId,
    });
    for (const rule of opts.rules) {
      await upsertBundleRule(ctx.db, {
        tenant: ctx.tenantId,
        bundleId: created.bundleId,
        revisionId: created.revisionId,
        resourceType: rule.resourceType,
        action: rule.action,
        templateKey: rule.templateKey,
        config: rule.config ?? {},
        actorUserId: ctx.userId,
      });
    }
    await publishBundleRevision(ctx.db as any, {
      tenant: ctx.tenantId,
      bundleId: created.bundleId,
      revisionId: created.revisionId,
      baseline: opts.baseline ?? 'open',
      actorUserId: ctx.userId,
    });
    await createBundleAssignment(ctx.db, {
      tenant: ctx.tenantId,
      bundleId: created.bundleId,
      targetType: 'user',
      targetId: ctx.userId,
      actorUserId: ctx.userId,
    });
  }

  function expectBusyBlock(entry: any, expectedWorkItemId?: string) {
    expect(entry).toBeDefined();
    expect(entry.access).toBe('busy');
    expect(entry.title).toBe('Busy');
    expect(entry.notes).toBe('');
    expect(entry.work_item_id).toBeNull();
    expect(entry.can_edit).toBe(false);
    if (expectedWorkItemId) {
      expect(JSON.stringify(entry)).not.toContain(expectedWorkItemId);
    }
  }

  describe('T001: non-client ticket templates enforce Busy masking on schedule reads', () => {
    it.each([
      {
        templateKey: 'own_or_assigned',
        setupPermitted: () => ({ title: 'My Ticket', enteredBy: ctx.userId, assignedTo: colleague }),
        setupDenied: () => ({ title: 'Others Ticket', enteredBy: otherUser, assignedTo: colleague }),
        config: () => ({}),
      },
      {
        templateKey: 'assigned',
        setupPermitted: () => ({ title: 'Assigned To Me', enteredBy: otherUser, assignedTo: ctx.userId }),
        setupDenied: () => ({ title: 'Not Assigned To Me', enteredBy: ctx.userId, assignedTo: colleague }),
        config: () => ({}),
      },
      {
        templateKey: 'managed',
        setupPermitted: () => ({ title: 'Managed Report Ticket', assignedTo: managedUser }),
        setupDenied: () => ({ title: 'Unmanaged Ticket', assignedTo: otherUser }),
        config: () => ({}),
      },
      {
        templateKey: 'selected_boards',
        setupPermitted: () => ({ title: 'Board A Ticket', boardId: boardA, assignedTo: colleague }),
        setupDenied: () => ({ title: 'Board B Ticket', boardId: boardB, assignedTo: colleague }),
        config: () => ({ selectedBoardIds: [boardA] }),
      },
    ])('masks denied ticket entries under ticket:read $templateKey', async ({ templateKey, setupPermitted, setupDenied, config }) => {
      const permittedTicket = await seedTicket(setupPermitted());
      const deniedTicket = await seedTicket(setupDenied());
      const permittedEntryId = await seedEntry({
        title: 'Permitted Schedule Entry',
        workItemType: 'ticket',
        workItemId: permittedTicket,
      });
      const deniedEntryId = await seedEntry({
        title: 'Denied Schedule Entry',
        workItemType: 'ticket',
        workItemId: deniedTicket,
      });

      await assignBundle({
        rules: [{ resourceType: 'ticket', action: 'read', templateKey, config: config() }],
      });

      const { getScheduleEntries } = await import('@alga-psa/scheduling/actions/scheduleActions');
      const result: any = await getScheduleEntries(range.start, range.end);
      expect(result.success).toBe(true);
      const byId = new Map<string, any>((result.entries as any[]).map((e) => [e.entry_id, e]));

      const permitted = byId.get(permittedEntryId);
      expect(permitted.title).toBe('Permitted Schedule Entry');
      expect(permitted.work_item_id).toBe(permittedTicket);
      expect(permitted.access).toBe('full');

      const denied = byId.get(deniedEntryId);
      expectBusyBlock(denied, deniedTicket);
    });
  });

  describe('T002: client templates and unrestricted zero-query fast path', () => {
    it.each(['same_client', 'client_portfolio', 'selected_clients'] as const)(
      'masks out-of-scope client tickets under %s and keeps in-scope tickets full',
      async (templateKey) => {
        if (templateKey === 'client_portfolio') {
          await setUserClientPortfolio(ctx.db, {
            tenant: ctx.tenantId,
            userId: ctx.userId,
            clientIds: [clientA],
          });
        }
        const ticketA = await seedTicket({ title: 'Client A Ticket', clientId: clientA });
        const ticketB = await seedTicket({ title: 'Client B Ticket', clientId: clientB });
        const entryA = await seedEntry({ title: 'Entry A', workItemType: 'ticket', workItemId: ticketA });
        const entryB = await seedEntry({ title: 'Entry B', workItemType: 'ticket', workItemId: ticketB });

        await assignBundle({
          rules: [{
            resourceType: 'ticket',
            action: 'read',
            templateKey,
            config: templateKey === 'selected_clients' ? { selectedClientIds: [clientA] } : {},
          }],
        });

        const { getScheduleEntries } = await import('@alga-psa/scheduling/actions/scheduleActions');
        const result: any = await getScheduleEntries(range.start, range.end);
        expect(result.success).toBe(true);
        const byId = new Map<string, any>((result.entries as any[]).map((e) => [e.entry_id, e]));

        expect(byId.get(entryA).title).toBe('Entry A');
        expect(byId.get(entryA).work_item_id).toBe(ticketA);
        expectBusyBlock(byId.get(entryB), ticketB);
      }
    );

    it('unrestricted tenant/user sees all entries unchanged and incurs zero extra authz queries on read scope evaluation', async () => {
      const ticketB = await seedTicket({ title: 'Unrestricted Ticket B', clientId: clientB });
      const entryB = await seedEntry({ title: 'Unrestricted Entry B', workItemType: 'ticket', workItemId: ticketB });

      const scope = await createScheduleEntryReadScope(ctx.db, ctx.tenantId, harness.user);
      expect(scope.restricted).toBe(false);

      // Once scope.restricted === false, unreadableScheduleEntryIds and isScheduleEntryReadable perform zero DB queries.
      let queryCount = 0;
      const onQuery = () => { queryCount += 1; };
      ctx.db.on('query', onQuery);
      try {
        const unreadable = await unreadableScheduleEntryIds(ctx.db, scope, [entryB]);
        expect(unreadable.size).toBe(0);
        const readable = await isScheduleEntryReadable(ctx.db, scope, entryB);
        expect(readable).toBe(true);
      } finally {
        ctx.db.off('query', onQuery);
      }
      expect(queryCount).toBe(0);

      const { getScheduleEntries } = await import('@alga-psa/scheduling/actions/scheduleActions');
      const result: any = await getScheduleEntries(range.start, range.end);
      expect(result.success).toBe(true);
      const found = (result.entries as any[]).find((e) => e.entry_id === entryB);
      expect(found.title).toBe('Unrestricted Entry B');
      expect(found.work_item_id).toBe(ticketB);
    });
  });

  describe('T003: closed bundles and direct schedule_entry rules govern clientless entries on BOTH list and row paths', () => {
    it('closed bundle not naming schedule_entry keeps own clientless entries and denies the rest on list AND row paths', async () => {
      const ownAdHoc = await seedEntry({ title: 'Own AdHoc', workItemType: 'ad_hoc', workItemId: null, assignees: [ctx.userId] });
      const ownAdHocRef = await seedEntry({ title: 'Own AdHoc Ref', workItemType: 'ad_hoc', workItemId: randomUUID(), assignees: [ctx.userId] });
      const ownLeave = await seedEntry({ title: 'Own Leave', assignees: [ctx.userId] });
      const otherAdHoc = await seedEntry({ title: 'Secret AdHoc', workItemType: 'ad_hoc', assignees: [colleague] });
      const ownTypedNoId = await seedEntry({ title: 'Secret NoWorkItem', workItemType: 'ticket', workItemId: null, assignees: [ctx.userId] });

      // Closed bundle that only names document:read (does NOT name schedule_entry).
      await assignBundle({
        baseline: 'closed',
        rules: [{ resourceType: 'document', action: 'read', templateKey: 'selected_clients', config: { selectedClientIds: [clientA] } }],
      });

      const { getScheduleEntries, getScheduleEntryById } = await import('@alga-psa/scheduling/actions/scheduleActions');
      const listRes: any = await getScheduleEntries(range.start, range.end);
      expect(listRes.success).toBe(true);
      const byId = new Map<string, any>((listRes.entries as any[]).map((e) => [e.entry_id, e]));

      const scope = await createScheduleEntryReadScope(ctx.db, ctx.tenantId, harness.user);
      expect(scope.restricted).toBe(true);
      const cases = [
        [ownAdHoc, 'ad_hoc', null, 'Own AdHoc'],
        [ownAdHocRef, 'ad_hoc', 'ref', 'Own AdHoc Ref'],
        [ownLeave, 'ad_hoc', null, 'Own Leave'],
        [otherAdHoc, 'ad_hoc', null, null],
        [ownTypedNoId, 'ticket', null, null],
      ] as const;
      const unreadable = await unreadableScheduleEntryIds(ctx.db, scope, cases.map(([id]) => id));

      for (const [id, type, workItemId, readableTitle] of cases) {
        const readable = readableTitle !== null;
        const item = { entry_id: id, work_item_type: type, work_item_id: workItemId };
        expect(unreadable.has(id)).toBe(!readable);
        expect(await isScheduleEntryReadable(ctx.db, scope, item)).toBe(readable);
        expect(await canReadScheduleEntry(ctx.db, ctx.tenantId, harness.user, id)).toBe(readable);
        const single: any = await getScheduleEntryById(id);
        if (readable) {
          expect(byId.get(id).title).toBe(readableTitle);
          expect(single.title).toBe(readableTitle);
        } else {
          expectBusyBlock(byId.get(id));
          expectBusyBlock(single);
        }
      }
    });

    it('direct schedule_entry:read assigned rule masks others and keeps own across ad_hoc and no-work-item entries on list AND row paths', async () => {
      const ownAdHoc = await seedEntry({ title: 'Own AdHoc', workItemType: 'ad_hoc', assignees: [ctx.userId] });
      const otherAdHoc = await seedEntry({ title: 'Other AdHoc', workItemType: 'ad_hoc', assignees: [colleague] });
      const ownAdHocRef = await seedEntry({ title: 'Own AdHoc Ref', workItemType: 'ad_hoc', workItemId: randomUUID(), assignees: [ctx.userId] });
      const otherAdHocRef = await seedEntry({ title: 'Other AdHoc Ref', workItemType: 'ad_hoc', workItemId: randomUUID(), assignees: [colleague] });
      const ownNoItem = await seedEntry({ title: 'Own NoWorkItem', workItemType: 'ticket', workItemId: null, assignees: [ctx.userId] });
      const otherNoItem = await seedEntry({ title: 'Other NoWorkItem', workItemType: 'ticket', workItemId: null, assignees: [colleague] });

      await assignBundle({
        baseline: 'open',
        rules: [{ resourceType: 'schedule_entry', action: 'read', templateKey: 'assigned' }],
      });

      const { getScheduleEntries, getScheduleEntryById } = await import('@alga-psa/scheduling/actions/scheduleActions');
      const listRes: any = await getScheduleEntries(range.start, range.end);
      expect(listRes.success).toBe(true);
      const byId = new Map<string, any>((listRes.entries as any[]).map((e) => [e.entry_id, e]));

      const scope = await createScheduleEntryReadScope(ctx.db, ctx.tenantId, harness.user);
      const allIds = [ownAdHoc, otherAdHoc, ownAdHocRef, otherAdHocRef, ownNoItem, otherNoItem];
      const unreadable = await unreadableScheduleEntryIds(ctx.db, scope, allIds);

      for (const [id, title, type, wid] of [
        [ownAdHoc, 'Own AdHoc', 'ad_hoc', null],
        [ownAdHocRef, 'Own AdHoc Ref', 'ad_hoc', 'ref'],
      ] as const) {
        expect(byId.get(id).title).toBe(title);
        expect(unreadable.has(id)).toBe(false);
        expect(await isScheduleEntryReadable(ctx.db, scope, { entry_id: id, work_item_type: type, work_item_id: wid })).toBe(true);
        expect(await canReadScheduleEntry(ctx.db, ctx.tenantId, harness.user, id)).toBe(true);
        const single: any = await getScheduleEntryById(id);
        expect(single.title).toBe(title);
      }

      for (const [id, type, wid] of [
        [otherAdHoc, 'ad_hoc', null],
        [otherAdHocRef, 'ad_hoc', 'ref'],
        [otherNoItem, 'ticket', null],
        // A typed entry with no work item id fails closed, even for its own assignee.
        [ownNoItem, 'ticket', null],
      ] as const) {
        expectBusyBlock(byId.get(id));
        expect(unreadable.has(id)).toBe(true);
        expect(await isScheduleEntryReadable(ctx.db, scope, { entry_id: id, work_item_type: type, work_item_id: wid })).toBe(false);
        expect(await canReadScheduleEntry(ctx.db, ctx.tenantId, harness.user, id)).toBe(false);
        const single: any = await getScheduleEntryById(id);
        expectBusyBlock(single);
      }
    });
  });

  describe('own leave, meetings and other clientless entries under restricted bundles', () => {
    async function assignRestrictedBundle(kind: 'closed' | 'single-client') {
      if (kind === 'closed') {
        await assignBundle({
          baseline: 'closed',
          rules: [{ resourceType: 'document', action: 'read', templateKey: 'selected_clients', config: { selectedClientIds: [clientA] } }],
        });
        return;
      }
      const template = STARTER_AUTHORIZATION_BUNDLES.find((bundle) => bundle.key === 'single-client-technician')!;
      await setUserClientPortfolio(ctx.db, { tenant: ctx.tenantId, userId: ctx.userId, clientIds: [clientA] });
      await assignBundle({ baseline: template.baseline, rules: template.rules });
    }

    it.each([
      ['a closed bundle that does not name schedule_entry', 'closed'],
      ['"Single-client technician"', 'single-client'],
    ] as const)('allows read, edit and delete of own entries and masks others under %s', async (_label, kind) => {
      const ownLeave = await seedEntry({ title: 'Own Leave', assignees: [ctx.userId] });
      const ownMeeting = await seedEntry({ title: 'Own Meeting', workItemType: 'ad_hoc', assignees: [ctx.userId] });
      const otherLeave = await seedEntry({ title: 'Other Leave', assignees: [colleague] });
      const otherMeeting = await seedEntry({ title: 'Other Meeting', workItemType: 'ad_hoc', assignees: [colleague] });
      await assignRestrictedBundle(kind);

      const { getScheduleEntries, getScheduleEntryById, updateScheduleEntry, deleteScheduleEntry } =
        await import('@alga-psa/scheduling/actions/scheduleActions');
      const listRes: any = await getScheduleEntries(range.start, range.end);
      expect(listRes.success).toBe(true);
      const byId = new Map<string, any>((listRes.entries as any[]).map((e) => [e.entry_id, e]));

      for (const [id, title] of [[ownLeave, 'Own Leave'], [ownMeeting, 'Own Meeting']]) {
        expect(byId.get(id).title).toBe(title);
        expect(((await getScheduleEntryById(id)) as any).title).toBe(title);
        const updated: any = await updateScheduleEntry(id, { title: `${title} moved` } as any);
        expect(updated.success).toBe(true);
        expect(updated.entry.title).toBe(`${title} moved`);
        const deleted: any = await deleteScheduleEntry(id);
        expect(deleted.success).toBe(true);
        expect(await ctx.db('schedule_entries').where({ tenant: ctx.tenantId, entry_id: id }).first()).toBeUndefined();
      }

      for (const [id, title] of [[otherLeave, 'Other Leave'], [otherMeeting, 'Other Meeting']]) {
        expectBusyBlock(byId.get(id));
        const denied: any = await updateScheduleEntry(id, { title: 'Tampered' } as any);
        expect(denied.success).toBe(false);
        const row = await ctx.db('schedule_entries').where({ tenant: ctx.tenantId, entry_id: id }).first();
        expect(row.title).toBe(title);
      }
    });
  });

  describe('T010 & T011: schedule mutation authorization (native, virtual recurrence, delegated, delete, Teams)', () => {
    it('T010: denies native updateScheduleEntry on masked entry & virtual recurrence occurrence; updates in-scope and projects response', async () => {
      const deniedTicket = await seedTicket({ title: 'Secret Ticket B', clientId: clientB, boardId: boardB });
      const permittedTicket = await seedTicket({ title: 'Allowed Ticket A', clientId: clientA, boardId: boardA });

      // Caller is sole assignee and calendar editor, but ticket is out of scope.
      const maskedEntryId = await seedEntry({
        title: 'Masked Secret Title',
        notes: 'Masked Secret Notes',
        workItemType: 'ticket',
        workItemId: deniedTicket,
        assignees: [ctx.userId],
      });
      const permittedEntryId = await seedEntry({
        title: 'Permitted Title',
        notes: 'Permitted Notes',
        workItemType: 'ticket',
        workItemId: permittedTicket,
        assignees: [ctx.userId],
      });
      const maskedSeriesId = await seedEntry({
        title: 'Masked Series Title',
        notes: 'Masked Series Notes',
        workItemType: 'ticket',
        workItemId: deniedTicket,
        assignees: [ctx.userId],
        isRecurring: true,
        recurrencePattern: { frequency: 'daily', interval: 1, count: 3, exceptions: [] },
      });
      const permittedSeriesId = await seedEntry({
        title: 'Permitted Series Title',
        notes: 'Permitted Series Notes',
        workItemType: 'ticket',
        workItemId: permittedTicket,
        assignees: [ctx.userId],
        isRecurring: true,
        recurrencePattern: { frequency: 'daily', interval: 1, count: 3, exceptions: [] },
      });

      await assignBundle({
        rules: [{ resourceType: 'ticket', action: 'read', templateKey: 'selected_clients', config: { selectedClientIds: [clientA] } }],
      });

      const { updateScheduleEntry, getScheduleEntryById } = await import('@alga-psa/scheduling/actions/scheduleActions');

      // 1. Masked single entry update denied, DB unchanged, no leaked fields.
      const deniedRes: any = await updateScheduleEntry(maskedEntryId, { title: 'Tampered Title' } as any);
      expect(deniedRes.success).toBe(false);
      expect(deniedRes.entry).toBeUndefined();
      expect(JSON.stringify(deniedRes)).not.toContain('Masked Secret Title');
      expect(JSON.stringify(deniedRes)).not.toContain('Masked Secret Notes');
      expect(JSON.stringify(deniedRes)).not.toContain(deniedTicket);
      const maskedRow = await ctx.db('schedule_entries').where({ tenant: ctx.tenantId, entry_id: maskedEntryId }).first();
      expect(maskedRow.title).toBe('Masked Secret Title');

      // 2. Masked virtual recurrence ID resolves to master and is denied (master & exceptions unchanged).
      const virtualMaskedId = `${maskedSeriesId}_${day.getTime()}`;
      const deniedVirtualRes: any = await updateScheduleEntry(virtualMaskedId, { title: 'Tampered Series' } as any, 'single');
      expect(deniedVirtualRes.success).toBe(false);
      expect(JSON.stringify(deniedVirtualRes)).not.toContain('Masked Series Title');
      const maskedSeriesRow = await ctx.db('schedule_entries').where({ tenant: ctx.tenantId, entry_id: maskedSeriesId }).first();
      expect(maskedSeriesRow.title).toBe('Masked Series Title');
      const parsedMaskedPattern = typeof maskedSeriesRow.recurrence_pattern === 'string'
        ? JSON.parse(maskedSeriesRow.recurrence_pattern)
        : maskedSeriesRow.recurrence_pattern;
      expect(parsedMaskedPattern.exceptions ?? []).toHaveLength(0);

      // 3. In-scope single entry updates cleanly and response projection matches getScheduleEntryById.
      const okRes: any = await updateScheduleEntry(permittedEntryId, { title: 'Updated Permitted Title' } as any);
      expect(okRes.success).toBe(true);
      const byIdRes: any = await getScheduleEntryById(permittedEntryId);
      expect(okRes.entry.title).toBe('Updated Permitted Title');
      expect(okRes.entry.access).toBe(byIdRes.access);
      expect(okRes.entry.can_edit).toBe(byIdRes.can_edit);
      expect(okRes.entry.work_item_id).toBe(byIdRes.work_item_id);
      expect(okRes.entry.notes).toBe(byIdRes.notes);

      // 4. In-scope virtual recurrence ID updates cleanly.
      const virtualPermittedId = `${permittedSeriesId}_${day.getTime()}`;
      const okVirtualRes: any = await updateScheduleEntry(virtualPermittedId, { title: 'Updated Occurrence' } as any, 'all');
      expect(okVirtualRes.success).toBe(true);
      expect(okVirtualRes.entry.title).toBe('Updated Occurrence');
    });

    it('T011: delegated updateScheduleEntry denies BEFORE delegate runs; deleteScheduleEntry and scheduleTeamsMeeting deny masked entries', async () => {
      const deniedTicket = await seedTicket({ title: 'Delegated Denied Ticket', clientId: clientB });
      const permittedTicket = await seedTicket({ title: 'Delegated Allowed Ticket', clientId: clientA });

      const maskedEntryId = await seedEntry({
        title: 'Masked Delegated Entry',
        workItemType: 'ticket',
        workItemId: deniedTicket,
        assignees: [ctx.userId],
      });
      const permittedEntryId = await seedEntry({
        title: 'Allowed Entry',
        workItemType: 'ticket',
        workItemId: permittedTicket,
        assignees: [ctx.userId],
      });
      const delegatedDeleteEntryId = await seedEntry({
        title: 'Allowed Delegated Delete Entry',
        workItemType: 'ticket',
        workItemId: permittedTicket,
        assignees: [ctx.userId],
      });

      await assignBundle({
        rules: [{ resourceType: 'ticket', action: 'read', templateKey: 'selected_clients', config: { selectedClientIds: [clientA] } }],
      });

      const { updateScheduleEntry, deleteScheduleEntry } = await import('@alga-psa/scheduling/actions/scheduleActions');
      const { scheduleTeamsMeeting } = await import('@alga-psa/scheduling/actions/onlineMeetingSchedulingActions');

      // 1. Delegated updateScheduleEntry denies masked entry BEFORE scheduleSeam delegate is invoked.
      harness.useDelegatedUpdate = true;
      harness.delegatedWorkItemId = permittedTicket;
      const delegatedDenied: any = await updateScheduleEntry(maskedEntryId, { title: 'Should Not Delegate' } as any);
      expect(delegatedDenied.success).toBe(false);
      expect(delegatedDenied.error).toMatch(/permission denied/i);
      expect(harness.delegatedUpdateSpy).not.toHaveBeenCalled();

      // 2. Delegated deleteScheduleEntry denies masked entry BEFORE delegate / DB delete.
      const deleteDenied: any = await deleteScheduleEntry(maskedEntryId);
      expect(deleteDenied.success).toBe(false);
      expect(deleteDenied.error).toMatch(/permission denied/i);
      expect(harness.delegatedUpdateSpy).not.toHaveBeenCalled();
      const stillExists = await ctx.db('schedule_entries').where({ tenant: ctx.tenantId, entry_id: maskedEntryId }).first();
      expect(stillExists).toBeDefined();

      // 3. Permitted delegated updateScheduleEntry DOES invoke commandSchedule({ action: 'update', ... }).
      const delegatedUpdateOk: any = await updateScheduleEntry(permittedEntryId, { title: 'Delegated Permitted Update' } as any);
      expect(delegatedUpdateOk.success).toBe(true);
      expect(delegatedUpdateOk.entry.title).toBe('Delegated Permitted Update');
      expect(harness.delegatedUpdateSpy).toHaveBeenCalledWith(
        expect.anything(),
        ctx.tenantId,
        expect.objectContaining({ action: 'update', id: permittedEntryId }),
      );

      // 4. Permitted delegated deleteScheduleEntry DOES invoke commandSchedule({ action: 'delete', ... }).
      harness.delegatedUpdateSpy.mockClear();
      const delegatedDeleteOk: any = await deleteScheduleEntry(delegatedDeleteEntryId);
      expect(delegatedDeleteOk.success).toBe(true);
      expect(delegatedDeleteOk.deleted).toBe(true);
      expect(harness.delegatedUpdateSpy).toHaveBeenCalledWith(
        expect.anything(),
        ctx.tenantId,
        expect.objectContaining({ action: 'delete', id: delegatedDeleteEntryId }),
      );

      // 5. scheduleTeamsMeeting in existing-entry mode denies masked entry BEFORE Graph call.
      harness.useDelegatedUpdate = false;
      const teamsDenied = await scheduleTeamsMeeting({
        scheduleEntryId: maskedEntryId,
      });
      expect(teamsDenied.success).toBe(false);
      if (!teamsDenied.success) {
        expect(teamsDenied.error).toMatch(/permission denied/i);
        expect(teamsDenied.error).not.toBe('Subject is required.');
      }
      expect(harness.graphCreateMeetingSpy).not.toHaveBeenCalled();

      // 6. scheduleTeamsMeeting in existing-entry mode succeeds for permitted entry and invokes Graph once.
      const teamsOk = await scheduleTeamsMeeting({
        scheduleEntryId: permittedEntryId,
      });
      expect(teamsOk.success).toBe(true);
      if (teamsOk.success) {
        expect(teamsOk.data.schedule_entry_id).toBe(permittedEntryId);
      }
      expect(harness.graphCreateMeetingSpy).toHaveBeenCalledTimes(1);

      // 7. Native permitted deleteScheduleEntry still succeeds and deletes the DB row.
      const deleteOk: any = await deleteScheduleEntry(permittedEntryId);
      expect(deleteOk.success).toBe(true);
      const deletedRow = await ctx.db('schedule_entries').where({ tenant: ctx.tenantId, entry_id: permittedEntryId }).first();
      expect(deletedRow).toBeUndefined();
    });

    it.each([
      ['native', false],
      ['delegated', true],
    ] as const)('authorizes the row %s updateScheduleEntry writes, not a caller-supplied original_entry_id', async (_path, delegated) => {
      const deniedTicket = await seedTicket({ title: 'Mismatch Denied Ticket', clientId: clientB });
      const permittedTicket = await seedTicket({ title: 'Mismatch Allowed Ticket', clientId: clientA });
      const maskedEntryId = await seedEntry({
        title: 'Masked Mismatch Entry', workItemType: 'ticket', workItemId: deniedTicket, assignees: [ctx.userId],
      });
      const permittedEntryId = await seedEntry({
        title: 'Permitted Mismatch Entry', workItemType: 'ticket', workItemId: permittedTicket, assignees: [ctx.userId],
      });
      const permittedSeriesId = await seedEntry({
        title: 'Permitted Mismatch Series',
        workItemType: 'ticket',
        workItemId: permittedTicket,
        assignees: [ctx.userId],
        isRecurring: true,
        recurrencePattern: { frequency: 'daily', interval: 1, count: 3, exceptions: [] },
      });
      await assignBundle({
        rules: [{ resourceType: 'ticket', action: 'read', templateKey: 'selected_clients', config: { selectedClientIds: [clientA] } }],
      });
      harness.useDelegatedUpdate = delegated;
      harness.delegatedWorkItemId = permittedTicket;
      const { updateScheduleEntry } = await import('@alga-psa/scheduling/actions/scheduleActions');
      const rowOf = (entryId: string) =>
        ctx.db('schedule_entries').where({ tenant: ctx.tenantId, entry_id: entryId }).first();
      const before = await rowOf(maskedEntryId);

      const denied: any = await updateScheduleEntry(maskedEntryId, {
        original_entry_id: permittedEntryId,
        title: 'Tampered Through Mismatch',
      } as any);
      expect(denied.success).toBe(false);
      expect(await rowOf(maskedEntryId)).toEqual(before);
      expect(harness.delegatedUpdateSpy).not.toHaveBeenCalled();

      // The calendar sends the real master with a virtual occurrence of a permitted series.
      const occurrence: any = await updateScheduleEntry(
        `${permittedSeriesId}_${day.getTime()}`,
        { original_entry_id: permittedSeriesId, title: 'Occurrence Update' } as any,
        'all' as any,
      );
      expect(occurrence.success).toBe(true);
      expect(occurrence.entry.title).toBe('Occurrence Update');
    });
  });

  describe('T022: activity status and assignment actions follow the schedule mutation rules', () => {
    type Action = 'updateActivityStatus' | 'updateActivityStatusById' | 'reassignActivity';
    const STATUS_ACTIONS = ['updateActivityStatus', 'updateActivityStatusById'] as const;
    const ALL_ACTIONS: Action[] = [...STATUS_ACTIONS, 'reassignActivity'];

    async function run(action: Action, entryId: string, value: string) {
      const actions = await import('../../../../../packages/user-activities/src/actions/activityStatusActions');
      return actions[action](entryId, ActivityType.SCHEDULE, value);
    }

    /** In a savepoint, so a database error from the action cannot abort the test's transaction. */
    async function attempt(action: Action, entryId: string, value = action === 'reassignActivity' ? otherUser : 'closed') {
      try {
        return await ctx.db.transaction(async (savepoint: any) => {
          harness.db = savepoint;
          return run(action, entryId, value);
        });
      } finally {
        harness.db = ctx.db;
      }
    }

    async function snapshot(entryId: string) {
      return {
        row: await ctx.db('schedule_entries').where({ tenant: ctx.tenantId, entry_id: entryId }).first(),
        assignees: await ctx.db('schedule_entry_assignees')
          .where({ tenant: ctx.tenantId, entry_id: entryId })
          .pluck('user_id'),
      };
    }

    async function grantSchedule(...granted: Array<'read' | 'update'>) {
      const { hasPermission } = await import('@alga-psa/auth');
      vi.mocked(hasPermission).mockImplementation(async (_user: any, resource: string, action: string) =>
        resource !== 'user_schedule' || (granted as string[]).includes(action));
    }

    async function colleaguePrivateEntry(): Promise<string> {
      const entryId = await seedEntry({ title: 'Colleague Private', assignees: [colleague] });
      await ctx.db('schedule_entries').where({ tenant: ctx.tenantId, entry_id: entryId }).update({ is_private: true });
      return entryId;
    }

    const DENIED_CALLERS = {
      'a user with no schedule permissions, on a private entry of a colleague': async () => {
        await grantSchedule();
        return colleaguePrivateEntry();
      },
      'a user_schedule:update holder, on a private entry of a colleague': async () => {
        await grantSchedule('read', 'update');
        return colleaguePrivateEntry();
      },
      'the sole assignee, on an entry for a ticket outside their read scope': async () => {
        const ticket = await seedTicket({ title: 'Out Of Scope Ticket', clientId: clientB });
        const entryId = await seedEntry({
          title: 'Masked Own Entry', workItemType: 'ticket', workItemId: ticket, assignees: [ctx.userId],
        });
        await assignBundle({
          rules: [{ resourceType: 'ticket', action: 'read', templateKey: 'selected_clients', config: { selectedClientIds: [clientA] } }],
        });
        return entryId;
      },
    };

    describe.each(ALL_ACTIONS)('%s', (action) => {
      it.each(Object.keys(DENIED_CALLERS) as Array<keyof typeof DENIED_CALLERS>)('refuses %s', async (caller) => {
        const entryId = await DENIED_CALLERS[caller]();
        const before = await snapshot(entryId);
        await expect(attempt(action, entryId)).rejects.toThrow(/Permission denied/i);
        expect(await snapshot(entryId)).toEqual(before);
      });
    });

    it.each(STATUS_ACTIONS)('%s lets the sole assignee change their own entry without schedule permissions', async (action) => {
      const entryId = await seedEntry({ title: 'Own Entry', assignees: [ctx.userId] });
      await grantSchedule();
      await expect(run(action, entryId, 'closed')).resolves.toBe(true);
      expect((await snapshot(entryId)).row.status).toBe('closed');
    });

    it.each(STATUS_ACTIONS)('%s applies the user_schedule:read floor and the update permission to non-assignees', async (action) => {
      const entryId = await seedEntry({ title: 'Colleague Entry', assignees: [colleague] });
      await grantSchedule('update');
      await expect(attempt(action, entryId)).rejects.toThrow(/Permission denied/i);
      await grantSchedule('read', 'update');
      await expect(run(action, entryId, 'closed')).resolves.toBe(true);
      expect((await snapshot(entryId)).row.status).toBe('closed');
    });

    it('reassignActivity refuses to add an assignee whose calendar the caller cannot edit', async () => {
      const entryId = await seedEntry({ title: 'Own Entry To Hand Over', assignees: [ctx.userId] });
      await grantSchedule('read');
      const before = await snapshot(entryId);
      await expect(attempt('reassignActivity', entryId)).rejects.toThrow(/Permission denied/i);
      expect(await snapshot(entryId)).toEqual(before);
    });

    it.each(ALL_ACTIONS)('%s never writes the series master for a virtual occurrence id', async (action) => {
      const masterId = await seedEntry({
        title: 'Own Series',
        assignees: [ctx.userId],
        isRecurring: true,
        recurrencePattern: { frequency: 'daily', interval: 1, count: 3, exceptions: [] },
      });
      const before = await snapshot(masterId);
      await expect(attempt(action, `${masterId}_${day.getTime()}`)).rejects.toThrow();
      expect(await snapshot(masterId)).toEqual(before);
    });
  });
});
