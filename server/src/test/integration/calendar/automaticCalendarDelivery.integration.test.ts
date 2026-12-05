import express from 'express';
import type { Server } from 'node:http';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { EmulatorHost } from '@alga-psa/emulator-host';
import msgraph from '@alga-psa/emulator-msgraph';
import type { Knex } from 'knex';
import { IEditScope, type CalendarProviderConfig, type IUserWithRoles } from '@alga-psa/types';
import { runWithApiKeyUser } from '@alga-psa/auth';
import { runWithTenant, tenantDb } from '@alga-psa/db';
import { deleteScheduleEntry } from '@alga-psa/scheduling/actions/scheduleActions';
import { createTestDbConnection, dropCalendarDeliveryTestDatabase } from '../../../../test-utils/dbConfig';
import ScheduleEntry, { expandScheduleEntryOccurrences } from '@alga-psa/shared/models/scheduleEntry';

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
import { mapExternalEventToScheduleEntry } from '@alga-psa/ee-calendar/lib/utils/calendar/eventMapping';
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

  graphHost = new EmulatorHost({ emulators: [msgraph], controlPort: 0, ports: { msgraph: 0 } });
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
