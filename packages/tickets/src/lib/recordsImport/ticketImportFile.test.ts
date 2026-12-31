// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { readRecordsImportFile, serializeRecordsImportFile } from '@alga-psa/shared/lib/recordsImport/file';
import { RECORDS_IMPORT_MAX_ROWS, RECORDS_IMPORT_MAX_ROW_BYTES } from '@alga-psa/shared/lib/recordsImport/types';
import { MAX_TICKET_IMPORT_ROWS, type IProcessedTicketData, type ITicketImportRow } from '@alga-psa/types';
import { MAX_TICKET_IMPORT_CREATED_NAMES, TICKET_RECORDS_IMPORT_FIELDS, parseTicketImportOptions } from './fields';
import { buildTicketImportFile, isTicketImportRowTooLarge } from './ticketImportFile';

const BOARD = '3f1c0a52-6f0e-4b7a-9a43-0d5f6f1b2c3d';

const ticket = (overrides: Partial<IProcessedTicketData>): IProcessedTicketData => ({
  title: 'Printer', description: null, status_id: null, priority_id: null, board_id: BOARD, category_id: null, subcategory_id: null,
  client_id: 'client-1', contact_id: null, assigned_to: null, assigned_team_id: null, due_date: null, entered_at: null, closed_at: null,
  is_closed: false, tags: [], rowNumber: 2, ...overrides,
});

async function read(text: string) {
  const chunks = (async function* () { yield text; })();
  const rows = [];
  for await (const row of readRecordsImportFile(chunks, TICKET_RECORDS_IMPORT_FIELDS, {
    maxRows: RECORDS_IMPORT_MAX_ROWS, maxRowBytes: RECORDS_IMPORT_MAX_ROW_BYTES,
  })) rows.push(row);
  return rows;
}

describe('buildTicketImportFile', () => {
  it('sends ids of existing records, names of new ones, and nothing about the rest', () => {
    const source: ITicketImportRow[] = [{ client: ' Acme ' }, { client: 'New Co' }];
    const file = buildTicketImportFile([
      ticket({ status_id: 'status-1', priority_id: 'priority-1', category_id: 'category-1', contact_id: 'contact-1' }),
      ticket({
        rowNumber: 3, client_id: '__create__:New Co', contact_id: '__create__:Ann', status_id: '__create__:Waiting', priority_id: '__create__:Sev1',
        category_id: '__create__:Tea', is_closed: true, closed_at: '2024-05-01T10:00:00.000Z', tags: ['a', 'b'],
      }),
    ], source, [{ originalClientName: 'NEW CO', action: 'create', clientType: 'individual' }]);
    expect(file.rowNumbers).toEqual([2, 3]);
    expect(JSON.parse(JSON.stringify(file.rows))).toEqual([
      { title: 'Printer', client: 'Acme', client_id: 'client-1', status_id: 'status-1', priority_id: 'priority-1', category_id: 'category-1', contact_id: 'contact-1' },
      {
        title: 'Printer', client: 'New Co', new_client: 'New Co', new_client_type: 'individual', new_contact: 'Ann', new_status: 'Waiting',
        new_priority: 'Sev1', new_category: 'Tea', is_closed: true, closed_at: '2024-05-01T10:00:00.000Z', tags: ['a', 'b'],
      },
    ]);
  });

  it('lists each new name once, whatever its capitals, and only names that rows use', () => {
    const { create } = buildTicketImportFile([
      ticket({ status_id: '__create__:Waiting' }), ticket({ status_id: '__create__:WAITING' }), ticket({ status_id: '__create__:Parked' }),
    ], [], []);
    expect(create).toEqual({ statuses: ['Waiting', 'Parked'], priorities: [], categories: [] });
  });

  it('survives the trip through the file, quotes and line breaks included', async () => {
    const { rows, rowNumbers } = buildTicketImportFile([
      ticket({ rowNumber: 7, description: 'He said "no",\nthen left', tags: ['a "quoted" tag'], is_closed: true }),
    ], [], []);
    expect(await read(serializeRecordsImportFile(TICKET_RECORDS_IMPORT_FIELDS, rows, rowNumbers))).toEqual([{
      rowNumber: 7,
      values: { title: 'Printer', client_id: 'client-1', description: 'He said "no",\nthen left', tags: ['a "quoted" tag'], is_closed: true },
    }]);
  });
});

describe('limits', () => {
  it('allows as many rows as the engine does', () => {
    expect(MAX_TICKET_IMPORT_ROWS).toBe(RECORDS_IMPORT_MAX_ROWS);
  });

  // The engine refuses a whole file for one row it cannot hold, so the preview must never pass one.
  it.each(['x', '"', '\n'])('finds a description of %j that is too long before the engine does', async (char) => {
    const accepted = async (length: number) => {
      const [row] = [{ title: 'T', client: 'C', description: char.repeat(length) }];
      if (isTicketImportRowTooLarge(row)) return false;
      const file = buildTicketImportFile([ticket({ description: row.description, assigned_to: BOARD, status_id: BOARD })], [row], []);
      await expect(read(serializeRecordsImportFile(TICKET_RECORDS_IMPORT_FIELDS, file.rows, file.rowNumbers))).resolves.toHaveLength(1);
      return true;
    };
    expect(await accepted(60_000)).toBe(true);
    for (const length of [64_000, 65_000, 65_600, 128_000, 129_000, 131_100]) await accepted(length);
    expect(await accepted(140_000)).toBe(false);
  });
});

describe('parseTicketImportOptions', () => {
  it('trims and merges names, and needs a board', () => {
    expect(parseTicketImportOptions({ boardId: BOARD, create: { statuses: [' Waiting ', 'waiting', ''] } }))
      .toEqual({ boardId: BOARD, create: { statuses: ['Waiting'], priorities: [], categories: [] } });
    expect(parseTicketImportOptions({ boardId: BOARD }).create).toEqual({ statuses: [], priorities: [], categories: [] });
    expect(() => parseTicketImportOptions({ boardId: 'support' })).toThrow();
    expect(() => parseTicketImportOptions(undefined)).toThrow();
  });

  it('refuses more new names of a kind than one file may create', () => {
    const names = Array.from({ length: MAX_TICKET_IMPORT_CREATED_NAMES + 1 }, (_, index) => `Name ${index}`);
    for (const kind of ['statuses', 'priorities', 'categories']) {
      expect(() => parseTicketImportOptions({ boardId: BOARD, create: { [kind]: names } })).toThrow();
      expect(() => parseTicketImportOptions({ boardId: BOARD, create: { [kind]: names.slice(1) } })).not.toThrow();
    }
  });
});
