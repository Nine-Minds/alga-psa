/**
 * T003/T004/T005 — the MSP Manager puller as the product uses it: a pulled set
 * converts through the *unmodified* connector (FR5), a `since` pull stays
 * referentially closed (FR11), and nothing a field marked secret holds reaches
 * a log line (FR6).
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { mspManagerODataConnector } from '@alga-psa/migration-connectors';
import { AmpSqliteReader } from '@alga-psa/migration-sdk';
import { DirectoryPullSink } from '../src/sinks/directorySink';
import { MemoryPullSink } from '../src/sinks/memorySink';
import { createMspManagerPuller } from '../src/mspmanager/index';
import {
  createRedactingLogger,
  normalizePullOptions,
  pullSecretValues,
  validatePullConnection,
  type PullContext,
} from '../src/framework';
import { createFakeSource, publicLookup } from './fakeSource';

const temporary: string[] = [];
afterEach(async () => {
  await Promise.all(temporary.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

const puller = (request: ReturnType<typeof createFakeSource>['request']) =>
  createMspManagerPuller({ request, lookup: publicLookup, pageSize: 2 });

const connection = (values: Record<string, string> = { apiKey: 'key-abcdef123456' }) => validatePullConnection(
  createMspManagerPuller().fields,
  { baseUrl: 'https://api.example.com/odata', ...values },
);

function context(logs: string[] = []): PullContext {
  return {
    signal: new AbortController().signal,
    logger: {
      info: (message, fields) => logs.push(`${message} ${JSON.stringify(fields ?? {})}`),
      warn: (message, fields) => logs.push(`${message} ${JSON.stringify(fields ?? {})}`),
      error: (message, fields) => logs.push(`${message} ${JSON.stringify(fields ?? {})}`),
    },
    checkpoints: { load: async () => null, save: async () => undefined },
    onProgress: () => undefined,
  };
}

/**
 * One small but complete account: two clients with a location, a contact, an
 * asset, three tickets of different ages and a note or response on each.
 */
const account = () => ({
  Customers: [
    { CustomerId: 'cust-1', CustomerName: 'Northwind', PhoneMain: '555-0100', StartDate: '2024-01-02T00:00:00Z' },
    { CustomerId: 'cust-2', CustomerName: 'Southbreeze', PhoneMain: '555-0200', StartDate: '2024-03-04T00:00:00Z' },
  ],
  Locations: [
    { LocationId: 'loc-1', CustomerId: 'cust-1', LocationName: 'Head office', Address1: '1 Market St', City: 'Portland', State: 'OR', Zip: '97201', Country: 'US' },
  ],
  Contacts: [
    { ContactId: 'con-1', CustomerId: 'cust-1', LocationId: 'loc-1', FirstName: 'Ada', LastName: 'Byron', EmailAddress: 'ada@northwind.example', Title: 'CTO' },
    { ContactId: 'con-2', CustomerId: 'cust-2', FirstName: 'Grace', LastName: 'Hopper', EmailAddress: 'grace@southbreeze.example' },
  ],
  AssetsView: [
    { AssetId: 'ast-1', CustomerId: 'cust-1', LocationId: 'loc-1', AssetName: 'LAPTOP-1', AssetClassName: 'Workstation', SerialNumber: 'SN-1', Manufacturer: 'Acme', ModelNumber: 'X1' },
  ],
  TicketsView: [
    { TicketId: 'tkt-old', CustomerId: 'cust-1', ContactId: 'con-1', TicketTitle: 'Old printer jam', TicketDescription: 'Jammed', TicketPriorityName: 'Low', TicketNumber: '1001', CreatedDate: '2025-01-05T09:00:00Z', UpdatedDate: '2025-01-06T09:00:00Z', TicketStatusName: 'Closed' },
    { TicketId: 'tkt-new', CustomerId: 'cust-1', ContactId: 'con-1', TicketTitle: 'New laptop setup', TicketDescription: 'Please set up', TicketPriorityName: 'High', TicketNumber: '1002', CreatedDate: '2026-06-01T09:00:00Z', UpdatedDate: '2026-06-02T09:00:00Z', TicketStatusName: 'Open' },
    { TicketId: 'tkt-touched', CustomerId: 'cust-2', ContactId: 'con-2', TicketTitle: 'Reopened mailbox', TicketDescription: 'Still broken', TicketPriorityName: 'Medium', TicketNumber: '1003', CreatedDate: '2024-11-11T09:00:00Z', UpdatedDate: '2026-06-03T09:00:00Z', TicketStatusName: 'Open' },
  ],
  TicketsNotes: [
    { TicketNoteId: 'note-1', TicketId: 'tkt-old', Description: 'Cleared the jam', IsPrivate: 'true', CreatedDate: '2025-01-06T10:00:00Z' },
    { TicketNoteId: 'note-2', TicketId: 'tkt-new', Description: 'Imaged the laptop', IsPrivate: 'false', CreatedDate: '2026-06-02T10:00:00Z' },
  ],
  TicketsResponses: [
    { TicketResponseId: 'rep-1', TicketId: 'tkt-touched', Description: 'We are looking at it', CreatedDate: '2026-06-03T10:00:00Z' },
    { TicketResponseId: 'rep-2', TicketId: 'tkt-old', Description: 'Closing this out', CreatedDate: '2025-01-07T10:00:00Z' },
  ],
  TicketTimeEntriesView: ['tkt-old', 'tkt-touched'].map(TicketId => ({
    TicketId, TicketTimeEntryId: 'time-' + TicketId, StartTime: '2024-01-01T09:00:00Z', UserId: 'usr-1', TimeActualHrs: 0.5,
  })),
  TicketsAttachments: ['tkt-old', 'tkt-new'].map(TicketId => ({
    TicketId, TicketAttachmentId: 'file-' + TicketId, FileName: 'data.csv', Size: 400,
  })),
  ServiceItems: [{ ServiceItemId: 'agreement', CustomerId: 'cust-1', ServiceItemName: 'Support',
    ServiceItemRates: [{ ServiceItemRateId: 'rate', RateName: 'Travel', Rate: 12.50 }] }],
  Users: [
    { UserId: 'usr-1', FirstName: 'Tech', LastName: 'One', DisplayName: 'Tech One', EmailAddress: 'tech@msp.example' },
  ],
});

describe('MSP Manager puller', () => {
  it('allows review and exclusion of denied assets and comments without skipping them silently', async () => {
    const source = createFakeSource({ feeds: account() });
    const denied = createFakeSource({ feeds: {}, scripted: Array(8).fill({ status: 403 }) });
    const client = puller(request => /\/(AssetsView|TicketsNotes|TicketsResponses)\b/.test(request.url.toString())
      ? denied.request(request) : source.request(request));
    const initial = await client.check(connection(), {}, context());
    expect(initial.feeds.find(feed => feed.feed === 'TicketTimeEntriesView')).toMatchObject({ atSource: 2, selected: null });
    expect(initial.unreadable).toEqual(['AssetsView', 'TicketsNotes', 'TicketsResponses']);
    await expect(client.pull(connection(), {}, new MemoryPullSink(), context()))
      .rejects.toMatchObject({ code: 'source_permission_missing' });

    const options = { excludeRecordTypes: ['assets', 'ticket_comments'] };
    denied.requests.length = 0;
    const check = await client.check(connection(), options, context());
    expect(check.unreadable).toEqual([]);
    expect(check.feeds.filter(feed => feed.excluded).map(feed => feed.feed)).toEqual(initial.unreadable);
    await client.pull(connection(), options, new MemoryPullSink(), context());
    expect(denied.requests.map(request => new URL(request.url).pathname)).toEqual([
      '/odata/AssetsView/$count', '/odata/TicketsNotes/$count', '/odata/TicketsResponses/$count',
    ]);
  });

  it('still rejects denied access to required customers', async () => {
    const source = createFakeSource({ feeds: account(), scripted: [{ status: 403 }] });
    await expect(puller(source.request).check(connection(), {}, context()))
      .rejects.toMatchObject({ code: 'source_permission_missing' });
  });

  it('counts exclusions without downloading excluded feeds or expanding rates', async () => {
    const options = { excludeRecordTypes: ['assets', 'contracts', 'attachments', 'ticket_comments'] };
    const source = createFakeSource({ feeds: account() });
    const client = puller(source.request);
    const check = await client.check(connection(), options, context());
    expect(check.feeds.find(feed => feed.feed === 'AssetsView')).toMatchObject({ excluded: true, selected: null, atSource: 1 });
    source.requests.length = 0;
    await client.pull(connection(), options, new MemoryPullSink(), context());
    expect(source.requests.map(request => request.url).join(' ')).not.toMatch(/AssetsView|ServiceItem|TicketsAttachments|TicketsNotes|TicketsResponses/);
  });

  it('refuses a connection that can read only optional feeds', async () => {
    const { ServiceItems, TicketTimeEntriesView, TicketsAttachments } = account();
    const source = puller(createFakeSource({ feeds: { ServiceItems, TicketTimeEntriesView, TicketsAttachments } }).request);
    await expect(source.check(connection(), { since: null, excludeBoards: [] }, context()))
      .rejects.toMatchObject({ code: 'source_unreachable' });
  });

  it('resumes a full core export without rereading tickets for comments or absent feeds', async () => {
    const { ServiceItems, TicketTimeEntriesView, TicketsAttachments, ...feeds } = account();
    const source = createFakeSource({ feeds });
    const resumed = context();
    resumed.checkpoints.load = async () => ({ completedFeeds: ['Customers', 'Locations', 'Contacts', 'AssetsView', 'TicketsView'] });
    const result = await puller(source.request).pull(connection(), { since: null, excludeBoards: [] }, new MemoryPullSink(), resumed);
    expect(result.feeds.map(row => row.feed)).toEqual(['TicketsNotes', 'TicketsResponses', 'Users']);
    expect(source.requests.some(request => request.url.includes('/TicketsView'))).toBe(false);
  });

  it('reports absent optional feeds and still copies the eight core feeds', async () => {
    const { ServiceItems, TicketTimeEntriesView, TicketsAttachments, ...feeds } = account();
    const source = puller(createFakeSource({ feeds }).request);
    const options = { since: null, excludeBoards: [] };
    const check = await source.check(connection(), options, context());
    expect(check.unreadable).toEqual(['ServiceItems', 'ServiceItemRates', 'TicketTimeEntriesView', 'TicketsAttachments']);
    const result = await source.pull(connection(), options, new MemoryPullSink(), context());
    expect(result.feeds.map(row => row.feed).sort()).toEqual(Object.keys(feeds).sort());
  });

  it('writes files the unmodified connector converts, with the expected row counts', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'pull-mspmanager-'));
    temporary.push(directory);
    const feeds = account();
    Object.assign(feeds.TicketsView[0], { AssetId: 'ast-1' });
    Object.assign(feeds.TicketTimeEntriesView[0], { ServiceItemId: 'agreement' });
    const source = createFakeSource({ feeds, pageSize: 2 });
    const result = await puller(source.request).pull(
      connection(), { since: null, excludeBoards: [] }, new DirectoryPullSink(directory), context(),
    );

    expect(result.feeds.map((feed) => feed.fileName).sort()).toEqual([
      'AssetsView.json', 'Contacts.json', 'Customers.json', 'Locations.json',
      'ServiceItemRates.json', 'ServiceItems.json', 'TicketTimeEntriesView.json', 'TicketsAttachments.json',
      'TicketsNotes.json', 'TicketsResponses.json', 'TicketsView.json', 'Users.json',
    ]);
    // Every request was a GET and carried the credential as a header, not a query.
    expect(source.requests.every((request) => request.method === 'GET')).toBe(true);
    expect(source.requests.every((request) => !request.url.includes('key-abcdef'))).toBe(true);

    // The file is the OData envelope the connector reads from an upload.
    const customers = JSON.parse(await readFile(join(directory, 'Customers.json'), 'utf8'));
    expect(customers.value).toHaveLength(2);

    const outputPath = join(directory, 'converted.amp');
    const produced = await mspManagerODataConnector.produce({
      inputDir: directory, outputPath, namespace: 'pull:test:account:default',
    });
    expect(produced.rowCounts.organizations).toBe(2);
    expect(produced.rowCounts.locations).toBe(1);
    expect(produced.rowCounts.contacts).toBe(2);
    expect(produced.rowCounts.assets).toBe(1);
    expect(produced.rowCounts.tickets).toBe(3);
    expect(produced.rowCounts.ticket_comments).toBe(4);
    expect(produced.rowCounts).toMatchObject({ time_entries: 2, contracts: 1, catalog_prices: 1, exclusions: 2 });
    const excludeRecordTypes = ['assets', 'contracts', 'attachments'];
    const narrowed = await mspManagerODataConnector.produce({
      inputDir: directory, outputPath: join(directory, 'selected.amp'), namespace: 'selected', excludeRecordTypes,
    });
    expect(narrowed.diagnostics?.filter(note => note.code === 'EXCLUDED_REFERENCE_CLEARED')).toMatchObject([
      { severity: 'warning', params: { target: 'assets' } },
      { severity: 'warning', params: { target: 'contracts' } },
    ]);
    expect(narrowed.rowCounts.time_entries).toBe(produced.rowCounts.time_entries);
    for (const type of [...excludeRecordTypes, 'catalog_prices', 'exclusions']) expect(narrowed.rowCounts[type]).toBeUndefined();
    expect(narrowed.diagnostics?.filter(note => note.code === 'RECORD_TYPE_EXCLUDED')).toHaveLength(excludeRecordTypes.length);
    expect(source.requests.some(req => req.url.includes('$expand=ServiceItemRates'))).toBe(true);
    const reader = new AmpSqliteReader(outputPath);
    try {
      expect(reader.rowCount('tickets')).toBe(3);
    } finally {
      reader.close();
    }
  });

  it('retains agreements when the server rejects rate expansion', async () => {
    const source = createFakeSource({ feeds: account() });
    const denied = createFakeSource({ feeds: {}, scripted: [{ status: 400 }] });
    const client = puller(request => request.url.toString().includes('$expand=')
      ? denied.request(request) : source.request(request));
    const result = await client.pull(connection(), { since: null, excludeBoards: [] }, new MemoryPullSink(), context());
    const names = result.feeds.map(row => row.feed);
    expect(names).toContain('ServiceItems');
    expect(names).not.toContain('ServiceItemRates');
    expect(names).toContain('TicketTimeEntriesView');
  });

  it('includes continuation pages of expanded service rates', async () => {
    const feeds = account();
    const source = createFakeSource({ feeds: {
      ...feeds,
      ServiceItems: [{ ...feeds.ServiceItems[0], 'ServiceItemRates@odata.nextLink': 'moreRates' }],
      moreRates: [{ ServiceItemRateId: 'second', RateName: 'Weekend', Rate: 30 }],
    } });
    const sink = new MemoryPullSink();
    await puller(source.request).pull(connection(), { since: null, excludeBoards: [] }, sink, context());
    expect(JSON.parse(sink.assemble('ServiceItemRates.json')).value).toEqual([
      ...feeds.ServiceItems[0].ServiceItemRates, expect.objectContaining({ ServiceItemRateId: 'second' }),
    ]);
  });

  it('keeps a since-filtered pull referentially closed', async () => {
    const source = createFakeSource({ feeds: account(), pageSize: 2 });
    const sink = new MemoryPullSink({ partBytes: 400 });
    const options = normalizePullOptions({ since: true, excludeBoards: false }, { since: '2026-01-01' });
    const result = await puller(source.request).pull(connection(), options, sink, context());

    const byFeed = Object.fromEntries(result.feeds.map((feed) => [feed.feed, feed.records]));
    // Two tickets are selected: one created after the date, one merely updated
    // after it. The old one stays out.
    expect(byFeed.TicketsView).toBe(2);
    const tickets = sink.parts.filter((part) => part.fileName === 'TicketsView.json')
      .flatMap((part) => (JSON.parse(part.body) as { value: Array<{ TicketId: string }> }).value);
    expect(tickets.map((ticket) => ticket.TicketId).sort()).toEqual(['tkt-new', 'tkt-touched']);

    // Comments follow the selected tickets, never their own dates: the note on
    // the old ticket is left out, and no comment references a ticket that was
    // not pulled.
    expect(byFeed.TicketsNotes).toBe(1);
    expect(byFeed.TicketsResponses).toBe(1);
    expect(byFeed).toMatchObject({ TicketTimeEntriesView: 1, TicketsAttachments: 1, ServiceItems: 1, ServiceItemRates: 1 });
    const selected = new Set(['tkt-new', 'tkt-touched']);
    for (const fileName of ['TicketsNotes.json', 'TicketsResponses.json', 'TicketTimeEntriesView.json', 'TicketsAttachments.json']) {
      const comments = sink.parts.filter((part) => part.fileName === fileName)
        .flatMap((part) => (JSON.parse(part.body) as { value: Array<{ TicketId: string }> }).value);
      expect(comments.every((comment) => selected.has(comment.TicketId))).toBe(true);
    }

    // Organisations, locations, contacts and assets are always complete (FR9).
    expect(byFeed.Customers).toBe(2);
    expect(byFeed.Locations).toBe(1);
    expect(byFeed.Contacts).toBe(2);
    expect(byFeed.AssetsView).toBe(1);
  });

  /**
   * The failure this guards against is silent: a pull resumed inside the ticket
   * feed sees only the tickets after its checkpoint, and filtering the comment
   * feeds against that partial set drops every comment of every ticket stored
   * before the interruption while keeping the tickets. No error anywhere — just
   * an import whose older tickets have no conversation.
   */
  it('keeps the comments of tickets stored before an interruption', async () => {
    const source = createFakeSource({ feeds: account(), pageSize: 2 });
    const sink = new MemoryPullSink({ partBytes: 400 });
    const options = normalizePullOptions({ since: true, excludeBoards: false }, { since: '2026-01-01' });
    const resumed: PullContext = {
      ...context(),
      checkpoints: {
        // Part one of the ticket feed is stored; the attempt continues at the
        // second selected ticket and never sees the first.
        load: async () => ({
          completedFeeds: ['Customers', 'Locations', 'Contacts', 'AssetsView'],
          feed: 'TicketsView',
          nextPart: 2,
          position: '1',
          records: 1,
        }),
        save: async () => undefined,
      },
    };
    const result = await puller(source.request).pull(connection(), options, sink, resumed);
    const byFeed = Object.fromEntries(result.feeds.map((feed) => [feed.feed, feed.records]));

    // tkt-new's note and tkt-touched's response are both kept, although only
    // tkt-touched passed through this attempt's ticket pass.
    expect(byFeed.TicketsNotes).toBe(1);
    expect(byFeed.TicketsResponses).toBe(1);
    const comments = sink.parts
      .filter((part) => part.fileName === 'TicketsNotes.json' || part.fileName === 'TicketsResponses.json')
      .flatMap((part) => (JSON.parse(part.body) as { value: Array<{ TicketId: string }> }).value);
    expect(comments.map((comment) => comment.TicketId).sort()).toEqual(['tkt-new', 'tkt-touched']);
    // The set was rebuilt from the source rather than guessed at.
    expect(source.requests.some((request) => request.url.includes('$select=TicketId'))).toBe(true);
    // Feeds already stored are not downloaded again (FR24).
    expect(source.requests.every((request) => !request.url.includes('/Customers'))).toBe(true);
  });

  it('refuses an option the source cannot apply', () => {
    expect(() => normalizePullOptions(createMspManagerPuller().options, { excludeBoards: ['board-1'] }))
      .toThrowError(/excluding boards/);
    expect(() => normalizePullOptions({ since: true, excludeBoards: false }, { since: 'yesterday' }))
      .toThrowError(/not a date/);
  });

  it('counts both feeds and the selection without downloading a record', async () => {
    const source = createFakeSource({ feeds: account(), pageSize: 2 });
    const checked = await puller(source.request).check(
      connection(), { since: '2026-01-01', excludeBoards: [] }, context(),
    );
    const tickets = checked.feeds.find((feed) => feed.feed === 'TicketsView')!;
    expect(tickets.atSource).toBe(3);
    expect(tickets.selected).toBe(2);
    expect(checked.feeds.find(feed => feed.feed === 'TicketTimeEntriesView')).toMatchObject({ atSource: 2, selected: null });
    expect(checked.feeds.find(feed => feed.feed === 'ServiceItems')).toMatchObject({ atSource: 1, selected: 1 });
    // `$top=1` with `$count=true`: a count, not a page of data.
    expect(source.requests.every((request) => request.url.includes('$top=1'))).toBe(true);
  });

  it('never lets a secret field reach a log line', () => {
    const logged: Array<{ message: string; fields?: Record<string, unknown> }> = [];
    const saved = connection({ username: 'reader', password: 'super-secret-password' });
    const logger = createRedactingLogger(pullSecretValues(saved), {
      info: (message, fields) => logged.push({ message, fields }),
      warn: (message, fields) => logged.push({ message, fields }),
      error: (message, fields) => logged.push({ message, fields }),
    });

    logger.error('source said: login failed for super-secret-password', {
      detail: { attempted: 'super-secret-password', basic: Buffer.from('reader:super-secret-password').toString('base64') },
      error: new Error('Authentication failed for user reader with password super-secret-password'),
    });
    const serialized = JSON.stringify(logged);
    expect(serialized).not.toContain('super-secret-password');
    expect(serialized).not.toContain(Buffer.from('reader:super-secret-password').toString('base64'));
    expect(serialized).toContain('[redacted]');
    // The non-secret half is still legible: a redacted log is not a blank one.
    expect(serialized).toContain('login failed');
    expect(serialized).toContain('reader');
  });
});
