// @vitest-environment node

import { describe, expect, it } from 'vitest';
import { buildTicketSearchPredicate } from './ticketSearchPredicate';

type Row = {
  id: string;
  title: string;
  ticket_number: string;
  source_ticket_number?: string;
  status_name: string;
  priority_name: string;
};

const row = (id: string, ticket_number: string, extra: Partial<Row> = {}): Row => ({
  id,
  title: `Unrelated title ${id}`,
  ticket_number,
  status_name: `Unrelated status ${id}`,
  priority_name: `Unrelated priority ${id}`,
  ...extra,
});

const idsFor = (rows: readonly Row[], query: string) =>
  rows.filter(buildTicketSearchPredicate(query, rows)).map(({ id }) => id);

interface PortalTruthTableCase {
  label: string;
  query: string;
  rows: readonly Row[];
  expectedIds: readonly string[];
}

const NUMERIC_BOTH = [row('numeric', '2826'), row('alga', 'ALGA-2026-0002826')] as const;
const ALGA_ONLY = [row('alga', 'ALGA-2026-0002826')] as const;
const ALGA_AND_YEAR_SERIAL = [row('alga', 'ALGA-2026-0002826'), row('year-serial', '2026-0002826')] as const;
const DUAL_LITERAL_AND_ALGA = [
  row('literal', 'TICKET-ALGA-2026-0002826'),
  row('alga', 'ALGA-2026-0002826'),
] as const;
const ALGA_WITH_SIBLINGS = [
  row('alga', 'ALGA-2026-0002826'),
  row('longer', 'ALGA-2026-00028260'),
  row('literal', 'TICKET-ALGA-2026-0002826'),
] as const;

const PORTAL_TRUTH_TABLE: readonly PortalTruthTableCase[] = [
  // Numeric overlap: unmarked and bare numeric `Ticket` return both rows when both are loaded.
  ...(['2826', 'Ticket 2826', 'Ticket 28-26', 'Ticket 28 26'] as const).flatMap((query): PortalTruthTableCase[] => [
    {
      label: `numeric overlap (unmarked/bare) "${query}" returns both rows when both are loaded`,
      query,
      rows: NUMERIC_BOTH,
      expectedIds: ['numeric', 'alga'],
    },
    {
      label: `numeric overlap (unmarked/bare) "${query}" returns ALGA when alone`,
      query,
      rows: ALGA_ONLY,
      expectedIds: ['alga'],
    },
  ]),

  // Numeric overlap: hash-marked forms select only 2826 when both are loaded, else fall back to ALGA.
  ...(['#2826', 'Ticket #2826', 'Ticket #28-26', 'Ticket #28 26'] as const).flatMap((query): PortalTruthTableCase[] => [
    {
      label: `numeric overlap (hash-marked) "${query}" selects only 2826 when loaded`,
      query,
      rows: NUMERIC_BOTH,
      expectedIds: ['numeric'],
    },
    {
      label: `numeric overlap (hash-marked) "${query}" falls back to ALGA when 2826 is absent`,
      query,
      rows: ALGA_ONLY,
      expectedIds: ['alga'],
    },
  ]),

  // Ticket #ALGA-2026-0002826 selects only exact ALGA among longer and literal TICKET siblings.
  {
    label: 'Ticket #ALGA-2026-0002826 selects only exact ALGA among siblings',
    query: 'Ticket #ALGA-2026-0002826',
    rows: ALGA_WITH_SIBLINGS,
    expectedIds: ['alga'],
  },

  // Partial & complete non-ALGA prefixes across unmarked, `#`, and `Ticket #`.
  ...(
    [
      ['CVB2026-00028', 'CVB2026-00028971'],
      ['CVB2026', 'CVB2026-0002826'],
      ['TIC0002', 'TIC0002826'],
    ] as const
  ).flatMap(([exact, longer]) => {
    const exactRow = row('exact', exact);
    const longerRow = row('longer', longer);
    return ([exact, `#${exact}`, `Ticket #${exact}`] as const).flatMap((query): PortalTruthTableCase[] => [
      {
        label: `non-ALGA "${query}" prefers exact ${exact} over ${longer}`,
        query,
        rows: [longerRow, exactRow],
        expectedIds: ['exact'],
      },
      {
        label: `non-ALGA "${query}" falls back to containing ${longer} when exact is absent`,
        query,
        rows: [longerRow],
        expectedIds: ['longer'],
      },
    ]);
  }),

  // Source ticket number exact and partial hits when primary ticket_number is unrelated.
  {
    label: 'source_ticket_number partial hit when ticket_number is unrelated',
    query: 'CVB2026-00028',
    rows: [row('source-longer', 'UNRELATED-PRIMARY', { source_ticket_number: 'CVB2026-0002826' })],
    expectedIds: ['source-longer'],
  },
  {
    label: 'source_ticket_number exact hit takes precedence over longer source sibling',
    query: 'CVB2026-00028',
    rows: [
      row('source-exact', 'UNRELATED-A', { source_ticket_number: 'CVB2026-00028' }),
      row('source-longer', 'UNRELATED-B', { source_ticket_number: 'CVB2026-00028971' }),
    ],
    expectedIds: ['source-exact'],
  },
  {
    label: 'source_ticket_number short prefix partial hit when ticket_number is unrelated',
    query: 'CVB2026',
    rows: [row('source-only', 'UNRELATED-PRIMARY', { source_ticket_number: 'CVB2026-0002826' })],
    expectedIds: ['source-only'],
  },

  // Unpunctuated alphabetic `Ticket <ref>` (Finding 3).
  ...(['Ticket ALGA-2026-0002826', 'ticket alga 2026 0002826', 'Ticket ALGA20260002826'] as const).map(
    (query): PortalTruthTableCase => ({
      label: `bare alphabetic "${query}" returns solo ALGA row`,
      query,
      rows: ALGA_ONLY,
      expectedIds: ['alga'],
    })
  ),
  ...(['Ticket ABC123', 'Ticket ABC-123', 'Ticket ABC 123'] as const).map(
    (query): PortalTruthTableCase => ({
      label: `bare alphabetic "${query}" returns solo ABC123 row`,
      query,
      rows: [row('abc', 'ABC123')],
      expectedIds: ['abc'],
    })
  ),
  {
    label: 'bare alphabetic "Ticket ALGA-2026-0002826" preserves literal TICKET-ALGA precedence in dual-row set',
    query: 'Ticket ALGA-2026-0002826',
    rows: DUAL_LITERAL_AND_ALGA,
    expectedIds: ['literal'],
  },
  {
    label: 'punctuated "Ticket #ALGA-2026-0002826" returns only ALGA in dual-row set',
    query: 'Ticket #ALGA-2026-0002826',
    rows: DUAL_LITERAL_AND_ALGA,
    expectedIds: ['alga'],
  },
  {
    label: 'bare alphabetic "Ticket ALGA-2026-0002826" prefers exact ALGA over longer literal TICKET sibling',
    query: 'Ticket ALGA-2026-0002826',
    rows: [row('longer-literal', 'TICKET-ALGA-2026-00028260'), row('alga', 'ALGA-2026-0002826')],
    expectedIds: ['alga'],
  },

  // Negative literal-only forms with only ALGA-2026-0002826 and 2026-0002826 loaded.
  ...(
    [
      'TICKET-ALGA-2026-0002826',
      'TICKET -ALGA-2026-0002826',
      'TICKET- ALGA-2026-0002826',
      'TICKET 2026 0002826',
      'TICKET NO 2026 0002826',
    ] as const
  ).map(
    (query): PortalTruthTableCase => ({
      label: `negative literal-only "${query}" returns zero rows`,
      query,
      rows: ALGA_AND_YEAR_SERIAL,
      expectedIds: [],
    })
  ),

  // Preserved literal TICKET-NO-2826 forms.
  ...(['TICKET-NO-2826', 'Ticket No 2826', 'Ticket #Ticket No 2826'] as const).map(
    (query): PortalTruthTableCase => ({
      label: `preserved literal "${query}" selects only TICKET-NO-2826`,
      query,
      rows: [row('literal', 'TICKET-NO-2826'), row('numeric', '2826')],
      expectedIds: ['literal'],
    })
  ),

  // PRD acceptance forms and punctuated labels.
  ...(
    [
      'ALGA-2026-0002826',
      '#ALGA-2026-0002826',
      ' #ALGA-2026-0002826 ',
      'Ticket #ALGA-2026-0002826',
      'alga 2026 0002826',
      'alga20260002826',
      '2826',
      'Ticket: ALGA-2026-0002826',
      'Ticket No. #ALGA-2026-0002826',
    ] as const
  ).map(
    (query): PortalTruthTableCase => ({
      label: `PRD acceptance / punctuated "${query}" finds ALGA-2026-0002826`,
      query,
      rows: ALGA_ONLY,
      expectedIds: ['alga'],
    })
  ),

  // Trimmed title, status, and priority substring searches + whitespace-only pass-through.
  {
    label: 'trimmed title substring search finds matching row',
    query: '  printer  ',
    rows: [row('unrelated', 'OTHER-999'), row('title', 'NO-MATCH', { title: 'Printer offline' })],
    expectedIds: ['title'],
  },
  {
    label: 'trimmed status substring search finds matching row',
    query: '  waiting  ',
    rows: [row('unrelated', 'OTHER-999'), row('status', 'NO-MATCH', { status_name: 'Waiting for customer' })],
    expectedIds: ['status'],
  },
  {
    label: 'trimmed priority substring search finds matching row',
    query: '  urgent  ',
    rows: [row('unrelated', 'OTHER-999'), row('priority', 'NO-MATCH', { priority_name: 'Urgent' })],
    expectedIds: ['priority'],
  },
  {
    label: 'whitespace-only query returns all rows',
    query: '   ',
    rows: NUMERIC_BOTH,
    expectedIds: ['numeric', 'alga'],
  },
];

describe('buildTicketSearchPredicate', () => {
  it.each(PORTAL_TRUTH_TABLE)('$label', ({ query, rows, expectedIds }) => {
    expect(idsFor(rows, query)).toEqual(expectedIds);
  });
});
