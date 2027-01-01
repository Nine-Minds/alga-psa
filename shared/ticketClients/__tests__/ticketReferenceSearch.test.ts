// @vitest-environment node

import { describe, expect, it } from 'vitest';
import { compactTicketReference, parseTicketSearchQuery, resolveTicketNumberMatches, ticketNumberMatchesQuery } from '../ticketReferenceSearch';

describe('ticketReferenceSearch', () => {
  it.each(['CVB2026-00028', 'CVB2026', 'TIC0002'])('uses exact precedence then normalized containment for %s', (reference) => {
    const longer = `${reference}6`;
    const longerOnly = resolveTicketNumberMatches([longer], parseTicketSearchQuery(reference));
    expect([...longerOnly]).toEqual([compactTicketReference(longer)]);

    const exactAndLonger = resolveTicketNumberMatches([longer, reference], parseTicketSearchQuery(reference));
    expect([...exactAndLonger]).toEqual([compactTicketReference(reference)]);
  });

  it('uses the same exact-then-containing rule for marked and unmarked forms', () => {
    for (const [number, reference] of [['CVB2026-0002826', 'CVB2026-00028'], ['CVB2026-0002826', 'CVB2026'], ['TIC0002826', 'TIC0002']]) {
      for (const query of [reference, `#${reference}`, `Ticket #${reference}`]) {
        const longer = resolveTicketNumberMatches([number], parseTicketSearchQuery(query));
        expect([...longer]).toEqual([compactTicketReference(number)]);
        const exact = resolveTicketNumberMatches([`${reference}0`, reference], parseTicketSearchQuery(query));
        expect([...exact]).toEqual([compactTicketReference(reference)]);
      }
    }
  });

  it('matches the ALGA email forms and numeric suffix with no exact 2826 row loaded', () => {
    const number = 'ALGA-2026-0002826';
    for (const query of [number, `#${number}`, ` #${number} `, `Ticket #${number}`, 'alga 2026 0002826', 'alga20260002826']) {
      expect(ticketNumberMatchesQuery(number, parseTicketSearchQuery(query))).toBe(true);
    }
    expect(ticketNumberMatchesQuery(number, parseTicketSearchQuery('2826'))).toBe(true);
  });

  it('trims plain search text and keeps unpunctuated Ticket as part of the reference', () => {
    expect(parseTicketSearchQuery('  Printer broken ').text).toBe('Printer broken');
    const query = parseTicketSearchQuery('Ticket ALGA-2026-0002826');
    expect(query.reference).toBe('ticketalga20260002826');
    expect(ticketNumberMatchesQuery('TICKET-ALGA-2026-0002826', query)).toBe(true);
    expect(ticketNumberMatchesQuery('ALGA-2026-0002826', query)).toBe(false);
  });

  it('strips punctuated email labels without changing separator normalization', () => {
    expect(parseTicketSearchQuery('Ticket: CVB2026-0002826').reference).toBe('cvb20260002826');
    expect(parseTicketSearchQuery('Ticket No. #CVB2026-0002826').reference).toBe('cvb20260002826');
    expect(compactTicketReference('ALGA 2026 0002826')).toBe('alga20260002826');
  });

  it('prefers exact numeric identity when loaded and otherwise finds containing ticket numbers', () => {
    const query = parseTicketSearchQuery('2826');
    expect([...resolveTicketNumberMatches(['ALGA-2026-0002826'], query)]).toEqual(['alga20260002826']);
    expect([...resolveTicketNumberMatches(['2826', 'ALGA-2026-0002826'], query)]).toEqual(['2826']);
  });

  it.each(['Ticket 2826', 'Ticket 28-26', 'Ticket 28 26'])('resolves bare numeric %s against loaded numbers', (query) => {
    const parsed = parseTicketSearchQuery(query);
    expect([...resolveTicketNumberMatches(['ALGA-2826'], parsed)]).toEqual(['alga2826']);
    expect([...resolveTicketNumberMatches(['ALGA-2826', '2826'], parsed)]).toEqual(['2826']);
  });

  it.each(['TICKET-NO-2826', 'Ticket No 2826', 'Ticket #Ticket No 2826'])('preserves the literal identifier in %s', (query) => {
    expect(parseTicketSearchQuery(query).reference).toBe('ticketno2826');
  });
});
