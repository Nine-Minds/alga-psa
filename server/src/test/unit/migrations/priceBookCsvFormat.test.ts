import { describe, expect, it, vi } from 'vitest';

vi.mock('@alga-psa/user-composition/actions', () => ({ getCurrentUser: async () => ({ tenant: 'tenant', user_id: 'user' }) }));
vi.mock('@alga-psa/auth', () => ({ hasPermission: async () => true }));
vi.mock('@alga-psa/core/server', () => ({ featureFlags: { isEnabled: async () => true } }));
vi.mock('@alga-psa/db', () => ({ runWithTenant: async (_tenant: string, fn: () => unknown) => fn() }));

import { POST as inspect } from '@/app/api/migrations/price-books/inspect/route';
import { CSV_FORMAT_HEADER, csvFormatHeader } from '@/lib/migrations/csvFormatHeader';

const PRICES = Buffer.from('SKU;Name;Price\nR-1;Büro-Router;1.234,50\n', 'latin1');

const request = (body: Buffer, headers: Record<string, string> = {}) => new Request('http://localhost/inspect', {
  method: 'POST', headers: { 'x-amp-file-name': 'prices.csv', ...headers }, body: new Uint8Array(body),
});

describe('how a price book CSV file is read', () => {
  it('detects the format and returns it with the sample rows', async () => {
    const response = await inspect(request(PRICES));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      headers: ['SKU', 'Name', 'Price'],
      sampleRows: [{ SKU: 'R-1', Name: 'Büro-Router', Price: '1.234,50' }],
      format: { encoding: 'windows-1252', delimiter: ';', decimalMark: 'comma' },
    });
  });

  it('reads the file the way the user says', async () => {
    const response = await inspect(request(PRICES, csvFormatHeader({ decimalMark: 'point' })));
    expect((await response.json()).format).toEqual({ encoding: 'windows-1252', delimiter: ';', decimalMark: 'point' });
  });

  it('says which row has the wrong number of columns', async () => {
    const response = await inspect(request(Buffer.from('SKU;Name;Price\nR-1;Router\n')));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'AMP_CSV_COLUMN_COUNT', row: 2, found: 2, expected: 3 });
  });

  it.each(['{"delimiter":"x"}', '{"other":"point"}', '[]', 'null', 'nonsense'])('refuses the format %s', async (format) => {
    const response = await inspect(request(PRICES, { [CSV_FORMAT_HEADER]: encodeURIComponent(format) }));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'AMP_SPREADSHEET_INVALID' });
  });
});
