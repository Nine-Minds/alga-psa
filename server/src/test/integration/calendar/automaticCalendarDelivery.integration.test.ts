import express from 'express';
import type { Server } from 'node:http';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { formatInTimeZone } from 'date-fns-tz';
import { rrulestr } from 'rrule';
import { EmulatorHost } from '@alga-psa/emulator-host';
import msgraph from '@alga-psa/emulator-msgraph';
import type { Knex } from 'knex';
import { IEditScope, type CalendarProviderConfig, type IScheduleEntry, type IUserWithRoles } from '@alga-psa/types';
import { runWithApiKeyUser } from '@alga-psa/auth';
import { parseCalendarDateTime } from '@alga-psa/core';
import { runWithTenant, tenantDb } from '@alga-psa/db';
import { deleteScheduleEntry, getScheduleEntries } from '@alga-psa/scheduling/actions/scheduleActions';
import { createTestDbConnection, dropCalendarDeliveryTestDatabase } from '../../../../test-utils/dbConfig';
import { createTenant, createUser } from '../../../../test-utils/testDataFactory';
import ScheduleEntry, { expandScheduleEntryOccurrences } from '@alga-psa/shared/models/scheduleEntry';
import { scanScheduleReminders, selectScheduleReminderTenants } from '../../../lib/jobs/handlers/scheduleReminderScanHandler';
import { recoverOutlookWeekStartBatch } from '../../../lib/jobs/outlookWeekStartRecovery';

const fixture = vi.hoisted(() => ({
  db: null as Knex | null,
  tenant: '',
  providers: [] as CalendarProviderConfig[],
}));
vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...await importOriginal<typeof import('@alga-psa/db')>(),
  createTenantKnex: async () => ({ knex: fixture.db, tenant: fixture.tenant }),
}));
vi.mock('@alga-psa/ee-calendar/lib/services/calendar/CalendarProviderService', () => ({
  CalendarProviderService: class {
    async getProviders() { return fixture.providers; }
    async getProvider(id: string) { return fixture.providers.find(provider => provider.id === id) ?? null; }
    async updateProvider() { return undefined; }
    async updateProviderStatus() { return undefined; }
  },
}));
vi.mock('@alga-psa/core/logger', () => ({ default: { info() {}, warn() {}, debug() {}, error() {} } }));

import { getEventBus } from '@alga-psa/event-bus';
import { publishWorkflowEvent } from '@alga-psa/event-bus/publishers';
import { buildScheduleEntryCreatedPayload } from '@alga-psa/workflow-streams';
import { registerSearchIndexSubscriber, unregisterSearchIndexSubscriber } from '../../../lib/eventBus/subscribers/searchIndexSubscriber';
import { registerCalendarSyncSubscriber, unregisterCalendarSyncSubscriber } from '@alga-psa/ee-calendar/lib/eventBus/subscribers/calendarSyncSubscriber';
import { GoogleCalendarAdapter } from '@alga-psa/ee-calendar/lib/services/calendar/providers/GoogleCalendarAdapter';
import { MicrosoftCalendarAdapter } from '@alga-psa/ee-calendar/lib/services/calendar/providers/MicrosoftCalendarAdapter';
import { CalendarSyncService } from '@alga-psa/ee-calendar/lib/services/calendar/CalendarSyncService';
import { mapExternalEventToScheduleEntry } from '@alga-psa/ee-calendar/lib/utils/calendar/eventMapping';
import { convertRecurrenceLinesToPattern } from '@alga-psa/ee-calendar/lib/utils/calendar/recurrenceConverter';
import { generateMicrosoftCalendarAuthUrl } from '@alga-psa/ee-calendar/lib/utils/calendar/oauthHelpers';

let db: Knex;
let dbName: string;
let googleServer: Server;
let graphHost: EmulatorHost;
let graphBase: string;
let graphControl: string;
const googleEvents = new Map<string, any>();
const googleWrites: Array<{ method: string; eventId: string }> = [];
const tenant = randomUUID();
const userId = randomUUID();
const calendarId = randomUUID();
const channel = `calendar-delivery-${randomUUID()}`;
const routePrefix = `calendar-delivery-test:${randomUUID()}:`;
const entryTitle = 'Quarterly maintenance window';
const calendarName = 'Operations rotation';
let failGraphDeleteFor: string | undefined;
let failGraphPropertyFor: string | undefined;
let failGraphReadFor: string | undefined;
let holdGraphMasterRead: { id: string; opened: (isOpen: () => boolean) => void; release: Promise<void> } | undefined;
const graphMasterReads: string[] = [];

/** Validate the timed wire format and expand independently of Alga's schedule recurrence. */
function googleTimedStarts(event: any, from: string, through: string): Date[] {
  const rules = event.recurrence as string[];
  const [rule, ...exdates] = rules;
  if (!/^RRULE:FREQ=/.test(rule) || /;EXDATE=/.test(rule) ||
    /;UNTIL=(?!\d{8}T\d{6}Z(?:;|$))/.test(rule) ||
    (/;COUNT=/.test(rule) && /;UNTIL=/.test(rule)) ||
    exdates.some((line) => !/^EXDATE:\d{8}T\d{6}Z(?:,\d{8}T\d{6}Z)*$/.test(line))) {
    throw new Error('Invalid timed recurrence');
  }
  const fromCompact = (value: string) => Date.parse(value.replace(/^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/, '$1-$2-$3T$4:$5:$6Z'));
  const excluded = new Set(exdates.flatMap((line) => line.slice('EXDATE:'.length).split(',')).map(fromCompact));
  const anchor = parseCalendarDateTime(event.start.dateTime, event.start.timeZone);
  const wall = formatInTimeZone(anchor, event.start.timeZone, "yyyy-MM-dd'T'HH:mm:ss");
  const cutoff = /;UNTIL=(\d{8}T\d{6}Z)/.exec(rule)?.[1];
  const last = cutoff ? Math.min(fromCompact(cutoff), Date.parse(through)) : Date.parse(through);
  const floating = rrulestr(rule.replace(/;UNTIL=[^;]+/, ''), { dtstart: new Date(wall + 'Z') });
  return floating.between(new Date(Date.parse(from) - 86_400_000), new Date(last + 86_400_000), true)
    .map((slot) => parseCalendarDateTime(slot.toISOString().slice(0, 19), event.start.timeZone))
    .filter((slot) => +slot >= Date.parse(from) && +slot <= last && !excluded.has(+slot));
}

async function postControl(path: string, body: Record<string, unknown> = {}) {
  const response = await fetch(`${graphControl}/control/msgraph/${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  expect(response.ok).toBe(true);
  const result = await response.json();
  expect(result.ok).toBe(true);
  return result.result;
}

beforeAll(async () => {
  // This uniquely named database is created by the test helper and dropped in afterAll.
  dbName = `calendar_delivery_test_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  db = await createTestDbConnection({ databaseName: dbName, runSeeds: false, migrationsDir: new URL('../../../../migrations', import.meta.url).pathname });
  fixture.db = db;
  fixture.tenant = tenant;

  const google = express();
  google.use(express.json());
  google.use(express.urlencoded({ extended: false }));
  google.post('/token', (req, res) => {
    if (req.body.grant_type !== 'refresh_token' || req.body.refresh_token !== 'local-calendar-refresh') return res.status(400).json({ error: 'invalid_grant' });
    res.json({ access_token: 'local-calendar-access', refresh_token: 'local-calendar-refresh', expires_in: 3600, token_type: 'Bearer' });
  });
  google.use('/calendar', (req, res, next) => req.header('authorization') === 'Bearer local-calendar-access' ? next() : res.status(401).end());
  google.get('/calendar/v3/calendars/:calendarId/events/:eventId/instances', (req, res) => {
    const event = googleEvents.get(req.params.eventId);
    if (!event) return res.status(404).end();
    return res.json({ items: googleTimedStarts(event, String(req.query.timeMin), String(req.query.timeMax)).map((start) => ({
      start: { dateTime: start.toISOString(), timeZone: event.start.timeZone },
      recurringEventId: event.id,
    })) });
  });
  google.all(['/calendar/v3/calendars/:calendarId/events', '/calendar/v3/calendars/:calendarId/events/:eventId'], (req, res) => {
    if (req.method === 'POST') {
      const event = { ...req.body, id: randomUUID(), calendarId: req.params.calendarId, status: 'confirmed', updated: new Date().toISOString() };
      googleEvents.set(event.id, event);
      googleWrites.push({ method: req.method, eventId: event.id });
      return res.json(event);
    }
    const eventId = String(req.params.eventId);
    const event = googleEvents.get(eventId);
    if (!event) return res.status(404).json({ error: { message: 'Not found' } });
    if (req.method === 'PUT') {
      const updated = { ...event, ...req.body, id: eventId, updated: new Date().toISOString() };
      if (updated.start.dateTime && updated.recurrence?.length) {
        try {
          const start = parseCalendarDateTime(updated.start.dateTime, updated.start.timeZone);
          googleTimedStarts(updated, start.toISOString(), start.toISOString());
        } catch {
          return res.status(400).json({ error: { code: 400, message: 'Invalid timed recurrence' } });
        }
      }
      googleEvents.set(eventId, updated);
      googleWrites.push({ method: req.method, eventId });
      return res.json(updated);
    }
    if (req.method === 'DELETE') {
      googleEvents.delete(eventId);
      googleWrites.push({ method: req.method, eventId });
      return res.status(204).end();
    }
    return res.json(event);
  });
  googleServer = await new Promise<Server>(resolve => {
    const server = google.listen(0, '127.0.0.1', () => resolve(server));
  });
  const googlePort = (googleServer.address() as any).port;
  vi.stubEnv('GOOGLE_CALENDAR_API_ROOT_URL', `http://127.0.0.1:${googlePort}/`);
  vi.stubEnv('GOOGLE_OAUTH_TOKEN_URL', `http://127.0.0.1:${googlePort}/token`);

  graphHost = new EmulatorHost({
    emulators: [{
      ...msgraph,
      wire(router, core, env) {
        router.use(express.json());
        router.get('/v1.0/me/calendar/events/:eventId', (req, res, next) => {
          graphMasterReads.push(req.params.eventId);
          if (req.params.eventId === failGraphReadFor) {
            return res.status(503).json({ error: { code: 'ServiceUnavailable' } });
          }
          if (req.params.eventId === holdGraphMasterRead?.id) {
            holdGraphMasterRead.opened(() => !res.writableEnded && !res.destroyed);
            void holdGraphMasterRead.release.then(next);
            return;
          }
          next();
        });
        router.delete('/v1.0/me/calendar/events/:eventId', (req, res, next) => {
          if (failGraphDeleteFor && req.params.eventId.startsWith(`${failGraphDeleteFor}_`)) {
            return res.status(503).json({ error: { code: 'ServiceUnavailable' } });
          }
          next();
        });
        router.patch('/v1.0/me/calendar/events/:eventId', (req, res, next) => {
          if (req.params.eventId === failGraphPropertyFor && req.body.singleValueExtendedProperties) {
            return res.status(503).json({ error: { code: 'ServiceUnavailable' } });
          }
          next();
        });
        msgraph.wire(router, core, env);
      },
    }], controlPort: 0, ports: { msgraph: 0 },
  });
  const graph = await graphHost.start();
  graphBase = `http://127.0.0.1:${graph.ports.msgraph}`;
  graphControl = `http://127.0.0.1:${graph.controlPort}`;
  vi.stubEnv('MICROSOFT_LOGIN_BASE_URL', `${graphBase}/`);
  vi.stubEnv('MICROSOFT_GRAPH_BASE_URL', `${graphBase}/v1.0/`);
  await postControl('seed/client', { clientId: 'delivery-client', clientSecret: 'delivery-secret' });
  const authUrl = await generateMicrosoftCalendarAuthUrl({ clientId: 'delivery-client', redirectUri: 'http://localhost/calendar-callback', state: 'delivery-state', tenantId: 'common' });
  const auth = await fetch(authUrl, { redirect: 'manual' });
  const callback = new URL(auth.headers.get('location')!);
  const tokenResponse = await fetch(`${graphBase}/common/oauth2/v2.0/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ client_id: 'delivery-client', client_secret: 'delivery-secret', grant_type: 'authorization_code', code: callback.searchParams.get('code')!, redirect_uri: 'http://localhost/calendar-callback' }) });
  expect(tokenResponse.ok).toBe(true);
  const graphTokens = await tokenResponse.json();

  await db('tenants').insert({ tenant, client_name: 'Automatic calendar delivery fixture', email: `${tenant}@example.test`, created_at: new Date(), updated_at: new Date() });
  await db('users').insert({ tenant, user_id: userId, username: `delivery-${userId.slice(0, 8)}`, email: `${userId}@example.test`, user_type: 'internal', hashed_password: 'unused', created_at: new Date(), updated_at: new Date() });
  await db('calendars').insert({ tenant, calendar_id: calendarId, calendar_type: 'group', name: calendarName, is_archived: false, created_at: new Date(), updated_at: new Date() });
  const entry = await ScheduleEntry.create(db, tenant, {
    title: entryTitle, notes: 'Bring the replacement router.', scheduled_start: new Date('2026-10-02T14:00:00Z'), scheduled_end: new Date('2026-10-02T15:00:00Z'),
    status: 'scheduled', work_item_type: 'ad_hoc', calendar_id: calendarId,
  } as any, { assignedUserIds: [userId] });
  (globalThis as any).__calendarDeliveryEntryId = entry.entry_id;
  fixture.providers = [
    {
      id: randomUUID(), tenant, user_id: userId, provider_type: 'google', provider_name: 'Fixture Google', calendar_id: 'primary',
      is_active: true, active: true, sync_direction: 'bidirectional', status: 'connected', connection_status: 'connected', name: 'Fixture Google',
      created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
      provider_config: { clientId: 'shared-calendar-fixture', clientSecret: 'local-calendar-fixture-secret', accessToken: 'local-calendar-access', refreshToken: 'local-calendar-refresh', tokenExpiresAt: new Date(Date.now() + 3600000).toISOString(), apiRoot: `http://127.0.0.1:${googlePort}/`, tokenEndpoint: `http://127.0.0.1:${googlePort}/token` },
    } as any,
    {
      id: randomUUID(), tenant, user_id: userId, provider_type: 'microsoft', provider_name: 'Fixture Outlook', calendar_id: 'calendar',
      is_active: true, active: true, sync_direction: 'bidirectional', status: 'connected', connection_status: 'connected', name: 'Fixture Outlook',
      created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
      provider_config: { clientId: 'delivery-client', clientSecret: 'delivery-secret', accessToken: graphTokens.access_token, refreshToken: graphTokens.refresh_token, tokenExpiresAt: new Date(Date.now() + Number(graphTokens.expires_in) * 1000).toISOString() },
    } as any,
  ];
  vi.stubEnv('REDIS_PREFIX', routePrefix);
  vi.stubEnv('REDIS_STREAM_BLOCKING_TIMEOUT', '100');
  vi.stubEnv('SEARCH_INDEX_LIVE', 'true');
  await registerCalendarSyncSubscriber();
  await registerSearchIndexSubscriber();
});

afterAll(async () => {
  await unregisterCalendarSyncSubscriber();
  await unregisterSearchIndexSubscriber();
  await getEventBus().close();
  vi.unstubAllEnvs();
  if (googleServer) await new Promise<void>(resolve => googleServer.close(() => resolve()));
  await graphHost?.stop();
  await db?.destroy();
  if (dbName) await dropCalendarDeliveryTestDatabase(dbName);
});

it('delivers an EventBus schedule event through the real subscriber and sync service to both providers', async () => {
  const bus = getEventBus();
  await registerCalendarSyncSubscriber(channel);
  const entryId = (globalThis as any).__calendarDeliveryEntryId as string;
  await bus.publish({ eventType: 'SCHEDULE_ENTRY_CREATED', payload: { tenantId: tenant, userId, entryId, changes: { assignedUserIds: [userId] } } } as any, { channel, strict: true });

  await expect.poll(async () => db('calendar_event_mappings').where({ tenant, schedule_entry_id: entryId }).count('* as count').first().then(row => Number(row?.count)), { timeout: 15000 }).toBe(2);
  const mappings = await db('calendar_event_mappings').where({ tenant, schedule_entry_id: entryId });
  expect(mappings).toHaveLength(2);
  const googleMapping = mappings.find(mapping => mapping.calendar_provider_id === fixture.providers[0].id);
  const graphMapping = mappings.find(mapping => mapping.calendar_provider_id === fixture.providers[1].id);
  const googleEvent = googleEvents.get(googleMapping!.external_event_id);
  expect(googleEvent).toMatchObject({ summary: entryTitle, description: expect.stringContaining(`[Alga calendar: ${calendarName}]`) });
  expect(googleEvent.description).toContain('Bring the replacement router.');
  const graphResponse = await fetch(`${graphControl}/control/msgraph/state/calendar-events`);
  expect(graphResponse.ok).toBe(true);
  const graphEvents = (await graphResponse.json()).result;
  const graphEvent = graphEvents.find((event: { id: string }) => event.id === graphMapping!.external_event_id);
  expect(graphEvent).toMatchObject({ subject: entryTitle, categories: [`Alga calendar: ${calendarName}`] });
  expect(graphEvent.body.content).toContain(`[Alga calendar: ${calendarName}]`);
  expect(graphEvent.body.content).toContain('Bring the replacement router.');
  expect(new Set(mappings.map(row => row.calendar_provider_id))).toEqual(new Set(fixture.providers.map(provider => provider.id)));
});

it.each([
  {
    scope: IEditScope.SINGLE, count: 4, removed: 14, retained: [13, 15, 16],
    recurrence: ['RRULE:FREQ=DAILY;COUNT=4', 'EXDATE;VALUE=DATE:20270314'],
  },
  {
    scope: IEditScope.SINGLE, count: 4, removed: 13, retained: [14, 15, 16],
    recurrence: ['RRULE:FREQ=DAILY;COUNT=4', 'EXDATE;VALUE=DATE:20270313'],
  },
  {
    scope: IEditScope.FUTURE, count: 4, removed: 15, retained: [13, 14],
    recurrence: ['RRULE:FREQ=DAILY;UNTIL=20270314'],
  },
  { scope: IEditScope.FUTURE, count: 4, removed: 13, retained: [], recurrence: null },
  { scope: IEditScope.SINGLE, count: 1, removed: 13, retained: [], recurrence: null },
  { scope: IEditScope.ALL, count: 4, removed: 14, retained: null, recurrence: null },
])('syncs the existing Google event after $scope deletion from day $removed of a $count-slot series', async ({
  scope, count, removed, retained, recurrence,
}) => {
  const day = (date: number) => new Date(Date.UTC(2027, 2, date));
  const start = day(13);
  const through = day(20);
  const entry = await ScheduleEntry.create(db, tenant, {
    title: 'All-day maintenance', scheduled_start: start, scheduled_end: day(14),
    status: 'scheduled', work_item_type: 'ad_hoc', is_all_day: true, is_recurring: true,
    recurrence_pattern: { startDate: start, frequency: 'daily', interval: 1, count, timeZone: 'America/New_York' },
  }, { assignedUserIds: [userId] });
  const mappings = () => tenantDb(db, tenant).table('calendar_event_mappings').where('schedule_entry_id', entry.entry_id);
  const searchDoc = () => tenantDb(db, tenant).table('app_search_index')
    .where({ object_id: entry.entry_id, object_type: 'schedule_entry' }).first('indexed_at');
  const google = fixture.providers[0];
  await publishWorkflowEvent({
    eventType: 'SCHEDULE_ENTRY_CREATED',
    payload: buildScheduleEntryCreatedPayload({ entryId: entry.entry_id, userId, changes: { assignedUserIds: [userId] } }),
    ctx: { tenantId: tenant, actor: { actorType: 'USER', actorUserId: userId } },
  }, { strict: true });
  await expect.poll(async () => (await mappings()).length, { timeout: 10000 }).toBe(fixture.providers.length);
  await expect.poll(searchDoc, { timeout: 10000 }).toBeDefined();
  const indexedBefore = (await searchDoc()).indexed_at.getTime();
  const googleMapping = await mappings().where('calendar_provider_id', google.id).first();
  const eventId = googleMapping.external_event_id;
  expect(googleEvents.get(eventId).recurrence).toEqual([`RRULE:FREQ=DAILY;COUNT=${count}`]);

  const actor = await tenantDb(db, tenant).table<IUserWithRoles>('users').where('user_id', userId).first();
  const writesBefore = googleWrites.length;
  const occurrenceId = `${entry.entry_id}_${day(removed).getTime()}`;
  const deleted = await runWithTenant(tenant, () => runWithApiKeyUser({ ...actor!, roles: [] },
    () => deleteScheduleEntry(occurrenceId, scope)));
  expect(deleted).toMatchObject({ success: true, deleted: true });

  const saved = await ScheduleEntry.get(db, tenant, entry.entry_id);
  const expected = retained?.map(day);
  if (retained === null) {
    expect(saved).toBeUndefined();
    await expect.poll(searchDoc, { timeout: 10000 }).toBeUndefined();
  } else {
    expect(saved).toBeDefined();
    expect(expandScheduleEntryOccurrences(saved!, start, through, [])).toEqual(expected);
    await expect.poll(async () => (await searchDoc())?.indexed_at.getTime(), { timeout: 10000 })
      .toBeGreaterThan(indexedBefore);
  }

  if (recurrence) {
    await expect.poll(() => googleEvents.get(eventId)?.recurrence, { timeout: 10000 }).toEqual(recurrence);
    const providerEvent = await new GoogleCalendarAdapter(google).getEvent(eventId);
    expect(providerEvent).toMatchObject({ start: { date: '2027-03-13' }, end: { date: '2027-03-14' } });
    const imported = await mapExternalEventToScheduleEntry(providerEvent, tenant, 'google');
    expect(imported.is_all_day).toBe(true);
    expect(expandScheduleEntryOccurrences({
      scheduled_start: new Date(imported.scheduled_start!),
      is_all_day: imported.is_all_day,
      recurrence_pattern: imported.recurrence_pattern,
    }, start, through, [])).toEqual(expected);
    expect(await mappings().where('calendar_provider_id', google.id)).toMatchObject([{
      id: googleMapping.id, external_event_id: eventId, sync_status: 'synced',
    }]);
  } else {
    await expect.poll(async () => await mappings(), { timeout: 10000 }).toEqual([]);
    expect(googleEvents.has(eventId)).toBe(false);
  }
  expect(googleWrites.slice(writesBefore)).toEqual([{ method: recurrence ? 'PUT' : 'DELETE', eventId }]);
});

async function deleteSlot(entryId: string, slot: Date, scope: IEditScope) {
  const result = await actOnSchedule(() => deleteScheduleEntry(`${entryId}_${slot.getTime()}`, scope));
  expect(result).toMatchObject({ success: true, deleted: true });
}

async function actOnSchedule<T>(action: () => Promise<T>, ownerTenant = tenant, actorUserId = userId): Promise<T> {
  const actor = await tenantDb(db, ownerTenant).table<IUserWithRoles>('users').where('user_id', actorUserId).first();
  const previousTenant = fixture.tenant;
  fixture.tenant = ownerTenant;
  try {
    return await runWithTenant(ownerTenant, () => runWithApiKeyUser({ ...actor!, roles: [] }, action));
  } finally {
    fixture.tenant = previousTenant;
  }
}

async function reimportMappedSeries(provider: CalendarProviderConfig, mappingId: string, eventId: string, entryId: string) {
  // Replay the current provider version through the inbound service. The
  // outbound sync already acknowledged it on this mapping.
  await tenantDb(db, tenant).table('calendar_event_mappings').where('id', mappingId).update({ external_last_modified: null });
  const result = await runWithTenant(tenant, () => new CalendarSyncService().syncExternalEventToSchedule(eventId, provider.id, true));
  expect(result).toMatchObject({ success: true });
  const entry = await ScheduleEntry.get(db, tenant, entryId);
  expect(entry).toBeDefined();
  return entry!;
}

async function seedGoogleTimedMapping(entry: IScheduleEntry, timeZone: string, recurrence: string[], through: Date) {
  const google = fixture.providers[0];
  const start = new Date(entry.scheduled_start);
  const eventId = randomUUID();
  const master = {
    id: eventId, summary: entry.title, status: 'confirmed', updated: new Date().toISOString(),
    start: { dateTime: start.toISOString(), timeZone },
    end: { dateTime: new Date(entry.scheduled_end).toISOString(), timeZone },
    recurrence,
  };
  googleEvents.set(eventId, master);
  const mappingId = randomUUID();
  const mappings = () => tenantDb(db, tenant).table('calendar_event_mappings')
    .where({ schedule_entry_id: entry.entry_id, calendar_provider_id: google.id });
  await mappings().insert({
    tenant, id: mappingId, schedule_entry_id: entry.entry_id, calendar_provider_id: google.id,
    external_event_id: eventId, sync_direction: 'to_external', sync_status: 'synced',
  });
  const url = `${google.provider_config.apiRoot}calendar/v3/calendars/primary/events/${eventId}`;
  const headers = { authorization: 'Bearer local-calendar-access', 'content-type': 'application/json' };
  const instances = async (): Promise<Array<{ instant: string; local: string }>> => {
    const response = await fetch(`${url}/instances?${new URLSearchParams({ timeMin: start.toISOString(), timeMax: through.toISOString() })}`, { headers });
    expect(response.ok).toBe(true);
    const { items } = await response.json();
    return items.map(({ start: instance }: { start: { dateTime: string; timeZone: string } }) => ({
      instant: instance.dateTime,
      local: formatInTimeZone(new Date(instance.dateTime), instance.timeZone, "yyyy-MM-dd'T'HH:mm:ss"),
    }));
  };
  return { google, eventId, master, mappingId, mappings, url, headers, instances };
}

it.each([
  { scope: IEditScope.SINGLE, count: false, remove: 15, retain: [12, 13, 17, 18] },
  { scope: IEditScope.FUTURE, count: false, remove: 17, retain: [12, 13, 15] },
  { scope: IEditScope.SINGLE, count: true, remove: 14, retain: [12, 13, 15, 16, 17] },
  { scope: IEditScope.SINGLE, count: true, legacyZone: true, remove: 14, retain: [12, 13, 15, 16, 17] },
])('reconciles Google timed instances after $scope deletion (COUNT=$count, legacy zone=$legacyZone)', async ({ scope, count, legacyZone, remove, retain }) => {
  const timeZone = 'America/New_York';
  const time = count ? '09:15:00' : '23:15:00';
  const slot = (day: number) => parseCalendarDateTime(`2027-03-${day}T${time}`, timeZone);
  const start = slot(12);
  const through = slot(20);
  const importedRule = count ? ['RRULE:FREQ=DAILY;COUNT=6'] : [
    'RRULE:FREQ=DAILY;UNTIL=20270318;EXDATE=20270315T070000Z', 'EXDATE;VALUE=DATE:20270316',
  ];
  const importedPattern = convertRecurrenceLinesToPattern(importedRule, start, legacyZone ? undefined : timeZone);
  if (!importedPattern || importedPattern.unsupported) throw new Error('Timed fixture must import as a series');
  const entry = await ScheduleEntry.create(db, tenant, {
    title: 'Timed New York series',
    scheduled_start: start, scheduled_end: new Date(+start + 3_600_000),
    status: 'scheduled', work_item_type: 'ad_hoc', is_recurring: true,
    recurrence_pattern: importedPattern.pattern,
  }, { assignedUserIds: [userId] });
  // Seed the existing provider master in its already-valid wire format. The
  // local row still has the legacy representation that used to break PUT.
  const providerRule = count ? importedRule : [
    'RRULE:FREQ=DAILY;UNTIL=20270319T031500Z',
    'EXDATE:20270315T031500Z',
    'EXDATE:20270317T031500Z',
  ];
  const { google, eventId, master, mappingId, mappings, url, headers, instances } =
    await seedGoogleTimedMapping(entry, timeZone, providerRule, through);
  if (!count) {
    const oldRequest = await fetch(url, { method: 'PUT', headers, body: JSON.stringify({ ...master, recurrence: importedRule }) });
    expect(oldRequest.status).toBe(400);
  }
  const before = await instances();
  const originalDays = count ? [12, 13, 14, 15, 16, 17] : [12, 13, 15, 17, 18];
  expect(before).toEqual(originalDays.map((day) => ({ instant: slot(day).toISOString(), local: `2027-03-${day}T${time}` })));
  const writesBefore = googleWrites.length;
  const selected = legacyZone ? new Date(start) : slot(remove);
  if (legacyZone) selected.setDate(selected.getDate() + remove - 12);
  await deleteSlot(entry.entry_id, selected, scope);
  await expect.poll(() => googleWrites.slice(writesBefore).filter((write) => write.eventId === eventId)).toEqual([{ method: 'PUT', eventId }]);
  expect(await instances()).toEqual(before.filter(({ instant }) => retain.some((day) => slot(day).toISOString() === instant)));
  const providerEvent = await new GoogleCalendarAdapter(google).getEvent(eventId);
  expect(providerEvent).toMatchObject({ id: eventId, start: { timeZone }, end: { timeZone } });
  const imported = await mapExternalEventToScheduleEntry(providerEvent, tenant, 'google');
  expect(expandScheduleEntryOccurrences({
    scheduled_start: new Date(imported.scheduled_start!), is_all_day: false, recurrence_pattern: imported.recurrence_pattern,
  }, start, through, [])).toEqual(retain.map(slot));
  await expect.poll(mappings).toMatchObject([{ id: mappingId, external_event_id: eventId, sync_status: 'synced' }]);
  const reimported = await reimportMappedSeries(google, mappingId, eventId, entry.entry_id);
  expect(reimported.recurrence_pattern?.timeZone).toBe(timeZone);
  expect(expandScheduleEntryOccurrences(reimported, start, through, [])).toEqual(retain.map(slot));
});

it.each([IEditScope.SINGLE, IEditScope.FUTURE])('keeps the mapped Sunday Google series across DST after a legacy %s deletion', async (scope) => {
  const timeZone = 'America/New_York';
  const wallStarts = ['03-07', '03-14', '03-21', '03-28', '04-04'].map((day) => `2027-${day}T23:15:00`);
  const original = wallStarts.map((wall) => parseCalendarDateTime(wall, timeZone));
  const [start] = original;
  const through = new Date('2027-04-20T00:00:00Z');
  // The same anchor is Monday in UTC, and Sunday in the mapped calendar.
  const legacyWeekday = (start.getDay() + 6) % 7;
  const entry = await ScheduleEntry.create(db, tenant, {
    title: 'Legacy weekly Google series', scheduled_start: start, scheduled_end: new Date(+start + 3_600_000),
    status: 'scheduled', work_item_type: 'ad_hoc', is_recurring: true,
    recurrence_pattern: { startDate: start, frequency: 'weekly', interval: 1, daysOfWeek: [legacyWeekday], count: original.length },
  }, { assignedUserIds: [userId] });
  const { google, eventId, mappingId, mappings, instances } =
    await seedGoogleTimedMapping(entry, timeZone, ['RRULE:FREQ=WEEKLY;BYDAY=SU;COUNT=5'], through);
  const before = await instances();
  expect(before).toEqual(original.map((instant, index) => ({ instant: instant.toISOString(), local: wallStarts[index] })));

  const selectedIndex = 2;
  const selected = new Date(start);
  selected.setDate(selected.getDate() + selectedIndex * 7);
  const expected = scope === IEditScope.SINGLE
    ? before.filter((_, index) => index !== selectedIndex)
    : before.slice(0, selectedIndex);
  await deleteSlot(entry.entry_id, selected, scope);
  await expect.poll(instances).toEqual(expected);
  expect(await new GoogleCalendarAdapter(google).getEvent(eventId)).toMatchObject({ id: eventId, start: { timeZone } });
  await expect.poll(mappings).toMatchObject([{ id: mappingId, external_event_id: eventId, sync_status: 'synced' }]);
  const reimported = await reimportMappedSeries(google, mappingId, eventId, entry.entry_id);
  expect(reimported.recurrence_pattern).toMatchObject({ timeZone, daysOfWeek: [6] });
  expect(expandScheduleEntryOccurrences(reimported, start, through, []).map((date) => date.toISOString()))
    .toEqual(expected.map(({ instant }) => instant));
});

it.each([IEditScope.SINGLE, IEditScope.FUTURE])('keeps the mapped Google month-day across midnight after a legacy %s deletion', async (scope) => {
  const timeZone = 'America/New_York';
  const wallStarts = ['01-15', '02-15', '03-15', '04-15', '05-15'].map((day) => `2027-${day}T23:15:00`);
  const original = wallStarts.map((wall) => parseCalendarDateTime(wall, timeZone));
  const [start] = original;
  const through = new Date('2027-06-01T00:00:00Z');
  const entry = await ScheduleEntry.create(db, tenant, {
    title: 'Legacy monthly Google series', scheduled_start: start, scheduled_end: new Date(+start + 3_600_000),
    status: 'scheduled', work_item_type: 'ad_hoc', is_recurring: true,
    recurrence_pattern: { startDate: start, frequency: 'monthly', interval: 1, dayOfMonth: start.getDate(), count: original.length },
  }, { assignedUserIds: [userId] });
  const { google, eventId, mappingId, mappings, instances } =
    await seedGoogleTimedMapping(entry, timeZone, ['RRULE:FREQ=MONTHLY;BYMONTHDAY=15;COUNT=5'], through);
  const before = await instances();
  expect(before).toEqual(original.map((instant, index) => ({ instant: instant.toISOString(), local: wallStarts[index] })));

  const selectedIndex = 2;
  const selected = new Date(start);
  selected.setMonth(selected.getMonth() + selectedIndex);
  const expected = scope === IEditScope.SINGLE ? before.filter((_, index) => index !== selectedIndex) : before.slice(0, selectedIndex);
  await deleteSlot(entry.entry_id, selected, scope);
  await expect.poll(instances).toEqual(expected);
  const master = await new GoogleCalendarAdapter(google).getEvent(eventId);
  expect(master).toMatchObject({ id: eventId, start: { timeZone } });
  expect(master.recurrence?.[0]).toContain('BYMONTHDAY=15');
  await expect.poll(mappings).toMatchObject([{ id: mappingId, external_event_id: eventId, sync_status: 'synced' }]);
  const reimported = await reimportMappedSeries(google, mappingId, eventId, entry.entry_id);
  expect(reimported.recurrence_pattern).toMatchObject({ timeZone, dayOfMonth: 15 });
  expect(expandScheduleEntryOccurrences(reimported, start, through, []).map((date) => date.toISOString()))
    .toEqual(expected.map(({ instant }) => instant));
  expect(await instances()).toEqual(expected);
});

async function seedOutlookMaster(
  entry: IScheduleEntry,
  headers: HeadersInit,
  recurrence: object,
  algaRrule = 'RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=SU,MO;COUNT=6',
) {
  const seeded = await fetch(`${graphBase}/v1.0/me/calendar/events`, {
    method: 'POST', headers,
    body: JSON.stringify({
      subject: entry.title,
      start: { dateTime: new Date(entry.scheduled_start).toISOString(), timeZone: 'UTC' },
      end: { dateTime: new Date(entry.scheduled_end).toISOString(), timeZone: 'UTC' },
      recurrence,
      singleValueExtendedProperties: [{
        id: 'String {66f5a359-4659-4830-9070-00047ec6ac6e} Name AlgaRRULE',
        value: algaRrule,
      }],
    }),
  });
  expect(seeded.status).toBe(201);
  const { id } = await seeded.json() as { id: string };
  return id;
}

async function seedMappedOutlookSeries(ownerTenant: string, recipient: string, recurrence: object) {
  const start = new Date('2027-03-07T14:15:00Z');
  const through = new Date('2027-05-03T00:00:00Z');
  const microsoft = fixture.providers[1];
  const entry = await ScheduleEntry.create(db, ownerTenant, {
    title: 'Timed Outlook series', scheduled_start: start, scheduled_end: new Date(+start + 3_600_000),
    status: 'scheduled', work_item_type: 'ad_hoc', is_recurring: true,
    recurrence_pattern: { startDate: start, timeZone: 'UTC', frequency: 'weekly', interval: 2, count: 6, daysOfWeek: [6, 0] },
  }, { assignedUserIds: [recipient] });
  const headers = {
    authorization: `Bearer ${microsoft.provider_config.accessToken}`, 'content-type': 'application/json',
  };
  const masterId = await seedOutlookMaster(entry, headers, recurrence);
  const mappingId = randomUUID();
  const owner = tenantDb(db, ownerTenant);
  await owner.table('calendar_providers').insert({
    tenant: ownerTenant, id: microsoft.id, user_id: recipient, provider_type: 'microsoft',
    provider_name: microsoft.name, calendar_id: microsoft.calendar_id, is_active: true,
  }).onConflict(['id', 'tenant']).ignore();
  await owner.table('calendar_event_mappings').insert({
    tenant: ownerTenant, id: mappingId, schedule_entry_id: entry.entry_id, calendar_provider_id: microsoft.id,
    external_event_id: masterId, sync_status: 'synced', sync_direction: 'to_external',
  });
  return { start, through, microsoft, entry, headers, masterId, mappingId, owner };
}

async function seedLegacyOutlookSeries(ownerTenant = tenant, recipient = userId) {
  const seeded = await seedMappedOutlookSeries(ownerTenant, recipient, {
    pattern: { type: 'weekly', interval: 2, daysOfWeek: ['sunday', 'monday'], firstDayOfWeek: 'sunday' },
    range: { type: 'numbered', numberOfOccurrences: 6, startDate: '2027-03-07', recurrenceTimeZone: 'UTC' },
  });
  const { start, through, masterId, headers, mappingId, owner } = seeded;
  const original = [0, 1, 14, 15, 28, 29].map((days) => new Date(+start + days * 86_400_000));
  const mapping = () => owner.table('calendar_event_mappings').where('id', mappingId).first();
  const instanceStarts = async () => {
    const params = new URLSearchParams({ startDateTime: start.toISOString(), endDateTime: through.toISOString() });
    const response = await fetch(`${graphBase}/v1.0/me/calendar/events/${masterId}/instances?${params}`, {
      headers,
    });
    expect(response.ok).toBe(true);
    const { value } = await response.json();
    expect(value.every((instance: { seriesMasterId: string }) => instance.seriesMasterId === masterId)).toBe(true);
    return value.map((instance: { start: { dateTime: string } }) => instance.start.dateTime);
  };
  const before = original.map((date) => date.toISOString());
  expect(await instanceStarts()).toEqual(before);
  return { ...seeded, original, before, mapping, instanceStarts };
}

it('keeps unrelated entries and the unresolved series visible on Schedule while Outlook week recovery is unavailable', async () => {
  const ownerTenant = await createTenant(db, 'Outlook 503 listing fallback');
  const recipient = await createUser(db, ownerTenant);
  await grantReminderRead(ownerTenant, recipient);
  const { entry, masterId, start, through, original, before, owner } = await seedLegacyOutlookSeries(ownerTenant, recipient);
  const unrelated = await ScheduleEntry.create(db, ownerTenant, {
    title: 'Unrelated schedule entry', scheduled_start: new Date('2027-03-18T14:15:00Z'),
    scheduled_end: new Date('2027-03-18T15:15:00Z'), status: 'scheduled', work_item_type: 'ad_hoc',
  }, { assignedUserIds: [recipient] });
  const localStarts = expandScheduleEntryOccurrences(entry, start, through, []).map((date) => date.toISOString());
  const staleMonday = new Date('2027-03-15T14:15:00Z');
  const nativeMonday = original[3];
  const { notifications, claims } = reminderDeliveries(ownerTenant, entry.entry_id);
  expect(localStarts).toContain(staleMonday.toISOString());
  expect(localStarts).not.toEqual(before);

  failGraphReadFor = masterId;
  try {
    const listing = await actOnSchedule(() => getScheduleEntries(start, through), ownerTenant, recipient);
    expect(listing.success).toBe(true);
    expect(listing.entries).toContainEqual(expect.objectContaining({ entry_id: unrelated.entry_id }));
    expect(listing.entries?.filter(({ original_entry_id }) => original_entry_id === entry.entry_id)
      .map(({ scheduled_start }) => new Date(scheduled_start).toISOString())).toEqual(localStarts);
    expect((await ScheduleEntry.get(db, ownerTenant, entry.entry_id))?.recurrence_pattern?.weekStartsOn).toBeUndefined();
    expect(await selectScheduleReminderTenants(owner, reminderDue(staleMonday))).not.toContainEqual({ tenant: ownerTenant });
    await scanScheduleReminders(db, ownerTenant, reminderDue(staleMonday));
    expect(await notifications()).toEqual([]);
    expect(await claims()).toEqual([]);

    failGraphReadFor = undefined;
    const recovered = await actOnSchedule(() => getScheduleEntries(start, through), ownerTenant, recipient);
    expect(recovered.entries?.filter(({ original_entry_id }) => original_entry_id === entry.entry_id)
      .map(({ scheduled_start }) => new Date(scheduled_start).toISOString())).toEqual(before);

    await recoverOutlookWeekStartBatch(db);
    expect((await ScheduleEntry.get(db, ownerTenant, entry.entry_id))?.recurrence_pattern?.weekStartsOn).toBe(6);

    await scanScheduleReminders(db, ownerTenant, reminderDue(staleMonday));
    expect(await notifications()).toEqual([]);
    expect(await selectScheduleReminderTenants(owner, reminderDue(nativeMonday))).toContainEqual({ tenant: ownerTenant });
    await scanScheduleReminders(db, ownerTenant, reminderDue(nativeMonday));
    await scanScheduleReminders(db, ownerTenant, reminderDue(nativeMonday));
    const delivered = await notifications();
    expect(delivered).toMatchObject([{ user_id: recipient, metadata: { occurrenceStart: nativeMonday.toISOString(), leadMinutes: 15 } }]);
    expect(await claims()).toMatchObject([{ occurrence_start: nativeMonday, state: 'sent', notification_id: delivered[0].internal_notification_id }]);
  } finally {
    failGraphReadFor = undefined;
    await owner.table('schedule_entries').whereIn('entry_id', [entry.entry_id, unrelated.entry_id]).delete();
  }
});

it.each([
  {
    label: 'interval=1 Mon/Wed/Fri',
    start: new Date('2027-03-08T14:15:00Z'),
    through: new Date('2027-03-25T00:00:00Z'),
    pattern: { frequency: 'weekly' as const, interval: 1, daysOfWeek: [0, 2, 4], count: 6 },
    graphRecurrence: {
      pattern: { type: 'weekly', interval: 1, daysOfWeek: ['monday', 'wednesday', 'friday'], firstDayOfWeek: 'sunday' },
      range: { type: 'numbered', numberOfOccurrences: 6, startDate: '2027-03-08', recurrenceTimeZone: 'UTC' },
    },
    algaRrule: 'RRULE:FREQ=WEEKLY;BYDAY=MO,WE,FR;COUNT=6',
    dueOccurrence: new Date('2027-03-10T14:15:00Z'),
  },
  {
    label: 'interval=2 single anchor weekday',
    start: new Date('2027-03-07T14:15:00Z'),
    through: new Date('2027-04-25T00:00:00Z'),
    pattern: { frequency: 'weekly' as const, interval: 2, daysOfWeek: [6], count: 4 },
    graphRecurrence: {
      pattern: { type: 'weekly', interval: 2, daysOfWeek: ['sunday'], firstDayOfWeek: 'sunday' },
      range: { type: 'numbered', numberOfOccurrences: 4, startDate: '2027-03-07', recurrenceTimeZone: 'UTC' },
    },
    algaRrule: 'RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=SU;COUNT=4',
    dueOccurrence: new Date('2027-03-21T14:15:00Z'),
  },
])('renders and delivers reminders without Graph recovery for week-start-independent weekly series ($label)', async ({
  start, through, pattern, graphRecurrence, algaRrule, dueOccurrence,
}) => {
  const ownerTenant = await createTenant(db, 'Week-start independent Outlook series');
  const recipient = await createUser(db, ownerTenant);
  await grantReminderRead(ownerTenant, recipient);
  const microsoft = fixture.providers[1];
  const entry = await ScheduleEntry.create(db, ownerTenant, {
    title: 'Week-start independent series',
    scheduled_start: start,
    scheduled_end: new Date(+start + 3_600_000),
    status: 'scheduled',
    work_item_type: 'ad_hoc',
    is_recurring: true,
    recurrence_pattern: { startDate: start, timeZone: 'UTC', ...pattern },
  }, { assignedUserIds: [recipient] });
  const headers = {
    authorization: `Bearer ${microsoft.provider_config.accessToken}`, 'content-type': 'application/json',
  };
  const masterId = await seedOutlookMaster(entry, headers, graphRecurrence, algaRrule);
  const owner = tenantDb(db, ownerTenant);
  await owner.table('calendar_providers').insert({
    tenant: ownerTenant, id: microsoft.id, user_id: recipient, provider_type: 'microsoft',
    provider_name: microsoft.name, calendar_id: microsoft.calendar_id, is_active: true,
  }).onConflict(['id', 'tenant']).ignore();
  await owner.table('calendar_event_mappings').insert({
    tenant: ownerTenant, id: randomUUID(), schedule_entry_id: entry.entry_id, calendar_provider_id: microsoft.id,
    external_event_id: masterId, sync_status: 'synced', sync_direction: 'to_external',
  });

  const expectedStarts = expandScheduleEntryOccurrences(entry, start, through, []).map((date) => date.toISOString());
  const { notifications, claims } = reminderDeliveries(ownerTenant, entry.entry_id);
  const readsBefore = graphMasterReads.filter((id) => id === masterId).length;
  failGraphReadFor = masterId;
  try {
    expect(await selectScheduleReminderTenants(owner, reminderDue(dueOccurrence))).toContainEqual({ tenant: ownerTenant });
    const listing = await actOnSchedule(() => getScheduleEntries(start, through), ownerTenant, recipient);
    expect(listing.success).toBe(true);
    expect(listing.entries?.filter(({ original_entry_id }) => original_entry_id === entry.entry_id)
      .map(({ scheduled_start }) => new Date(scheduled_start).toISOString())).toEqual(expectedStarts);
    await scanScheduleReminders(db, ownerTenant, reminderDue(dueOccurrence));
    await scanScheduleReminders(db, ownerTenant, reminderDue(dueOccurrence));
    const delivered = await notifications();
    expect(delivered).toMatchObject([{ user_id: recipient, metadata: { occurrenceStart: dueOccurrence.toISOString(), leadMinutes: 15 } }]);
    expect(await claims()).toMatchObject([{
      state: 'sent', attempts: 1, occurrence_start: dueOccurrence, notification_id: delivered[0].internal_notification_id,
    }]);
    expect(graphMasterReads.filter((id) => id === masterId)).toHaveLength(readsBefore);
    expect((await ScheduleEntry.get(db, ownerTenant, entry.entry_id))?.recurrence_pattern?.weekStartsOn).toBeUndefined();
  } finally {
    failGraphReadFor = undefined;
  }
});

it('discovers tenants using the recovered Outlook recurrence limit', async () => {
  const isolatedTenant = await createTenant(db, 'Outlook reminder discovery');
  const assignee = await createUser(db, isolatedTenant);
  const { entry, original, start, through } = await seedLegacyOutlookSeries(isolatedTenant, assignee);
  const staleLastStart = expandScheduleEntryOccurrences(entry, start, through, []).at(-1)!;
  expect(+staleLastStart).toBeGreaterThan(+original.at(-1)!);
  const now = new Date(+staleLastStart - 15 * 60_000);
  const discovery = tenantDb(db, isolatedTenant);
  const dueNativeMonday = new Date(+original[3] - 15 * 60_000);
  expect(await selectScheduleReminderTenants(discovery, dueNativeMonday)).not.toContainEqual({ tenant: isolatedTenant });
  await recoverOutlookWeekStartBatch(db);
  expect(await selectScheduleReminderTenants(discovery, dueNativeMonday)).toContainEqual({ tenant: isolatedTenant });
  const selected = await selectScheduleReminderTenants(discovery, now);
  expect(selected).not.toContainEqual({ tenant: isolatedTenant });
  expect((await ScheduleEntry.get(db, isolatedTenant, entry.entry_id))?.recurrence_pattern?.weekStartsOn).toBe(6);
});

async function grantReminderRead(ownerTenant: string, recipient: string) {
  const owner = tenantDb(db, ownerTenant);
  const roleId = randomUUID();
  const permissionId = randomUUID();
  await owner.table('roles').insert({ tenant: ownerTenant, role_id: roleId, role_name: `Reminder technician ${roleId}`, msp: true, client: false });
  await owner.table('permissions').insert({ tenant: ownerTenant, permission_id: permissionId, resource: 'user_schedule', action: 'read', msp: true, client: false });
  await owner.table('role_permissions').insert({ tenant: ownerTenant, role_id: roleId, permission_id: permissionId });
  await owner.table('user_roles').insert({ tenant: ownerTenant, user_id: recipient, role_id: roleId });
}

const reminderDue = (date: Date) => new Date(+date - 15 * 60_000);

function reminderDeliveries(ownerTenant: string, entryId: string) {
  const owner = tenantDb(db, ownerTenant);
  return {
    claims: () => owner.table('schedule_entry_reminder_deliveries').where('entry_id', entryId).select('*'),
    notifications: () => owner.table('internal_notifications').where('category', 'schedule')
      .whereRaw("metadata->>'entryId' = ?", [entryId]).select('*'),
  };
}

it.each(['active', 'inactive'] as const)('delivers the stored Alga weekly recurrence with an %s Outlook connection', async (connection) => {
  const ownerTenant = await createTenant(db, 'Legacy Alga Outlook export');
  const recipient = await createUser(db, ownerTenant);
  await grantReminderRead(ownerTenant, recipient);
  const { entry, masterId, microsoft, owner } = await seedMappedOutlookSeries(ownerTenant, recipient, {
    pattern: { type: 'daily', interval: 1 },
    range: { type: 'noEnd', startDate: '2027-03-07T14:15:00.000Z' },
  });
  const start = new Date('2027-03-15T14:15:00.000Z');
  const now = reminderDue(start);
  const { notifications, claims } = reminderDeliveries(ownerTenant, entry.entry_id);
  const masterReads = () => graphMasterReads.filter((id) => id === masterId);

  if (connection === 'active') {
    expect(await selectScheduleReminderTenants(owner, now)).not.toContainEqual({ tenant: ownerTenant });
    await recoverOutlookWeekStartBatch(db);
    expect(masterReads()).toHaveLength(1);
    expect((await ScheduleEntry.get(db, ownerTenant, entry.entry_id))?.recurrence_pattern?.weekStartsOn).toBe(0);
  } else {
    await owner.table('calendar_providers').where('id', microsoft.id).update({ is_active: false });
  }

  expect(await selectScheduleReminderTenants(owner, now)).toContainEqual({ tenant: ownerTenant });
  // March 8 would follow the first Sunday under a Sunday-based week or a daily pattern.
  await scanScheduleReminders(db, ownerTenant, reminderDue(new Date('2027-03-08T14:15:00.000Z')));
  expect(await notifications()).toEqual([]);
  expect(await claims()).toEqual([]);
  await scanScheduleReminders(db, ownerTenant, now);
  await scanScheduleReminders(db, ownerTenant, now);
  const delivered = await notifications();
  expect(delivered).toMatchObject([{ user_id: recipient, metadata: { occurrenceStart: start.toISOString(), leadMinutes: 15 } }]);
  expect(await claims()).toMatchObject([{
    state: 'sent', attempts: 1, occurrence_start: start, notification_id: delivered[0].internal_notification_id,
  }]);
  expect(masterReads()).toHaveLength(connection === 'active' ? 1 : 0);
});

it('keeps reminders for an Alga-owned series when Graph confirms its outbound copy is gone', async () => {
  const ownerTenant = await createTenant(db, 'Alga series with a deleted Outlook copy');
  const recipient = await createUser(db, ownerTenant);
  await grantReminderRead(ownerTenant, recipient);
  const { entry, masterId, mappingId, owner, headers } = await seedMappedOutlookSeries(ownerTenant, recipient, {
    pattern: { type: 'daily', interval: 1 },
    range: { type: 'noEnd', startDate: '2027-03-07T14:15:00.000Z' },
  });
  const start = new Date('2027-03-15T14:15:00.000Z');
  const now = reminderDue(start);
  const { notifications, claims } = reminderDeliveries(ownerTenant, entry.entry_id);
  const mapping = () => owner.table('calendar_event_mappings').where('id', mappingId).first();

  failGraphReadFor = masterId;
  try {
    await recoverOutlookWeekStartBatch(db);
    expect(await mapping()).toMatchObject({ external_event_id: masterId });
    expect(await selectScheduleReminderTenants(owner, now)).not.toContainEqual({ tenant: ownerTenant });
    await scanScheduleReminders(db, ownerTenant, now);
    expect(await notifications()).toEqual([]);
    expect(await claims()).toEqual([]);
  } finally {
    failGraphReadFor = undefined;
  }

  const remoteUrl = `${graphBase}/v1.0/me/calendar/events/${masterId}`;
  expect((await fetch(remoteUrl, { method: 'DELETE', headers })).status).toBe(204);
  expect((await fetch(remoteUrl, { headers })).status).toBe(404);
  await recoverOutlookWeekStartBatch(db);
  expect(await selectScheduleReminderTenants(owner, now)).toContainEqual({ tenant: ownerTenant });
  expect(await mapping()).toBeUndefined();

  await recoverOutlookWeekStartBatch(db);
  await scanScheduleReminders(db, ownerTenant, now);
  await scanScheduleReminders(db, ownerTenant, now);
  const delivered = await notifications();
  expect(delivered).toMatchObject([{ user_id: recipient, metadata: { occurrenceStart: start.toISOString(), leadMinutes: 15 } }]);
  expect(await claims()).toMatchObject([{
    state: 'sent', attempts: 1, occurrence_start: start, notification_id: delivered[0].internal_notification_id,
  }]);
});

it('recovers a replacement native Outlook week when the old Graph read returns 404', async () => {
  const ownerTenant = await createTenant(db, 'Alga series with a replaced Outlook copy');
  const recipient = await createUser(db, ownerTenant);
  await grantReminderRead(ownerTenant, recipient);
  const { entry, masterId, mappingId, owner, headers } = await seedMappedOutlookSeries(ownerTenant, recipient, {
    pattern: { type: 'daily', interval: 1 },
    range: { type: 'noEnd', startDate: '2027-03-07T14:15:00.000Z' },
  });
  const replacementId = await seedOutlookMaster(entry, headers, {
    pattern: { type: 'weekly', interval: 2, daysOfWeek: ['sunday', 'monday'], firstDayOfWeek: 'sunday' },
    range: { type: 'numbered', numberOfOccurrences: 6, startDate: '2027-03-07', recurrenceTimeZone: 'UTC' },
  });
  expect((await fetch(`${graphBase}/v1.0/me/calendar/events/${masterId}`, { method: 'DELETE', headers })).status).toBe(204);

  const request = Promise.withResolvers<() => boolean>();
  const release = Promise.withResolvers<void>();
  holdGraphMasterRead = { id: masterId, opened: request.resolve, release: release.promise };
  const recovery = recoverOutlookWeekStartBatch(db);
  const mapping = () => owner.table('calendar_event_mappings').where('id', mappingId);
  try {
    const isOpen = await Promise.race([
      request.promise, recovery.then(() => { throw new Error('Recovery did not read the old master'); }),
    ]);
    expect(isOpen()).toBe(true);
    await mapping().update({ external_event_id: replacementId, updated_at: db.fn.now() });
  } finally {
    holdGraphMasterRead = undefined;
    release.resolve();
    await recovery;
  }
  expect(await mapping().first()).toMatchObject({ external_event_id: replacementId });
  expect((await ScheduleEntry.get(db, ownerTenant, entry.entry_id))?.recurrence_pattern?.weekStartsOn).toBeUndefined();

  await recoverOutlookWeekStartBatch(db);
  expect((await ScheduleEntry.get(db, ownerTenant, entry.entry_id))?.recurrence_pattern?.weekStartsOn).toBe(6);
  const nativeStart = new Date('2027-03-22T14:15:00.000Z');
  const { notifications, claims } = reminderDeliveries(ownerTenant, entry.entry_id);
  expect(await selectScheduleReminderTenants(owner, reminderDue(nativeStart))).toContainEqual({ tenant: ownerTenant });
  await scanScheduleReminders(db, ownerTenant, reminderDue(new Date('2027-03-15T14:15:00.000Z')));
  expect(await notifications()).toEqual([]);
  await scanScheduleReminders(db, ownerTenant, reminderDue(nativeStart));
  await scanScheduleReminders(db, ownerTenant, reminderDue(nativeStart));
  const delivered = await notifications();
  expect(delivered).toMatchObject([{ user_id: recipient, metadata: { occurrenceStart: nativeStart.toISOString() } }]);
  expect(await claims()).toMatchObject([{
    state: 'sent', occurrence_start: nativeStart, notification_id: delivered[0].internal_notification_id,
  }]);
});

it.each(['update-in-place', 'replace-row'] as const)(
  'does not persist weekStartsOn from a stale HTTP 200 read when the mapping is superseded (%s)',
  async (mutation) => {
    const ownerTenant = await createTenant(db, `Superseded HTTP 200 Outlook mapping (${mutation})`);
    const recipient = await createUser(db, ownerTenant);
    await grantReminderRead(ownerTenant, recipient);
    // Old mapping points to the legacy daily placeholder whose AlgaRRULE resolves to Monday (0).
    const { entry, masterId, mappingId, microsoft, owner, headers } = await seedMappedOutlookSeries(ownerTenant, recipient, {
      pattern: { type: 'daily', interval: 1 },
      range: { type: 'noEnd', startDate: '2027-03-07T14:15:00.000Z' },
    });
    // Replacement master on Graph has native Sunday week start (6).
    const replacementId = await seedOutlookMaster(entry, headers, {
      pattern: { type: 'weekly', interval: 2, daysOfWeek: ['sunday', 'monday'], firstDayOfWeek: 'sunday' },
      range: { type: 'numbered', numberOfOccurrences: 6, startDate: '2027-03-07', recurrenceTimeZone: 'UTC' },
    });

    const request = Promise.withResolvers<() => boolean>();
    const release = Promise.withResolvers<void>();
    holdGraphMasterRead = { id: masterId, opened: request.resolve, release: release.promise };
    const recovery = recoverOutlookWeekStartBatch(db);
    try {
      const isOpen = await Promise.race([
        request.promise,
        recovery.then(() => { throw new Error('Recovery did not read the old master'); }),
      ]);
      expect(isOpen()).toBe(true);
      if (mutation === 'update-in-place') {
        await owner.table('calendar_event_mappings')
          .where('id', mappingId)
          .update({ external_event_id: replacementId, updated_at: db.fn.now() });
      } else {
        await owner.table('calendar_event_mappings').where('id', mappingId).delete();
        await owner.table('calendar_event_mappings').insert({
          tenant: ownerTenant,
          id: randomUUID(),
          schedule_entry_id: entry.entry_id,
          calendar_provider_id: microsoft.id,
          external_event_id: replacementId,
          sync_status: 'synced',
          sync_direction: 'to_external',
        });
      }
    } finally {
      holdGraphMasterRead = undefined;
      release.resolve();
      await recovery;
    }

    // The in-flight HTTP 200 (weekStartsOn: 0) must be discarded, leaving weekStartsOn unset.
    expect((await ScheduleEntry.get(db, ownerTenant, entry.entry_id))?.recurrence_pattern?.weekStartsOn).toBeUndefined();

    // The next sweep reads the replacement mapping and persists the native Sunday week start (6).
    await recoverOutlookWeekStartBatch(db);
    expect((await ScheduleEntry.get(db, ownerTenant, entry.entry_id))?.recurrence_pattern?.weekStartsOn).toBe(6);

    const nativeStart = new Date('2027-03-22T14:15:00.000Z');
    const { notifications, claims } = reminderDeliveries(ownerTenant, entry.entry_id);
    expect(await selectScheduleReminderTenants(owner, reminderDue(nativeStart))).toContainEqual({ tenant: ownerTenant });
    await scanScheduleReminders(db, ownerTenant, reminderDue(new Date('2027-03-15T14:15:00.000Z')));
    expect(await notifications()).toEqual([]);
    await scanScheduleReminders(db, ownerTenant, reminderDue(nativeStart));
    await scanScheduleReminders(db, ownerTenant, reminderDue(nativeStart));
    const delivered = await notifications();
    expect(delivered).toMatchObject([{ user_id: recipient, metadata: { occurrenceStart: nativeStart.toISOString() } }]);
    expect(await claims()).toMatchObject([{
      state: 'sent', occurrence_start: nativeStart, notification_id: delivered[0].internal_notification_id,
    }]);
  },
);

it('discovers and delivers healthy reminders while Outlook recovery waits for Graph', async () => {
  const affectedTenant = await createTenant(db, 'Outlook recovery tenant');
  const healthyTenant = await createTenant(db, 'Independent reminder tenant');
  const affectedUser = await createUser(db, affectedTenant);
  const healthyUser = await createUser(db, healthyTenant);
  const { entry, masterId } = await seedLegacyOutlookSeries(affectedTenant, affectedUser);
  await grantReminderRead(affectedTenant, affectedUser);
  await grantReminderRead(healthyTenant, healthyUser);
  const start = new Date('2027-03-15T14:15:00Z');
  const now = reminderDue(start);
  const seedDueEntry = (owner: string, user: string) => ScheduleEntry.create(db, owner, {
    title: 'Due during Outlook recovery', scheduled_start: start, scheduled_end: new Date(+start + 3_600_000),
    status: 'scheduled', work_item_type: 'ad_hoc',
  }, { assignedUserIds: [user] });
  const healthyEntry = await seedDueEntry(healthyTenant, healthyUser);
  const request = Promise.withResolvers<() => boolean>();
  const response = Promise.withResolvers<void>();
  holdGraphMasterRead = { id: masterId, opened: request.resolve, release: response.promise };
  const recovery = recoverOutlookWeekStartBatch(db);
  const discovery = tenantDb(db, affectedTenant);
  let reminders: Promise<void> | undefined;
  try {
    const isGraphResponseOpen = await Promise.race([
      request.promise, recovery.then(() => { throw new Error('Recovery never requested the mapped master'); }),
    ]);
    const readsWhileHeld = graphMasterReads.filter((id) => id === masterId).length;
    reminders = (async () => {
      const first = await selectScheduleReminderTenants(discovery, now);
      expect(first).toContainEqual({ tenant: healthyTenant });
      expect(first).not.toContainEqual({ tenant: affectedTenant });

      const affectedEntry = await seedDueEntry(affectedTenant, affectedUser);
      const selected = await selectScheduleReminderTenants(discovery, now);
      expect(selected).toEqual(expect.arrayContaining([{ tenant: affectedTenant }, { tenant: healthyTenant }]));
      for (const [owner, user, dueEntry] of [
        [affectedTenant, affectedUser, affectedEntry], [healthyTenant, healthyUser, healthyEntry],
      ] as const) {
        await scanScheduleReminders(db, owner, now);
        await scanScheduleReminders(db, owner, now);
        const { notifications, claims } = reminderDeliveries(owner, dueEntry.entry_id);
        const delivered = await notifications();
        expect(delivered).toMatchObject([{ user_id: user, metadata: { occurrenceStart: start.toISOString() } }]);
        expect(await claims()).toMatchObject([{ state: 'sent', notification_id: delivered[0].internal_notification_id }]);
      }
    })();
    await Promise.race([reminders, recovery.then(() => { throw new Error('Recovery finished before the reminders delivered'); })]);
    const unresolved = reminderDeliveries(affectedTenant, entry.entry_id);
    expect(await unresolved.notifications()).toEqual([]);
    expect(await unresolved.claims()).toEqual([]);
    expect(isGraphResponseOpen()).toBe(true);
    expect(graphMasterReads.filter((id) => id === masterId)).toHaveLength(readsWhileHeld);
    expect((await ScheduleEntry.get(db, affectedTenant, entry.entry_id))?.recurrence_pattern?.weekStartsOn).toBeUndefined();
  } finally {
    holdGraphMasterRead = undefined;
    response.resolve();
    await Promise.allSettled([recovery, reminders]);
  }
  expect((await ScheduleEntry.get(db, affectedTenant, entry.entry_id))?.recurrence_pattern?.weekStartsOn).toBe(6);
});

it('uses the native Outlook week for reminders before any edit or reimport', async () => {
  const { entry, masterId, original, start, through, before } = await seedLegacyOutlookSeries();
  await grantReminderRead(tenant, userId);

  const staleMonday = new Date('2027-03-15T14:15:00Z');
  const nativeMonday = original[3];
  const { notifications, claims } = reminderDeliveries(tenant, entry.entry_id);
  expect(expandScheduleEntryOccurrences(entry, start, through, [])).toContainEqual(staleMonday);

  failGraphReadFor = masterId;
  try {
    await scanScheduleReminders(db, tenant, reminderDue(staleMonday));
    expect(await notifications()).toEqual([]);
    expect(await claims()).toEqual([]);
  } finally {
    failGraphReadFor = undefined;
  }

  await recoverOutlookWeekStartBatch(db);
  await scanScheduleReminders(db, tenant, reminderDue(staleMonday));
  expect(await notifications()).toEqual([]);
  expect(await claims()).toEqual([]);
  expect((await ScheduleEntry.get(db, tenant, entry.entry_id))?.recurrence_pattern?.weekStartsOn).toBe(6);
  const readsAfterRecovery = graphMasterReads.filter((id) => id === masterId).length;
  failGraphReadFor = masterId;
  try {
    const listing = await actOnSchedule(() => getScheduleEntries(start, through));
    expect(listing.entries?.filter(({ original_entry_id }) => original_entry_id === entry.entry_id)
      .map(({ scheduled_start }) => new Date(scheduled_start).toISOString())).toEqual(before);
    await scanScheduleReminders(db, tenant, reminderDue(nativeMonday));
    await scanScheduleReminders(db, tenant, reminderDue(nativeMonday));
    const delivered = await notifications();
    expect(delivered).toMatchObject([{ user_id: userId, metadata: { occurrenceStart: nativeMonday.toISOString(), leadMinutes: 15 } }]);
    expect(await claims()).toMatchObject([{ occurrence_start: nativeMonday, state: 'sent', notification_id: delivered[0].internal_notification_id }]);
    expect(graphMasterReads.filter((id) => id === masterId)).toHaveLength(readsAfterRecovery);
  } finally {
    failGraphReadFor = undefined;
    await tenantDb(db, tenant).table('schedule_entries').where('entry_id', entry.entry_id).delete();
  }
});

it.each([IEditScope.SINGLE, IEditScope.FUTURE])('shows the native Outlook Mondays before a legacy %s deletion', async (scope) => {
  const isSingle = scope === IEditScope.SINGLE;
  const { start, through, original, before, microsoft, entry, headers, masterId, mappingId, mapping, instanceStarts } =
    await seedLegacyOutlookSeries();
  const service = new CalendarSyncService();
  const sync = () => runWithTenant(tenant, () => service.syncScheduleEntryToExternal(entry.entry_id, microsoft.id));
  const selectedIndex = 3;
  const expected = isSingle
    ? original.filter((_, index) => index !== selectedIndex)
    : original.slice(0, selectedIndex);
  const staleMonday = new Date('2027-03-15T14:15:00Z');
  expect(expandScheduleEntryOccurrences(entry, start, through, [])).toContainEqual(staleMonday);
  expect(await actOnSchedule(() => deleteScheduleEntry(`${entry.entry_id}_${+staleMonday}`, scope)))
    .toMatchObject({ success: false, error: expect.stringContaining('Refresh the schedule') });
  expect(await instanceStarts()).toEqual(before);
  expect((await ScheduleEntry.get(db, tenant, entry.entry_id))?.recurrence_pattern?.weekStartsOn).toBeUndefined();
  const listing = await actOnSchedule(() => getScheduleEntries(start, through));
  expect(listing.success).toBe(true);
  const shown = listing.entries?.filter(({ original_entry_id }) => original_entry_id === entry.entry_id);
  expect(shown?.map(({ scheduled_start }) => new Date(scheduled_start).toISOString())).toEqual(before);
  const selected = shown?.find(({ scheduled_start }) => +new Date(scheduled_start) === +original[selectedIndex]);
  if (!selected) throw new Error('Expected Alga to show the native Outlook Monday');
  const adapter = new MicrosoftCalendarAdapter(microsoft);
  const initialImport = await mapExternalEventToScheduleEntry(await adapter.getEvent(masterId), tenant, 'microsoft');
  expect(initialImport.recurrence_pattern?.weekStartsOn).toBe(6);
  expect(expandScheduleEntryOccurrences({
    scheduled_start: start, is_all_day: false, recurrence_pattern: initialImport.recurrence_pattern,
  }, start, through, [])).toEqual(original);
  if (isSingle) failGraphDeleteFor = masterId;
  try {
    expect(await actOnSchedule(() => deleteScheduleEntry(selected.entry_id, scope))).toMatchObject({ success: true, deleted: true });
    const saved = await ScheduleEntry.get(db, tenant, entry.entry_id);
    expect(saved?.recurrence_pattern?.weekStartsOn).toBe(6);
    expect(expandScheduleEntryOccurrences(saved!, start, through, [])).toEqual(expected);
    if (isSingle) {
      await expect.poll(async () => (await mapping())?.sync_status).toBe('error');
      expect(await instanceStarts()).toEqual(before);
      expect(await mapping()).toMatchObject({ external_event_id: masterId });
      failGraphDeleteFor = undefined;
      failGraphPropertyFor = masterId;
      await expect(sync()).resolves.toMatchObject({ success: false });
      expect(await instanceStarts()).toEqual(expected.map((date) => date.toISOString()));
      expect(await mapping()).toMatchObject({ sync_status: 'error', external_event_id: masterId });
      failGraphPropertyFor = undefined;
      await expect(sync()).resolves.toMatchObject({ success: true, externalEventId: masterId });
    }
    await expect.poll(instanceStarts).toEqual(expected.map((date) => date.toISOString()));
    await expect.poll(async () => (await mapping())?.sync_status).toBe('synced');
    await expect(sync()).resolves.toMatchObject({ success: true, externalEventId: masterId });
    expect(await instanceStarts()).toEqual(expected.map((date) => date.toISOString()));
    const native = await fetch(`${graphBase}/v1.0/me/calendar/events/${masterId}`, { headers });
    expect(native.ok).toBe(true);
    expect(await native.json()).toMatchObject({ id: masterId, recurrence: { pattern: { firstDayOfWeek: 'sunday' } } });
    const master = await adapter.getEvent(masterId);
    const reimport = await mapExternalEventToScheduleEntry(master, tenant, 'microsoft');
    expect(expandScheduleEntryOccurrences({
      scheduled_start: new Date(reimport.scheduled_start!), is_all_day: false, recurrence_pattern: reimport.recurrence_pattern,
    }, start, through, [])).toEqual(expected);
    const reimported = await reimportMappedSeries(microsoft, mappingId, masterId, entry.entry_id);
    expect(reimported.recurrence_pattern?.weekStartsOn).toBe(6);
    expect(expandScheduleEntryOccurrences(reimported, start, through, [])).toEqual(expected);
  } finally {
    failGraphDeleteFor = undefined;
    failGraphPropertyFor = undefined;
  }
});

it.each([IEditScope.SINGLE, IEditScope.FUTURE])(
  'updates the existing Outlook master after %s deletion of a legacy FREQ=DAILY;BYDAY=MO,TU,WE,TH,FR series',
  async (scope) => {
    const start = new Date('2027-03-08T14:15:00Z'); // Monday
    const through = new Date('2027-03-20T00:00:00Z');
    const original = [0, 1, 2, 3, 4].map((days) => new Date(+start + days * 86_400_000));
    const microsoft = fixture.providers[1];
    const headers = {
      authorization: `Bearer ${microsoft.provider_config.accessToken}`,
      'content-type': 'application/json',
    };
    const entry = await ScheduleEntry.create(db, tenant, {
      title: 'Legacy daily workdays Outlook series',
      scheduled_start: start,
      scheduled_end: new Date(+start + 3_600_000),
      status: 'scheduled',
      work_item_type: 'ad_hoc',
      is_recurring: true,
      recurrence_pattern: {
        startDate: start,
        timeZone: 'UTC',
        frequency: 'daily',
        interval: 1,
        daysOfWeek: [0, 1, 2, 3, 4],
        count: original.length,
      },
    }, { assignedUserIds: [userId] });
    const masterId = await seedOutlookMaster(
      entry,
      headers,
      {
        pattern: {
          type: 'weekly',
          interval: 1,
          daysOfWeek: ['monday', 'tuesday', 'wednesday', 'thursday', 'friday'],
          firstDayOfWeek: 'sunday',
        },
        range: { type: 'numbered', numberOfOccurrences: original.length, startDate: '2027-03-08', recurrenceTimeZone: 'UTC' },
      },
      'RRULE:FREQ=DAILY;BYDAY=MO,TU,WE,TH,FR;COUNT=5',
    );
    const owner = tenantDb(db, tenant);
    const mappingId = randomUUID();
    await owner.table('calendar_providers').insert({
      tenant, id: microsoft.id, user_id: userId, provider_type: 'microsoft',
      provider_name: microsoft.name, calendar_id: microsoft.calendar_id, is_active: true,
    }).onConflict(['id', 'tenant']).ignore();
    await owner.table('calendar_event_mappings').insert({
      tenant, id: mappingId, schedule_entry_id: entry.entry_id, calendar_provider_id: microsoft.id,
      external_event_id: masterId, sync_status: 'synced', sync_direction: 'to_external',
    });

    const mapping = () => owner.table('calendar_event_mappings').where('id', mappingId).first();
    const instanceStarts = async () => {
      const params = new URLSearchParams({ startDateTime: start.toISOString(), endDateTime: through.toISOString() });
      const response = await fetch(`${graphBase}/v1.0/me/calendar/events/${masterId}/instances?${params}`, { headers });
      expect(response.ok).toBe(true);
      const { value } = await response.json();
      expect(value.every((instance: { seriesMasterId: string }) => instance.seriesMasterId === masterId)).toBe(true);
      return value.map((instance: { start: { dateTime: string } }) => instance.start.dateTime);
    };

    try {
      expect(await instanceStarts()).toEqual(original.map((date) => date.toISOString()));
      const selectedIndex = 2; // Wednesday 2027-03-10
      const expected = scope === IEditScope.SINGLE
        ? original.filter((_, index) => index !== selectedIndex)
        : original.slice(0, selectedIndex);

      await deleteSlot(entry.entry_id, original[selectedIndex], scope);

      const saved = await ScheduleEntry.get(db, tenant, entry.entry_id);
      expect(saved).toBeDefined();
      expect(expandScheduleEntryOccurrences(saved!, start, through, [])).toEqual(expected);

      await expect.poll(instanceStarts, { timeout: 10000 }).toEqual(expected.map((date) => date.toISOString()));
      await expect.poll(async () => (await mapping())?.sync_status, { timeout: 10000 }).toBe('synced');
      expect(await mapping()).toMatchObject({ id: mappingId, external_event_id: masterId, sync_status: 'synced' });

      const native = await fetch(`${graphBase}/v1.0/me/calendar/events/${masterId}`, { headers });
      expect(native.ok).toBe(true);
      expect(await native.json()).toMatchObject({ id: masterId });

      const reimported = await reimportMappedSeries(microsoft, mappingId, masterId, entry.entry_id);
      expect(expandScheduleEntryOccurrences(reimported, start, through, [])).toEqual(expected);
    } finally {
      await owner.table('schedule_entries').where('entry_id', entry.entry_id).delete();
    }
  },
);
