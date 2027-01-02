// @vitest-environment node

import { describe, expect, it } from 'vitest';
import {
  compactTicketReference,
  parseTicketSearchQuery,
  resolveTicketNumberMatches,
  ticketNumberMatchesQuery,
} from '../ticketReferenceSearch';

interface TruthTableCase {
  label: string;
  query: string;
  loaded: readonly string[];
  expected: readonly string[];
}

const TRUTH_TABLE: readonly TruthTableCase[] = [
  // Numeric overlap: unmarked digits and bare numeric `Ticket <digits>` always use substring matching.
  ...(['2826', 'Ticket 2826', 'Ticket 28-26', 'Ticket 28 26'] as const).flatMap((query): TruthTableCase[] => [
    {
      label: `numeric overlap (unmarked/bare) "${query}" with both 2826 and ALGA loaded`,
      query,
      loaded: ['2826', 'ALGA-2026-0002826'],
      expected: ['2826', 'ALGA-2026-0002826'],
    },
    {
      label: `numeric overlap (unmarked/bare) "${query}" with only ALGA loaded`,
      query,
      loaded: ['ALGA-2026-0002826'],
      expected: ['ALGA-2026-0002826'],
    },
  ]),

  // Numeric overlap: hash-marked forms prefer exact 2826 when loaded, falling back to ALGA when absent.
  ...(['#2826', 'Ticket #2826', 'Ticket #28-26', 'Ticket #28 26', 'Ticket No. #2826'] as const).flatMap(
    (query): TruthTableCase[] => [
      {
        label: `numeric overlap (hash-marked) "${query}" selects exact 2826 when loaded`,
        query,
        loaded: ['2826', 'ALGA-2026-0002826'],
        expected: ['2826'],
      },
      {
        label: `numeric overlap (hash-marked) "${query}" falls back to ALGA when 2826 is absent`,
        query,
        loaded: ['ALGA-2026-0002826'],
        expected: ['ALGA-2026-0002826'],
      },
    ]
  ),

  // Exact ALGA with longer sibling and literal TICKET-ALGA sibling loaded.
  {
    label: 'Ticket #ALGA-2026-0002826 selects only exact ALGA among longer and literal TICKET siblings',
    query: 'Ticket #ALGA-2026-0002826',
    loaded: ['ALGA-2026-0002826', 'ALGA-2026-00028260', 'TICKET-ALGA-2026-0002826'],
    expected: ['ALGA-2026-0002826'],
  },

  // Partial & complete non-ALGA prefixes across unmarked, `#`, and `Ticket #`.
  ...(
    [
      ['CVB2026-00028', 'CVB2026-00028971'],
      ['CVB2026', 'CVB2026-0002826'],
      ['TIC0002', 'TIC0002826'],
    ] as const
  ).flatMap(([exact, longer]) =>
    ([exact, `#${exact}`, `Ticket #${exact}`] as const).flatMap((query): TruthTableCase[] => [
      {
        label: `non-ALGA "${query}" prefers exact ${exact} over ${longer}`,
        query,
        loaded: [longer, exact],
        expected: [exact],
      },
      {
        label: `non-ALGA "${query}" falls back to containing ${longer} when exact is absent`,
        query,
        loaded: [longer],
        expected: [longer],
      },
    ])
  ),

  // Unpunctuated alphabetic `Ticket <ref>` (solo ALGA, solo ABC123, dual literal+ALGA, exact-vs-longer-literal).
  ...(['Ticket ALGA-2026-0002826', 'ticket alga 2026 0002826', 'Ticket ALGA20260002826'] as const).map(
    (query): TruthTableCase => ({
      label: `bare alphabetic "${query}" resolves solo ALGA row`,
      query,
      loaded: ['ALGA-2026-0002826'],
      expected: ['ALGA-2026-0002826'],
    })
  ),
  ...(['Ticket ABC123', 'Ticket ABC-123', 'Ticket ABC 123'] as const).map(
    (query): TruthTableCase => ({
      label: `bare alphabetic "${query}" resolves solo ABC123 row`,
      query,
      loaded: ['ABC123'],
      expected: ['ABC123'],
    })
  ),
  {
    label: 'bare alphabetic "Ticket ALGA-2026-0002826" preserves literal TICKET-ALGA precedence in dual-row set',
    query: 'Ticket ALGA-2026-0002826',
    loaded: ['TICKET-ALGA-2026-0002826', 'ALGA-2026-0002826'],
    expected: ['TICKET-ALGA-2026-0002826'],
  },
  {
    label: 'punctuated "Ticket #ALGA-2026-0002826" selects ALGA in dual-row set',
    query: 'Ticket #ALGA-2026-0002826',
    loaded: ['TICKET-ALGA-2026-0002826', 'ALGA-2026-0002826'],
    expected: ['ALGA-2026-0002826'],
  },
  {
    label: 'bare alphabetic "Ticket ALGA-2026-0002826" prefers exact fallback ALGA over longer literal TICKET-ALGA sibling',
    query: 'Ticket ALGA-2026-0002826',
    loaded: ['TICKET-ALGA-2026-00028260', 'ALGA-2026-0002826'],
    expected: ['ALGA-2026-0002826'],
  },

  // Negative literal-only forms: never strip into ALGA-2026-0002826 or 2026-0002826.
  ...(
    [
      'TICKET-ALGA-2026-0002826',
      'TICKET -ALGA-2026-0002826',
      'TICKET- ALGA-2026-0002826',
      'TICKET 2026 0002826',
      'TICKET NO 2026 0002826',
    ] as const
  ).map(
    (query): TruthTableCase => ({
      label: `negative literal-only "${query}" returns zero rows without matching TICKET row`,
      query,
      loaded: ['ALGA-2026-0002826', '2026-0002826'],
      expected: [],
    })
  ),

  // Preserved literal TICKET-NO-2826 forms.
  ...(['TICKET-NO-2826', 'Ticket No 2826', 'Ticket #Ticket No 2826'] as const).map(
    (query): TruthTableCase => ({
      label: `preserved literal "${query}" matches only TICKET-NO-2826`,
      query,
      loaded: ['TICKET-NO-2826', '2826'],
      expected: ['TICKET-NO-2826'],
    })
  ),

  // PRD acceptance forms and punctuated email labels.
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
    (query): TruthTableCase => ({
      label: `PRD acceptance / punctuated "${query}" matches ALGA-2026-0002826`,
      query,
      loaded: ['ALGA-2026-0002826'],
      expected: ['ALGA-2026-0002826'],
    })
  ),
];

describe('ticketReferenceSearch', () => {
  it.each(TRUTH_TABLE)('$label', ({ query, loaded, expected }) => {
    const parsed = parseTicketSearchQuery(query);
    const resolved = resolveTicketNumberMatches(loaded, parsed);
    expect([...resolved]).toEqual(expected.map(compactTicketReference));
  });

  it('classifies query flags and preserves literal/fallback metadata accurately', () => {
    expect(parseTicketSearchQuery('  Printer broken ')).toEqual({
      text: 'Printer broken',
      reference: 'printerbroken',
      fallbackReference: null,
      isHashMarked: false,
      isCompleteReference: false,
    });
    expect(parseTicketSearchQuery('Ticket printer broken')).toEqual({
      text: 'Ticket printer broken',
      reference: 'ticketprinterbroken',
      fallbackReference: null,
      isHashMarked: false,
      isCompleteReference: false,
    });
    expect(parseTicketSearchQuery('Ticket ALGA-2026-0002826')).toEqual({
      text: 'Ticket ALGA-2026-0002826',
      reference: 'ticketalga20260002826',
      fallbackReference: 'alga20260002826',
      isHashMarked: false,
      isCompleteReference: true,
    });
    expect(parseTicketSearchQuery('Ticket: CVB2026-0002826')).toEqual({
      text: 'Ticket: CVB2026-0002826',
      reference: 'cvb20260002826',
      fallbackReference: null,
      isHashMarked: false,
      isCompleteReference: true,
    });
    expect(parseTicketSearchQuery('Ticket No. #CVB2026-0002826')).toEqual({
      text: 'Ticket No. #CVB2026-0002826',
      reference: 'cvb20260002826',
      fallbackReference: null,
      isHashMarked: true,
      isCompleteReference: true,
    });
    expect(parseTicketSearchQuery('Ticket 28-26')).toEqual({
      text: 'Ticket 28-26',
      reference: '2826',
      fallbackReference: null,
      isHashMarked: false,
      isCompleteReference: false,
    });
    expect(parseTicketSearchQuery('Ticket #28-26')).toEqual({
      text: 'Ticket #28-26',
      reference: '2826',
      fallbackReference: null,
      isHashMarked: true,
      isCompleteReference: false,
    });
    expect(parseTicketSearchQuery('TICKET -ALGA-2026-0002826').fallbackReference).toBeNull();
    expect(parseTicketSearchQuery('Ticket Number 2826')).toEqual({
      text: 'Ticket Number 2826',
      reference: 'ticketnumber2826',
      fallbackReference: null,
      isHashMarked: false,
      isCompleteReference: true,
    });
    expect(parseTicketSearchQuery('Ticket No 2826').reference).toBe('ticketno2826');
    expect(parseTicketSearchQuery('TICKET-NO-2826').reference).toBe('ticketno2826');
    expect(parseTicketSearchQuery('Ticket #Ticket No 2826').reference).toBe('ticketno2826');
  });

  it('ignores empty/null ticket numbers and empty references', () => {
    expect([...resolveTicketNumberMatches([null, undefined, ''], parseTicketSearchQuery('2826'))]).toEqual([]);
    expect([...resolveTicketNumberMatches(['ALGA-2026-0002826'], parseTicketSearchQuery('Ticket #'))]).toEqual([]);
    expect(ticketNumberMatchesQuery(null, parseTicketSearchQuery('2826'))).toBe(false);
    expect(ticketNumberMatchesQuery('ALGA-2026-0002826', parseTicketSearchQuery('Ticket ALGA-2026-0002826'))).toBe(true);
  });
});
