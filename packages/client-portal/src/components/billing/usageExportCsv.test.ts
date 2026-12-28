import { parseCSV } from '@alga-psa/core/csvParser';
import { describe, expect, it, vi } from 'vitest';
import { Blob as NodeBlob } from 'node:buffer';
import { formatPortalCalendarDate } from './formatPortalCalendarDate';
import {
  buildCsv,
  csvField,
  csvFilename,
  downloadCsv,
  hoursByServiceCsv,
  segmentsCsv,
  usageMetricsCsv,
} from './usageExportCsv';

// The tabs pass react-i18next's `t`; the defaults are what the English pack
// holds, so echoing defaultValue reproduces the shipped headers exactly.
const t = (_key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? _key;

const lines = (csv: string) => csv.split('\n');

describe('csvField', () => {
  it('leaves plain values alone', () => {
    expect(csvField('Managed Backup')).toBe('Managed Backup');
    expect(csvField(12)).toBe('12');
  });

  it('quotes and doubles what would otherwise break the row', () => {
    expect(csvField('Support, after hours')).toBe('"Support, after hours"');
    expect(csvField('The "gold" plan')).toBe('"The ""gold"" plan"');
    expect(csvField('Line one\nline two')).toBe('"Line one\nline two"');
  });

  it('writes an empty cell for null and undefined', () => {
    expect(csvField(null)).toBe('');
    expect(csvField(undefined)).toBe('');
  });

  it('neutralises values a spreadsheet would evaluate as a formula', () => {
    expect(csvField('=HYPERLINK("http://evil","Invoice")')).toBe(
      '"\'=HYPERLINK(""http://evil"",""Invoice"")"',
    );
    expect(csvField('+1+1')).toBe("'+1+1");
    expect(csvField('@SUM(A1:A9)')).toBe("'@SUM(A1:A9)");
    expect(csvField('-2+3+cmd|calc')).toBe("'-2+3+cmd|calc");
    expect(csvField('\tleading tab')).toBe("'\tleading tab");
  });

  it('still writes a negative number as a number', () => {
    // A credit must stay arithmetic in the spreadsheet, so the formula guard
    // has to let a complete decimal through.
    expect(csvField('-12.50')).toBe("'-12.50");
    expect(csvField(-3)).toBe('-3');
  });
});

describe('buildCsv', () => {
  it('joins cells with commas and rows with newlines', () => {
    expect(buildCsv([['a', 'b'], ['c', 'd']])).toBe('a,b\nc,d');
  });

  it('emits a blank line for an empty row', () => {
    expect(buildCsv([['a'], [], ['b']])).toBe('a\n\nb');
  });
});

describe('csvFilename', () => {
  it('carries the tab slug and both dates', () => {
    expect(csvFilename('hours-by-service', '2026-01-01', '2026-01-31')).toBe(
      'hours-by-service-2026-01-01-to-2026-01-31.csv',
    );
  });

  it('drops the range when the dates are not known yet', () => {
    expect(csvFilename('usage-metrics', '', '')).toBe('usage-metrics.csv');
  });
});

describe('downloadCsv', () => {
  it('passes a UTF-8 BOM and unchanged accented content to Blob', async () => {
    const content = buildCsv([['Währung', 'Maßeinheit'], ['EUR', 'Geräte']]);
    const link = { href: '', setAttribute: vi.fn(), click: vi.fn() };
    const blobConstructor = vi.fn(function (...args: ConstructorParameters<typeof NodeBlob>) {
      return new NodeBlob(...args);
    });
    vi.stubGlobal('Blob', blobConstructor);
    const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:csv');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    vi.stubGlobal('document', {
      createElement: vi.fn().mockReturnValue(link),
      body: { appendChild: vi.fn(), removeChild: vi.fn() },
    });

    try {
      downloadCsv('usage-metrics.csv', content);

      expect(content.startsWith('\uFEFF')).toBe(false);
      expect(blobConstructor).toHaveBeenCalledWith(['\uFEFF', content], { type: 'text/csv;charset=utf-8;' });
      const blob = createObjectURL.mock.calls[0][0] as Blob;
      const bytes = Buffer.from(await blob.arrayBuffer());
      expect([...bytes.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
      expect(bytes.subarray(3).toString('utf8')).toBe(content);
      expect(link.setAttribute).toHaveBeenCalledWith('download', 'usage-metrics.csv');
      expect(link.click).toHaveBeenCalledOnce();
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    }
  });
});

describe('hoursByServiceCsv', () => {
  const rows = [
    { service_id: 's1', service_name: 'Managed Backup', service_type_name: 'Recurring', total_duration: 150 },
    { service_id: 's2', service_name: 'Support, after hours', service_type_name: null, total_duration: 45 },
  ];

  it('writes the on-screen headers', () => {
    expect(lines(hoursByServiceCsv(rows, t))[0]).toBe('Service,Service type,Hours');
  });

  it('formats hours as dot-decimal hours and falls back to N/A like the table does', () => {
    const [, first, second] = lines(hoursByServiceCsv(rows, t));
    expect(first).toBe('Managed Backup,Recurring,2.50');
    expect(second).toBe('"Support, after hours",N/A,0.75');
  });

  it('exports only the rows it is given', () => {
    const filtered = hoursByServiceCsv([rows[0]], t);
    expect(lines(filtered)).toHaveLength(2);
    expect(filtered).not.toContain('after hours');
  });

  it('writes a header-only file when the filter matched nothing', () => {
    expect(hoursByServiceCsv([], t)).toBe('Service,Service type,Hours');
  });

  it.each(['=', '+', '-', '@', '\t', '\r'])('neutralizes service text starting with %j and retains decimal hours', prefix => {
    const label = `${prefix}Service, "North"`;
    const csv = hoursByServiceCsv([{ ...rows[0], service_name: label, service_type_name: label }], t);
    expect(parseCSV(csv)).toEqual([['Service', 'Service type', 'Hours'], [`'${label}`, `'${label}`, '2.50']]);
  });
});

describe('usageMetricsCsv', () => {
  const usageMetrics = [
    { service_id: 's1', service_name: 'Bandwidth', unit_of_measure: 'GB', total_quantity: 1024 },
    { service_id: 's2', service_name: 'Mailboxes "premium"', unit_of_measure: null, total_quantity: 12.5 },
  ];
  const bucketUsageHistory = [
    {
      service_id: 's3',
      service_name: 'Block hours',
      history: [
        {
          period_start: '2026-01-01',
          period_end: '2026-01-31',
          percentage_used: 82.4,
          hours_used: 41.2,
          hours_total: 50,
        },
      ],
    },
  ];

  it.each(['=', '+', '-', '@', '\t', '\r'])('neutralizes service and history labels starting with %j', prefix => {
    const label = `${prefix}Service, "North"`;
    const csv = usageMetricsCsv({
      usageMetrics: [{ ...usageMetrics[0], service_name: label }],
      bucketUsageHistory: [{ ...bucketUsageHistory[0], service_name: label }],
    }, t);
    expect(parseCSV(csv)).toEqual(expect.arrayContaining([
      [`'${label}`, 'GB', '1024.00'],
      [`'${label}`, '2026-01-01', '2026-01-31', '41.20', '50.00', '82'],
    ]));
  });

  it('writes the usage section with its own headers', () => {
    const out = lines(usageMetricsCsv({ usageMetrics }, t));
    expect(out[0]).toBe('Usage metrics');
    expect(out[1]).toBe('Service,Unit of measure,Quantity');
    expect(out[2]).toBe('Bandwidth,GB,1024.00');
    expect(out[3]).toBe('"Mailboxes ""premium""",N/A,12.50');
  });

  it('appends the bucket-hours history as a second section', () => {
    const out = lines(usageMetricsCsv({ usageMetrics, bucketUsageHistory }, t));
    expect(out[4]).toBe('');
    expect(out[5]).toBe('Bucket hours usage history');
    expect(out[6]).toBe('Service,Period start,Period end,Hours used,Hours total,% used');
    expect(out[7]).toBe('Block hours,2026-01-01,2026-01-31,41.20,50.00,82');
  });

  it('leaves the history section out when there is no history', () => {
    expect(usageMetricsCsv({ usageMetrics, bucketUsageHistory: [] }, t)).not.toContain('Bucket hours');
  });

  it('lists the periods oldest-first, the order the chart draws them', () => {
    // The action hands history over newest-first; the chart re-sorts, so the
    // export has to as well or the rows run backwards against the bars.
    const newestFirst = [
      {
        service_id: 's3',
        service_name: 'Block hours',
        history: [
          { period_start: '2026-03-01', period_end: '2026-03-31', percentage_used: 50, hours_used: 25, hours_total: 50 },
          { period_start: '2026-02-01', period_end: '2026-02-28', percentage_used: 20, hours_used: 10, hours_total: 50 },
          { period_start: '2026-01-01', period_end: '2026-01-31', percentage_used: 80, hours_used: 40, hours_total: 50 },
        ],
      },
    ];
    const out = lines(usageMetricsCsv({ usageMetrics: [], bucketUsageHistory: newestFirst }, t));
    expect(out.slice(-3).map((line) => line.split(',')[1])).toEqual([
      '2026-01-01',
      '2026-02-01',
      '2026-03-01',
    ]);
  });
});

describe('segmentsCsv', () => {
  const rows = [
    { billingProfileId: 'p1', name: 'North, Ltd', netAmount: 9000, taxAmount: 1000, total: 10000, chargeCount: 3 },
    { billingProfileId: 'p2', name: 'South', netAmount: 27000, taxAmount: 3000, total: 30000, chargeCount: 5 },
  ];
  const charges = [
    {
      itemId: 'i1',
      invoiceId: 'inv-1',
      invoiceNumber: 'INV-001',
      invoiceDate: '2026-02-01',
      description: 'Onsite visit, half day',
      netAmount: 25000,
      taxAmount: 0,
      billingProfileSource: null,
    },
  ];

  it.each(['=', '+', '-', '@', '\t', '\r'])('neutralizes segment and charge text starting with %j with signed totals intact', prefix => {
    const label = `${prefix}Segment, "North"`;
    const csv = segmentsCsv({
      rows: [{ ...rows[0], name: label, total: -10000 }],
      organizationTotal: 40000, currencyCode: 'USD',
      charges: [{ ...charges[0], description: label, netAmount: -25000 }],
    }, t);
    expect(parseCSV(csv)).toEqual(expect.arrayContaining([
      [`'${label}`, '-100.00', '-25', 'USD'],
      [`'${label}`, 'INV-001', '2026-02-01', '-250.00'],
    ]));
  });

  it('writes segment totals as dot-decimal major units with their share', () => {
    const out = lines(segmentsCsv({ rows, organizationTotal: 40000, currencyCode: 'USD' }, t));
    expect(out[0]).toBe('Segment,Total,Share %,Currency');
    expect(out[1]).toBe('"North, Ltd",100.00,25,USD');
    expect(out[2]).toBe('South,300.00,75,USD');
  });

  it('exports only the visible rows when a segment is selected', () => {
    const out = segmentsCsv({ rows: [rows[1]], organizationTotal: 40000, currencyCode: 'USD' }, t);
    expect(out).not.toContain('North');
    expect(lines(out)).toHaveLength(2);
  });

  it('appends the open drill-down charges', () => {
    const out = lines(
      segmentsCsv({ rows: [rows[1]], organizationTotal: 40000, currencyCode: 'USD', charges }, t),
    );
    expect(out[2]).toBe('');
    expect(out[3]).toBe('Charges in this segment');
    expect(out[4]).toBe('Description,Invoice number,Invoice date,Amount');
    expect(out[5]).toBe('"Onsite visit, half day",INV-001,2026-02-01,250.00');
  });

  it('omits the charges section when no drill-down is open', () => {
    expect(segmentsCsv({ rows, organizationTotal: 40000, currencyCode: 'USD', charges: [] }, t)).not.toContain(
      'Charges in this segment',
    );
  });

  it('keeps a credited segment negative and numeric', () => {
    const credited = [{ ...rows[0], name: 'North, Ltd', total: -10000 }];
    const out = lines(segmentsCsv({ rows: credited, organizationTotal: 40000, currencyCode: 'USD' }, t));
    expect(out[1]).toBe('"North, Ltd",-100.00,-25,USD');
  });

  it.each([
    '2026-03-24T19:52:51.750Z',
    '2026-03-24T01:52:51.750Z',
    '2026-03-24T00:00:00.000Z',
    '2026-03-24',
    new Date(2026, 2, 24, 23, 52, 51).toISOString(),
  ])('exports the displayed calendar day as yyyy-MM-dd for %s', (invoiceDate) => {
    const csv = segmentsCsv({
      rows: [rows[0]], organizationTotal: 40000, currencyCode: 'USD',
      charges: [{ ...charges[0], description: 'Support', invoiceDate }],
    }, t);
    const exportedDate = lines(csv).at(-1)?.split(',')[2];

    expect(exportedDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(formatPortalCalendarDate(exportedDate)).toBe(formatPortalCalendarDate(invoiceDate));
  });

  it('keeps missing invoice dates empty', () => {
    const csv = segmentsCsv({
      rows: [rows[0]], organizationTotal: 40000, currencyCode: 'USD',
      charges: [{ ...charges[0], description: 'Support', invoiceDate: null }],
    }, t);
    expect(lines(csv).at(-1)).toBe('Support,INV-001,,250.00');
  });

  it('writes each amount in its own currency exponent', () => {
    // 10000 minor units is ¥10,000 and 10.000 BHD; a flat `/100` would report
    // a hundredth of the yen figure and ten times the dinar one.
    const yen = lines(segmentsCsv({ rows: [rows[0]], organizationTotal: 10000, currencyCode: 'JPY' }, t));
    expect(yen[1]).toBe('"North, Ltd",10000,100,JPY');

    const dinar = lines(
      segmentsCsv({ rows: [rows[0]], organizationTotal: 10000, currencyCode: 'BHD', charges }, t),
    );
    expect(dinar[1]).toBe('"North, Ltd",10.000,100,BHD');
    expect(dinar[5]).toBe('"Onsite visit, half day",INV-001,2026-02-01,25.000');
  });

  it('leaves the share blank rather than dividing by zero', () => {
    const out = lines(segmentsCsv({ rows: [rows[0]], organizationTotal: 0, currencyCode: 'EUR' }, t));
    expect(out[1]).toBe('"North, Ltd",100.00,,EUR');
  });
});
