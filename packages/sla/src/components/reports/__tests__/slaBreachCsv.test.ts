import { describe, expect, it } from 'vitest';
import { toCsv } from '@alga-psa/ui/lib/csv';
import { buildSlaBreachCsv, type SlaBreachCsvLabels } from '../slaBreachCsv';
import type { SlaBreachRateReport } from '../../../actions/slaBreachReportActions';

const LABELS: SlaBreachCsvLabels = {
  dimension: 'Technician',
  tickets: 'Tickets',
  responseMeasured: 'Response measured',
  responseBreached: 'Response breached',
  responseRate: 'Response breach %',
  resolutionMeasured: 'Resolution measured',
  resolutionBreached: 'Resolution breached',
  resolutionRate: 'Resolution breach %',
  totalsRow: 'Total',
  notMeasured: 'Not measured',
  unnamedRow: 'Unassigned',
};

const report = (overrides: Partial<SlaBreachRateReport> = {}): SlaBreachRateReport => ({
  dimension: 'technician',
  rangeDays: 30,
  range: null,
  rows: [
    {
      dimensionId: 'u1',
      dimensionName: 'Tess One',
      ticketCount: 4,
      response: { total: 4, met: 3, breached: 1, breachRate: 25 },
      resolution: { total: 2, met: 0, breached: 2, breachRate: 100 },
    },
    {
      dimensionId: null,
      dimensionName: '',
      ticketCount: 1,
      response: { total: 1, met: 0, breached: 1, breachRate: 100 },
      resolution: { total: 0, met: 0, breached: 0, breachRate: null },
    },
  ],
  totals: {
    ticketCount: 5,
    response: { total: 5, met: 3, breached: 2, breachRate: 40 },
    resolution: { total: 2, met: 0, breached: 2, breachRate: 100 },
  },
  ...overrides,
});

describe('buildSlaBreachCsv', () => {
  it('names the dimension and resolved window in each export', () => {
    expect(buildSlaBreachCsv(report(), LABELS).filename).toBe('sla-breach-technician-last-30d');
    const range = { from: '2026-10-01', to: '2026-10-31' };
    expect(buildSlaBreachCsv(report({ dimension: 'client', range }), LABELS).filename)
      .toBe('sla-breach-client-2026-10-01-to-2026-10-31');
  });

  it('keeps response and resolution in their own columns with the counts behind each rate', () => {
    const lines = toCsv(buildSlaBreachCsv(report(), LABELS)).split('\n');

    expect(lines[0]).toBe(
      'Technician,Tickets,Response measured,Response breached,Response breach %,Resolution measured,Resolution breached,Resolution breach %',
    );
    expect(lines[1]).toBe('Tess One,4,4,1,25.0,2,2,100.0');
    expect(lines[3]).toBe('Total,5,5,2,40.0,2,2,100.0');
  });

  it('writes "not measured" rather than 0% when a clock never ran', () => {
    const lines = toCsv(buildSlaBreachCsv(report(), LABELS)).split('\n');
    expect(lines[2]).toBe('Unassigned,1,1,1,100.0,0,0,Not measured');
  });

  /**
   * The nameless row is the no-technician / no-client bucket. Labelling it with
   * the column heading ("Technician") made the export read as though a second
   * header row had been pasted into the middle of the data.
   */
  it('labels the nameless row the way the screen does, not with the column heading', () => {
    const lines = toCsv(buildSlaBreachCsv(report(), LABELS)).split('\n');
    expect(lines[2].startsWith('Unassigned,')).toBe(true);
    expect(lines[2].startsWith(`${LABELS.dimension},`)).toBe(false);
  });

  it('neutralises a name a spreadsheet would execute', () => {
    const hostile = report({
      rows: [
        {
          dimensionId: 'u2',
          dimensionName: '=cmd|"/c calc"!A1',
          ticketCount: 1,
          response: { total: 1, met: 0, breached: 1, breachRate: 100 },
          resolution: { total: 1, met: 1, breached: 0, breachRate: 0 },
        },
      ],
    });

    const lines = toCsv(buildSlaBreachCsv(hostile, LABELS)).split('\n');
    expect(lines[1].startsWith('"\'=cmd')).toBe(true);
  });

  it('escapes a localized column name that holds a comma', () => {
    const csv = toCsv(buildSlaBreachCsv(report(), { ...LABELS, tickets: 'Tickets, measured' }));
    expect(csv.split('\n')[0]).toContain('"Tickets, measured"');
  });
});
