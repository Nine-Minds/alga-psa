import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import type { Knex } from 'knex';
import { createTestDbConnection } from '../../../../test-utils/dbConfig.ts';
import ScheduleEntry from '@alga-psa/shared/models/scheduleEntry';
import {
  createAuthorizationBundle,
  createBundleAssignment,
  publishBundleRevision,
  upsertBundleRule,
} from '@alga-psa/authorization/bundles/service';
import { createClient } from '../../../../test-utils/testDataFactory';
import { tenantDb } from '@alga-psa/db';
import { CalendarSyncService } from '@alga-psa/ee-calendar/lib/services/calendar/CalendarSyncService';
import { CalendarProviderService } from '@alga-psa/ee-calendar/lib/services/calendar/CalendarProviderService';
import { GoogleCalendarAdapter } from '@alga-psa/ee-calendar/lib/services/calendar/providers/GoogleCalendarAdapter';

/**
 * DB-backed integration tests for live inbound calendar sync authorization (T016, T017, T018, T019).
 */

const fixture = vi.hoisted(() => ({
  db: null as Knex | null,
  trx: null as Knex.Transaction | null,
  tenant: '',
  canManageAllSchedules: false,
  providers: new Map<string, any>(),
  events: new Map<string, any>(),
  providerWrites: [] as Array<{ op: string; id?: string; event?: any }>,
}));

vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishEvent: vi.fn(async () => undefined),
  publishWorkflowEvent: vi.fn(async () => undefined),
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
  publishStoredWorkflowEvent: vi.fn(async () => undefined),
  publishBuiltWorkflowPayload: vi.fn(async () => undefined),
  publishNonCatalogEventByName: vi.fn(async () => undefined),
  publishUnregisteredEventType: vi.fn(async () => undefined),
}));

vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...await importOriginal<typeof import('@alga-psa/db')>(),
  createTenantKnex: async () => ({ knex: fixture.trx ?? fixture.db, tenant: fixture.tenant }),
}));

vi.mock('@alga-psa/auth', async (importOriginal) => ({
  ...await importOriginal<typeof import('@alga-psa/auth')>(),
  hasPermission: async (_user: { user_id: string }, resource: string, action: string) => {
    if (resource === 'user_schedule' && (action === 'update' || action === 'read_all')) {
      return fixture.canManageAllSchedules;
    }
    return true;
  },
}));

describe('live inbound calendar sync authorization (T016, T017, T018, T019)', () => {
  const tenant = uuidv4();
  const providerOwner = uuidv4();
  const otherEditor = uuidv4();
  const unassignableCoworker = uuidv4();
  const assignableCoworker = uuidv4();
  const providerId = uuidv4();
  const groupCalendarId = uuidv4();
  const otherUneditableCalendarId = uuidv4();
  let db: Knex;
  let service: CalendarSyncService;

  const scoped = (table: string) => tenantDb(fixture.trx ?? db, tenant).table(table);

  async function seedUser(userId: string, email: string) {
    await scoped('users').insert({
      tenant,
      user_id: userId,
      username: `sync-${userId.slice(0, 6)}`,
      email,
      user_type: 'internal',
      hashed_password: 'not-used',
      created_at: new Date(),
      updated_at: new Date(),
    }).onConflict(['tenant', 'user_id']).ignore();
  }

  async function seedCalendar(calendarId: string, opts: { archived?: boolean; ownerShare?: 'read' | 'edit' | null } = {}) {
    await scoped('calendars').insert({
      tenant,
      calendar_id: calendarId,
      calendar_type: 'group',
      name: `Group-${calendarId.slice(0, 6)}`,
      is_archived: !!opts.archived,
      created_at: new Date(),
      updated_at: new Date(),
    }).onConflict(['tenant', 'calendar_id']).ignore();

    if (opts.ownerShare) {
      await scoped('calendar_shares').insert({
        tenant,
        calendar_id: calendarId,
        grantee_type: 'user',
        grantee_id: providerOwner,
        access_level: opts.ownerShare,
        created_by: otherEditor,
      });
    }
  }

  async function seedProvider(userId: string, id = providerId) {
    const provider = {
      id,
      tenant,
      user_id: userId,
      provider_type: 'google' as const,
      provider_name: 'Google Test',
      calendar_id: 'primary',
      is_active: true,
      sync_direction: 'bidirectional' as const,
      provider_config: { accessToken: 'test', refreshToken: 'test' },
    };
    fixture.providers.set(id, provider);
    await scoped('calendar_providers').insert({
      id,
      tenant,
      user_id: userId,
      provider_type: 'google',
      provider_name: 'Google Test',
      calendar_id: 'primary',
      is_active: true,
      sync_direction: 'bidirectional',
      status: 'connected',
      vendor_config: JSON.stringify({}),
      created_at: new Date(),
      updated_at: new Date(),
    }).onConflict(['tenant', 'id']).ignore();
    return provider;
  }

  async function seedRecurringGroupEntry(opts: {
    archived?: boolean;
    ownerShare?: 'read' | 'edit' | null;
    assignees?: string[];
  }) {
    await seedCalendar(groupCalendarId, { archived: opts.archived, ownerShare: opts.ownerShare });
    const entry = await ScheduleEntry.create(
      fixture.trx ?? db,
      tenant,
      {
        title: 'Weekly Team Standup',
        notes: 'Standup notes',
        scheduled_start: new Date('2026-10-01T14:00:00.000Z'),
        scheduled_end: new Date('2026-10-01T15:00:00.000Z'),
        status: 'scheduled',
        work_item_type: 'ad_hoc',
        calendar_id: groupCalendarId,
        is_recurring: true,
        recurrence_pattern: { frequency: 'weekly', interval: 1, count: 6, exceptions: [] },
      } as any,
      { assignedUserIds: opts.assignees ?? [otherEditor] }
    );
    const masterExternalId = `ext-master-${uuidv4().slice(0, 8)}`;
    await seedProvider(providerOwner);
    await scoped('calendar_event_mappings').insert({
      id: uuidv4(),
      tenant,
      calendar_provider_id: providerId,
      schedule_entry_id: entry.entry_id,
      external_event_id: masterExternalId,
      sync_status: 'synced',
      sync_direction: 'to_external',
      last_synced_at: new Date('2026-09-01T00:00:00.000Z'),
      alga_last_modified: entry.updated_at,
      external_last_modified: new Date('2026-09-01T00:00:00.000Z'),
      created_at: new Date(),
      updated_at: new Date(),
    });
    return { entryId: entry.entry_id, masterExternalId };
  }

  function parseExceptions(entry: any): any[] {
    if (!entry?.recurrence_pattern) return [];
    const pattern = typeof entry.recurrence_pattern === 'string'
      ? JSON.parse(entry.recurrence_pattern)
      : entry.recurrence_pattern;
    const legacy = Array.isArray(pattern?.exceptions) ? pattern.exceptions : [];
    const occurrence = Array.isArray(pattern?.occurrenceExceptions) ? pattern.occurrenceExceptions : [];
    return [...legacy, ...occurrence];
  }

  beforeAll(async () => {
    db = await createTestDbConnection();
    fixture.db = db;
    fixture.tenant = tenant;
    await db.migrate.latest({ directory: process.env.TEST_MIGRATIONS_DIR || 'migrations' });
    await tenantDb(db, tenant).unscoped('tenants', 'inbound calendar sync authz test fixture').insert({
      tenant,
      client_name: 'Inbound Sync Authz Tenant',
      email: 'inbound-sync@example.test',
      created_at: new Date(),
      updated_at: new Date(),
    }).onConflict('tenant').ignore();
  }, 120_000);

  afterAll(async () => {
    if (db) {
      await tenantDb(db, tenant).unscoped('tenants', 'cleanup inbound sync authz test').where({ tenant }).del();
      await db.destroy();
    }
  });

  beforeEach(async () => {
    fixture.trx = await db.transaction();
    fixture.canManageAllSchedules = false;
    fixture.providers.clear();
    fixture.events.clear();
    fixture.providerWrites.length = 0;

    await seedUser(providerOwner, 'owner@example.test');
    await seedUser(otherEditor, 'editor@example.test');
    await seedUser(unassignableCoworker, 'unassignable@example.test');
    await seedUser(assignableCoworker, 'assignable@example.test');

    // Grant providerOwner edit share on assignableCoworker's personal calendar (so providerOwner can assign them).
    const assignableCalId = uuidv4();
    await scoped('calendars').insert({
      tenant,
      calendar_id: assignableCalId,
      calendar_type: 'personal',
      owner_user_id: assignableCoworker,
      name: 'Assignable Personal',
      is_archived: false,
      created_at: new Date(),
      updated_at: new Date(),
    });
    await scoped('calendar_shares').insert({
      tenant,
      calendar_id: assignableCalId,
      grantee_type: 'user',
      grantee_id: providerOwner,
      access_level: 'edit',
      created_by: assignableCoworker,
    });

    // Wire provider & adapter stubs cleanly.
    vi.spyOn(CalendarProviderService.prototype, 'getProvider').mockImplementation(
      async (id: string) => fixture.providers.get(id) ?? null
    );
    vi.spyOn(CalendarProviderService.prototype, 'updateProviderStatus').mockResolvedValue(undefined as any);
    vi.spyOn(GoogleCalendarAdapter.prototype, 'connect').mockResolvedValue(undefined);
    vi.spyOn(GoogleCalendarAdapter.prototype, 'getEvent').mockImplementation(async (eventId: string) => {
      const ev = fixture.events.get(eventId);
      if (!ev) {
        throw Object.assign(new Error('Not found'), { status: 404 });
      }
      return structuredClone(ev);
    });
    vi.spyOn(GoogleCalendarAdapter.prototype, 'updateEvent').mockImplementation(async (id: string, ev: any) => {
      fixture.providerWrites.push({ op: 'update', id, event: structuredClone(ev) });
      const stored = { ...structuredClone(ev), id, updated: new Date().toISOString() };
      fixture.events.set(id, stored);
      return stored;
    });
    vi.spyOn(GoogleCalendarAdapter.prototype, 'createEvent').mockImplementation(async (ev: any) => {
      const id = `created-${uuidv4().slice(0, 6)}`;
      fixture.providerWrites.push({ op: 'create', id, event: structuredClone(ev) });
      const stored = { ...structuredClone(ev), id, updated: new Date().toISOString() };
      fixture.events.set(id, stored);
      return stored;
    });
    vi.spyOn(GoogleCalendarAdapter.prototype, 'deleteEvent').mockImplementation(async (id: string) => {
      fixture.providerWrites.push({ op: 'delete', id });
      fixture.events.delete(id);
    });

    service = new CalendarSyncService();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (fixture.trx) {
      await fixture.trx.rollback();
      fixture.trx = null;
    }
  });

  describe('T016: recurring occurrence cancel, exception, override, and unmapped delete respect revoked edit share & archived calendar', () => {
    it.each([
      { label: 'revoked edit share (read-only)', archived: false, ownerShare: 'read' as const },
      { label: 'archived group calendar', archived: true, ownerShare: 'edit' as const },
    ])('blocks occurrence cancel, exception, and unmapped occurrence delete when $label', async ({ archived, ownerShare }) => {
      const { entryId, masterExternalId } = await seedRecurringGroupEntry({ archived, ownerShare });
      const occStart = '2026-10-08T14:00:00.000Z';
      const occId = `${masterExternalId}_20261008T140000Z`;

      // 1. Cancelled occurrence
      fixture.events.set(occId, {
        id: occId,
        provider: 'google',
        title: 'Weekly Team Standup',
        start: { dateTime: occStart },
        end: { dateTime: '2026-10-08T15:00:00.000Z' },
        originalStartTime: { dateTime: occStart },
        recurringEventId: masterExternalId,
        instanceType: 'occurrence',
        status: 'cancelled',
        updated: new Date().toISOString(),
      });
      const cancelRes = await service.syncExternalEventToSchedule(occId, providerId, true);
      expect(cancelRes.skipped).toBe(true);
      expect(parseExceptions(await ScheduleEntry.get(fixture.trx!, tenant, entryId))).toHaveLength(0);

      // 2. Moved/edited occurrence exception
      fixture.events.set(occId, {
        id: occId,
        provider: 'google',
        title: 'Hijacked Exception Title',
        start: { dateTime: '2026-10-08T16:00:00.000Z' },
        end: { dateTime: '2026-10-08T17:00:00.000Z' },
        originalStartTime: { dateTime: occStart },
        recurringEventId: masterExternalId,
        instanceType: 'exception',
        status: 'confirmed',
        updated: new Date().toISOString(),
      });
      const excRes = await service.syncExternalEventToSchedule(occId, providerId, true);
      expect(excRes.skipped).toBe(true);
      expect(parseExceptions(await ScheduleEntry.get(fixture.trx!, tenant, entryId))).toHaveLength(0);
      const entriesCount = await scoped('schedule_entries').count<{ count: string }>('* as count').first();
      expect(Number(entriesCount?.count)).toBe(1);

      // 3. Unmapped external occurrence delete
      fixture.events.set(occId, {
        id: occId,
        provider: 'google',
        recurringEventId: masterExternalId,
        originalStartTime: { dateTime: occStart },
        status: 'cancelled',
      });
      const delRes = await service.handleInboundExternalDelete(occId, providerId);
      expect(delRes.skipped).toBe(true);
      expect(parseExceptions(await ScheduleEntry.get(fixture.trx!, tenant, entryId))).toHaveLength(0);
    });

    it('applies occurrence exception and cancel when edit access is intact on active calendar', async () => {
      const { entryId, masterExternalId } = await seedRecurringGroupEntry({ archived: false, ownerShare: 'edit' });
      const occStart = '2026-10-08T14:00:00.000Z';
      const occId = `${masterExternalId}_20261008T140000Z`;

      fixture.events.set(occId, {
        id: occId,
        provider: 'google',
        title: 'Rescheduled Standup',
        start: { dateTime: '2026-10-08T16:00:00.000Z' },
        end: { dateTime: '2026-10-08T17:00:00.000Z' },
        originalStartTime: { dateTime: occStart },
        recurringEventId: masterExternalId,
        instanceType: 'exception',
        status: 'confirmed',
        updated: new Date().toISOString(),
      });
      const excRes = await service.syncExternalEventToSchedule(occId, providerId, true);
      expect(excRes.success).toBe(true);
      expect(excRes.skipped).not.toBe(true);
      expect(parseExceptions(await ScheduleEntry.get(fixture.trx!, tenant, entryId)).length).toBeGreaterThanOrEqual(1);
    });
  });

  describe('T017: inbound attendee email and alga-assigned-user-ids enforce canAssignUser on added assignees', () => {
    it('preserves authorized assignee set when external event adds an unassignable coworker, and allows adding an assignable coworker', async () => {
      await seedCalendar(groupCalendarId, { archived: false, ownerShare: 'edit' });
      const entry = await ScheduleEntry.create(
        fixture.trx!,
        tenant,
        {
          title: 'Initial Title',
          notes: 'Initial notes',
          scheduled_start: new Date('2026-10-02T10:00:00.000Z'),
          scheduled_end: new Date('2026-10-02T11:00:00.000Z'),
          status: 'scheduled',
          work_item_type: 'ad_hoc',
          calendar_id: groupCalendarId,
        } as any,
        { assignedUserIds: [providerOwner] }
      );
      const extId = `ext-assign-${uuidv4().slice(0, 8)}`;
      await seedProvider(providerOwner);
      await scoped('calendar_event_mappings').insert({
        id: uuidv4(),
        tenant,
        calendar_provider_id: providerId,
        schedule_entry_id: entry.entry_id,
        external_event_id: extId,
        sync_status: 'synced',
        sync_direction: 'to_external',
        last_synced_at: new Date('2026-09-01T00:00:00.000Z'),
        alga_last_modified: entry.updated_at,
        external_last_modified: new Date('2026-09-01T00:00:00.000Z'),
        created_at: new Date(),
        updated_at: new Date(),
      });

      // 1. External event attempts to add unassignableCoworker via attendee email & alga-assigned-user-ids.
      fixture.events.set(extId, {
        id: extId,
        provider: 'google',
        title: 'Updated Title Without Unauthorized Assignee',
        description: 'Updated description',
        start: { dateTime: '2026-10-02T10:00:00.000Z' },
        end: { dateTime: '2026-10-02T11:00:00.000Z' },
        attendees: [
          { email: 'owner@example.test' },
          { email: 'unassignable@example.test' },
        ],
        extendedProperties: {
          private: {
            'alga-assigned-user-ids': JSON.stringify([providerOwner, unassignableCoworker]),
          },
        },
        status: 'confirmed',
        updated: new Date(Date.now() + 60_000).toISOString(),
      });

      const res1 = await service.syncExternalEventToSchedule(extId, providerId, true);
      expect(res1.success).toBe(true);
      const updated1 = await ScheduleEntry.get(fixture.trx!, tenant, entry.entry_id);
      expect(updated1?.title).toBe('Updated Title Without Unauthorized Assignee');
      const assignees1 = await scoped('schedule_entry_assignees')
        .where({ entry_id: entry.entry_id })
        .pluck('user_id');
      expect(assignees1).toEqual([providerOwner]);
      expect(assignees1).not.toContain(unassignableCoworker);

      const mapping1 = await scoped('calendar_event_mappings').where({ external_event_id: extId }).first();
      expect(String(mapping1.sync_error_message ?? '')).toMatch(/assignee/i);

      // 2. External event adds assignableCoworker (who granted edit share to providerOwner) -> succeeds.
      fixture.events.set(extId, {
        id: extId,
        provider: 'google',
        title: 'Updated Title With Assignable Coworker',
        description: 'Updated description',
        start: { dateTime: '2026-10-02T10:00:00.000Z' },
        end: { dateTime: '2026-10-02T11:00:00.000Z' },
        attendees: [
          { email: 'owner@example.test' },
          { email: 'assignable@example.test' },
        ],
        status: 'confirmed',
        updated: new Date(Date.now() + 120_000).toISOString(),
      });

      const res2 = await service.syncExternalEventToSchedule(extId, providerId, true);
      expect(res2.success).toBe(true);
      const assignees2 = (await scoped('schedule_entry_assignees')
        .where({ entry_id: entry.entry_id })
        .pluck('user_id')).sort();
      expect(assignees2).toEqual([providerOwner, assignableCoworker].sort());
    });
  });

  describe('T018: resolveConflict (merge, alga, external) & conflict entry protection', () => {
    async function seedConflictMapping(opts: { archived?: boolean; ownerShare?: 'read' | 'edit' | null; status?: string }) {
      await seedCalendar(groupCalendarId, { archived: opts.archived, ownerShare: opts.ownerShare });
      await seedCalendar(otherUneditableCalendarId, { archived: false, ownerShare: 'read' });
      const entry = await ScheduleEntry.create(
        fixture.trx!,
        tenant,
        {
          title: 'Alga Conflict Title',
          notes: 'Alga Conflict Notes',
          scheduled_start: new Date('2026-10-05T10:00:00.000Z'),
          scheduled_end: new Date('2026-10-05T11:00:00.000Z'),
          status: 'scheduled',
          work_item_type: 'ad_hoc',
          calendar_id: groupCalendarId,
        } as any,
        { assignedUserIds: [otherEditor] }
      );
      const mappingId = uuidv4();
      const extId = `ext-conflict-${uuidv4().slice(0, 8)}`;
      await seedProvider(providerOwner);
      await scoped('calendar_event_mappings').insert({
        id: mappingId,
        tenant,
        calendar_provider_id: providerId,
        schedule_entry_id: entry.entry_id,
        external_event_id: extId,
        sync_status: opts.status ?? 'conflict',
        sync_direction: 'to_external',
        last_synced_at: new Date('2026-09-01T00:00:00.000Z'),
        alga_last_modified: new Date('2026-09-01T00:00:00.000Z'),
        external_last_modified: new Date('2026-09-01T00:00:00.000Z'),
        created_at: new Date(),
        updated_at: new Date(),
      });
      fixture.events.set(extId, {
        id: extId,
        provider: 'google',
        title: 'External Conflict Title',
        description: 'External Conflict Notes',
        start: { dateTime: '2026-10-05T12:00:00.000Z' },
        end: { dateTime: '2026-10-05T13:00:00.000Z' },
        status: 'confirmed',
        updated: new Date(Date.now() + 60_000).toISOString(),
      });
      return { entryId: entry.entry_id, mappingId, extId };
    }

    it.each([
      { label: 'revoked edit share', archived: false, ownerShare: 'read' as const },
      { label: 'archived calendar', archived: true, ownerShare: 'edit' as const },
    ])('rejects resolveConflict merge, alga, and external when $label (no DB or provider writes)', async ({ archived, ownerShare }) => {
      const { entryId, mappingId } = await seedConflictMapping({ archived, ownerShare });

      for (const resolution of ['merge', 'alga', 'external'] as const) {
        const res = await service.resolveConflict(
          mappingId,
          resolution,
          resolution === 'merge' ? { title: 'Tampered Merge' } : undefined
        );
        expect(res.success).toBe(false);
      }

      const entry = await ScheduleEntry.get(fixture.trx!, tenant, entryId);
      expect(entry?.title).toBe('Alga Conflict Title');
      const mapping = await scoped('calendar_event_mappings').where({ id: mappingId }).first();
      expect(mapping.sync_status).toBe('conflict');
      expect(fixture.providerWrites).toHaveLength(0);
    });

    it('prevents a non-editor from forcing a synced mapping into conflict state', async () => {
      const { entryId, mappingId, extId } = await seedConflictMapping({
        archived: false,
        ownerShare: 'read',
        status: 'synced',
      });
      // Advance Alga entry updated_at so detectConflict would trigger if called before authz.
      await scoped('schedule_entries')
        .where({ entry_id: entryId })
        .update({ updated_at: new Date(Date.now() + 30_000) });

      const res = await service.syncExternalEventToSchedule(extId, providerId, false);
      expect(res.skipped).toBe(true);
      const mapping = await scoped('calendar_event_mappings').where({ id: mappingId }).first();
      expect(mapping.sync_status).toBe('synced');
    });

    it('enforces mergeData allow-list, target calendar, and assignee authorization for a current editor and allows valid alga/external/merge', async () => {
      const { entryId, mappingId, extId } = await seedConflictMapping({ archived: false, ownerShare: 'edit' });

      // Unauthorized added assignee in mergeData is rejected.
      const badAssigneeRes = await service.resolveConflict(mappingId, 'merge', {
        title: 'Bad Assignee Merge',
        assigned_user_ids: [otherEditor, unassignableCoworker],
      } as any);
      expect(badAssigneeRes.success).toBe(false);

      // Uneditable target calendar in mergeData is rejected.
      const badCalendarRes = await service.resolveConflict(mappingId, 'merge', {
        title: 'Bad Calendar Merge',
        calendar_id: otherUneditableCalendarId,
      } as any);
      expect(badCalendarRes.success).toBe(false);

      // Non-allow-listed fields (work_item_id, work_item_type, is_private on group calendar) are ignored.
      const forgedWorkItemId = uuidv4();
      const mergeOk = await service.resolveConflict(mappingId, 'merge', {
        title: 'Safe Merged Title',
        work_item_id: forgedWorkItemId,
        work_item_type: 'ticket',
        is_private: true,
      } as any);
      expect(mergeOk.success).toBe(true);
      const mergedEntry = await ScheduleEntry.get(fixture.trx!, tenant, entryId);
      expect(mergedEntry?.title).toBe('Safe Merged Title');
      expect(mergedEntry?.work_item_id).toBeNull();
      expect(mergedEntry?.work_item_type).toBe('ad_hoc');
      expect(mergedEntry?.is_private).toBe(false);

      // Re-open conflict and verify 'alga' and 'external' resolutions succeed for current editor.
      await scoped('calendar_event_mappings').where({ id: mappingId }).update({ sync_status: 'conflict' });
      const algaOk = await service.resolveConflict(mappingId, 'alga');
      expect(algaOk.success).toBe(true);

      await scoped('calendar_event_mappings').where({ id: mappingId }).update({ sync_status: 'conflict' });
      fixture.events.set(extId, {
        id: extId,
        provider: 'google',
        title: 'External Conflict Title',
        description: 'External Conflict Notes',
        start: { dateTime: '2026-10-05T12:00:00.000Z' },
        end: { dateTime: '2026-10-05T13:00:00.000Z' },
        status: 'confirmed',
        updated: new Date(Date.now() + 120_000).toISOString(),
      });
      const extOk = await service.resolveConflict(mappingId, 'external');
      expect(extOk.success).toBe(true);
      const afterExt = await ScheduleEntry.get(fixture.trx!, tenant, entryId);
      expect(afterExt?.title).toBe('External Conflict Title');
    });
  });

  describe('inbound edit and delete against the provider owner\'s own read scope', () => {
    async function assignBundle(
      baseline: 'open' | 'closed',
      rule: { resourceType: string; templateKey: string; config: Record<string, unknown> }
    ) {
      const trx = fixture.trx!;
      const created = await createAuthorizationBundle(trx, {
        tenant,
        name: `SyncBundle-${uuidv4()}`,
        actorUserId: providerOwner,
      });
      await upsertBundleRule(trx, {
        tenant,
        bundleId: created.bundleId,
        revisionId: created.revisionId,
        action: 'read',
        actorUserId: providerOwner,
        ...rule,
      });
      await publishBundleRevision(trx as any, {
        tenant,
        bundleId: created.bundleId,
        revisionId: created.revisionId,
        baseline,
        actorUserId: providerOwner,
      });
      await createBundleAssignment(trx, {
        tenant,
        bundleId: created.bundleId,
        targetType: 'user',
        targetId: providerOwner,
        actorUserId: providerOwner,
      });
    }

    async function seedMappedEntry(work: { work_item_type: string; work_item_id?: string }) {
      const entry = await ScheduleEntry.create(
        fixture.trx!,
        tenant,
        {
          title: 'Stored Title',
          notes: 'Stored notes',
          scheduled_start: new Date('2026-10-02T10:00:00.000Z'),
          scheduled_end: new Date('2026-10-02T11:00:00.000Z'),
          status: 'scheduled',
          ...work,
        } as any,
        { assignedUserIds: [providerOwner] }
      );
      const externalId = `ext-own-${uuidv4().slice(0, 8)}`;
      await seedProvider(providerOwner);
      await scoped('calendar_event_mappings').insert({
        id: uuidv4(),
        tenant,
        calendar_provider_id: providerId,
        schedule_entry_id: entry.entry_id,
        external_event_id: externalId,
        sync_status: 'synced',
        sync_direction: 'to_external',
        last_synced_at: new Date('2026-09-01T00:00:00.000Z'),
        alga_last_modified: entry.updated_at,
        external_last_modified: new Date('2026-09-01T00:00:00.000Z'),
        created_at: new Date(),
        updated_at: new Date(),
      });
      fixture.events.set(externalId, {
        id: externalId,
        provider: 'google',
        title: 'Edited Outside',
        description: 'Edited notes',
        start: { dateTime: '2026-10-02T12:00:00.000Z' },
        end: { dateTime: '2026-10-02T13:00:00.000Z' },
        status: 'confirmed',
        updated: new Date(Date.now() + 60_000).toISOString(),
      });
      return { entryId: entry.entry_id, externalId };
    }

    const stored = (entryId: string) => scoped('schedule_entries').where({ entry_id: entryId }).first();

    it(
      'accepts an edit and a delete of an own clientless entry under a closed bundle',
      async () => {
        const { entryId, externalId } = await seedMappedEntry({ work_item_type: 'ad_hoc' });
        await assignBundle('closed', {
          resourceType: 'document',
          templateKey: 'selected_clients',
          config: { selectedClientIds: [uuidv4()] },
        });

        const edited = await service.syncExternalEventToSchedule(externalId, providerId, true);
        expect(edited.success).toBe(true);
        expect(edited.skipped).not.toBe(true);
        expect((await stored(entryId)).title).toBe('Edited Outside');

        fixture.events.delete(externalId);
        const deleted = await service.handleInboundExternalDelete(externalId, providerId);
        expect(deleted.success).toBe(true);
        expect(deleted.skipped).not.toBe(true);
        expect(await stored(entryId)).toBeUndefined();
      }
    );

    it('refuses an edit and a delete of a masked ticket entry and writes nothing masked back', async () => {
      const clientInScope = await createClient(fixture.trx! as any, tenant, 'Sync In Scope');
      const clientOutOfScope = await createClient(fixture.trx! as any, tenant, 'Sync Out Of Scope');
      const ticketId = uuidv4();
      await scoped('tickets').insert({
        tenant,
        ticket_id: ticketId,
        ticket_number: `T-${ticketId.slice(0, 8)}`,
        title: 'Out of scope ticket',
        client_id: clientOutOfScope,
      });
      const { entryId, externalId } = await seedMappedEntry({ work_item_type: 'ticket', work_item_id: ticketId });
      await assignBundle('open', {
        resourceType: 'ticket',
        templateKey: 'selected_clients',
        config: { selectedClientIds: [clientInScope] },
      });
      const before = await stored(entryId);

      const edited = await service.syncExternalEventToSchedule(externalId, providerId, true);
      expect(edited.skipped).toBe(true);
      expect(await stored(entryId)).toEqual(before);
      // The refusal must not answer with the entry's own title and notes.
      expect(fixture.providerWrites).toEqual([]);

      fixture.events.delete(externalId);
      const deleted = await service.handleInboundExternalDelete(externalId, providerId);
      // The refused delete only unlinks the provider's copy: the entry itself stays as it was.
      expect(deleted.success).toBe(true);
      expect(await scoped('calendar_event_mappings').where({ external_event_id: externalId }).first()).toBeUndefined();
      expect(await stored(entryId)).toEqual(before);
      expect(before.title).toBe('Stored Title');
      expect(before.work_item_id).toBe(ticketId);
    });

    it('exports only entries the provider owner can view', async () => {
      const clientInScope = await createClient(fixture.trx! as any, tenant, 'Export In Scope');
      const clientOutOfScope = await createClient(fixture.trx! as any, tenant, 'Export Out Of Scope');
      const createTicket = async (clientId: string) => {
        const ticketId = uuidv4();
        await scoped('tickets').insert({
          tenant,
          ticket_id: ticketId,
          ticket_number: `T-${ticketId.slice(0, 8)}`,
          title: 'Export ticket',
          client_id: clientId,
        });
        return ticketId;
      };
      const masked = await seedMappedEntry({ work_item_type: 'ticket', work_item_id: await createTicket(clientOutOfScope) });
      const readable = await seedMappedEntry({ work_item_type: 'ticket', work_item_id: await createTicket(clientInScope) });
      const own = await seedMappedEntry({ work_item_type: 'ad_hoc' });
      await scoped('calendar_event_mappings').where({ calendar_provider_id: providerId }).del();
      await assignBundle('open', {
        resourceType: 'ticket',
        templateKey: 'selected_clients',
        config: { selectedClientIds: [clientInScope] },
      });

      const maskedResult = await service.syncScheduleEntryToExternal(masked.entryId, providerId, true);
      expect(maskedResult).toMatchObject({ success: true, skipped: true });
      expect(fixture.providerWrites).toEqual([]);
      expect(await scoped('calendar_event_mappings').where({ schedule_entry_id: masked.entryId }).first()).toBeUndefined();

      for (const { entryId } of [readable, own]) {
        const result = await service.syncScheduleEntryToExternal(entryId, providerId, true);
        expect(result.success).toBe(true);
        expect(result.skipped).not.toBe(true);
      }
      expect(fixture.providerWrites).toHaveLength(2);
    });
  });

  describe('T019: stale CalendarSyncService copies are not imported by production code', () => {
    it('confirms stale CalendarSyncService copies have zero production imports', () => {
      const repoRoot = path.resolve(process.cwd(), '..');
      const output = execFileSync(
        'git',
        ['grep', '-n', 'services/calendar/CalendarSyncService'],
        { cwd: repoRoot, encoding: 'utf8' }
      );
      const lines = output
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean);

      const nonLiveProductionImports = lines.filter((line) => {
        // Ignore live ee/packages/calendar references
        if (line.includes('@alga-psa/ee-calendar/lib/services/calendar/CalendarSyncService')) return false;
        if (line.includes('ee/packages/calendar/src/lib/services/calendar/CalendarSyncService')) return false;
        // Ignore tests, plans, docs, and static schema contract strings
        const filePath = line.split(':')[0] ?? '';
        if (filePath.includes('/test/') || filePath.includes('.test.') || filePath.includes('/tests/')) return false;
        if (filePath.startsWith('ee/docs/') || filePath.startsWith('docs/')) return false;
        if (filePath.endsWith('workerSchemaEvents.ts')) return false;
        return line.includes('import') || line.includes('require(');
      });

      expect(nonLiveProductionImports).toEqual([]);
    });
  });
});
