/**
 * The HaloPSA puller against a fake account. The transport is injected, so the
 * client's policy, token, retry and error mapping are the real ones. The fake
 * answers in the shapes HaloPSA documents; it is not evidence of how a real
 * account behaves.
 */
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HALOPSA_FILES, haloPsaConnector } from '@alga-psa/migration-connectors';
import type { PullRequestFn } from '../src/transport';
import {
  createRedactingLogger, pullSecretValues, validatePullConnection,
  type PullCheckpoint, type PullContext, type PullFeedProgress, type PullOptions,
} from '../src/framework';
import { DirectoryPullSink } from '../src/sinks/directorySink';
import { MemoryPullSink } from '../src/sinks/memorySink';
import { createHaloPsaPuller, haloPsaTokenUrl, type HaloPsaPullerDeps } from '../src/halopsa/index';
import { HALOPSA_PULL_FEEDS } from '../src/halopsa/feeds';
import { publicLookup } from './fakeSource';

type Row = Record<string, any>;

/** One small account, with a password field nobody may store. */
const account = () => ({
  Client: [
    { id: 12, name: 'Northwind Example', website: 'https://northwind.example', inactive: false, accountsid: 'integration-id',
      customfields: [
        { id: 1, name: 'CFtier', label: 'Service tier', display: 'Gold', value: 3 },
        { id: 2, name: 'CFportal', label: 'Portal login', display: 'hunter2-vault', value_is_password_id: true },
        { id: 3, name: 'CFadminPassword', label: 'Admin password', value: 'hunter2-plain' },
      ] },
    { id: 13, name: 'Southbreeze, "Example"', inactive: true },
  ] as Row[],
  Site: [
    { id: 21, client_id: 12.0, name: 'Head office', delivery_address_line1: '1 Market St', country_code_alpha2: 'US' },
    { id: 22, client_id: 13, name: 'Harbour' },
    { id: 23, client_id: 13, name: 'Depot' },
  ] as Row[],
  Users: [
    { id: 31, client_id: 12, site_id: 21, name: 'Ada Byron', firstname: 'Ada', surname: 'Byron', emailaddress: 'ada@northwind.example', login: 'ada-login' },
    { id: 32, client_id: 13, site_id: 22, name: 'Grace Hopper', firstname: 'Grace', surname: 'Hopper', emailaddress: 'grace@southbreeze.example' },
  ] as Row[],
  Agent: [{ id: 7, name: 'Tess Tech', firstname: 'Tess', surname: 'Tech', email: 'tess@msp.example', password: 'agent-secret' }] as Row[],
  Tickets: [
    { id: 1001, client_id: 12, site_id: 21, user_id: 31, summary: 'Old jam', details: 'Jammed', status_id: 9, sla_id: 1, priority_id: 4, team_id: 1, tickettype_id: 5,
      dateoccurred: '2025-01-05T09:00:00', last_update: '2025-01-06T09:00:00', dateclosed: '2025-01-06T09:00:00', attachment_count: 1 },
    { id: 1002, client_id: 12, site_id: 21, user_id: 31, summary: 'New laptop', details: 'Set up', status_id: 1, sla_id: 2, priority_id: 4, team_id: 1, tickettype_id: 5,
      dateoccurred: '2026-06-01T09:00:00', last_update: '2026-06-02T09:00:00', attachment_count: 0 },
    { id: 1003, client_id: 13, site_id: 22, user_id: 32, summary: 'Reopened mailbox', details: 'Full', status_id: 1, sla_id: 1, priority_id: 1, team_id: 2, tickettype_id: 5,
      dateoccurred: '2024-11-11T09:00:00', last_update: '2026-06-03T09:00:00', attachment_count: 0 },
  ] as Row[],
  Actions: [
    { ticket_id: 1001, id: 1, note: 'Cleared', hiddenfromuser: true, who: 'Tess Tech', actionby_agent_id: 7, datetime: '2025-01-06T09:00:00', timetaken: 0.5, actisbillable: true },
    { ticket_id: 1001, id: 2, note: 'Thanks', hiddenfromuser: false, who: 'Ada Byron', actionby_user_id: 31, datetime: '2025-01-06T10:00:00' },
    { ticket_id: 1003, id: 1, note_html: '<p>Raised</p>', hiddenfromuser: false, who: 'Tess Tech', actionby_agent_id: 7, datetime: '2026-06-03T09:00:00', timetaken: 1 },
  ] as Row[],
  Attachment: [{ ticket_id: 1001, id: 501, filename: 'jam.jpg', filesize: 2048, data_base64: 'file-bytes' }] as Row[],
  Asset: [{ id: 41, client_id: 12, site_id: 21, inventory_number: 'AT-041', key_field: 'NW-LAP-1', key_field_name: 'Device Name', assettype_name: 'Laptop' }] as Row[],
  Item: [
    { id: 51, name: 'Edge router', baseprice: 199.99, costprice: 120.5, supplier_id: 91, supplier_name: 'Example Distribution', supplier_part_code: 'ED-CR1',
      item_suppliers: [
        { id: 61, supplier_id: 91, supplier_name: 'Example Distribution', supplier_sku: '', cost: 118.75 },
        { id: 62, supplier_id: 92, supplier_name: 'Second Source', supplier_sku: 'S-99', cost: 121, client_id: 12 },
      ] },
    { id: 52, name: 'Cable', baseprice: 4, costprice: 2, supplier_name: 'Example Distribution', supplier_part_code: 'CB-1', item_suppliers: [] },
  ] as Row[],
  ClientContract: [{ id: 71, client_id: 12, ref: 'NW-SUPPORT', start_date: '2026-01-01T00:00:00', periodchargeamount: 950.5, billing_period_string: 'Monthly' }] as Row[],
  Status: [{ id: 1, name: 'New' }, { id: 9, name: 'Closed' }] as Row[],
  // Priority 4 means different things in the two SLAs.
  Priority: [{ slaid: 1, priorityid: 4, name: 'Low' }, { slaid: 2, priorityid: 4, name: 'Planned' }, { slaid: 1, priorityid: 1, name: 'Critical' }] as Row[],
  TicketType: [{ id: 5, name: 'Incident' }] as Row[],
  Team: [{ id: 1, name: '1st Line' }, { id: 2, name: 'Cloud' }, { id: 3, name: 'Sales' }] as Row[],
  FieldInfo: [{ id: 1, name: 'CFtier' }, { id: 3, name: 'CFadminPassword' }, { id: 4, name: 'CFx', isencrypted: true }] as Row[],
});

const KEYS: Record<string, string> = {
  Client: 'clients', Site: 'sites', Users: 'users', Tickets: 'tickets', Actions: 'actions', Attachment: 'attachments',
  Asset: 'assets', Item: 'items', ClientContract: 'contracts',
};
/** What a list leaves out and only the record itself returns. */
const DETAIL_ONLY = ['item_suppliers', 'billing_period_string'];

interface Reply { status: number; body?: unknown; headers?: Record<string, string> }
interface Seen { method: string; path: string; url: URL; query: URLSearchParams; body?: string; authorization?: string }

function fakeHalo(data: Record<string, Row[]> = account(), intercept: (request: Seen) => Reply | undefined = () => undefined) {
  const requests: Seen[] = [];
  let tokens = 0;
  const request: PullRequestFn = async ({ url, method = 'GET', headers, body }) => {
    const seen: Seen = {
      method, url: new URL(url.toString()), path: url.pathname, query: url.searchParams,
      body: body as string | undefined, authorization: (headers as Record<string, string>)?.authorization,
    };
    requests.push(seen);
    const reply = intercept(seen) ?? answer(seen);
    return {
      status: reply.status, headers: reply.headers ?? {}, destroy: () => undefined,
      body: (async function* stream() { yield new TextEncoder().encode(JSON.stringify(reply.body ?? {})); })(),
    };
  };
  const answer = ({ path, query }: Seen): Reply => {
    if (path === '/auth/token') return { status: 200, body: { access_token: `token-${++tokens}`, expires_in: 3600, token_type: 'Bearer' } };
    const [, , resource, id] = path.split('/');
    const rows = data[resource];
    if (!rows) return { status: 404 };
    if (id) {
      const row = rows.find((candidate) => String(candidate.id) === id);
      return row ? { status: 200, body: row } : { status: 404 };
    }
    let found = rows.map((row) => Object.fromEntries(Object.entries(row).filter(([name]) => !DETAIL_ONLY.includes(name))));
    if (query.get('ticket_id')) found = found.filter((row) => String(row.ticket_id) === query.get('ticket_id'));
    if (query.get('team')) found = found.filter((row) => String(row.team_id) === query.get('team'));
    if (query.get('closed_only') === 'true') found = found.filter((row) => row.dateclosed);
    if (query.get('open_only') === 'true') found = found.filter((row) => !row.dateclosed);
    // The lookups and agents answer with a bare list.
    if (!KEYS[resource]) return { status: 200, body: found };
    const total = found.length;
    if (query.get('pageinate') === 'true') {
      const size = Number(query.get('page_size')), page = Number(query.get('page_no'));
      found = found.slice((page - 1) * size, page * size);
    } else if (query.get('count')) found = found.slice(0, Number(query.get('count')));
    return { status: 200, body: { record_count: total, [KEYS[resource]]: found } };
  };
  return { request, requests, of: (resource: string) => requests.filter((seen) => seen.path === `/api/${resource}`) };
}

const SECRET = 'client-secret-abcdef123456';
const connection = (values: Row = {}) => validatePullConnection(createHaloPsaPuller().fields, {
  baseUrl: 'https://msp.halopsa.example/api', authUrl: 'https://msp.halopsa.example/auth', tenant: 'msp', clientId: 'app-1', clientSecret: SECRET, ...values,
});
const ALL = { since: null, excludeBoards: [] };

function harness(source: ReturnType<typeof fakeHalo>, deps: HaloPsaPullerDeps = {}) {
  const logs: string[] = [], progress: PullFeedProgress[] = [], slept: number[] = [];
  const saved: PullCheckpoint[] = [];
  const write = (message: string, fields?: unknown) => { logs.push(`${message} ${JSON.stringify(fields ?? {})}`); };
  const context: PullContext = {
    signal: new AbortController().signal,
    logger: createRedactingLogger(pullSecretValues(connection()), { info: write, warn: write, error: write }),
    checkpoints: { load: async () => saved.at(-1) ?? null, save: async (checkpoint) => { saved.push(structuredClone(checkpoint)); } },
    onProgress: (item) => { progress.push(item); },
  };
  const puller = createHaloPsaPuller({
    request: source.request, lookup: publicLookup, pageSize: 2, requestIntervalMs: 0,
    sleep: async (ms) => { slept.push(ms); }, ...deps,
  });
  return { puller, context, logs, progress, slept, saved };
}

/** The rows of one stored file. Fixture cells hold no line breaks. */
function table(sink: MemoryPullSink, fileName: string): Row[] {
  const [header, ...lines] = sink.assemble(fileName).trimEnd().split('\n');
  const cells = (line: string) => [...line.matchAll(/("(?:[^"]|"")*"|[^,]*)(?:,|$)/g)].map((match) => match[1].replace(/^"|"$/g, '').replace(/""/g, '"'));
  return lines.map((line) => Object.fromEntries(header.split(',').map((name, index) => [name, cells(line)[index]])));
}

async function pull(source: ReturnType<typeof fakeHalo>, options: PullOptions = ALL, deps: HaloPsaPullerDeps = {}) {
  const run = harness(source, deps);
  const sink = new MemoryPullSink();
  const result = await run.puller.pull(connection(), options, sink, run.context);
  return { ...run, sink, result };
}

const temporary: string[] = [];
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(temporary.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});
async function directory() {
  const path = await mkdtemp(join(tmpdir(), 'pull-halopsa-'));
  temporary.push(path);
  return path;
}

describe('HaloPSA puller', () => {
  it('writes files the unmodified connector converts, with the expected row counts', async () => {
    const path = await directory();
    const run = harness(fakeHalo());
    const result = await run.puller.pull(connection(), ALL, new DirectoryPullSink(path), run.context);
    expect(result.feeds.map((feed) => [feed.feed, feed.records])).toEqual([
      ['Clients', 2], ['Sites', 3], ['Users', 2], ['Agents', 1], ['Tickets', 3], ['Actions', 3], ['Attachments', 1],
      ['Assets', 1], ['Items', 2], ['ItemSuppliers', 2], ['Contracts', 1],
    ]);
    const produced = await haloPsaConnector.produce({ inputDir: path, outputPath: join(path, 'out.amp'), namespace: 'example', defaultCurrency: 'USD' });
    expect(produced.rowCounts).toMatchObject({
      organizations: 2, locations: 3, contacts: 2, tickets: 3, ticket_comments: 3, time_entries: 2, assets: 1,
      products: 2, catalog_prices: 2, vendor_products: 2, contracts: 1, exclusions: 1,
    });
    expect((produced.diagnostics ?? []).filter((item) => /REFERENCE|INVALID|MISSING/.test(item.code))).toEqual([]);
  });

  it('declares the connector’s own files and columns', () => {
    expect(HALOPSA_PULL_FEEDS.map(({ feed, fileName, columns }) => ({ feed, fileName, columns })))
      .toEqual(HALOPSA_FILES.map(({ feed, fileName, columns }) => ({ feed, fileName, columns })));
  });

  it('reads with GET only, apart from a token request that names the tenant', async () => {
    const source = fakeHalo();
    await pull(source);
    const posts = source.requests.filter((request) => request.method !== 'GET');
    expect(posts).toHaveLength(1);
    expect(posts[0].url.toString()).toBe('https://msp.halopsa.example/auth/token?tenant=msp');
    expect(Object.fromEntries(new URLSearchParams(posts[0].body))).toEqual({
      grant_type: 'client_credentials', client_id: 'app-1', client_secret: SECRET, scope: 'all',
    });
    expect(source.requests.filter((request) => request.method === 'GET').every((request) => request.authorization === 'Bearer token-1')).toBe(true);
  });

  it.each([
    ['https://h.example/auth', undefined, 'https://h.example/auth/token'],
    ['https://h.example/auth/', 'a b', 'https://h.example/auth/token?tenant=a%20b'],
    ['https://h.example/auth/token', 'msp', 'https://h.example/auth/token?tenant=msp'],
  ])('builds the token address from %s', (authUrl, tenant, expected) => {
    expect(haloPsaTokenUrl(authUrl, tenant)).toBe(expected);
  });

  it('asks for a new token before the hour is up', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    let moved = false;
    const source = fakeHalo(account(), ({ path }) => {
      if (path === '/api/Actions' && !moved) { moved = true; vi.setSystemTime(Date.now() + 3_599_000); }
      return undefined;
    });
    await pull(source);
    expect(source.requests.filter((request) => request.method === 'POST')).toHaveLength(2);
    expect(source.requests.at(-1)!.authorization).toBe('Bearer token-2');
  });

  it('stays under the documented request rate', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const run = await pull(fakeHalo(), ALL, {
      requestIntervalMs: 450, sleep: async (ms) => { vi.setSystemTime(Date.now() + ms); },
    });
    expect(run.result.feeds).toHaveLength(11);
    const at: number[] = [];
    const timed = fakeHalo(account(), ({ method }) => { if (method === 'GET') at.push(Date.now()); return undefined; });
    await pull(timed, ALL, { requestIntervalMs: 450, sleep: async (ms) => { vi.setSystemTime(Date.now() + ms); } });
    expect(at.slice(1).every((time, index) => time - at[index] >= 450)).toBe(true);
  });

  it.each([
    ['Retry-After', { 'retry-after': '7' }, 2, [7000, 7000]],
    // 1 + 2 + 4 + 8 + 16 + 32 + 4 x 60 seconds outlasts the five-minute window.
    ['no Retry-After', {}, 10, [1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000, 60000, 60000]],
  ])('waits out a rate limit with %s', async (_name, headers, refusals, expected) => {
    let left = refusals as number;
    const source = fakeHalo(account(), ({ path }) => (path === '/api/Client' && left-- > 0 ? { status: 429, headers: headers as Record<string, string> } : undefined));
    const { slept, result } = await pull(source);
    expect(slept).toEqual(expected);
    expect(result.feeds[0].records).toBe(2);
  });

  it('follows record_count when a list returns smaller pages than asked', async () => {
    const data = account();
    const source = fakeHalo(data, ({ path, query }) => {
      if (path !== '/api/Site') return undefined;
      const page = Number(query.get('page_no'));
      return { status: 200, body: { record_count: 3, sites: data.Site.slice(page - 1, page) } };
    });
    const { sink } = await pull(source);
    expect(table(sink, 'Sites.csv').map((row) => row.id)).toEqual(['21', '22', '23']);
  });

  it.each([
    ['ends early', (page: number, sites: Row[]) => (page === 1 ? sites.slice(0, 2) : [])],
    ['repeats its first page', (_page: number, sites: Row[]) => sites.slice(0, 2)],
  ])('refuses a list that %s instead of storing part of it', async (_name, answer) => {
    const data = account();
    const source = fakeHalo(data, ({ path, query }) => (path === '/api/Site'
      ? { status: 200, body: { record_count: 3, sites: answer(Number(query.get('page_no')), data.Site) } } : undefined));
    await expect(pull(source)).rejects.toMatchObject({ code: 'source_pull_incomplete' });
  });

  it('asks again for a long history, and refuses one that stays short', async () => {
    const long = account();
    long.Actions = Array.from({ length: 7 }, (_, index) => ({ ticket_id: 1001, id: index + 1, note: `Note ${index}`, hiddenfromuser: false, datetime: '2025-01-06T09:00:00' }));
    const { sink } = await pull(fakeHalo(long), ALL, { actionCount: 3 });
    expect(table(sink, 'Actions.csv')).toHaveLength(7);

    const capped = fakeHalo(long, ({ path }) => (path === '/api/Actions' ? { status: 200, body: { record_count: 7, actions: long.Actions.slice(0, 3) } } : undefined));
    await expect(pull(capped, ALL, { actionCount: 3 })).rejects.toMatchObject({ code: 'source_pull_incomplete', message: expect.stringContaining('ticket 1001') });
  });

  it('accepts a history whose count includes the system actions it left out', async () => {
    const data = account();
    const source = fakeHalo(data, ({ path, query }) => {
      if (path !== '/api/Actions' || query.get('ticket_id') !== '1001') return undefined;
      const system = { ticket_id: 1001, id: 3, note: 'Rule ran' };
      const own = data.Actions.filter((row) => row.ticket_id === 1001);
      return { status: 200, body: { record_count: 3, actions: query.get('excludesys') ? own : [...own, system] } };
    });
    const { sink } = await pull(source);
    expect(table(sink, 'Actions.csv').filter((row) => row.ticket_id === '1001').map((row) => row.note)).toEqual(['Cleared', 'Thanks']);
  });

  it('refuses a ticket list without its closed tickets, at the check and at the copy', async () => {
    const data = account();
    const source = () => fakeHalo(data, ({ path, query }) => (path === '/api/Tickets' && !query.get('closed_only')
      ? { status: 200, body: { record_count: 2, tickets: data.Tickets.slice(1) } } : undefined));
    await expect(pull(source())).rejects.toMatchObject({ code: 'source_pull_incomplete' });
    const run = harness(source());
    await expect(run.puller.check(connection(), ALL, run.context)).rejects.toMatchObject({ code: 'source_pull_incomplete' });
  });

  it('writes names for ids, with the priority read per SLA', async () => {
    const { sink } = await pull(fakeHalo());
    expect(table(sink, 'Tickets.csv').map((row) => [row.id, row.status_name, row.priority_name, row.tickettype_name, row.team])).toEqual([
      ['1001', 'Closed', 'Low', 'Incident', '1st Line'], ['1002', 'New', 'Planned', 'Incident', '1st Line'], ['1003', 'New', 'Critical', 'Incident', 'Cloud'],
    ]);
  });

  it('reads a ticket on its own when the list leaves the description out', async () => {
    const data = account();
    const source = fakeHalo(data, ({ path, query }) => {
      if (path !== '/api/Tickets' || query.get('closed_only') || query.get('open_only')) return undefined;
      const page = Number(query.get('page_no')), size = Number(query.get('page_size'));
      return { status: 200, body: { record_count: 3, tickets: data.Tickets.slice((page - 1) * size, page * size).map(({ details, user_id, ...row }) => row) } };
    });
    const { sink } = await pull(source);
    expect(table(sink, 'Tickets.csv').map((row) => [row.details, row.user_id])).toEqual([['Jammed', '31'], ['Set up', '31'], ['Full', '32']]);
  });

  it('selects tickets changed since a date, and only their actions and files', async () => {
    const source = fakeHalo();
    const { sink } = await pull(source, { since: '2026-06-01', excludeBoards: [] });
    expect(table(sink, 'Tickets.csv').map((row) => row.id)).toEqual(['1002', '1003']);
    expect(table(sink, 'Actions.csv').map((row) => row.ticket_id)).toEqual(['1003']);
    expect(source.of('Actions').map((request) => request.query.get('ticket_id'))).toEqual(['1002', '1003']);
    expect(source.of('Attachment')).toHaveLength(0);
    // Clients, sites, users and assets always come across in full.
    expect(table(sink, 'Clients.csv')).toHaveLength(2);
  });

  it('leaves out the tickets of an excluded team with their actions', async () => {
    const { sink } = await pull(fakeHalo(), { since: null, excludeBoards: ['1'] });
    expect(table(sink, 'Tickets.csv').map((row) => row.id)).toEqual(['1003']);
    expect(table(sink, 'Actions.csv').map((row) => row.ticket_id)).toEqual(['1003']);
  });

  it('never stores a password field, an integration id or file contents', async () => {
    const source = fakeHalo();
    const { sink } = await pull(source);
    const everything = sink.parts.map((part) => part.body).join('\n');
    for (const secret of ['hunter2-vault', 'hunter2-plain', 'agent-secret', 'integration-id', 'ada-login', 'file-bytes', SECRET, 'token-1']) {
      expect(everything).not.toContain(secret);
    }
    expect(JSON.parse(table(sink, 'Clients.csv')[0].custom_fields)).toEqual({ 'Service tier': 'Gold' });
    expect(source.of('Client')[0].query.get('include_custom_fields')).toBe('1');
  });

  it('keeps the secret and the token out of logs and errors', async () => {
    const refused = fakeHalo(account(), ({ path }) => (path === '/auth/token' ? { status: 400, body: { error: 'invalid_client', secret: SECRET } } : undefined));
    const run = harness(refused);
    const failure = await run.puller.pull(connection(), ALL, new MemoryPullSink(), run.context).catch((error) => error);
    expect(failure).toMatchObject({ code: 'source_auth_failed' });
    const done = await pull(fakeHalo());
    expect(`${failure.message} ${failure.stack} ${run.logs.join()} ${done.logs.join()}`).not.toMatch(/client-secret|token-1/);
  });

  it('uses the catalog offers, and the default supplier of an item that has none', async () => {
    const { sink } = await pull(fakeHalo());
    expect(table(sink, 'ItemSuppliers.csv')).toEqual([
      { id: '61', item_id: '51', supplier_name: 'Example Distribution', supplier_sku: 'ED-CR1', cost: '118.75', currency_name: '', is_default: 'true' },
      { id: 'item-52', item_id: '52', supplier_name: 'Example Distribution', supplier_sku: 'CB-1', cost: '2', currency_name: '', is_default: 'true' },
    ]);
  });

  it('goes on without optional files it may not read, and fails on a required one', async () => {
    const refuse = (...resources: string[]) => fakeHalo(account(), ({ path }) => (resources.some((name) => path.startsWith(`/api/${name}`)) ? { status: 403 } : undefined));
    const { result } = await pull(refuse('Item', 'ClientContract', 'Attachment'));
    expect(result.feeds.map((feed) => feed.feed)).toEqual(['Clients', 'Sites', 'Users', 'Agents', 'Tickets', 'Actions', 'Assets']);
    const run = harness(refuse('Item', 'ClientContract', 'Attachment'));
    const check = await run.puller.check(connection(), ALL, run.context);
    expect(check.unreadable).toEqual(['Attachments', 'Items', 'ItemSuppliers', 'Contracts']);
    // A refused ticket list can be left out in the review, so the check says so and the copy fails.
    const denied = await harness(refuse('Tickets')).puller.check(connection(), ALL, run.context);
    expect(denied).toMatchObject({ unreadable: ['Tickets'] });
    expect(denied.boards).toBeUndefined();
    await expect(pull(refuse('Tickets'))).rejects.toMatchObject({ code: 'source_permission_missing' });
    await expect(pull(refuse('Users'))).rejects.toMatchObject({ code: 'source_permission_missing', message: expect.stringContaining('/Users') });
  });

  /** Every `/api/<resource>` the fake account was asked for. */
  const asked = (source: ReturnType<typeof fakeHalo>) =>
    new Set(source.requests.filter((seen) => seen.path.startsWith('/api/')).map((seen) => seen.path.split('/')[2]));

  it.each([
    [['assets', 'contracts'], ['Asset', 'ClientContract'], ['Assets', 'Contracts']],
    [['products'], ['Item'], ['Items', 'ItemSuppliers']],
    [['ticket_comments', 'time_entries'], ['Actions'], ['Actions']],
    [['tickets', 'ticket_comments', 'time_entries', 'attachments'],
      ['Tickets', 'Actions', 'Attachment', 'Status', 'Priority', 'TicketType', 'Team'], ['Tickets', 'Actions', 'Attachments']],
  ])('never asks HaloPSA for the excluded %j, at the check or the copy', async (excludeRecordTypes, endpoints, feeds) => {
    const options = { ...ALL, excludeRecordTypes };
    const checked = fakeHalo();
    const run = harness(checked);
    const check = await run.puller.check(connection(), options, run.context);
    expect(check.feeds.filter((feed) => feed.excluded).map((feed) => feed.feed)).toEqual(feeds);
    expect(check.unreadable).toEqual([]);

    const copied = fakeHalo();
    const path = await directory();
    const copy = harness(copied);
    const result = await copy.puller.pull(connection(), options, new DirectoryPullSink(path), copy.context);
    for (const source of [checked, copied]) {
      expect([...asked(source)].filter((resource) => endpoints.includes(resource))).toEqual([]);
    }
    expect(result.feeds.map((feed) => feed.feed)).toEqual(HALOPSA_PULL_FEEDS.map((feed) => feed.feed).filter((feed) => !feeds.includes(feed)));
    // The smaller set of files still converts under the same selection.
    const produced = await haloPsaConnector.produce({ inputDir: path, outputPath: join(path, 'out.amp'), namespace: 'example', defaultCurrency: 'USD', excludeRecordTypes });
    for (const type of excludeRecordTypes) expect(produced.rowCounts[type] ?? 0, type).toBe(0);
  });

  it('still reads the actions when only time is left out', async () => {
    const source = fakeHalo();
    const { sink } = await pull(source, { ...ALL, excludeRecordTypes: ['time_entries'] });
    expect(table(sink, 'Actions.csv')).toHaveLength(3);
  });

  it('leaves no half-written file behind a failure', async () => {
    const path = await directory();
    let pages = 0;
    const source = fakeHalo(account(), ({ path: target }) => (target === '/api/Site' && ++pages > 1 ? { status: 500 } : undefined));
    const run = harness(source);
    const sink = new DirectoryPullSink(path);
    await expect(run.puller.pull(connection(), ALL, sink, run.context)).rejects.toMatchObject({ code: 'source_pull_failed', retryable: true });
    await sink.discardIncomplete();
    expect(await readdir(path)).toEqual(['Clients.csv']);
  });

  it('resumes in the middle of the actions without losing or repeating one', async () => {
    const data = account();
    data.Actions = [1001, 1002, 1003].flatMap((ticket) => [1, 2].map((id) => ({ ticket_id: ticket, id, note: `Note ${ticket}-${id}`, hiddenfromuser: false, datetime: '2025-01-06T09:00:00' })));
    let down = true;
    const source = fakeHalo(data, ({ path, query }) => (down && path === '/api/Actions' && query.get('ticket_id') === '1003' ? { status: 500 } : undefined));
    const run = harness(source);
    const sink = new MemoryPullSink({ partBytes: 1 });
    await expect(run.puller.pull(connection(), ALL, sink, run.context)).rejects.toThrow();
    expect(run.saved.at(-1)).toMatchObject({ feed: 'Actions', position: '1002', nextPart: 3, records: 4 });

    const tickets = run.progress.filter((item) => item.feed === 'Tickets').at(-1);
    expect(tickets).toMatchObject({ received: 3, parts: 2, state: 'stored' });

    down = false;
    source.requests.length = 0;
    run.progress.length = 0;
    const result = await run.puller.pull(connection(), ALL, sink, run.context);
    expect(source.of('Actions').map((request) => request.query.get('ticket_id'))).toEqual(['1003']);
    expect(source.of('Client')).toHaveLength(0);
    expect(table(sink, 'Actions.csv').map((row) => row.note)).toEqual(data.Actions.map((row) => row.note));
    expect(result.feeds.find((feed) => feed.feed === 'Actions')).toMatchObject({ records: 6, parts: 3 });
    // Reading the ticket ids again reports on the actions, never on the stored ticket file.
    expect(run.progress.filter((item) => item.feed === 'Tickets')).toEqual([]);
    expect(run.progress[0]).toMatchObject({ feed: 'Actions', received: 4, parts: 2, state: 'pulling' });
  });

  it('resumes a paged file at the page after the last stored one', async () => {
    let down = true;
    const source = fakeHalo(account(), ({ path, query }) => (down && path === '/api/Site' && query.get('page_no') === '2' ? { status: 500 } : undefined));
    const run = harness(source);
    const sink = new MemoryPullSink({ partBytes: 1 });
    await expect(run.puller.pull(connection(), ALL, sink, run.context)).rejects.toThrow();
    down = false;
    source.requests.length = 0;
    await run.puller.pull(connection(), ALL, sink, run.context);
    expect(source.of('Site').map((request) => request.query.get('page_no'))).toEqual(['2']);
    expect(table(sink, 'Sites.csv').map((row) => row.id)).toEqual(['21', '22', '23']);
  });

  it('reports progress for tickets without actions, so a quiet stretch is not a stall', async () => {
    const data = account();
    data.Actions = [];
    const { progress } = await pull(fakeHalo(data));
    expect(progress.filter((item) => item.feed === 'Actions' && item.state !== 'stored')).toHaveLength(3);
  });

  it('checks without copying: counts, teams with tickets, and unknown effects of the options', async () => {
    const source = fakeHalo();
    const run = harness(source);
    const check = await run.puller.check(connection(), ALL, run.context);
    const counts = Object.fromEntries(check.feeds.map((feed) => [feed.feed, feed.atSource]));
    expect(counts).toEqual({
      Clients: 2, Sites: 3, Users: 2, Agents: 1, Tickets: 3, Actions: null, Attachments: null, Assets: 1, Items: 2, ItemSuppliers: null, Contracts: 1,
    });
    expect(check.boards).toEqual([{ id: '1', name: '1st Line', tickets: 2 }, { id: '2', name: 'Cloud', tickets: 1 }]);
    expect(source.of('Client').every((request) => request.query.get('page_size') === '1')).toBe(true);
    const narrowed = await run.puller.check(connection(), { since: '2026-06-01', excludeBoards: [] }, run.context);
    expect(narrowed.feeds.find((feed) => feed.feed === 'Tickets')).toMatchObject({ atSource: 3, selected: null });
    expect(narrowed.feeds.find((feed) => feed.feed === 'Clients')).toMatchObject({ selected: 2 });
  });
});
