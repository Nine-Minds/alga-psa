// @vitest-environment node

import { describe, expect, it } from 'vitest';
import { compactTicketReference, parseTicketSearchQuery, resolveTicketNumberMatches, ticketNumberMatchesQuery } from '../ticketReferenceSearch';

const NUMBER = 'ALGA-2026-0002826';
const matches = (q: string, n: string = NUMBER) => ticketNumberMatchesQuery(n, parseTicketSearchQuery(q));

describe('ticketReferenceSearch', () => {
  it.each(['NO', 'NUMBER'] as const)('prefers literal TICKET %s across separator variants', (word) => {
    const literal = `TICKET-${word}-ABC123`;
    const rows = [literal, 'ABC123'];
    for (const query of [`TICKET ${word}-ABC123`, `TICKET-${word}-ABC123`, `TICKET${word}ABC123`]) {
      expect([...resolveTicketNumberMatches(rows, parseTicketSearchQuery(query))]).toEqual([compactTicketReference(literal)]);
      expect([...resolveTicketNumberMatches(['ABC123'], parseTicketSearchQuery(query))]).toEqual([]);
    }
    const labeledHash = word === 'NO' ? 'Ticket No. #ABC123' : 'Ticket Number #ABC123';
    expect([...resolveTicketNumberMatches(rows, parseTicketSearchQuery(labeledHash))]).toEqual(['abc123']);
  });

  it('keeps unpunctuated Ticket No literal and strips explicitly marked labels', () => {
    expect([...resolveTicketNumberMatches(['ALGA-2026-0002826'], parseTicketSearchQuery('Ticket No ALGA-2026-0002826'))]).toEqual([]);
    expect([...resolveTicketNumberMatches(['TICKET-NO-ALGA-2026-0002826'], parseTicketSearchQuery('Ticket No-ALGA-2026-0002826'))]).toEqual(['ticketnoalga20260002826']);
    expect([...resolveTicketNumberMatches(['ALGA-2026-0002826', 'TICKET-NO-ALGA-2026-0002826'], parseTicketSearchQuery('Ticket No. #ALGA-2026-0002826'))]).toEqual(['alga20260002826']);
  });

  it('does not infer named labels without punctuation', () => {
    const rows = ['ABC123', 'TICKET-NO-ABC123'];
    expect([...resolveTicketNumberMatches(rows, parseTicketSearchQuery('Ticket No ABC123'))]).toEqual(['ticketnoabc123']);
    expect([...resolveTicketNumberMatches(['ABC123'], parseTicketSearchQuery('Ticket No ABC123'))]).toEqual([]);
    for (const [query, literal, expected] of [
      ['Ticket No. ABC123', 'TICKETNO.ABC123', 'ticketnoabc123'],
      ['Ticket Number. ABC123', 'TICKETNUMBER.ABC123', 'ticketnumberabc123'],
      ['Ticket: ABC123', 'TICKET:ABC123', 'abc123'],
    ]) {
      expect([...resolveTicketNumberMatches(['ABC123', literal], parseTicketSearchQuery(query))]).toEqual([expected]);
    }
  });

  it.each(['TICKET NORTH-2026-0002826', 'TICKET-NORTH-2026-0002826', 'TICKETNORTH20260002826'])(
    'keeps literal TICKET NORTH identity for %j', (queryText) => {
      const query = parseTicketSearchQuery(queryText);
      expect([...resolveTicketNumberMatches(['TICKET-NORTH-2026-0002826', 'RTH-2026-0002826'], query)]).toEqual(['ticketnorth20260002826']);
      expect([...resolveTicketNumberMatches(['RTH-2026-0002826'], query)]).toEqual([]);
    }
  );

  it.each(['Ticket #ABC123', 'Ticket #ABC-123', 'Ticket #ABC 123', '#ABC123', '#ABC-123', '#ABC 123', 'Ticket No. #ABC123'])(
    'treats short hash-marked identifier %j as exact', (queryText) => {
      expect([...resolveTicketNumberMatches(['ABC123', 'ABC1234'], parseTicketSearchQuery(queryText))]).toEqual(['abc123']);
      expect([...resolveTicketNumberMatches(['ABC1234'], parseTicketSearchQuery(queryText))]).toEqual([]);
    }
  );

  it('recognizes a hash after Ticket No. and keeps incomplete ALGA hash references incremental', () => {
    expect([...resolveTicketNumberMatches(['ALGA-2026-0002826'], parseTicketSearchQuery('Ticket No. #ALGA-2026-0002826'))]).toEqual(['alga20260002826']);
    for (const q of ['Ticket #ALGA-2026-000282', 'Ticket #ALGA-2026']) {
      expect([...resolveTicketNumberMatches(['ALGA-2026-0002826'], parseTicketSearchQuery(q))]).toEqual(['alga20260002826']);
    }
  });

  it.each(['Ticket #2826', 'Ticket #28-26', 'Ticket #28 26', '#2826', '#28-26', '#28 26'])('keeps hash-marked numeric query %j exact when ALGA is the only row', (query) => {
    expect([...resolveTicketNumberMatches(['ALGA-2026-0002826'], parseTicketSearchQuery(query))]).toEqual([]);
  });

  it.each(['Ticket #2826', 'Ticket #28-26', 'Ticket #28 26', '#2826', '#28-26', '#28 26'])('selects only exact numeric identity for %j when both rows exist', (query) => {
    expect([...resolveTicketNumberMatches(['2826', 'ALGA-2026-0002826'], parseTicketSearchQuery(query))]).toEqual(['2826']);
  });

  it.each(['Ticket 2826', 'Ticket 28-26', 'Ticket 28 26'])('keeps bare-label numeric query %j as substring matching', (query) => {
    expect([...resolveTicketNumberMatches(['2826', 'ALGA-2026-0002826'], parseTicketSearchQuery(query))]).toEqual(['2826', 'alga20260002826']);
  });

  it('keeps unmarked incomplete 2826 as substring matching with exact row present or absent', () => {
    expect([...resolveTicketNumberMatches(['ALGA-2026-0002826'], parseTicketSearchQuery('2826'))]).toEqual(['alga20260002826']);
    expect([...resolveTicketNumberMatches(['2826', 'ALGA-2026-0002826'], parseTicketSearchQuery('2826'))]).toEqual(['2826', 'alga20260002826']);
  });

  it('keeps all nine numeric overlap queries stable as the whole-number row is removed', () => {
    const rows = [
      { id: 'whole', title: 'Printer details', ticket_number: '2826', status: 'Queued', priority: 'Medium' },
      { id: 'alga', title: 'VPN renewal', ticket_number: 'ALGA-2026-0002826', status: 'Escalated', priority: 'Urgent' },
    ];
    const run = (loaded: typeof rows, query: string) => {
      const matches = resolveTicketNumberMatches(loaded.map(({ ticket_number }) => ticket_number), parseTicketSearchQuery(query));
      return loaded.filter(({ ticket_number }) => matches.has(compactTicketReference(ticket_number))).map(({ id }) => id);
    };
    const cases = ['2826', '28 26', '28-26'];
    for (const fragment of cases) {
      for (const query of [fragment, `Ticket ${fragment}`]) {
        expect(run(rows, query)).toEqual(['whole', 'alga']);
        expect(run(rows.slice(1), query)).toEqual(['alga']);
      }
      const hash = `Ticket #${fragment}`;
      expect(run(rows, hash)).toEqual(['whole']);
      expect(run(rows.slice(1), hash)).toEqual([]);
    }
  });


  it.each([
    'ALGA-2026-0002826',
    ' #ALGA-2026-0002826 ',
    'Ticket #ALGA-2026-0002826',
    'ticket# alga-2026-0002826',
    'alga 2026 0002826',
    'alga20260002826',
    '2826',
  ])('matches %j', (q) => {
    expect(matches(q)).toBe(true);
  });

  it('only trims plain title text', () => {
    const parsed = parseTicketSearchQuery('  Printer broken ');
    expect(parsed.text).toBe('Printer broken');
  });

  it('preserves Ticket when it is part of the identifier', () => {
    expect(matches('#TICKET-2026-0002826', 'TICKET-2026-0002826')).toBe(true);
    expect(matches('TICKET-ALGA-2026-0002826', 'TICKET-ALGA-2026-0002826')).toBe(true);
    expect(matches('TICKETALGA20260002826', 'TICKET-ALGA-2026-0002826')).toBe(true);
    expect(matches('TICKET 2026 0002826', 'TICKET-2026-0002826')).toBe(true);
    expect(matches('TICKET  2026 0002826', 'TICKET-2026-0002826')).toBe(true);
    expect(matches('TICKET - 2026 - 0002826', 'TICKET-2026-0002826')).toBe(true);
    expect(matches('TICKET 2026 0002826', 'ALGA-2026-0002826')).toBe(false);
    expect(matches('TICKET-2026-0002826', 'ALGA-2026-0002826')).toBe(false);
  });

  it.each([
    'TICKET-ALGA-2026-0002826',
    'Ticket ALGA-2026-0002826',
    'TICKET -ALGA-2026-0002826',
    'TICKET- ALGA-2026-0002826',
    'TICKET - ALGA-2026-0002826',
    'TICKETALGA20260002826',
  ])('classifies %j as a complete literal TICKET-prefixed identifier without row context', (queryText) => {
    const query = parseTicketSearchQuery(queryText);
    expect(query.reference).toBe('ticketalga20260002826');
    expect(query.isExplicitLabel).toBe(false);
    expect(query.isCompleteReference).toBe(true);
    expect([...resolveTicketNumberMatches(['ALGA-2026-0002826'], query)]).toEqual([]);
    expect([...resolveTicketNumberMatches(['TICKET-ALGA-2026-0002826'], query)]).toEqual([
      'ticketalga20260002826',
    ]);
  });

  it.each([
    ['Ticket #ALGA-2026-0002826', 'alga20260002826'],
    ['Ticket: ALGA-2026-0002826', 'alga20260002826'],
    ['Ticket number: ALGA-2026-0002826', 'alga20260002826'],
    ['Ticket no.: ALGA-2026-0002826', 'alga20260002826'],
  ])('strips explicit label %j before reference classification', (queryText, reference) => {
    const query = parseTicketSearchQuery(queryText);
    expect(query.reference).toBe(reference);
    expect(query.isExplicitLabel).toBe(true);
  });

  it('keeps the literal TICKET prefix for unmarked alphabetic identifiers', () => {
    const query = parseTicketSearchQuery('TICKET ALGA 2026 0002826');
    expect(query.literalReference).toBe('ticketalga20260002826');
    expect(ticketNumberMatchesQuery('TICKET-ALGA-2026-0002826', query)).toBe(true);
    expect(matches('Ticket ALGA-2026-0002826', 'ALGA-2026-0002826')).toBe(false);
  });

  it('resolves whitespace Ticket ALGA against loaded identities and explicit hash directly to ALGA', () => {
    const numbers = ['ALGA-2026-0002826', 'TICKET-ALGA-2026-0002826'];
    expect([...resolveTicketNumberMatches(numbers, parseTicketSearchQuery('Ticket ALGA-2026-0002826'))]).toEqual(['ticketalga20260002826']);
    expect([...resolveTicketNumberMatches(['ALGA-2026-0002826'], parseTicketSearchQuery('Ticket ALGA-2026-0002826'))]).toEqual([]);
    expect([...resolveTicketNumberMatches(numbers, parseTicketSearchQuery('Ticket #ALGA-2026-0002826'))]).toEqual(['alga20260002826']);
    expect([...resolveTicketNumberMatches(numbers, parseTicketSearchQuery('Ticket No #ALGA-2026-0002826'))]).toEqual(['alga20260002826']);
  });

  it('keeps TICKET NO references literal through whitespace, hyphenated, and compact spellings', () => {
    const rows = [
      { id: 'literal', title: 'Printer outage', ticket_number: 'TICKET-NO-2026-0002826', status: 'Waiting', priority: 'Low' },
      { id: 'numeric', title: 'VPN renewal', ticket_number: '2026-0002826', status: 'Escalated', priority: 'Urgent' },
    ];
    const run = (loaded: typeof rows, query: string) => {
      const matches = resolveTicketNumberMatches(loaded.map(({ ticket_number }) => ticket_number), parseTicketSearchQuery(query));
      return loaded.filter(({ ticket_number }) => matches.has(compactTicketReference(ticket_number))).map(({ id }) => id);
    };
    for (const query of ['TICKET NO 2026 0002826', 'TICKET NO-2026-0002826', 'TICKET-NO-2026-0002826', 'TICKETNO20260002826']) {
      expect(run(rows, query)).toEqual(['literal']);
      expect(run(rows.slice(1), query)).toEqual([]);
    }
    expect(run(rows, 'Ticket No. #2026-0002826')).toEqual(['numeric']);
    expect(run(rows.slice(1), 'Ticket No. #2026-0002826')).toEqual(['numeric']);
  });

  it.each(['ABC123', 'ABC-123', 'ABC 123'])('requires exact identity for short complete reference %j', (query) => {
    expect([...resolveTicketNumberMatches(['ABC123', 'ABC1234'], parseTicketSearchQuery(query))]).toEqual(['abc123']);
    expect([...resolveTicketNumberMatches(['ABC1234'], parseTicketSearchQuery(query))]).toEqual([]);
  });

  it('requires exact identity for alphabetic prefixes beginning with ALGA plus more letters', () => {
    expect([...resolveTicketNumberMatches(['ALGAX1234'], parseTicketSearchQuery('ALGAX123'))]).toEqual([]);
  });

  it('resolves exact labeled references before partial matches across loaded numbers', () => {
    const query = parseTicketSearchQuery('Ticket #ALGA-2026-0002826');
    const numbers = ['ALGA-2026-0002826', 'TICKET-ALGA-2026-0002826'];
    expect([...resolveTicketNumberMatches(numbers, query)]).toEqual(['alga20260002826']);
    expect(parseTicketSearchQuery('#ALGA-2026-0002826').isExplicitLabel).toBe(true);
    expect([...resolveTicketNumberMatches(numbers, parseTicketSearchQuery('#ALGA-2026-0002826'))]).toEqual(['alga20260002826']);
    expect([...resolveTicketNumberMatches(numbers, parseTicketSearchQuery('Ticket #ALGA-2026'))]).toEqual([
      'alga20260002826', 'ticketalga20260002826',
    ]);
    expect([...resolveTicketNumberMatches(numbers, parseTicketSearchQuery('2826'))]).toEqual([
      'alga20260002826',
      'ticketalga20260002826',
    ]);
  });

  it('does not let a complete email reference fall through to a different identifier substring', () => {
    for (const queryText of [
      'Ticket #ALGA-2026-0002826',
      'Ticket #ALGA 2026 0002826',
      'Ticket #ALGA20260002826',
    ]) {
      const query = parseTicketSearchQuery(queryText);
      expect([...resolveTicketNumberMatches(['TICKET-ALGA-2026-0002826'], query)]).toEqual([]);
      expect(ticketNumberMatchesQuery('TICKET-ALGA-2026-0002826', query)).toBe(false);
    }
  });

  it('resolves explicit references against loaded numbers across labels and separators', () => {
    for (const queryText of ['#ALGA-2026-0002826', 'Ticket #ALGA-2026-0002826']) {
      expect([...resolveTicketNumberMatches(['TICKET-ALGA-2026-0002826'], parseTicketSearchQuery(queryText))]).toEqual([]);
    }
    for (const queryText of ['Ticket #TICKET-ALGA-2026-0002826', 'Ticket #TICKETALGA20260002826']) {
      expect([...resolveTicketNumberMatches(['OLD-TICKET-ALGA-2026-0002826'], parseTicketSearchQuery(queryText))]).toEqual([]);
    }
    for (const queryText of ['Ticket #ALGA-2026-0', 'Ticket #ALGA20260']) {
      expect([...resolveTicketNumberMatches(['ALGA-2026-0002826'], parseTicketSearchQuery(queryText))]).toEqual(['alga20260002826']);
    }
  });

  it('treats a leading hash as introducing an identifier that can begin with TICKET', () => {
    const query = parseTicketSearchQuery('#TICKET ALGA 2026 0002826');
    expect([...resolveTicketNumberMatches(['ALGA-2026-0002826'], query)]).toEqual([]);
    expect([...resolveTicketNumberMatches(['ALGA-2026-0002826', 'TICKET-ALGA-2026-0002826'], query)]).toEqual([
      'ticketalga20260002826',
    ]);
    expect(ticketNumberMatchesQuery('ALGA-2026-0002826', query)).toBe(false);
    expect(ticketNumberMatchesQuery('TICKET-ALGA-2026-0002826', query)).toBe(true);
  });

  it('strips a Ticket label before a short numeric reference', () => {
    expect(matches('Ticket 2826')).toBe(true);
    expect(matches('Ticket #2826')).toBe(false);
  });

  it.each(['Ticket 28A', 'Ticket ABC123'])('does not strip arbitrary bare Ticket prefixes from %j', (queryText) => {
    const query = parseTicketSearchQuery(queryText);
    expect(query.isExplicitLabel).toBe(false);
    expect([...resolveTicketNumberMatches([queryText.replace(/^Ticket\s+/i, '')], query)]).toEqual([]);
  });

  it('recognizes the named Ticket Number hash label without consuming payload labels twice', () => {
    const query = parseTicketSearchQuery('Ticket Number #ALGA-2026-0002826');
    expect(query.reference).toBe('alga20260002826');
    expect(query.isExplicitLabel).toBe(true);
    expect([...resolveTicketNumberMatches(['ALGA-2026-0002826', 'ALGA-2026-00028260'], query)]).toEqual(['alga20260002826']);
  });

  it('requires equality for mixed letter and digit payloads that end in a letter', () => {
    const rows = ['TIC0002826-A', 'TIC0002826-AB'];
    for (const queryText of ['TIC0002826-A', 'TIC0002826 A', 'TIC0002826A']) {
      expect([...resolveTicketNumberMatches(rows, parseTicketSearchQuery(queryText))]).toEqual(['tic0002826a']);
      expect([...resolveTicketNumberMatches([rows[1]], parseTicketSearchQuery(queryText))]).toEqual([]);
    }
    expect([...resolveTicketNumberMatches(rows, parseTicketSearchQuery('2826'))]).toEqual(['tic0002826a', 'tic0002826ab']);
  });

  it('supports whitespace, case, and separator-insensitive forms with identical helper matching', () => {
    for (const queryText of ['  ticket #alga-2026-0002826  ', 'alga 2026 0002826', 'ALGA20260002826']) {
      const query = parseTicketSearchQuery(queryText);
      expect(ticketNumberMatchesQuery(NUMBER, query)).toBe(true);
      expect([...resolveTicketNumberMatches([NUMBER], query)]).toEqual(['alga20260002826']);
    }
  });

  it('prefers an exact literal TICKET identifier before the email-label interpretation', () => {
    const numbers = ['ALGA-2026-0002826', 'TICKET-ALGA-2026-0002826'];
    const query = parseTicketSearchQuery('TICKET ALGA 2026 0002826');
    expect([...resolveTicketNumberMatches(numbers, query)]).toEqual(['ticketalga20260002826']);
  });

  it('does not match a different number or an empty reference', () => {
    expect(matches('ALGA-2026-0009999')).toBe(false);
    expect(matches('Ticket #')).toBe(false);
    expect(matches('   ')).toBe(false);
    expect(ticketNumberMatchesQuery(null, parseTicketSearchQuery('2826'))).toBe(false);
  });

  it.each([
    ['Ticket #TIC0002826', ['TIC00028260'], []],
    ['Ticket #TIC-0002826', ['TIC00028260'], []],
    ['Ticket #TIC 0002826', ['TIC00028260'], []],
    ['Ticket #TIC0002826', ['TIC0002826', 'TIC00028260'], ['tic0002826']],
    ['Ticket #TIC-0002826', ['TIC0002826', 'TIC00028260'], ['tic0002826']],
    ['Ticket #TIC 0002826', ['TIC0002826', 'TIC00028260'], ['tic0002826']],
    ['Ticket #ALGA-2026-0002826', ['ALGA-2026-00028260'], []],
    ['Ticket #ALGA20260002826', ['ALGA-2026-00028260'], []],
    ['Ticket #ALGA 2026 0002826', ['ALGA-2026-00028260'], []],
    ['Ticket #ALGA-2026-0002826', ['ALGA-2026-0002826', 'ALGA-2026-00028260'], ['alga20260002826']],
    ['Ticket #ALGA20260002826', ['ALGA-2026-0002826', 'ALGA-2026-00028260'], ['alga20260002826']],
    ['Ticket #ALGA 2026 0002826', ['ALGA-2026-0002826', 'ALGA-2026-00028260'], ['alga20260002826']],
  ])('applies explicit digit boundaries for %j', (queryText, numbers, expected) => {
    expect([...resolveTicketNumberMatches(numbers, parseTicketSearchQuery(queryText))]).toEqual(expected);
  });

  it('does not let an exact digits-only number suppress containing numbers', () => {
    expect([...resolveTicketNumberMatches(['2826', 'ALGA-2026-0002826'], parseTicketSearchQuery('2826'))]).toEqual([
      '2826',
      'alga20260002826',
    ]);
  });

  it('rejects a year-shaped complete reference continued by another digit', () => {
    expect([...resolveTicketNumberMatches(['TIC00020260'], parseTicketSearchQuery('Ticket #TIC0002026'))]).toEqual([]);
    expect([...resolveTicketNumberMatches(['TIC20260010'], parseTicketSearchQuery('Ticket #TIC2026001'))]).toEqual([]);
    expect([...resolveTicketNumberMatches(['ALGA-2026-0002826'], parseTicketSearchQuery('Ticket #ALGA-2026'))]).toEqual(['alga20260002826']);
  });

  it('uses exact matching for explicitly labeled numeric references, but substring matching when unmarked', () => {
    const numbers = ['2826', '28260'];
    expect([...resolveTicketNumberMatches(numbers, parseTicketSearchQuery('Ticket #2826'))]).toEqual(['2826']);
    expect([...resolveTicketNumberMatches(numbers, parseTicketSearchQuery('2826'))]).toEqual(['2826', '28260']);
  });

  it('rejects a complete TIC identity when only a longer identifier is loaded', () => {
    expect([...resolveTicketNumberMatches(['TIC00028260'], parseTicketSearchQuery('TIC0002826'))]).toEqual([]);
  });

  it.each([
    ['TIC0002826', [], ['tic0002826']],
    ['TIC 0002 826', [], ['tic0002826']],
    ['TIC-0002-826', [], ['tic0002826']],
    ['TIC - 0002 -- 826', [], ['tic0002826']],
  ])('classifies compact complete reference %j consistently', (queryText, longerOnlyExpected, bothExpected) => {
    expect([...resolveTicketNumberMatches(['TIC00028260'], parseTicketSearchQuery(queryText))]).toEqual(longerOnlyExpected);
    expect([...resolveTicketNumberMatches(['TIC0002826', 'TIC00028260'], parseTicketSearchQuery(queryText))]).toEqual(bothExpected);
  });

  it('keeps unmarked numeric substring search and partial explicit ALGA references', () => {
    expect([...resolveTicketNumberMatches(['TIC00028260'], parseTicketSearchQuery('2826'))]).toEqual(['tic00028260']);
    expect([...resolveTicketNumberMatches(['TIC0002826', 'TIC00028260'], parseTicketSearchQuery('2826'))]).toEqual([
      'tic0002826',
      'tic00028260',
    ]);
    expect([...resolveTicketNumberMatches(['ALGA-2026-0002826'], parseTicketSearchQuery('Ticket #ALGA-2026-000282'))]).toEqual(['alga20260002826']);
  });

  it.each([
    ['TIC0002826', ['TIC00028260'], []],
    ['TIC-0002826', ['TIC00028260'], []],
    ['TIC 0002826', ['TIC00028260'], []],
    ['TIC0002826', ['TIC0002826', 'TIC00028260'], ['tic0002826']],
    ['TIC-0002826', ['TIC0002826', 'TIC00028260'], ['tic0002826']],
    ['TIC 0002826', ['TIC0002826', 'TIC00028260'], ['tic0002826']],
    ['CVB2026-0002826', ['CVB2026-00028260'], []],
    ['CVB-2026-0002826', ['CVB2026-00028260'], []],
    ['CVB 2026 0002826', ['CVB2026-00028260'], []],
    ['CVB2026-0002826', ['CVB2026-0002826', 'CVB2026-00028260'], ['cvb20260002826']],
    ['CVB-2026-0002826', ['CVB2026-0002826', 'CVB2026-00028260'], ['cvb20260002826']],
    ['CVB 2026 0002826', ['CVB2026-0002826', 'CVB2026-00028260'], ['cvb20260002826']],
    ['ABC00028260', ['ABC000282600'], []],
    ['ABC-00028260', ['ABC00028260', 'ABC000282600'], ['abc00028260']],
    ['ABC 00028260', ['ABC00028260', 'ABC000282600'], ['abc00028260']],
    ['ABC000282600', ['ABC0002826000'], []],
    ['ABC000282600', ['ABC000282600', 'ABC0002826000'], ['abc000282600']],
    ['INV-2026-11-000005', ['INV-2026-11-0000050'], []],
    ['INV-2026-11-000005', ['INV-2026-11-000005', 'INV-2026-11-0000050'], ['inv202611000005']],
    ['TIC2026/000123', ['TIC2026/0001230'], []],
    ['TIC2026/000123', ['TIC2026/000123', 'TIC2026/0001230'], ['tic2026000123']],
  ])('uses complete-reference equality for %j against %j', (query, numbers, expected) => {
    expect([...resolveTicketNumberMatches(numbers, parseTicketSearchQuery(query))]).toEqual(expected);
  });

  it.each(['TIC2026.000123', 'TIC2026_000123', 'TIC2026/000123'])('matches only the canonical exact row for %j', (query) => {
    const exact = query.replace(/[./_]/g, '-');
    const longer = `${exact}0`;
    expect([...resolveTicketNumberMatches([longer], parseTicketSearchQuery(query))]).toEqual([]);
    expect([...resolveTicketNumberMatches([longer, exact], parseTicketSearchQuery(query))]).toEqual([
      'tic2026000123',
    ]);
  });

  it.each([
    ['TIC0002826', 'TIC0002826-A'],
    ['TIC-0002826', 'TIC0002826-A'],
    ['CVB-2026-0002826', 'CVB2026-0002826-A'],
    ['ABC-00028260', 'ABC00028260-A'],
  ])('rejects a complete query %j when the stored number ends in a suffix %j', (query, stored) => {
    expect([...resolveTicketNumberMatches([stored], parseTicketSearchQuery(query))]).toEqual([]);
  });

  it.each(['2826', '28-26', '28 26'])('keeps unmarked numeric query %j as a substring search', (query) => {
    expect([...resolveTicketNumberMatches(['TIC000282600', 'TIC00028260'], parseTicketSearchQuery(query))]).toEqual([
      'tic000282600',
      'tic00028260',
    ]);
  });

  it.each([
    ['TIC - 00028260', ['TIC000282600'], []],
    ['TIC - 00028260', ['TIC00028260', 'TIC000282600'], ['tic00028260']],
    ['TICKET-ALGA-2026-0002826', ['TICKETALGA202600028260'], []],
    ['TICKET-ALGA-2026-0002826', ['TICKETALGA20260002826', 'TICKETALGA202600028260'], ['ticketalga20260002826']],
  ])('requires exact identity for %j with loaded numbers %j', (query, numbers, expected) => {
    expect([...resolveTicketNumberMatches(numbers, parseTicketSearchQuery(query))]).toEqual(expected);
  });
  it('keeps unmarked partial ALGA serials incremental while labels and complete references stay exact', () => {
    expect([...resolveTicketNumberMatches(['ALGA-2026-0002826'], parseTicketSearchQuery('ALGA-2026-000282'))]).toEqual(['alga20260002826']);
    expect([...resolveTicketNumberMatches(['ALGA-2026-0002826'], parseTicketSearchQuery('Ticket #ALGA-2026-000282'))]).toEqual(['alga20260002826']);
    expect([...resolveTicketNumberMatches(['ALGA-2026-00028260'], parseTicketSearchQuery('ALGA-2026-0002826'))]).toEqual([]);
  });

});
