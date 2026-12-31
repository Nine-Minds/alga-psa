import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AmpSqliteReader } from '@alga-psa/migration-sdk';
import { convertSpreadsheets, inferSpreadsheetMapping, type CsvConvertConfig } from '../src/csv/index';

let workDir: string;

beforeAll(async () => {
  workDir = await mkdtemp(join(tmpdir(), 'amp-tickets-test-'));
});

afterAll(async () => {
  await rm(workDir, { recursive: true, force: true });
});

async function writeSpreadsheet(name: string, contents: string): Promise<string> {
  const path = join(workDir, name);
  await writeFile(path, contents);
  return path;
}

async function convertTickets(path: string) {
  const outputPath = join(workDir, `${path.split('/').pop()}.amp`);
  const config: CsvConvertConfig = {
    outputPath,
    namespace: 'tickets-test',
    sourceSystem: 'tickets-csv',
    files: [
      {
        entityType: 'tickets',
        path,
        mapping: await inferSpreadsheetMapping(path, 'tickets'),
      },
    ],
  };
  return convertSpreadsheets(config, workDir);
}

describe('ticket header mapping', () => {
  it('maps the familiar ticket-number spellings to source_ticket_number', async () => {
    for (const header of ['Ticket Number', 'Ticket No', 'Number', 'Case Number', 'ticket_number']) {
      const path = await writeSpreadsheet(
        `number-${header.replace(/\W+/g, '-')}.csv`,
        `${header},Subject\n10421,Printer jams\n`
      );
      await expect(inferSpreadsheetMapping(path, 'tickets')).resolves.toEqual({
        [header]: 'source_ticket_number',
        Subject: 'title',
      });
    }
  });

  it('never maps a source number onto Alga ticket_number, which stays model-owned', async () => {
    const path = await writeSpreadsheet('model-owned.csv', 'Ticket Number,Subject\n10421,Printer jams\n');
    const mapping = await inferSpreadsheetMapping(path, 'tickets');
    expect(Object.values(mapping)).not.toContain('ticket_number');
  });

  it('carries the source number, dates, status and priority into the package', async () => {
    const path = await writeSpreadsheet(
      'tickets.csv',
      [
        'Ticket Number,Summary,Description,Status,Priority,Category,created_at,closed_at',
        '10421,Printer jams,Tray 2 jams on every duplex job,Resolved,High,Hardware,2026-03-02T09:14:00Z,2026-03-05T16:40:00Z',
        '10488,Wifi drops,Handhelds lose the network,In Progress,Normal,Network,2026-04-18T11:02:30Z,',
      ].join('\n')
    );
    const result = await convertTickets(path);
    expect(result.valid).toBe(true);
    expect(result.rowCounts.tickets).toBe(2);

    const reader = new AmpSqliteReader(result.outputPath);
    try {
      const tickets = reader.allRows('tickets');
      const resolved = tickets.find((row) => row.title === 'Printer jams');
      expect(resolved).toMatchObject({
        source_ticket_number: '10421',
        status_name: 'Resolved',
        priority_name: 'High',
        category_name: 'Hardware',
        created_at: '2026-03-02T09:14:00Z',
        closed_at: '2026-03-05T16:40:00Z',
      });
      const open = tickets.find((row) => row.title === 'Wifi drops');
      expect(open?.source_ticket_number).toBe('10488');
      expect(open?.closed_at).toBeNull();
    } finally {
      reader.close();
    }
  });
});
