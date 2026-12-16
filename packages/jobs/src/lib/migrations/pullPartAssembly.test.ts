/**
 * T011 (assembly half) — a feed stored as several parts assembles into exactly
 * the file the connector reads from an upload (FR22/FR5).
 *
 * The risk this covers is the one the parts introduced: a pulled feed is no
 * longer one object, so the bytes a connector sees are produced by this
 * module rather than by the puller. The proof is the unmodified MSP Manager
 * connector converting a multi-part set to the expected row counts.
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { mspManagerODataConnector } from '@alga-psa/migration-connectors';
import { serializePullPart, type PullFeedDescriptor } from '@alga-psa/migration-sources';
import { assemblePullFeed, groupPullParts, isPullPartName, pullPartFeedFile } from './pullPartAssembly';

const temporary: string[] = [];
afterEach(async () => {
  await Promise.all(temporary.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

const directory = async (): Promise<string> => {
  const path = await mkdtemp(join(tmpdir(), 'pull-assembly-'));
  temporary.push(path);
  return path;
};

const json = (feed: string): PullFeedDescriptor => ({ feed, fileName: `${feed}.json`, format: 'odata-json' });

/** The parts a pull would have stored for one feed, split every `per` records. */
function partsOf(
  feed: PullFeedDescriptor,
  records: readonly Record<string, unknown>[],
  per: number,
): Array<{ name: string; open: () => Readable }> {
  const parts: Array<{ name: string; open: () => Readable }> = [];
  for (let index = 0; index * per < Math.max(records.length, 1); index += 1) {
    const part = index + 1;
    const body = serializePullPart(feed, records.slice(index * per, (index + 1) * per), part);
    parts.push({
      name: `${feed.fileName}.part${String(part).padStart(4, '0')}`,
      open: () => Readable.from(Buffer.from(body, 'utf8')),
    });
  }
  return parts;
}

const account = () => ({
  Customers: [
    { CustomerId: 'cust-1', CustomerName: 'Northwind', PhoneMain: '555-0100' },
    { CustomerId: 'cust-2', CustomerName: 'Southbreeze', PhoneMain: '555-0200' },
    { CustomerId: 'cust-3', CustomerName: 'Eastgate', PhoneMain: '555-0300' },
  ],
  Locations: [
    { LocationId: 'loc-1', CustomerId: 'cust-1', LocationName: 'Head office', Address1: '1 Market St', City: 'Portland', State: 'OR', Zip: '97201', Country: 'US' },
  ],
  Contacts: [
    { ContactId: 'con-1', CustomerId: 'cust-1', LocationId: 'loc-1', FirstName: 'Ada', LastName: 'Byron', EmailAddress: 'ada@northwind.example' },
    { ContactId: 'con-2', CustomerId: 'cust-2', FirstName: 'Grace', LastName: 'Hopper', EmailAddress: 'grace@southbreeze.example' },
  ],
  AssetsView: [
    { AssetId: 'ast-1', CustomerId: 'cust-1', LocationId: 'loc-1', AssetName: 'LAPTOP-1', AssetClassName: 'Workstation', SerialNumber: 'SN-1' },
  ],
  TicketsView: [
    { TicketId: 'tkt-1', CustomerId: 'cust-1', ContactId: 'con-1', TicketTitle: 'Printer jam', TicketDescription: 'Jammed', TicketNumber: '1001', CreatedDate: '2026-06-01T09:00:00Z', TicketStatusName: 'Open', TicketPriorityName: 'Low' },
    { TicketId: 'tkt-2', CustomerId: 'cust-2', ContactId: 'con-2', TicketTitle: 'Mailbox full', TicketDescription: 'Full', TicketNumber: '1002', CreatedDate: '2026-06-02T09:00:00Z', TicketStatusName: 'Open', TicketPriorityName: 'High' },
    { TicketId: 'tkt-3', CustomerId: 'cust-3', TicketTitle: 'New starter', TicketDescription: 'Set up', TicketNumber: '1003', CreatedDate: '2026-06-03T09:00:00Z', TicketStatusName: 'Closed', TicketPriorityName: 'Medium' },
  ],
  TicketsNotes: [
    { TicketNoteId: 'note-1', TicketId: 'tkt-1', Description: 'Cleared it', IsPrivate: 'true', CreatedDate: '2026-06-01T10:00:00Z' },
    { TicketNoteId: 'note-2', TicketId: 'tkt-2', Description: 'Archived', IsPrivate: 'false', CreatedDate: '2026-06-02T10:00:00Z' },
  ],
  TicketsResponses: [
    { TicketResponseId: 'rep-1', TicketId: 'tkt-3', Description: 'Welcome aboard', CreatedDate: '2026-06-03T10:00:00Z' },
  ],
  Users: [
    { UserId: 'usr-1', FirstName: 'Tech', LastName: 'One', DisplayName: 'Tech One', EmailAddress: 'tech@msp.example' },
  ],
});

describe('assembling a pulled feed', () => {
  it('groups parts by the feed they belong to, in part order', () => {
    const grouped = groupPullParts([
      { name: 'TicketsView.json.part0002', open: () => Readable.from('') },
      { name: 'Customers.json.part0001', open: () => Readable.from('') },
      { name: 'TicketsView.json.part0001', open: () => Readable.from('') },
    ]);
    expect([...grouped.keys()].sort()).toEqual(['Customers.json', 'TicketsView.json']);
    expect(grouped.get('TicketsView.json')!.map((part) => part.name)).toEqual([
      'TicketsView.json.part0001', 'TicketsView.json.part0002',
    ]);
    expect(isPullPartName('Customers.json')).toBe(false);
    expect(pullPartFeedFile('Customers.json.part0007')).toBe('Customers.json');
  });

  it('merges several OData parts into one envelope holding every record', async () => {
    const path = await directory();
    const feed = json('TicketsView');
    const records = account().TicketsView;
    const assembled = await assemblePullFeed(feed.fileName, partsOf(feed, records, 1), path);

    expect(assembled.parts).toBe(3);
    const parsed = JSON.parse(await readFile(join(path, 'TicketsView.json'), 'utf8'));
    expect(parsed.value).toHaveLength(3);
    expect(parsed.value.map((ticket: { TicketId: string }) => ticket.TicketId)).toEqual(['tkt-1', 'tkt-2', 'tkt-3']);
  });

  it('keeps a multi-byte character that lands on the held-back boundary', async () => {
    const path = await directory();
    const feed = json('Customers');
    // The envelope's closing bytes are held back so they never reach the
    // output; decoding that tail as text would mangle a character split across
    // its boundary, so the records are padded to put one there on purpose.
    const records = Array.from({ length: 8 }, (_unused, index) => ({
      CustomerId: `cust-${index}`,
      CustomerName: `${'x'.repeat(index)}Chloé café — naïve`,
    }));
    await assemblePullFeed(feed.fileName, partsOf(feed, records, 1), path);

    const parsed = JSON.parse(await readFile(join(path, 'Customers.json'), 'utf8'));
    expect(parsed.value).toHaveLength(8);
    for (const [index, record] of parsed.value.entries()) {
      expect(record.CustomerName).toBe(`${'x'.repeat(index)}Chloé café — naïve`);
    }
  });

  it('writes a readable empty feed when the source held nothing', async () => {
    const path = await directory();
    const feed = json('Users');
    const assembled = await assemblePullFeed(feed.fileName, partsOf(feed, [], 2), path);

    expect(assembled.parts).toBe(1);
    expect(JSON.parse(await readFile(join(path, 'Users.json'), 'utf8'))).toEqual({ value: [] });
  });

  it('keeps one CSV header, from the first part only', async () => {
    const path = await directory();
    const feed: PullFeedDescriptor = {
      feed: 'SR_Service', fileName: 'tickets.csv', format: 'csv', columns: ['id', 'summary'],
    };
    const records = [
      { id: '1', summary: 'first' },
      { id: '2', summary: 'second, with a comma' },
      { id: '3', summary: 'third' },
    ];
    await assemblePullFeed(feed.fileName, partsOf(feed, records, 1), path);

    const lines = (await readFile(join(path, 'tickets.csv'), 'utf8')).trim().split('\n');
    expect(lines[0]).toBe('id,summary');
    expect(lines).toHaveLength(4);
    expect(lines.filter((line) => line === 'id,summary')).toHaveLength(1);
    expect(lines[2]).toBe('2,"second, with a comma"');
  });

  it('produces a set the unmodified MSP Manager connector converts', async () => {
    const path = await directory();
    const feeds = account();
    for (const [name, records] of Object.entries(feeds)) {
      const feed = json(name);
      // Two records per part, so every feed with more than two is multi-part:
      // the assembled bytes, not a single part, are what the connector reads.
      await assemblePullFeed(feed.fileName, partsOf(feed, records, 2), path);
    }

    const produced = await mspManagerODataConnector.produce({
      inputDir: path,
      outputPath: join(path, 'converted.amp'),
      namespace: 'pull:test:assembly:default',
    });
    expect(produced.rowCounts.organizations).toBe(3);
    expect(produced.rowCounts.locations).toBe(1);
    expect(produced.rowCounts.contacts).toBe(2);
    expect(produced.rowCounts.assets).toBe(1);
    expect(produced.rowCounts.tickets).toBe(3);
    expect(produced.rowCounts.ticket_comments).toBe(3);
  });
});
