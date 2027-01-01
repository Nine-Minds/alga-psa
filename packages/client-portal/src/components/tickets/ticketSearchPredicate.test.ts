// @vitest-environment node

import { describe, expect, it } from 'vitest';
import { buildTicketSearchPredicate } from './ticketSearchPredicate';

type Row = { id: string; title: string; ticket_number: string; source_ticket_number?: string; status_name: string; priority_name: string };
const row = (id: string, ticket_number: string, extra: Partial<Row> = {}): Row => ({
  id, title: `Unrelated title ${id}`, ticket_number, status_name: `Unrelated status ${id}`, priority_name: `Unrelated priority ${id}`, ...extra,
});
const idsFor = (rows: Row[], query: string) => rows.filter(buildTicketSearchPredicate(query, rows)).map(({ id }) => id);

describe('buildTicketSearchPredicate', () => {
  it.each(['CVB2026-00028', 'CVB2026', 'TIC0002'])('returns loaded row identities for partial reference %s with exact precedence', (reference) => {
    const longer = row('longer', `${reference}6`);
    const exact = row('exact', reference);
    expect(idsFor([longer], reference)).toEqual(['longer']);
    expect(idsFor([longer], `#${reference}`)).toEqual(['longer']);
    expect(idsFor([exact, longer], reference)).toEqual(['exact']);
    expect(idsFor([exact, longer], `Ticket #${reference}`)).toEqual(['exact']);
  });

  it('finds ALGA pasted references and 2826 against loaded numbers', () => {
    const alga = row('alga', 'ALGA-2026-0002826');
    for (const query of ['ALGA-2026-0002826', '#ALGA-2026-0002826', ' #ALGA-2026-0002826 ', 'Ticket #ALGA-2026-0002826', 'alga20260002826', '2826']) {
      expect(idsFor([alga], query)).toEqual(['alga']);
    }
  });

  it('matches primary or source number even when the other fields cannot explain a hit', () => {
    const source = row('source-only', 'UNRELATED-PRIMARY', { source_ticket_number: 'CVB2026-0002826' });
    expect(idsFor([source], 'CVB2026-00028')).toEqual(['source-only']);
    expect(idsFor([source], 'CVB2026')).toEqual(['source-only']);
  });

  it.each([
    ['printer', row('title', 'NO-MATCH', { title: 'Printer offline' })],
    ['waiting', row('status', 'NO-MATCH', { status_name: 'Waiting for customer' })],
    ['urgent', row('priority', 'NO-MATCH', { priority_name: 'Urgent' })],
  ])('trims plain search before matching %s in controller predicate', (query, matching) => {
    const unrelated = row('unrelated', 'OTHER-999');
    expect(idsFor([unrelated, matching], `  ${query}  `)).toEqual([matching.id]);
  });

  it('keeps unpunctuated Ticket as part of the reference', () => {
    const literal = row('literal', 'TICKET-ALGA-2026-0002826');
    const alga = row('alga', 'ALGA-2026-0002826');
    expect(idsFor([literal, alga], 'Ticket ALGA-2026-0002826')).toEqual(['literal']);
    expect(idsFor([literal, alga], 'Ticket #ALGA-2026-0002826')).toEqual(['alga']);
  });

  it.each(['Ticket 2826', 'Ticket 28-26', 'Ticket 28 26'])('resolves bare numeric %s against loaded numbers', (query) => {
    const longer = row('longer', 'ALGA-2826');
    expect(idsFor([longer], query)).toEqual(['longer']);
    expect(idsFor([longer, row('exact', '2826')], query)).toEqual(['exact']);
  });

  it.each(['TICKET-NO-2826', 'Ticket No 2826', 'Ticket #Ticket No 2826'])('preserves the literal identifier in %s', (query) => {
    expect(idsFor([row('literal', 'TICKET-NO-2826'), row('numeric', '2826')], query)).toEqual(['literal']);
  });
});
