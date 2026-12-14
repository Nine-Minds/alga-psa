import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { EmulatorHost } from '@alga-psa/emulator-host';
import msgraph, { registerTenantedClient, setSignedInUser, authorizeOverHttp, exchangeCodeOverHttp } from '@alga-psa/emulator-msgraph';
import { parseCalendarDateTime } from '@alga-psa/core';
import type { CalendarProviderConfig, ExternalCalendarEvent } from '@alga-psa/types';
import { MicrosoftCalendarAdapter as SharedAdapter } from '@alga-psa/integrations/services/calendar/providers/MicrosoftCalendarAdapter';
import { MicrosoftCalendarAdapter as EnterpriseAdapter } from '@alga-psa/ee-calendar/lib/services/calendar/providers/MicrosoftCalendarAdapter';
import { mapExternalEventToScheduleEntry } from '@alga-psa/ee-calendar/lib/utils/calendar/eventMapping';
import { generateMicrosoftCalendarAuthUrl as sharedAuthUrl } from '@alga-psa/integrations/utils/calendar/oauthHelpers';
import { getMicrosoftTokenUrl } from '@alga-psa/shared/services/email/microsoftGraphEndpoints';
import { microsoftIssuerKindFromSource, resolveMicrosoftOAuthAuthority } from '@alga-psa/shared/services/email/microsoftAuthority';
import { generateMicrosoftCalendarAuthUrl as enterpriseAuthUrl } from '@alga-psa/ee-calendar/lib/utils/calendar/oauthHelpers';

const { persistTokens } = vi.hoisted(() => ({ persistTokens: vi.fn(async () => undefined) }));
// Provider persistence and the EE stored-profile lookup are fixture boundaries.
// HTTP, OAuth token exchange/refresh, event projection and vendor state execute normally.
vi.mock('@alga-psa/integrations/services/calendar/CalendarProviderService', () => ({
  CalendarProviderService: class { updateProvider = persistTokens; },
}));
vi.mock('@alga-psa/ee-calendar/lib/services/calendar/CalendarProviderService', () => ({
  CalendarProviderService: class { updateProvider = persistTokens; },
}));
const defaultProfile = {
  status: 'ready', tenantId: 'calendar-tenant', consumerType: 'calendar',
  clientId: 'calendar-client', clientSecret: 'synthetic-calendar-secret',
  microsoftTenantId: 'common',
} as Record<string, unknown>;
vi.mock('@alga-psa/ee-calendar/lib/microsoftConsumerProfileResolution', () => ({
  resolveMicrosoftConsumerProfileConfig: vi.fn(async () => defaultProfile),
}));

let host: EmulatorHost;
let base: string;
let control: string;
async function controlPost(path: string, body = {}) {
  const response = await fetch(`${control}/control/msgraph/${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  expect(response.ok).toBe(true);
  const result = await response.json();
  expect(result.ok).toBe(true);
  return result.result;
}
async function events() {
  const response = await fetch(`${control}/control/msgraph/state/calendar-events`);
  expect(response.ok).toBe(true);
  return (await response.json()).result;
}

beforeAll(async () => {
  host = new EmulatorHost({ emulators: [msgraph], controlPort: 0, ports: { msgraph: 0 } });
  const started = await host.start();
  base = `http://127.0.0.1:${started.ports.msgraph}`;
  control = `http://127.0.0.1:${started.controlPort}`;
  vi.stubEnv('MICROSOFT_LOGIN_BASE_URL', `${base}/`);
  vi.stubEnv('MICROSOFT_GRAPH_BASE_URL', `${base}/v1.0/`);
});
beforeEach(async () => { await controlPost('reset'); persistTokens.mockClear(); });
afterAll(async () => { vi.unstubAllEnvs(); await host?.stop(); });

const example: ExternalCalendarEvent = {
  id: '', provider: 'microsoft', title: 'Customer visit', description: '<p>Review backup restoration</p>',
  start: { dateTime: '2026-09-20T10:00:00Z', timeZone: 'UTC' },
  end: { dateTime: '2026-09-20T11:00:00Z', timeZone: 'UTC' },
  location: 'Conference room', visibility: 'private',
  attendees: [{ email: 'customer@example.test', name: 'Customer', responseStatus: 'accepted' }],
};

/** OAuth dance plus a connected adapter, as a provider row would hold it. */
async function connect(Adapter: any, authUrl: any, expired = false) {
  const clientId = 'calendar-client', clientSecret = 'synthetic-calendar-secret';
  await controlPost('seed/client', { clientId, clientSecret });
  const redirectUri = 'http://localhost/calendar-callback';
  const url = await authUrl({ clientId, redirectUri, state: 'calendar-state', tenantId: 'common' });
  expect(new URL(url).origin).toBe(base);
  const authorization = await fetch(url, { redirect: 'manual' });
  expect(authorization.status).toBe(302);
  const callback = new URL(authorization.headers.get('location')!);
  expect(callback.searchParams.get('state')).toBe('calendar-state');
  const tokenResponse = await fetch(`${base}/common/oauth2/v2.0/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, grant_type: 'authorization_code', code: callback.searchParams.get('code')!, redirect_uri: redirectUri }) });
  expect(tokenResponse.ok).toBe(true);
  const token = await tokenResponse.json();
  const config: CalendarProviderConfig = {
    id: 'calendar-provider', tenant: 'calendar-tenant', user_id: 'calendar-user', name: 'Calendar',
    provider_type: 'microsoft', calendar_id: 'calendar', active: true, sync_direction: 'bidirectional',
    connection_status: 'connected', created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
    provider_config: { clientId, clientSecret, accessToken: token.access_token, refreshToken: token.refresh_token, tokenExpiresAt: new Date(expired ? 0 : Date.now() + 3600000).toISOString() },
  };
  const adapter = new Adapter(config);
  await adapter.connect();
  return { adapter, oldToken: token.access_token, config };
}

for (const { name, Adapter, authUrl } of [
  { name: 'shared', Adapter: SharedAdapter, authUrl: sharedAuthUrl },
  { name: 'enterprise', Adapter: EnterpriseAdapter, authUrl: enterpriseAuthUrl },
]) {
  describe(`${name} Microsoft calendar adapter over Graph wire`, () => {
    const connected = (expired = false) => connect(Adapter, authUrl, expired);

    it('creates, reloads, lists, updates and deletes the primary-calendar event', async () => {
      const { adapter } = await connected();
      expect(await adapter.testConnection()).toEqual({ success: true });
      expect(await adapter.listCalendars()).toEqual([{ id: 'calendar', name: 'Calendar', primary: true }]);
      const created = await adapter.createEvent(example);
      expect(created.id).toBeTruthy();
      const reloaded: ExternalCalendarEvent = await adapter.getEvent(created.id);
      expect(reloaded).toMatchObject({ ...example, id: created.id, start: { timeZone: 'UTC' }, end: { timeZone: 'UTC' } });
      expect(parseCalendarDateTime(reloaded.start.dateTime!, reloaded.start.timeZone).toISOString()).toBe('2026-09-20T10:00:00.000Z');
      expect(parseCalendarDateTime(reloaded.end.dateTime!, reloaded.end.timeZone).toISOString()).toBe('2026-09-20T11:00:00.000Z');
      expect(await events()).toEqual([expect.objectContaining({ id: created.id, subject: example.title, location: { displayName: example.location }, sensitivity: 'private' })]);
      expect(await adapter.listEvents(new Date('2026-09-20T00:00:00Z'), new Date('2026-09-21T00:00:00Z'))).toHaveLength(1);
      expect(await adapter.listEvents(new Date('2026-09-22T00:00:00Z'), new Date('2026-09-23T00:00:00Z'))).toEqual([]);
      await adapter.updateEvent(created.id, { title: 'Rescheduled visit', location: 'Remote', visibility: 'default', start: { dateTime: '2026-09-20T12:00:00Z', timeZone: 'UTC' }, end: { dateTime: '2026-09-20T13:00:00Z', timeZone: 'UTC' } });
      const updated: ExternalCalendarEvent = await adapter.getEvent(created.id);
      expect(updated).toMatchObject({ title: 'Rescheduled visit', location: 'Remote', visibility: 'default', start: { timeZone: 'UTC' }, end: { timeZone: 'UTC' } });
      expect(parseCalendarDateTime(updated.start.dateTime!, updated.start.timeZone).toISOString()).toBe('2026-09-20T12:00:00.000Z');
      expect(parseCalendarDateTime(updated.end.dateTime!, updated.end.timeZone).toISOString()).toBe('2026-09-20T13:00:00.000Z');
      await adapter.deleteEvent(created.id);
      expect(await events()).toEqual([]);
      await expect(adapter.getEvent(created.id)).rejects.toMatchObject({ status: 404, code: 'ErrorItemNotFound' });
    });

    it('refreshes expired credentials through the configured login endpoint', async () => {
      const { adapter, oldToken, config } = await connected(true);
      expect(config.provider_config!.accessToken).not.toBe(oldToken);
      expect(persistTokens).toHaveBeenCalledWith('calendar-provider', 'calendar-tenant', expect.objectContaining({ vendorConfig: expect.objectContaining({ accessToken: config.provider_config!.accessToken }) }));
      const created = await adapter.createEvent(example);
      expect((await adapter.getEvent(created.id)).title).toBe(example.title);
    });

    it('follows delta pages, retains the cursor and recovers from invalid sync state', async () => {
      const { adapter } = await connected();
      const start = new Date(Date.now() + 86400000).toISOString();
      const end = new Date(Date.now() + 90000000).toISOString();
      // More than the emulator's 100-event page ensures this calls nextLink.
      const created = await Promise.all(Array.from({ length: 101 }, (_, index) => adapter.createEvent({
        ...example, title: `Calendar sync ${index}`, start: { dateTime: start, timeZone: 'UTC' }, end: { dateTime: end, timeZone: 'UTC' },
      })));
      const first = await adapter.fetchDeltaChanges();
      expect(first.resetRequired).toBeUndefined();
      expect(new Set(first.changes.map(change => change.id))).toEqual(new Set(created.map(event => event.id)));
      expect(first.changes).toHaveLength(101);
      expect(first.changes.every(change => change.changeType === 'updated')).toBe(true);
      expect(new URL(first.deltaLink!).origin).toBe(base);
      expect((await adapter.fetchDeltaChanges(first.deltaLink)).changes).toEqual([]);
      await adapter.updateEvent(created[0].id, { title: 'Changed during next sync' });
      await adapter.deleteEvent(created[1].id);
      const next = await adapter.fetchDeltaChanges(first.deltaLink);
      expect(next.changes).toEqual([
        { id: created[0].id, changeType: 'updated' },
        { id: created[1].id, changeType: 'deleted' },
      ]);
      expect(await adapter.fetchDeltaChanges(`${base}/v1.0/me/calendarView/delta?$deltatoken=expired`))
        .toEqual({ changes: [], resetRequired: true });
      const recovered = await adapter.fetchDeltaChanges();
      expect(recovered.changes).toHaveLength(100);
      expect(recovered.changes.map(change => change.id)).not.toContain(created[1].id);
    });

    it.each([403, 429, 503])('surfaces HTTP %s without creating an event, then permits a deliberate retry', async status => {
      const { adapter } = await connected();
      await controlPost('faults/operation-fault/arm', { operation: 'POST /me/calendar/events', status, body: { error: { code: `Model${status}`, message: 'Injected provider failure' } }, remaining: 1 });
      await expect(adapter.createEvent(example)).rejects.toMatchObject({ status, code: `Model${status}` });
      expect(await events()).toEqual([]);
      const created = await adapter.createEvent(example);
      expect(await events()).toEqual([expect.objectContaining({ id: created.id })]);
    });
  });
}

/**
 * A series created in Outlook, not by Alga: no AlgaRRULE extended property, so
 * recognising it depends entirely on Graph's own `recurrence` object and on the
 * delta window returning expanded occurrences (`type`, `seriesMasterId`,
 * `originalStart`). Before the recurring-series fix the adapter saw only
 * standalone events here, which is what imported one entry per occurrence.
 */
describe('enterprise adapter over a native Outlook recurring series', () => {
  async function seedSeries() {
    const { adapter } = await connect(EnterpriseAdapter, enterpriseAuthUrl);
    const master = (await controlPost('actions/calendar-change', {
      changeType: 'created',
      event: {
        subject: 'Go over advisories in Git @alga',
        start: { dateTime: '2026-10-01T14:15:00', timeZone: 'UTC' },
        end: { dateTime: '2026-10-01T14:45:00', timeZone: 'UTC' },
        recurrence: {
          pattern: { type: 'relativeMonthly', interval: 1, daysOfWeek: ['thursday'], index: 'first' },
          range: { type: 'noEnd', startDate: '2026-10-01' },
        },
      },
    })).event;
    return { adapter: adapter as InstanceType<typeof EnterpriseAdapter>, master };
  }

  it('reads the master as recurring and every delta item as an occurrence of it', async () => {
    const { adapter, master } = await seedSeries();

    const fetched = await adapter.getEvent(master.id);
    expect(fetched.instanceType).toBe('master');
    expect(fetched.recurrence).toEqual(['RRULE:FREQ=MONTHLY;BYDAY=1TH']);
    expect(fetched.recurringEventId).toBeUndefined();

    const { changes } = await adapter.fetchDeltaChanges();
    expect(changes.length).toBeGreaterThan(1);
    expect(changes.every(change => change.changeType === 'updated')).toBe(true);
    // Every change names the master, so one series costs one import.
    expect(new Set(changes.map(change => change.recurringEventId))).toEqual(new Set([master.id]));
    expect(changes.every(change => Boolean(change.originalStart))).toBe(true);
    expect(changes.map(change => change.id)).not.toContain(master.id);

    const occurrence = await adapter.getEvent(changes[0].id);
    expect(occurrence.instanceType).toBe('occurrence');
    expect(occurrence.recurringEventId).toBe(master.id);
  });

  it('reports one cancelled occurrence as a removal and a moved one as an exception', async () => {
    const { adapter, master } = await seedSeries();
    const initial = await adapter.fetchDeltaChanges();
    const cancelled = initial.changes[1];
    const moved = initial.changes[2];

    await controlPost('seed/calendar-occurrence', {
      action: 'cancel', seriesMasterId: master.id, originalStart: cancelled.originalStart,
    });
    await controlPost('seed/calendar-occurrence', {
      action: 'override',
      seriesMasterId: master.id,
      originalStart: moved.originalStart,
      event: {
        subject: 'Advisories (moved) @alga',
        start: { dateTime: '2026-12-04T15:15:00Z', timeZone: 'UTC' },
        end: { dateTime: '2026-12-04T15:45:00Z', timeZone: 'UTC' },
      },
    });

    const next = await adapter.fetchDeltaChanges(initial.deltaLink);
    // Graph gives up the series identity on a removal: only the opaque id
    // arrives, which is why the master's mapping carries an occurrence index.
    expect(next.changes).toEqual(expect.arrayContaining([
      { id: cancelled.id, changeType: 'deleted' },
      expect.objectContaining({ id: moved.id, changeType: 'updated', recurringEventId: master.id }),
    ]));
    const exception = await adapter.getEvent(moved.id);
    expect(exception.instanceType).toBe('exception');
    expect(exception.title).toBe('Advisories (moved) @alga');
    // The master is untouched by either single-occurrence change.
    expect((await adapter.getEvent(master.id)).recurrence).toEqual(['RRULE:FREQ=MONTHLY;BYDAY=1TH']);
  });
});

// Authority selection: the profile's tenant for tenant-owned apps, `common` otherwise.
// Authorize and code exchange go through the real URL builders / token URL and the
// emulator, which enforces single-tenant audiences; refresh runs the real adapters.
const DIRECTORY = '11111111-2222-3333-4444-555555555555';
const authorityCases = [
  { name: 'single-tenant BYO profile', source: 'binding', tenantId: DIRECTORY, expected: DIRECTORY, singleTenant: true },
  { name: 'BYO profile without a tenant', source: 'binding', tenantId: '', expected: 'common', singleTenant: false },
  { name: 'multitenant BYO profile', source: 'binding', tenantId: 'common', expected: 'common', singleTenant: false },
  { name: 'platform-managed profile carrying a tenant id', source: 'app', tenantId: DIRECTORY, expected: 'common', singleTenant: false },
];

describe.each(authorityCases)('calendar OAuth authority: $name', ({ source, tenantId, expected, singleTenant }) => {
  const clientId = 'calendar-client', clientSecret = 'synthetic-calendar-secret';
  const redirectUri = 'http://localhost/calendar-callback';

  async function seed() {
    await registerTenantedClient(control, singleTenant
      ? { clientId, clientSecret, signInAudience: 'AzureADMyOrg', homeTenantId: DIRECTORY }
      : { clientId, clientSecret });
    await setSignedInUser(control, { userPrincipalName: 'jamie@cedar.example', tenantId: DIRECTORY });
  }
  const authority = () => resolveMicrosoftOAuthAuthority({ issuerKind: microsoftIssuerKindFromSource(source), profileTenantId: tenantId });

  it.each([['shared', sharedAuthUrl], ['enterprise', enterpriseAuthUrl]] as const)('%s authorize URL and token exchange use the resolved authority', async (_n, authUrl) => {
    await seed();
    expect(authority()).toBe(expected);
    const url = new URL(await authUrl({ clientId, redirectUri, state: 'calendar-state', tenantId: authority() }));
    expect(url.pathname).toBe(`/${expected}/oauth2/v2.0/authorize`);
    expect(url.searchParams.get('scope')).not.toMatch(/Mail\.Read/);
    const outcome = await authorizeOverHttp(base, expected, { clientId, redirectUri, scope: url.searchParams.get('scope')!, state: 'calendar-state' });
    expect(outcome.error).toBeUndefined();
    expect(outcome.code).toBeTruthy();
    const tokenUrl = getMicrosoftTokenUrl(authority());
    expect(new URL(tokenUrl).pathname).toBe(`/${expected}/oauth2/v2.0/token`);
    const tokens = await exchangeCodeOverHttp(base, expected, { clientId, clientSecret, code: outcome.code!, redirectUri });
    expect(tokens.status).toBe(200);
    expect(tokens.body.access_token).toBeTruthy();
  });

  it.each([['shared', SharedAdapter], ['enterprise', EnterpriseAdapter]] as const)('%s adapter refresh uses the resolved authority', async (_n, Adapter) => {
    await seed();
    const outcome = await authorizeOverHttp(base, expected, { clientId, redirectUri, scope: 'Calendars.ReadWrite offline_access', state: 's' });
    const tokens = await exchangeCodeOverHttp(base, expected, { clientId, clientSecret, code: outcome.code!, redirectUri });
    Object.assign(defaultProfile, { credentialSource: source, microsoftTenantId: tenantId });
    const config: CalendarProviderConfig = {
      id: 'calendar-provider', tenant: 'calendar-tenant', user_id: 'calendar-user', name: 'Calendar',
      provider_type: 'microsoft', calendar_id: 'calendar', active: true, sync_direction: 'bidirectional',
      connection_status: 'connected', created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
      provider_config: {
        clientId, clientSecret, tenantId, accessToken: 'stale', refreshToken: tokens.body.refresh_token,
        tokenExpiresAt: new Date(0).toISOString(),
      },
    };
    try {
      const adapter = new Adapter(config);
      await adapter.connect();
      expect(config.provider_config!.accessToken).not.toBe('stale');
    } finally {
      Object.assign(defaultProfile, { credentialSource: undefined, microsoftTenantId: 'common' });
    }
  });
});

it('a single-tenant calendar app is rejected on /common, which is why the profile tenant must be used', async () => {
  await registerTenantedClient(control, { clientId: 'st-client', clientSecret: 's', signInAudience: 'AzureADMyOrg', homeTenantId: DIRECTORY });
  const outcome = await authorizeOverHttp(base, 'common', { clientId: 'st-client', redirectUri: 'http://localhost/calendar-callback', scope: 'Calendars.ReadWrite offline_access' });
  expect(outcome.code).toBeUndefined();
});

describe('enterprise adapter DST repeated-hour offset preservation over Graph wire', () => {
  it('preserves distinct EDT (-04:00) and EST (-05:00) offsets on createEvent, updateEvent, and round-trip reimport', async () => {
    const { adapter } = await connect(EnterpriseAdapter, enterpriseAuthUrl);
    const firstStartIso = '2026-11-01T05:30:00.000Z';  // 01:30 EDT (-04:00)
    const firstEndIso = '2026-11-01T06:00:00.000Z';    // 02:00 EDT / 01:00 EST -> 01:00 EST (-05:00)
    const secondStartIso = '2026-11-01T06:30:00.000Z'; // 01:30 EST (-05:00)
    const secondEndIso = '2026-11-01T07:00:00.000Z';   // 02:00 EST (-05:00)

    const first = await adapter.createEvent({
      id: '',
      provider: 'microsoft',
      title: 'Fall-back first 01:30',
      description: '',
      start: { dateTime: firstStartIso, timeZone: 'America/New_York' },
      end: { dateTime: firstEndIso, timeZone: 'America/New_York' },
    });
    const second = await adapter.createEvent({
      id: '',
      provider: 'microsoft',
      title: 'Fall-back second 01:30',
      description: '',
      start: { dateTime: secondStartIso, timeZone: 'America/New_York' },
      end: { dateTime: secondEndIso, timeZone: 'America/New_York' },
    });

    const storedEvents = await events();
    const storedFirst = storedEvents.find((item: { id: string }) => item.id === first.id);
    const storedSecond = storedEvents.find((item: { id: string }) => item.id === second.id);
    expect(storedFirst.start).toEqual({ dateTime: '2026-11-01T01:30:00.000-04:00', timeZone: 'America/New_York' });
    expect(storedSecond.start).toEqual({ dateTime: '2026-11-01T01:30:00.000-05:00', timeZone: 'America/New_York' });

    const reloadedFirst = await adapter.getEvent(first.id);
    const reloadedSecond = await adapter.getEvent(second.id);
    expect(parseCalendarDateTime(reloadedFirst.start.dateTime!, reloadedFirst.start.timeZone).toISOString()).toBe(firstStartIso);
    expect(parseCalendarDateTime(reloadedSecond.start.dateTime!, reloadedSecond.start.timeZone).toISOString()).toBe(secondStartIso);

    const mappedFirst = await mapExternalEventToScheduleEntry(reloadedFirst, 'calendar-tenant', 'microsoft', new Map());
    const mappedSecond = await mapExternalEventToScheduleEntry(reloadedSecond, 'calendar-tenant', 'microsoft', new Map());
    expect(mappedFirst.scheduled_start?.toISOString()).toBe(firstStartIso);
    expect(mappedSecond.scheduled_start?.toISOString()).toBe(secondStartIso);

    // Move the first event from the first 01:30 (-04:00) into the second 01:30 (-05:00).
    await adapter.updateEvent(first.id, {
      start: { dateTime: secondStartIso, timeZone: 'America/New_York' },
      end: { dateTime: secondEndIso, timeZone: 'America/New_York' },
    });
    const movedStored = (await events()).find((item: { id: string }) => item.id === first.id);
    expect(movedStored.start).toEqual({ dateTime: '2026-11-01T01:30:00.000-05:00', timeZone: 'America/New_York' });
    const reloadedMoved = await adapter.getEvent(first.id);
    expect(parseCalendarDateTime(reloadedMoved.start.dateTime!, reloadedMoved.start.timeZone).toISOString()).toBe(secondStartIso);
    const mappedMoved = await mapExternalEventToScheduleEntry(reloadedMoved, 'calendar-tenant', 'microsoft', new Map());
    expect(mappedMoved.scheduled_start?.toISOString()).toBe(secondStartIso);

    // Recurring update across the two repeated 01:30 instants exercises sameGraphStart too.
    const recurring = await adapter.createEvent({
      id: '',
      provider: 'microsoft',
      title: 'Fall-back recurring',
      description: '',
      start: { dateTime: firstStartIso, timeZone: 'America/New_York' },
      end: { dateTime: firstEndIso, timeZone: 'America/New_York' },
      recurrence: ['RRULE:FREQ=DAILY;COUNT=3'],
    });
    await adapter.updateEvent(recurring.id, {
      start: { dateTime: secondStartIso, timeZone: 'America/New_York' },
      end: { dateTime: secondEndIso, timeZone: 'America/New_York' },
      recurrence: ['RRULE:FREQ=DAILY;COUNT=3'],
    });
    const movedRecurring = (await events()).find((item: { id: string }) => item.id === recurring.id);
    expect(movedRecurring.start).toEqual({ dateTime: '2026-11-01T01:30:00.000-05:00', timeZone: 'America/New_York' });
    const reloadedRecurring = await adapter.getEvent(recurring.id);
    expect(parseCalendarDateTime(reloadedRecurring.start.dateTime!, reloadedRecurring.start.timeZone).toISOString()).toBe(secondStartIso);

    // Invalid timeZone falls back cleanly to UTC rather than throwing or emitting a mismatched zone.
    const invalidZone = await adapter.createEvent({
      id: '',
      provider: 'microsoft',
      title: 'Invalid zone fallback',
      description: '',
      start: { dateTime: firstStartIso, timeZone: 'Not/A_Real_Zone' },
      end: { dateTime: firstEndIso, timeZone: 'Not/A_Real_Zone' },
    });
    const storedInvalidZone = (await events()).find((item: { id: string }) => item.id === invalidZone.id);
    expect(storedInvalidZone.start).toEqual({ dateTime: firstStartIso, timeZone: 'UTC' });

    // All-day events stay date-only UTC midnight without an offset.
    const allDay = await adapter.createEvent({
      id: '',
      provider: 'microsoft',
      title: 'All-day DST boundary',
      description: '',
      start: { date: '2026-11-01', timeZone: 'UTC' },
      end: { date: '2026-11-02', timeZone: 'UTC' },
    });
    const storedAllDay = (await events()).find((item: { id: string }) => item.id === allDay.id);
    expect(storedAllDay.start).toEqual({ dateTime: '2026-11-01T00:00:00', timeZone: 'UTC' });
    expect(storedAllDay.isAllDay).toBe(true);
  });
});
