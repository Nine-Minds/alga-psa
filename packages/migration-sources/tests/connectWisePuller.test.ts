/**
 * T020/T021 — the ConnectWise puller, with a fake database that answers the
 * real statements.
 *
 * The plan asked for a SQL Server container. None is provisioned for this card,
 * so the session is faked *below* the statements rather than above them: the
 * SQL the puller sends is the shipped constant, the keyset loop is the shipped
 * one, and the rows come back through the same contract `tedious` fills. What a
 * container would add beyond this is confirmation of ConnectWise's own column
 * spellings, which only a real database can give — and which the acceptance
 * pull in the plan's operator actions is for.
 *
 * What is checked here: the statements produce the files the
 * *unmodified* connector reads; the corrections are in the SQL; nothing but
 * bound parameters varies; a pull resumes from a mid-table key; `since` and
 * excluded boards select tickets and carry to notes by the join, never by the
 * note's own date; and `check` reports counts, boards and the tables a login
 * cannot read.
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { connectwisePsaCsvConnector } from '@alga-psa/migration-connectors';
import { createConnectWisePuller } from '../src/connectwise/index';
import {
  CONNECTWISE_COLUMNS,
  CONNECTWISE_STATEMENTS,
  serviceTicketsStatement,
  ticketNotesStatement,
} from '../src/connectwise/statements';
import { DirectoryPullSink } from '../src/sinks/directorySink';
import { MemoryPullSink } from '../src/sinks/memorySink';
import {
  normalizePullOptions,
  validatePullConnection,
  type PullContext,
} from '../src/framework';
import type { PullSqlRow, PullSqlSession, PullSqlStatement } from '../src/sql';

const temporary: string[] = [];
afterEach(async () => {
  await Promise.all(temporary.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

const connection = (overrides: Record<string, string | number | boolean> = {}) => validatePullConnection(
  createConnectWisePuller().fields,
  {
    host: 'cw.example.com',
    database: 'cwebs',
    username: 'reader',
    password: 'super-secret-password',
    ...overrides,
  },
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

/** One small but complete ConnectWise database. */
const database = () => ({
  Company: [
    { Company_RecID: 1, Company_Name: 'Northwind', Website_URL: 'https://northwind.example', PhoneNbr: '555-0100' },
    { Company_RecID: 2, Company_Name: 'Southbreeze', Website_URL: null, PhoneNbr: '555-0200' },
  ],
  Company_Address: [
    {
      Site_RecID: 10, Company_RecID: 1, Site_Name: 'Head office', Address_Line1: '1 Market St',
      Address_Line2: null, City: 'Portland', State_ID: 'OR', Zip: '97201', Country: 'US',
    },
  ],
  Contact: [
    { Contact_RecID: 20, Company_RecID: 1, First_Name: 'Ada', Last_Name: 'Byron', Email: 'ada@northwind.example', Phone: '555-0101', Title: 'CTO' },
    { Contact_RecID: 21, Company_RecID: 2, First_Name: 'Grace', Last_Name: 'Hopper', Email: 'grace@southbreeze.example', Phone: null, Title: null },
  ],
  SR_Service: [
    {
      SR_Service_RecID: 100, Company_RecID: 1, Contact_RecID: 20, Summary: 'Printer jam',
      Detail_Description: 'The printer jams on duplex', Status_Description: 'Closed', Urgency: 'Low',
      SR_Board_Name: 'Service', Date_Entered_UTC: '2025-01-05T09:00:00Z',
      Last_Update_UTC: '2025-01-06T09:00:00Z', Date_Closed_UTC: '2025-01-06T10:00:00Z',
      // Not a CSV column: the fake uses it to apply the same filters the SQL does.
      _board: 1, _entered: '2025-01-05T09:00:00Z', _updated: '2025-01-06T09:00:00Z',
    },
    {
      SR_Service_RecID: 101, Company_RecID: 1, Contact_RecID: null, Summary: 'New laptop',
      Detail_Description: 'Please set one up', Status_Description: 'Open', Urgency: 'High',
      SR_Board_Name: 'Service', Date_Entered_UTC: '2026-06-01T09:00:00Z',
      Last_Update_UTC: '2026-06-02T09:00:00Z', Date_Closed_UTC: null,
      _board: 1, _entered: '2026-06-01T09:00:00Z', _updated: '2026-06-02T09:00:00Z',
    },
    {
      SR_Service_RecID: 102, Company_RecID: 2, Contact_RecID: 21, Summary: 'Disk space alert',
      Detail_Description: 'Monitoring raised it', Status_Description: 'Open', Urgency: 'Medium',
      SR_Board_Name: 'Monitoring', Date_Entered_UTC: '2026-06-03T09:00:00Z',
      Last_Update_UTC: '2026-06-03T09:30:00Z', Date_Closed_UTC: null,
      _board: 2, _entered: '2026-06-03T09:00:00Z', _updated: '2026-06-03T09:30:00Z',
    },
  ],
  SR_Detail: [
    { SR_Detail_RecID: 200, SR_Service_RecID: 100, Contact_RecID: 20, Detail_Notes: 'Cleared the jam', Internal_Flag: 'false', Date_Created_UTC: '2025-01-06T09:30:00Z' },
    { SR_Detail_RecID: 201, SR_Service_RecID: 101, Contact_RecID: null, Detail_Notes: 'Imaged the laptop', Internal_Flag: 'true', Date_Created_UTC: '2026-06-02T08:00:00Z' },
    { SR_Detail_RecID: 202, SR_Service_RecID: 102, Contact_RecID: 21, Detail_Notes: 'Cleared 20 GB', Internal_Flag: 'false', Date_Created_UTC: '2026-06-03T09:45:00Z' },
  ],
  Config: [
    {
      Config_RecID: 300, Company_RecID: 1, Config_Name: 'LAPTOP-1', Config_Type: 'Workstation',
      Serial_Nbr: 'SN-1', Manufacturer_Name: 'Acme', Model_Nbr: 'X1',
      // The stored `datetime`; what the column returns is whatever the
      // statement converts it to, as in the real database.
      _purchased: '2024-02-02T00:00:00Z',
    },
  ],
  IV_Item: [{ IV_Item_RecID: 400, Item_ID: 'P10', Description: 'Router', Unit_Price: '18.75' }],
  AGR_Header: [{ AGR_Header_RecID: 500, Company_RecID: 1, AGR_Name: 'Support' }],
  Time_Entry: [100, 101, 102].map(id => ({ Time_RecID: 500 + id, SR_Service_RecID: id,
    Time_Start_UTC: '2024-01-02T09:00:00Z', Hours_Actual: '1.25', Member_RecID: 9 })),
  Doc_Attach: [100, 101, 102].map(id => ({ Doc_Attach_RecID: 600 + id, SR_Service_RecID: id,
    File_Name: 'logs.txt', File_Size: 345 })),
  SR_Board: [
    { id: 1, name: 'Service', tickets: 2 },
    { id: 2, name: 'Monitoring', tickets: 1 },
  ],
});

/**
 * What `CONVERT(varchar(n), col, style)` makes of a stored timestamp: a
 * `varchar(10)` is a date, anything wider is an ISO-8601 timestamp. The fake
 * applies it so a statement that asks a date-only column for a timestamp
 * returns a timestamp here too — which is what the connector then refuses.
 */
function converted(sql: string, alias: string, stored: string): string {
  const conversions = [...sql.matchAll(/CONVERT\(varchar\((\d+)\), [\w.]+, \d+\)[^,]*? AS (\w+)/g)];
  const conversion = conversions.find((candidate) => candidate[2] === alias);
  if (!conversion) throw new Error(`The statement does not convert ${alias}`);
  const iso = new Date(stored).toISOString();
  return conversion[1] === '10' ? iso.slice(0, 10) : `${iso.slice(0, 19)}Z`;
}

interface FakeDatabaseOptions {
  /** Tables this login cannot read; the statement fails as the server would. */
  unreadable?: readonly string[];
}

/**
 * A session that answers the shipped statements by reading the fake tables,
 * applying the same `@lastKey`, `@batchSize`, `@since` and `@boardN`
 * parameters the SQL binds.
 */
function fakeDatabase(options: FakeDatabaseOptions = {}): PullSqlSession & { statements: PullSqlStatement[] } {
  const tables = database();
  const statements: PullSqlStatement[] = [];
  const unreadable = new Set(options.unreadable ?? []);

  const parameter = (statement: PullSqlStatement, name: string): string | number | null =>
    statement.parameters?.find((candidate) => candidate.name === name)?.value ?? null;

  const boardsExcluded = (statement: PullSqlStatement): number[] => (statement.parameters ?? [])
    .filter((candidate) => candidate.name.startsWith('board'))
    .map((candidate) => Number(candidate.value));

  const ticketSelected = (ticket: Record<string, unknown>, statement: PullSqlStatement): boolean => {
    const since = parameter(statement, 'since');
    const boards = boardsExcluded(statement);
    if (since && !(Date.parse(String(ticket._entered)) >= Date.parse(String(since))
      || Date.parse(String(ticket._updated)) >= Date.parse(String(since)))) return false;
    return !boards.includes(Number(ticket._board));
  };

  const strip = (row: Record<string, unknown>, columns: readonly string[]): PullSqlRow =>
    Object.fromEntries(columns.map((column) => [column, (row[column] ?? null) as never])) as PullSqlRow;

  return {
    statements,
    address: '203.0.113.9',
    async stream(statement, onRow) {
      statements.push(statement);
      const sql = statement.sql;
      for (const table of unreadable) {
        if (new RegExp(`FROM ${table}\\b`).test(sql) || new RegExp(`JOIN ${table}\\b`).test(sql)) {
          throw Object.assign(new Error(`The SELECT permission was denied on the object '${table}'`), { code: 'EREQUEST' });
        }
      }
      const lastKey = Number(parameter(statement, 'lastKey') ?? 0);
      const batchSize = Number(parameter(statement, 'batchSize') ?? 1000);
      const emit = async (rows: PullSqlRow[]) => { for (const row of rows) await onRow(row); return rows.length; };

      for (const table of ['IV_Item', 'AGR_Header', 'Time_Entry', 'Doc_Attach'] as const) {
        if (!sql.includes(`FROM ${table} AS`)) continue;
        const rows = tables[table].filter(row => {
          const key = (row as Record<string, unknown>)[CONNECTWISE_COLUMNS[table][0]];
          if (Number(key) <= lastKey) return false;
          if (!('SR_Service_RecID' in row)) return true;
          expect(sql).toContain('INNER JOIN SR_Service AS s');
          const owner = tables.SR_Service.find(ticket => ticket.SR_Service_RecID === row.SR_Service_RecID);
          return owner && ticketSelected(owner, statement);
        });
        if (sql.includes('COUNT_BIG')) return emit([{ total: rows.length }]);
        if (table === 'Time_Entry') expect(sql).toContain('LEFT JOIN Member');
        expect(sql).toContain('@lastKey');
        return emit(rows.slice(0, batchSize).map(row => strip(row, CONNECTWISE_COLUMNS[table])));
      }
      if (/FROM Company AS c/.test(sql)) {
        return emit(tables.Company.filter((row) => row.Company_RecID > lastKey).slice(0, batchSize)
          .map((row) => strip(row, CONNECTWISE_COLUMNS.Company)));
      }
      if (/FROM Company_Address AS a/.test(sql)) {
        return emit(tables.Company_Address.filter((row) => row.Site_RecID > lastKey).slice(0, batchSize)
          .map((row) => strip(row, CONNECTWISE_COLUMNS.Company_Address)));
      }
      if (/FROM Contact AS ct/.test(sql)) {
        return emit(tables.Contact.filter((row) => row.Contact_RecID > lastKey).slice(0, batchSize)
          .map((row) => strip(row, CONNECTWISE_COLUMNS.Contact)));
      }
      if (/FROM SR_Service AS s/.test(sql) && /COUNT_BIG/.test(sql)) {
        return emit([{ total: tables.SR_Service.filter((row) => ticketSelected(row, statement)).length }]);
      }
      if (/FROM SR_Service AS s/.test(sql)) {
        return emit(tables.SR_Service
          .filter((row) => row.SR_Service_RecID > lastKey && ticketSelected(row, statement))
          .slice(0, batchSize)
          .map((row) => strip(row, CONNECTWISE_COLUMNS.SR_Service)));
      }
      if (/FROM SR_Detail AS d/.test(sql) && /COUNT_BIG/.test(sql)) {
        return emit([{
          total: tables.SR_Detail.filter((note) => {
            const ticket = tables.SR_Service.find((row) => row.SR_Service_RecID === note.SR_Service_RecID);
            return ticket ? ticketSelected(ticket, statement) : false;
          }).length,
        }]);
      }
      if (/FROM SR_Detail AS d/.test(sql)) {
        return emit(tables.SR_Detail
          .filter((note) => {
            if (note.SR_Detail_RecID <= lastKey) return false;
            const ticket = tables.SR_Service.find((row) => row.SR_Service_RecID === note.SR_Service_RecID);
            return ticket ? ticketSelected(ticket, statement) : false;
          })
          .slice(0, batchSize)
          .map((row) => strip(row, CONNECTWISE_COLUMNS.SR_Detail)));
      }
      if (/FROM Config AS cf/.test(sql)) {
        return emit(tables.Config.filter((row) => row.Config_RecID > lastKey).slice(0, batchSize)
          .map((row) => ({
            ...strip(row, CONNECTWISE_COLUMNS.Config),
            Purchase_Date: converted(sql, 'Purchase_Date', String(row._purchased)),
          })));
      }
      if (/FROM SR_Board AS b/.test(sql)) {
        return emit(tables.SR_Board.map((board) => ({ ...board })));
      }
      if (sql.includes('COUNT_BIG(Unit_Price) AS total FROM IV_Item')) {
        return emit([{ total: tables.IV_Item.filter(row => row.Unit_Price != null).length }]);
      }
      if (/COUNT_BIG\(\*\) AS total FROM (\w+)/.test(sql)) {
        const table = /COUNT_BIG\(\*\) AS total FROM (\w+)/.exec(sql)![1] as keyof ReturnType<typeof database>;
        return emit([{ total: (tables[table] ?? []).length }]);
      }
      throw new Error(`The fake database does not know this statement: ${sql.slice(0, 80)}`);
    },
    async count(statement) {
      let value: number | null = null;
      await this.stream(statement, (row) => {
        const first = Object.values(row)[0];
        value = typeof first === 'number' ? first : Number(first ?? NaN);
      });
      return Number.isFinite(value) ? value : null;
    },
    async close() { /* nothing to close */ },
  };
}

const puller = (session: PullSqlSession) => createConnectWisePuller({
  openSession: async () => session,
  batchSize: 2,
});

describe('the ConnectWise statements', () => {
  it('carry the corrections the manual export had to learn', () => {
    const tickets = serviceTicketsStatement({ lastKey: 0, batchSize: 100 }).sql;
    // A contact id of 0 means none, not contact zero.
    expect(tickets).toContain('NULLIF(s.Contact_RecID, 0)');
    // The description is the first problem note, not the view's concatenation.
    expect(tickets).toContain('OUTER APPLY');
    expect(tickets).toContain('Problem_Flag = 1');
    // Timestamps as UTC ISO-8601.
    expect(tickets).toContain("CONVERT(varchar(19), s.Date_Entered_UTC, 126) + 'Z'");
    // Base tables, never the reporting views that were too slow and truncated.
    expect(tickets).toContain('FROM SR_Service AS s');
    expect(tickets).not.toMatch(/v_rpt/i);

    const notes = ticketNotesStatement({ lastKey: 0, batchSize: 100 }).sql;
    // Internal is the internal-analysis flag.
    expect(notes).toContain('Internal_Analysis_Flag');
  });

  it('vary only in their bound parameters', () => {
    const plain = serviceTicketsStatement({ lastKey: 0, batchSize: 100 });
    const filtered = serviceTicketsStatement({
      lastKey: 500, batchSize: 100, since: '2026-06-01', excludeBoards: [2, 3],
    });
    // The filtered statement adds the two clauses, and the values themselves
    // are parameters: no operator input is ever concatenated (FR44).
    expect(filtered.sql).toContain('@since');
    expect(filtered.sql).toContain('@board0, @board1');
    expect(filtered.sql).not.toContain('2026-06-01');
    expect(filtered.sql).not.toContain('IN (2, 3)');
    expect(filtered.parameters?.map((parameter) => parameter.name).sort())
      .toEqual(['batchSize', 'board0', 'board1', 'lastKey', 'since']);
    expect(plain.sql).not.toContain('@since');
    expect(plain.sql).not.toContain('@board0');

    // A board id is bound as an integer, so a string could not ride along.
    expect(filtered.parameters?.filter((parameter) => parameter.name.startsWith('board'))
      .every((parameter) => parameter.type === 'int')).toBe(true);
  });

  it('declares a statement for every feed the connector reads', () => {
    expect(Object.keys(CONNECTWISE_STATEMENTS).sort())
      .toEqual(['AGR_Header', 'Company', 'Company_Address', 'Config', 'Contact', 'Doc_Attach', 'IV_Item', 'SR_Detail', 'SR_Service', 'Time_Entry']);
  });
});

describe('the ConnectWise puller', () => {
  it('checks and copies tickets without reading the problem note when comments are excluded', async () => {
    const options = { excludeRecordTypes: ['ticket_comments'], since: '2026-06-01', excludeBoards: ['2'] };
    const session = fakeDatabase({ unreadable: ['SR_Detail'] });
    const source = puller(session);
    const check = await source.check(connection(), options, context());
    expect(check.feeds.find(feed => feed.feed === 'SR_Service')).toMatchObject({ reachable: true, selected: 1 });
    expect(check.feeds.find(feed => feed.feed === 'SR_Detail')).toMatchObject({ excluded: true });
    const result = await source.pull(connection(), options, new MemoryPullSink(), context());
    expect(result.feeds.find(feed => feed.feed === 'SR_Service')?.records).toBe(1);
    expect(result.feeds.some(feed => feed.feed === 'SR_Detail')).toBe(false);
    const reads = session.statements.filter(stmt => !stmt.sql.includes('COUNT_BIG'));
    expect(reads.some(stmt => stmt.sql.includes('SR_Detail'))).toBe(false);
    expect(reads.find(stmt => stmt.sql.includes('FROM SR_Service AS s'))?.sql).toContain('NULL AS Detail_Description');
  });

  it('counts the additional price rows only for selected products', async () => {
    const session = fakeDatabase();
    const checked = await puller(session).check(connection(), {}, context());
    expect(checked.feeds.find(feed => feed.feed === 'IV_Item')).toMatchObject({
      selected: 1, projectedRows: { catalog_prices: 1 },
    });
    const excluded = fakeDatabase();
    await puller(excluded).check(connection(), { excludeRecordTypes: ['products'] }, context());
    expect(excluded.statements.some(statement => statement.sql.includes('Unit_Price'))).toBe(false);
  });

  it('counts exclusions but never reads their rows or opens their sinks', async () => {
    const options = { excludeRecordTypes: ['assets', 'contracts', 'products', 'attachments'] };
    const check = await puller(fakeDatabase()).check(connection(), options, context());
    expect(check.feeds.find(feed => feed.feed === 'Config')).toMatchObject({ excluded: true, selected: null, atSource: 1 });
    const session = fakeDatabase();
    const result = await puller(session).pull(connection(), options, new MemoryPullSink(), context());
    expect(session.statements.some(stmt => /FROM (Config|AGR_Header|IV_Item|Doc_Attach)\b/.test(stmt.sql))).toBe(false);
    expect(result.feeds.map(feed => feed.feed)).toEqual(['Company', 'Company_Address', 'Contact', 'SR_Service', 'SR_Detail', 'Time_Entry']);
  });

  it('refuses a login with access only to optional tables and the board list', async () => {
    const unreadable = ['Company', 'Company_Address', 'Contact', 'SR_Service', 'SR_Detail', 'Config'];
    await expect(puller(fakeDatabase({ unreadable })).check(connection(), { since: null, excludeBoards: [] }, context()))
      .rejects.toMatchObject({ code: 'source_permission_missing' });
  });

  it('reports unreadable optional tables and still copies the original six files', async () => {
    const unreadable = ['IV_Item', 'AGR_Header', 'Member', 'Doc_Attach'];
    const options = { since: null, excludeBoards: [] };
    const source = puller(fakeDatabase({ unreadable }));
    const check = await source.check(connection(), options, context());
    expect(check.unreadable).toEqual(['IV_Item', 'AGR_Header', 'Time_Entry', 'Doc_Attach']);
    expect(check.feeds.find(row => row.feed === 'Time_Entry')).toMatchObject({
      reachable: false, atSource: 3, selected: 0,
    });
    expect(check.feeds.filter(row => !row.reachable).map(row => row.selected)).toEqual([0, 0, 0, 0]);
    const result = await source.pull(connection(), options, new MemoryPullSink(), context());
    expect(result.feeds.map(row => row.feed)).toEqual(['Company', 'Company_Address', 'Contact', 'SR_Service', 'SR_Detail', 'Config']);
  });

  it('writes the core and optional files the connector converts', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'pull-connectwise-'));
    temporary.push(directory);
    const session = fakeDatabase();
    const result = await puller(session).pull(
      connection(), { since: null, excludeBoards: [] }, new DirectoryPullSink(directory), context(),
    );

    expect(result.feeds.map((feed) => feed.fileName).sort()).toEqual([
      'agreements.csv', 'attachments.csv', 'companies.csv', 'configurations.csv', 'contacts.csv', 'products.csv',
      'service_tickets.csv', 'sites.csv', 'ticket_notes.csv', 'time_entries.csv',
    ]);
    // The header is the connector's own column set, written once.
    const tickets = (await readFile(join(directory, 'service_tickets.csv'), 'utf8')).trim().split('\n');
    expect(tickets[0]).toBe(CONNECTWISE_COLUMNS.SR_Service.join(','));
    expect(tickets).toHaveLength(4);

    const produced = await connectwisePsaCsvConnector.produce({
      inputDir: directory,
      outputPath: join(directory, 'converted.amp'),
      namespace: 'pull:test:connectwise:default',
    });
    expect(produced.rowCounts.organizations).toBe(2);
    expect(produced.rowCounts.locations).toBe(1);
    expect(produced.rowCounts.contacts).toBe(2);
    expect(produced.rowCounts.tickets).toBe(3);
    expect(produced.rowCounts.ticket_comments).toBe(3);
    expect(produced.rowCounts.assets).toBe(1);
    expect(produced.rowCounts).toMatchObject({ products: 1, contracts: 1, catalog_prices: 1, time_entries: 3, exclusions: 3 });
    const excludeRecordTypes = ['assets', 'contracts', 'attachments', 'products'];
    const narrowed = await connectwisePsaCsvConnector.produce({
      inputDir: directory, outputPath: join(directory, 'selected.amp'), namespace: 'selected', excludeRecordTypes,
    });
    expect(narrowed.rowCounts.time_entries).toBe(produced.rowCounts.time_entries);
    for (const type of [...excludeRecordTypes, 'catalog_prices', 'exclusions']) expect(narrowed.rowCounts[type]).toBeUndefined();
    expect(narrowed.diagnostics?.filter(note => note.code === 'RECORD_TYPE_EXCLUDED')).toHaveLength(excludeRecordTypes.length);
    // Converted without a single complaint about a value. A purchase date sent
    // as a timestamp used to be dropped here, one `CW_INVALID_DATE` per asset,
    // and the row counts above stayed the same while the date went missing.
    const configurations = (await readFile(join(directory, 'configurations.csv'), 'utf8')).trim().split('\n');
    expect(configurations[1]).toContain('2024-02-02');
    expect(configurations[1]).not.toContain('2024-02-02T');
    expect(produced.diagnostics?.filter((diagnostic) => diagnostic.code.startsWith('CW_INVALID')))
      .toEqual([]);
  });

  it('reads in keyset batches and checkpoints the key it reached', async () => {
    const session = fakeDatabase();
    const saved: Array<Record<string, unknown>> = [];
    const sink = new MemoryPullSink({ partBytes: 1 });
    await puller(session).pull(connection(), { since: null, excludeBoards: [] }, sink, {
      ...context(),
      checkpoints: {
        load: async () => null,
        save: async (checkpoint) => { saved.push({ ...checkpoint }); },
      },
    });

    // Three tickets at two per batch: two queries, and the position is the last
    // primary key each one ended at — never an offset. A short batch ends the
    // feed, so there is no third round trip to discover it is over.
    const ticketQueries = session.statements.filter((statement) => /FROM SR_Service AS s/.test(statement.sql)
      && !/COUNT_BIG/.test(statement.sql));
    expect(ticketQueries.map((statement) => statement.parameters?.find((p) => p.name === 'lastKey')?.value))
      .toEqual([0, 101]);
    const ticketCheckpoints = saved.filter((checkpoint) => checkpoint.feed === 'SR_Service');
    expect(ticketCheckpoints.map((checkpoint) => checkpoint.position)).toEqual(['101', '102']);
    expect(saved.at(-1)).toMatchObject({ address: '203.0.113.9' });
  });

  it('resumes from a mid-table key without re-reading what was stored', async () => {
    const session = fakeDatabase();
    const sink = new MemoryPullSink({ partBytes: 1 });
    await puller(session).pull(connection(), { since: null, excludeBoards: [] }, sink, {
      ...context(),
      checkpoints: {
        load: async () => ({
          completedFeeds: ['Company', 'Company_Address', 'Contact'],
          feed: 'SR_Service',
          nextPart: 2,
          position: '101',
          records: 2,
        }),
        save: async () => undefined,
      },
    });

    // The finished feeds were not queried again, and the ticket pass started
    // after key 101.
    expect(session.statements.some((statement) => /FROM Company AS c/.test(statement.sql))).toBe(false);
    const ticketQueries = session.statements.filter((statement) => /FROM SR_Service AS s/.test(statement.sql));
    expect(ticketQueries[0].parameters?.find((p) => p.name === 'lastKey')?.value).toBe(101);
    // The resumed part is numbered after the ones already stored.
    expect(sink.parts.filter((part) => part.fileName === 'service_tickets.csv').map((part) => part.part))
      .toEqual([2]);
  });

  it('selects tickets by the options and notes by their ticket', async () => {
    const session = fakeDatabase();
    const sink = new MemoryPullSink({ partBytes: 1_000_000 });
    const options = normalizePullOptions({ since: true, excludeBoards: true }, {
      since: '2026-01-01',
      excludeBoards: ['2'],
    });
    const result = await puller(session).pull(connection(), options, sink, context());

    const byFeed = Object.fromEntries(result.feeds.map((feed) => [feed.feed, feed.records]));
    // tkt 100 is too old, tkt 102 is on the excluded board: one ticket left.
    expect(byFeed.SR_Service).toBe(1);
    // And exactly its note — not the notes of the tickets that were left out,
    // even though one of them is newer than the since date (FR11).
    expect(byFeed.SR_Detail).toBe(1);
    expect(byFeed).toMatchObject({ Time_Entry: 1, Doc_Attach: 1, IV_Item: 1, AGR_Header: 1 });
    expect(sink.assemble('time_entries.csv')).toContain('601,101');
    const notes = sink.assemble('ticket_notes.csv').trim().split('\n');
    expect(notes[1]).toContain('201');
    expect(notes[1]).toContain('101');
    // Organisations, locations, contacts and assets stay complete (FR9).
    expect(byFeed.Company).toBe(2);
    expect(byFeed.Contact).toBe(2);
    expect(byFeed.Config).toBe(1);
  });

  it('counts the tables, returns the boards, and names what it cannot read', async () => {
    const session = fakeDatabase({ unreadable: ['SR_Detail'] });
    const checked = await puller(session).check(
      connection(), { since: '2026-01-01', excludeBoards: [] }, context(),
    );

    const tickets = checked.feeds.find((feed) => feed.feed === 'SR_Service')!;
    expect(tickets.atSource).toBe(3);
    expect(tickets.selected).toBe(2);
    for (const feed of ['Doc_Attach', 'Time_Entry']) {
      expect(checked.feeds.find(row => row.feed === feed)).toMatchObject({ atSource: 3, selected: 2 });
    }
    expect(checked.boards).toEqual([
      { id: '1', name: 'Service', tickets: 2 },
      { id: '2', name: 'Monitoring', tickets: 1 },
    ]);
    // The login cannot read the notes table, and the check says which one (FR48)
    // rather than failing the whole connection.
    expect(checked.unreadable).toContain('SR_Detail');
    expect(checked.feeds.find((feed) => feed.feed === 'SR_Detail')!.reachable).toBe(false);
    expect(checked.address).toBe('203.0.113.9');
  });

  it('asks for every login input, and keeps the password out of the summary', () => {
    const fields = createConnectWisePuller().fields;
    expect(fields.map((field) => field.name)).toEqual([
      'host', 'port', 'database', 'username', 'password', 'encryption', 'trustServerCertificate',
    ]);
    const saved = connection({ encryption: 'mandatory', trustServerCertificate: true });
    expect(saved.secretFields).toEqual(['password']);
    expect(saved.summary).toEqual({
      host: 'cw.example.com',
      port: 1433,
      database: 'cwebs',
      username: 'reader',
      encryption: 'mandatory',
      trustServerCertificate: true,
    });
    expect(JSON.stringify(saved.summary)).not.toContain('super-secret-password');
  });
});
