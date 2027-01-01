import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Deterministic wave-count harness for the Clients/Contacts page-bootstrap actions.
 *
 * Every data dependency is mocked with a fixed delay that models one overseas round
 * trip. A "wave" is a layer of dependent awaits: a call that starts after another call
 * finished sits one wave deeper. These are MODELLED numbers, not observed latency.
 */
vi.setConfig({ testTimeout: 20_000 });

const RTT_MS = 200;
const TOLERANCE_MS = 40;

type Call = { name: string; start: number; end: number };
let calls: Call[] = [];
let t0 = 0;

function dep<T>(name: string, value: T | (() => T), delay = RTT_MS): Promise<T> {
  const start = performance.now() - t0;
  const log = calls; // a late call from an earlier run must not pollute this run
  return new Promise<T>((resolve) => {
    setTimeout(() => {
      log.push({ name, start, end: performance.now() - t0 });
      resolve(typeof value === 'function' ? (value as () => T)() : value);
    }, delay);
  });
}

const user = { user_id: 'user-1', tenant: 'tenant-1' };
const contactRows = Array.from({ length: 10 }, (_, i) => ({
  contact_name_id: `contact-${i}`,
  full_name: `Contact ${i}`,
  email: `contact${i}@emeraldcity.oz`,
  client_id: 'client-0',
  client_name: 'Emerald City',
  is_inactive: false,
  phone_numbers: [],
  additional_email_addresses: [],
}));
const clientRows = Array.from({ length: 12 }, (_, i) => ({
  client_id: `client-${i}`,
  client_name: `Client ${i}`,
  client_type: 'company',
  is_inactive: false,
  properties: { website: 'https://example.com' },
}));

const prefValues: Record<string, unknown> = { contacts_page_size: 25 };
// Test knobs: a saved view that sets the page size, and a preference read that is much slower than a round trip.
let savedView: unknown = null;
let listViewArgs: unknown[] = [];
let clientLookup: () => unknown = () => ({ clients: [], total: 0 });
let preferenceDelay = RTT_MS;
let userDelay = RTT_MS;

vi.mock('@alga-psa/auth', () => ({ getCurrentUser: () => dep('user', user, userDelay) }));
vi.mock('../lib/usersHelpers', () => ({ getCurrentUserAsync: () => dep('user', user, userDelay) }));
vi.mock('@alga-psa/user-composition/actions', () => ({
  getCurrentUser: () => dep('user', user),
  getUserPreference: (_id: string, name: string) => dep('preference', prefValues[name] ?? null),
  getCurrentUserPreference: (name: string) => dep('preference', prefValues[name] ?? null, preferenceDelay),
  getCurrentUserPreferencesBatch: () => dep('preferences', { company_view_mode: 'grid' }),
  getUserPreferencesBatch: () => dep('preferences', { company_view_mode: 'grid' }),
}));
vi.mock('@alga-psa/list-views/lib/loadInitialListView', () => ({
  loadInitialListView: (...args: unknown[]) => (listViewArgs = args) && dep('listViews', { collection: { views: [], defaultViewId: null, canShare: false }, view: savedView, invalidView: false }),
}));
vi.mock('../lib/listTagSeed', () => ({
  loadListTagPermissions: () => dep('tagPermissions', { canAdd: true }),
  loadListTagMappings: () => dep('rowTags', []),
}));
vi.mock('./queryActions', () => ({
  getContactsListPage: () => dep('page', { contacts: contactRows, tags: {}, totalCount: 10, page: 1 }),
  getContactListOutput: vi.fn(),
}));
vi.mock('./clientPickerActions', () => ({
  searchClientsForPicker: () => dep('clientLookup', () => clientLookup()),
}));
vi.mock('./contact-actions/contactActions', () => ({ exportContactsToCSV: vi.fn() }));
vi.mock('./clientActions', () => ({
  getAllClientsPaginated: () => dep('page', { clients: clientRows, totalCount: 12, page: 1, pageSize: 12 }),
}));
vi.mock('./clientTicketStatsActions', () => ({
  getClientOpenTicketCounts: () => dep('ticketCounts', { 'client-0': 3 }),
}));

/** Depth of the longest dependency chain among calls that finished before `until`. */
function waves(until: number): number {
  const done = calls.filter((c) => c.end <= until + TOLERANCE_MS);
  const depth = new Map<Call, number>();
  for (const c of [...done].sort((a, b) => a.start - b.start)) {
    const before = done.filter((o) => o !== c && o.end <= c.start + TOLERANCE_MS && depth.has(o));
    depth.set(c, 1 + Math.max(0, ...before.map((o) => depth.get(o)!)));
  }
  return Math.max(0, ...depth.values());
}

async function measure<T>(run: () => Promise<T>) {
  calls = [];
  t0 = performance.now();
  const result = await run();
  const wall = performance.now() - t0;
  const report = {
    waves: waves(wall),
    wallMs: Math.round(wall),
    payloadBytes: Buffer.byteLength(JSON.stringify(result, (_k, v) => (v instanceof Promise ? undefined : v))),
    calls: calls.map((c) => `${c.name}@${Math.round(c.start)}-${Math.round(c.end)}`).join(' '),
  };
  console.log(`[modelled ${RTT_MS}ms RTT] ${JSON.stringify(report)}`);
  return { result, ...report };
}

describe('page bootstrap waves (modelled, not observed latency)', () => {
  beforeEach(() => {
    vi.resetModules();
    savedView = null;
    preferenceDelay = RTT_MS;
    userDelay = RTT_MS;
  });

  it('loadContactsPage', async () => {
    const { loadContactsPage } = await import('./contactListPageActions');
    const m = await measure(() => loadContactsPage());
    expect(m.waves).toBeLessThanOrEqual(2);
    expect(m.wallMs).toBeLessThan(RTT_MS * 2 + 150);
    expect(m.result.query.pageSize).toBe(25);
  });

  it('loadContactsPage: a saved view sets the page size and never waits on the preference read', async () => {
    savedView = { view_id: 'v1', list_key: 'contacts', settings: { pageSize: 50 } };
    preferenceDelay = RTT_MS * 5;
    const { loadContactsPage } = await import('./contactListPageActions');
    const m = await measure(() => loadContactsPage());
    expect(m.wallMs).toBeLessThan(RTT_MS * 2 + 150);
    expect(m.result.query.pageSize).toBe(50);
  });

  it('loadContactsPage: a saved view starts the page query without waiting for a slow identity lookup', async () => {
    savedView = { view_id: 'v1', list_key: 'contacts', settings: { pageSize: 50 } };
    userDelay = RTT_MS * 4;
    const { loadContactsPage } = await import('./contactListPageActions');
    const m = await measure(() => loadContactsPage());
    const pageCall = calls.find((c) => c.name === 'page')!;
    const userCall = calls.find((c) => c.name === 'user')!;
    expect(pageCall.start).toBeGreaterThanOrEqual(RTT_MS - TOLERANCE_MS);
    expect(pageCall.end).toBeLessThan(userCall.end); // the page was read while identity was still pending
    expect(m.result.userId).toBe('user-1');
    expect(m.result.query.pageSize).toBe(50);
  });

  it('loadContactsPage: with no usable preference the default page starts without waiting for a slow identity lookup', async () => {
    delete prefValues.contacts_page_size;
    userDelay = RTT_MS * 4;
    try {
      const { loadContactsPage } = await import('./contactListPageActions');
      const m = await measure(() => loadContactsPage());
      const pageCall = calls.find((c) => c.name === 'page')!;
      const userCall = calls.find((c) => c.name === 'user')!;
      expect(pageCall.end).toBeLessThan(userCall.end);
      expect(calls.filter((c) => c.name === 'page')).toHaveLength(1);
      expect(m.result.query.pageSize).toBe(10);
      expect(m.result.pageSize).toBeNull();
      expect(m.result.userId).toBe('user-1');
    } finally {
      prefValues.contacts_page_size = 25;
    }
  });

  it('loadContactsPage: a usable preference still waits for identity before the page query', async () => {
    userDelay = RTT_MS * 2;
    const { loadContactsPage } = await import('./contactListPageActions');
    await measure(() => loadContactsPage());
    const pageCall = calls.find((c) => c.name === 'page')!;
    const userCall = calls.find((c) => c.name === 'user')!;
    expect(pageCall.start).toBeGreaterThanOrEqual(userCall.end - TOLERANCE_MS);
  });

  it('loadContactsPage: without a saved view the preference sets the page size, else null', async () => {
    const { loadContactsPage } = await import('./contactListPageActions');
    expect((await loadContactsPage()).pageSize).toBe(25);
    delete prefValues.contacts_page_size;
    const none = await loadContactsPage();
    prefValues.contacts_page_size = 25;
    expect(none.pageSize).toBeNull();
    expect(none.query.pageSize).toBe(10);
  });

  it('loadContactsPage: a view with clients looks them up once, before the page query, and drops the dead ones', async () => {
    savedView = { view_id: 'v1', list_key: 'contacts', settings: { filters: { clientIds: ['live', 'gone'] } } };
    clientLookup = () => ({ clients: [{ client_id: 'live' }], total: 1 });
    const { loadContactsPage } = await import('./contactListPageActions');
    const m = await measure(() => loadContactsPage());
    const lookups = calls.filter((c) => c.name === 'clientLookup');
    expect(lookups).toHaveLength(1);
    expect(calls.find((c) => c.name === 'page')!.start).toBeGreaterThanOrEqual(lookups[0].end - TOLERANCE_MS);
    expect(m.result.query.clientIds).toEqual(['live']);
    expect(m.result.verifiedClientIds).toEqual(['live']);
  });

  it('loadContactsPage: keeps the clients of a view when they cannot be checked', async () => {
    savedView = { view_id: 'v1', list_key: 'contacts', settings: { filters: { clientIds: ['live', 'gone'] } } };
    clientLookup = () => Promise.reject(new Error('offline'));
    const { loadContactsPage } = await import('./contactListPageActions');
    const result = await loadContactsPage();
    expect(result.query.clientIds).toEqual(['live', 'gone']);
    expect(result.verifiedClientIds).toEqual(['live', 'gone']);
  });

  it('loadContactsPage: a view without clients adds no lookup', async () => {
    savedView = { view_id: 'v1', list_key: 'contacts', settings: { filters: { status: 'all' } } };
    const { loadContactsPage } = await import('./contactListPageActions');
    const m = await measure(() => loadContactsPage());
    expect(calls.some((c) => c.name === 'clientLookup')).toBe(false);
    expect(m.result.query.clientIds).toEqual([]);
  });

  it('loadContactsPage: the address changes the query, not what the list opened with', async () => {
    savedView = { view_id: 'v1', list_key: 'contacts', settings: { filters: { status: 'all', tags: ['vip'] } } };
    const { loadContactsPage } = await import('./contactListPageActions');
    const { result } = await measure(() => loadContactsPage('view=v1&tags=&clientIds=a&clientIds=b&search=%20dorothy&page=2'));
    expect(listViewArgs).toEqual(['contacts', 'v1', false]);
    expect(result.live.filters).toMatchObject({ status: 'all', tags: ['vip'] });
    expect(result.query).toMatchObject({ status: 'all', tags: [], clientIds: ['a', 'b'], search: 'dorothy', page: 2 });
  });

  it('loadClientsPage: the page query starts without waiting for a slow identity lookup', async () => {
    userDelay = RTT_MS * 4;
    const { loadClientsPage } = await import('./clientListPageActions');
    const m = await measure(() => loadClientsPage(undefined));
    const pageCall = calls.find((c) => c.name === 'page')!;
    const userCall = calls.find((c) => c.name === 'user')!;
    expect(pageCall.end).toBeLessThan(userCall.end);
    expect(m.result!.userId).toBe('user-1');
  });

  it.each([
    ['', undefined, true],
    ['view=v1&status=all', 'v1', false],
    ['view=none', undefined, false],
    ['status=all', undefined, false],
  ])('loadClientsPage: "%s" asks for the view %s, or the personal default: %s', async (address, requested, useDefault) => {
    const { loadClientsPage } = await import('./clientListPageActions');
    await loadClientsPage(address);
    expect(listViewArgs).toEqual(['clients', requested, useDefault]);
  });

  it('loadClientsPage: the address changes the query, not what the list opened with', async () => {
    savedView = { view_id: 'v1', list_key: 'clients', settings: { filters: { status: 'all', tags: ['vip'] }, sort: { by: 'created_at', direction: 'desc' } } };
    const { loadClientsPage } = await import('./clientListPageActions');
    const { result } = await measure(() => loadClientsPage('view=v1&tags=&lifecycle=prospect&search=emerald&page=2'));
    expect(result!.live).toMatchObject({ filters: { status: 'all', tags: ['vip'] }, sort: { by: 'created_at' } });
    expect(result!.query).toEqual({
      page: 2,
      pageSize: 12,
      statusFilter: 'all',
      clientTypeFilter: 'all',
      lifecycleFilter: 'prospect',
      selectedTags: [],
      sortBy: 'created_at',
      sortDirection: 'desc',
      searchTerm: 'emerald',
    });
  });

  it('loadClientsPage: ticket counts are off the critical path', async () => {
    const { loadClientsPage } = await import('./clientListPageActions');
    const m = await measure(() => loadClientsPage(undefined));
    expect(m!.waves).toBeLessThanOrEqual(2);
    expect(m!.wallMs).toBeLessThan(RTT_MS * 2 + 150);
    const page = m!.result!.page!;
    expect(page.openTicketCounts).toBeInstanceOf(Promise);
    expect(await page.openTicketCounts).toEqual({ 'client-0': 3 });
  });
});
