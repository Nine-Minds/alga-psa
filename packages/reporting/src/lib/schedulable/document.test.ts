import { describe, expect, it } from 'vitest';
import { renderReportCsv, renderReportHtml, type ReportDocument } from './document';

/** A seeded two-section report, as a runner would hand it over. */
const SEEDED: ReportDocument = {
  title: 'Ticket Workload',
  subtitle: '2026-02-01 to 2026-02-28',
  metrics: [
    { label: 'Created', value: 42 },
    { label: 'Closed', value: 37 },
  ],
  tables: [
    {
      title: 'Open by status',
      columns: ['Label', 'Count'],
      rows: [
        ['New', 5],
        ['In Progress, waiting', 12],
      ],
      emptyMessage: 'No data for this report.',
    },
    {
      title: 'Open by assignee',
      columns: ['Label', 'Count'],
      rows: [],
      emptyMessage: 'No data for this report.',
    },
  ],
  notes: ['Burn attribution fell back to the spanning period.'],
};

describe('renderReportCsv', () => {
  it('carries the title, the metrics and every table', () => {
    expect(renderReportCsv(SEEDED)).toBe(
      [
        'Ticket Workload',
        '2026-02-01 to 2026-02-28',
        '',
        'Created,Closed',
        '42,37',
        '',
        'Open by status',
        'Label,Count',
        'New,5',
        '"In Progress, waiting",12',
        '',
        'Open by assignee',
        'Label,Count',
        'No data for this report.',
        '',
        'Burn attribution fell back to the spanning period.',
        '',
      ].join('\n'),
    );
  });

  it('quotes separators, quotes and newlines instead of breaking the row', () => {
    const csv = renderReportCsv({
      title: 'T',
      subtitle: 'S',
      metrics: [],
      tables: [
        {
          title: 'Rows',
          columns: ['A'],
          rows: [['say "hi"'], ['line\nbreak'], ['a,b']],
          emptyMessage: 'none',
        },
      ],
    });
    expect(csv).toContain('"say ""hi"""');
    expect(csv).toContain('"line\nbreak"');
    expect(csv).toContain('"a,b"');
  });

  it('renders an empty document without an empty trailing section', () => {
    const csv = renderReportCsv({ title: 'T', subtitle: 'S', metrics: [], tables: [] });
    expect(csv).toBe('T\nS\n');
  });
});

describe('renderReportHtml', () => {
  it('is a self-contained document carrying every value', () => {
    const html = renderReportHtml(SEEDED);
    expect(html.startsWith('<!DOCTYPE html>')).toBe(true);
    // Nothing external: the isolated render page can reach no network at all.
    expect(html).not.toMatch(/<(img|link|script)\b/);
    expect(html).toContain('<title>Ticket Workload</title>');
    expect(html).toContain('2026-02-01 to 2026-02-28');
    expect(html).toContain('Created');
    expect(html).toContain('>42<');
    expect(html).toContain('Open by status');
    expect(html).toContain('In Progress, waiting');
    // A table with no rows says so rather than rendering a bare header.
    expect(html).toContain('No data for this report.');
    expect(html).toContain('Burn attribution fell back to the spanning period.');
  });

  it('escapes report data so a client name cannot inject markup', () => {
    const html = renderReportHtml({
      title: '<script>alert(1)</script>',
      subtitle: 'a & b',
      metrics: [{ label: '"quoted"', value: "it's" }],
      tables: [
        {
          title: '<b>bold</b>',
          columns: ['<th>'],
          rows: [['<img src=x onerror=1>']],
          emptyMessage: 'none',
        },
      ],
    });
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain('a &amp; b');
    expect(html).toContain('&quot;quoted&quot;');
    expect(html).toContain('it&#39;s');
    expect(html).toContain('&lt;img src=x onerror=1&gt;');
  });
});

describe('spreadsheet formula protection', () => {
  it('neutralizes untrusted cells in every section without corrupting numeric amounts', () => {
    const csv = renderReportCsv({
      title: '=1+1', subtitle: '@SUM(A1:A2)', metrics: [{ label: '+cmd', value: -12 }],
      tables: [{ title: '-formula()', columns: ['=column'], rows: [['\tformula', '=HYPERLINK("https://example.test")', '-12.5']], emptyMessage: '' }],
      notes: ['=note'],
    });
    expect(csv).toContain("'=1+1");
    expect(csv).toContain("'@SUM(A1:A2)");
    expect(csv).toContain("'+cmd");
    expect(csv).toContain("'-formula()");
    expect(csv).toContain("'=column");
    expect(csv).toContain("'\tformula");
    expect(csv).toContain("'=HYPERLINK");
    expect(csv).toContain("'=note");
    expect(csv).toContain('\n-12\n');
    expect(csv).toContain(',-12.5\n');
  });
});

it('localizes numeric PDF cells and metrics while preserving CSV numbers and names', () => {
  const document: ReportDocument = { ...SEEDED, locale: 'de', metrics: [{ label: 'Hours', value: 1234.5 }],
    tables: [{ title: 'Work', columns: ['Name', 'Hours'], rows: [['4.25 customer', 4.25]], emptyMessage: '' }] };
  expect(renderReportHtml(document)).toContain('1.234,5');
  expect(renderReportHtml(document)).toContain('<td>4,25</td>');
  expect(renderReportHtml(document)).toContain('4.25 customer');
  expect(renderReportCsv(document)).toContain('4.25 customer,4.25');
  expect(renderReportCsv(document)).toContain('1234.5');
});
