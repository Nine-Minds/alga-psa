// @vitest-environment node

import { describe, expect, it } from 'vitest';
import { buildTicketSearchPredicate } from './ticketSearchPredicate';

const ticket = {
  title: 'Printer offline on floor 2',
  ticket_number: 'ALGA-2026-0002826',
  status_name: 'Open',
  priority_name: 'High',
};
const other = { ...ticket, title: 'VPN', ticket_number: 'ALGA-2026-0000001', status_name: 'Closed', priority_name: 'Low' };
const ticketPrefixNumber = {
  title: 'No matching title',
  ticket_number: 'TICKET-2026-0002826',
  status_name: 'No matching status',
  priority_name: 'No matching priority',
};
const algaNumber = {
  ...ticketPrefixNumber,
  ticket_number: 'ALGA-2026-0002826',
};
const ticketAlgaNumber = {
  ...ticketPrefixNumber,
  ticket_number: 'TICKET-ALGA-2026-0002826',
};

describe('buildTicketSearchPredicate', () => {
  it.each(['NO', 'NUMBER'] as const)('selects literal TICKET %s by row identity across separator variants', (word) => {
    const rows = [
      { id: 'literal', title: 'Printer queue', ticket_number: `TICKET-${word}-ABC123`, status_name: 'Waiting', priority_name: 'Low' },
      { id: 'short', title: 'VPN account', ticket_number: 'ABC123', status_name: 'Open', priority_name: 'Urgent' },
    ];
    const run = (loaded: typeof rows, query: string) => loaded.filter(buildTicketSearchPredicate(query, loaded)).map(({ id }) => id);
    for (const query of [`TICKET ${word}-ABC123`, `TICKET-${word}-ABC123`, `TICKET${word}ABC123`]) {
      expect(run(rows, query)).toEqual(['literal']);
      expect(run([rows[1]], query)).toEqual([]);
    }
    const hashQuery = word === 'NO' ? 'Ticket No. #ABC123' : 'Ticket Number #ABC123';
    expect(run(rows, hashQuery)).toEqual(['short']);
  });

  it('keeps unpunctuated Ticket No literal and explicit hashes on the payload ticket', () => {
    const standalone = { id: 'alga', title: 'Printer issue', ticket_number: 'ALGA-2026-0002826', status_name: 'Waiting', priority_name: 'Low' };
    const literal = { id: 'literal', title: 'VPN issue', ticket_number: 'TICKET-NO-ALGA-2026-0002826', status_name: 'Open', priority_name: 'Urgent' };
    const run = (rows: typeof standalone[], query: string) => rows.filter(buildTicketSearchPredicate(query, rows)).map(({ id }) => id);
    expect(run([standalone], 'Ticket No ALGA-2026-0002826')).toEqual([]);
    expect(run([standalone, literal], 'Ticket No. #ALGA-2026-0002826')).toEqual(['alga']);
  });

  it('keeps unpunctuated Ticket No and Number as literal identifiers', () => {
    const rows = [
      { id: 'payload', title: 'Printer', ticket_number: 'ABC123', status_name: 'Waiting', priority_name: 'Low' },
      { id: 'literal', title: 'VPN', ticket_number: 'TICKET-NO-ABC123', status_name: 'Open', priority_name: 'Urgent' },
    ];
    const run = (loaded: typeof rows, query: string) => loaded.filter(buildTicketSearchPredicate(query, loaded)).map(({ id }) => id);
    expect(run(rows, 'Ticket No ABC123')).toEqual(['literal']);
    expect(run([rows[0]], 'Ticket No ABC123')).toEqual([]);
    for (const [query, number, expectedId] of [
      ['Ticket No. ABC123', 'TICKETNO.ABC123', 'literal'],
      ['Ticket Number. ABC123', 'TICKETNUMBER.ABC123', 'literal'],
      ['Ticket: ABC123', 'TICKET:ABC123', 'payload'],
    ]) {
      expect(run([rows[0], { ...rows[1], ticket_number: number }], query)).toEqual([expectedId]);
    }
  });

  it.each(['TICKET NORTH-2026-0002826', 'TICKET-NORTH-2026-0002826', 'TICKETNORTH20260002826'])(
    'selects literal TICKET NORTH row identity for %j', (query) => {
      const rows = [
        { id: 'ticket-north', title: 'Printer queue', ticket_number: 'TICKET-NORTH-2026-0002826', status_name: 'Waiting', priority_name: 'Low' },
        { id: 'rth', title: 'VPN account', ticket_number: 'RTH-2026-0002826', status_name: 'Open', priority_name: 'Urgent' },
      ];
      expect(rows.filter(buildTicketSearchPredicate(query, rows)).map(({ id }) => id)).toEqual(['ticket-north']);
      expect(rows.slice(1).filter(buildTicketSearchPredicate(query, rows.slice(1))).map(({ id }) => id)).toEqual([]);
    }
  );

  it.each(['Ticket #ABC123', 'Ticket #ABC-123', 'Ticket #ABC 123', '#ABC123', '#ABC-123', '#ABC 123', 'Ticket No. #ABC123'])(
    'selects only short exact ticket identity for %j', (query) => {
      const rows = [
        { id: 'short', title: 'Printer queue', ticket_number: 'ABC123', status_name: 'Waiting', priority_name: 'Low' },
        { id: 'long', title: 'VPN account', ticket_number: 'ABC1234', status_name: 'Open', priority_name: 'Urgent' },
      ];
      expect(rows.filter(buildTicketSearchPredicate(query, rows)).map(({ id }) => id)).toEqual(['short']);
      expect(rows.slice(1).filter(buildTicketSearchPredicate(query, rows.slice(1))).map(({ id }) => id)).toEqual([]);
    }
  );

  it('keeps labeled partial ALGA incremental and bare numeric queries substring based', () => {
    const rows = [
      { id: 'alga', title: 'Printer queue', ticket_number: 'ALGA-2026-0002826', status_name: 'Waiting', priority_name: 'Low' },
      { id: 'numeric', title: 'VPN account', ticket_number: '2826', status_name: 'Open', priority_name: 'Urgent' },
      { id: 'other', title: 'Storage alert', ticket_number: 'TICKET-2826', status_name: 'Queued', priority_name: 'Medium' },
    ];
    for (const query of ['Ticket #ALGA-2026-000282', 'Ticket #ALGA-2026']) {
      expect(rows.filter(buildTicketSearchPredicate(query, rows)).map(({ id }) => id)).toEqual(['alga']);
    }
    for (const query of ['2826', 'Ticket 2826', 'Ticket 28-26', 'Ticket 28 26']) {
      expect(rows.filter(buildTicketSearchPredicate(query, [rows[0], rows[2]])).map(({ id }) => id)).toEqual(['alga', 'other']);
      expect(rows.filter(buildTicketSearchPredicate(query, rows)).map(({ id }) => id)).toEqual(['alga', 'numeric', 'other']);
    }
    for (const query of ['Ticket #2826', 'Ticket #28-26', 'Ticket #28 26']) {
      expect(rows.filter(buildTicketSearchPredicate(query, [rows[0], rows[2]])).map(({ id }) => id)).toEqual([]);
      expect(rows.filter(buildTicketSearchPredicate(query, rows)).map(({ id }) => id)).toEqual(['numeric']);
    }
  });

  it.each([
    ...['Ticket #ALGA-2026-000282', 'Ticket #ALGA 2026 000282', 'Ticket #ALGA2026000282'].map((query) => [query, ['A'], ['A']]),
    ...['Ticket #ALGA-2026-0002826', 'Ticket #ALGA 2026 0002826', 'Ticket #ALGA20260002826'].flatMap((query) => [
      [query, ['L'], []], [query, ['A', 'L'], ['A']], [query, ['A', 'B'], ['A']],
    ]),
    ...['2826', '28-26', '28 26'].flatMap((query) => [[query, ['A'], ['A']], [query, ['A', 'N'], ['A', 'N']]]),
    ...['Ticket 2826', 'Ticket 28-26', 'Ticket 28 26'].flatMap((query) => [[query, ['A'], ['A']], [query, ['A', 'N'], ['A', 'N']], [query, ['A', 'N', 'T'], ['A', 'N', 'T']]]),
    ...['Ticket #2826', 'Ticket #28-26', 'Ticket #28 26'].flatMap((query) => [[query, ['A'], []], [query, ['A', 'N'], ['N']], [query, ['A', 'N', 'T'], ['N']]]),
    ...['TICKET-ALGA-2026-0002826', 'TICKET -ALGA-2026-0002826', 'TICKET- ALGA-2026-0002826', 'TICKET - ALGA-2026-0002826', 'TICKETALGA20260002826'].flatMap((query) => [[query, ['A'], []], [query, ['A', 'B'], ['B']]]),
  ])('matches the pasted and incremental reference matrix for %j over %j', (query, loadedIds, expectedIds) => {
    const allRows = [
      { id: 'A', title: 'Unrelated printer issue', ticket_number: 'ALGA-2026-0002826', status_name: 'Waiting', priority_name: 'Low' },
      { id: 'N', title: 'Unrelated VPN issue', ticket_number: '2826', status_name: 'Escalated', priority_name: 'Urgent' },
      { id: 'L', title: 'Unrelated account issue', ticket_number: 'ALGA-2026-00028260', status_name: 'Queued', priority_name: 'Medium' },
      { id: 'B', title: 'Unrelated network issue', ticket_number: 'TICKET-ALGA-2026-0002826', status_name: 'Resolved', priority_name: 'Critical' },
      { id: 'T', title: 'Unrelated device issue', ticket_number: 'TICKET-2826', status_name: 'New', priority_name: 'Normal' },
    ];
    const loaded = allRows.filter(({ id }) => loadedIds.includes(id));
    expect(loaded.filter(buildTicketSearchPredicate(query, loaded)).map(({ id }) => id)).toEqual(expectedIds);
  });

  it('cleans the hash after the named Ticket No. label', () => {
    const rows = [{ id: 'A', title: 'Unrelated', ticket_number: 'ALGA-2026-0002826', status_name: 'Waiting', priority_name: 'Low' }];
    expect(rows.filter(buildTicketSearchPredicate('Ticket No. #ALGA-2026-0002826', rows)).map(({ id }) => id)).toEqual(['A']);
  });

  const numericQueries = ['Ticket #2826', 'Ticket #28-26', 'Ticket #28 26', '#2826', '#28-26', '#28 26'];
  const numericRows = [
    { id: 'numeric', title: 'Printer subject', ticket_number: '2826', status_name: 'Waiting', priority_name: 'Critical' },
    { id: 'alga', title: 'VPN subject', ticket_number: 'ALGA-2026-0002826', status_name: 'Open', priority_name: 'Low' },
  ];

  it.each(numericQueries)('returns zero for labeled %j with only the ALGA row loaded', (query) => {
    const onlyAlga = [numericRows[1]];
    expect(onlyAlga.filter(buildTicketSearchPredicate(query, onlyAlga)).map(({ id }) => id)).toEqual([]);
  });

  it.each(numericQueries)('returns only numeric identity for labeled %j when both rows are loaded', (query) => {
    expect(numericRows.filter(buildTicketSearchPredicate(query, numericRows)).map(({ id }) => id)).toEqual(['numeric']);
  });

  it.each(['Ticket 2826', 'Ticket 28-26', 'Ticket 28 26'])('matches both loaded rows for bare-label numeric query %j', (query) => {
    expect(numericRows.filter(buildTicketSearchPredicate(query, numericRows)).map(({ id }) => id)).toEqual(['numeric', 'alga']);
  });

  it('returns ALGA alone or both identities for unmarked 2826 depending on loaded rows', () => {
    const onlyAlga = [numericRows[1]];
    expect(onlyAlga.filter(buildTicketSearchPredicate('2826', onlyAlga)).map(({ id }) => id)).toEqual(['alga']);
    expect(numericRows.filter(buildTicketSearchPredicate('2826', numericRows)).map(({ id }) => id)).toEqual(['numeric', 'alga']);
  });


  it.each(['TIC2026.000123', 'TIC2026_000123', 'TIC2026/000123'])('selects only exact row IDs for %j across separator spellings', (query) => {
    const rows = [
      { id: 'long', title: 'Unrelated title', ticket_number: `${query}0`, status_name: 'Waiting', priority_name: 'Critical' },
      { id: 'exact', title: 'Different title', ticket_number: query.replace(/[./_]/g, '-'), status_name: 'Open', priority_name: 'Low' },
    ];
    const exactOnly = [rows[0]];
    expect(exactOnly.filter(buildTicketSearchPredicate(query, exactOnly)).map(({ id }) => id)).toEqual([]);
    expect(rows.filter(buildTicketSearchPredicate(query, rows)).map(({ id }) => id)).toEqual(['exact']);
  });
  it.each([
    [['ALGA-2026-0002826'], ['TICKET 2026 0002826', 'TICKET-2026-0002826', 'TICKET20260002826'], []],
    [['ALGA-2026-0002826'], ['Ticket 2826', 'Ticket 28-26', 'Ticket 28 26'], ['ALGA-2026-0002826']],
    [['ALGA-2026-0002826', 'TICKET-2026-0002826'], ['TICKET 2026 0002826', 'TICKET-2026-0002826', 'TICKET20260002826'], ['TICKET-2026-0002826']],
    [['ALGA-2026-00028260'], ['ALGA-2026-0002826', 'ALGA 2026 0002826', 'ALGA20260002826'], []],
    [['ALGA-2026-0002826', 'ALGA-2026-00028260'], ['ALGA-2026-0002826', 'ALGA 2026 0002826', 'ALGA20260002826'], ['ALGA-2026-0002826']],
    [['ALGA-2026-0002826', 'ALGA-2026-00028260'], ['2826'], ['ALGA-2026-0002826', 'ALGA-2026-00028260']],
    [['ALGA-2026-00028260'], ['TICKET 2026 00028260', 'TICKET-2026-00028260', 'TICKET202600028260'], []],
    [['ALGA-2026-00028260', 'TICKET-2026-00028260'], ['TICKET 2026 00028260', 'TICKET-2026-00028260', 'TICKET202600028260'], ['TICKET-2026-00028260']],
    [['ALGA-2026-000282600'], ['ALGA-2026-00028260', 'ALGA 2026 00028260', 'ALGA202600028260'], []],
    [['ALGA-2026-00028260', 'ALGA-2026-000282600'], ['ALGA-2026-00028260', 'ALGA 2026 00028260', 'ALGA202600028260'], ['ALGA-2026-00028260']],
  ])('resolves full and partial ticket identities for number set %j', (numbers, queries, expectedNumbers) => {
    const rows = numbers.map((ticket_number, index) => ({
      title: `Unrelated title ${index}`,
      ticket_number,
      status_name: `Unrelated status ${index}`,
      priority_name: `Unrelated priority ${index}`,
    }));
    for (const query of queries) {
      expect(rows.filter(buildTicketSearchPredicate(query, rows)).map(({ ticket_number }) => ticket_number)).toEqual(expectedNumbers);
    }
  });

  it.each([
    'ALGA-2026-0002826',
    '#ALGA-2026-0002826',
    ' #ALGA-2026-0002826 ',
    'Ticket #ALGA-2026-0002826',
    'alga20260002826',
    '2826',
    ' printer offline ',
    ' OPEN ',
    ' HIGH ',
  ])('finds the ticket for %j and not the other', (q) => {
    const p = buildTicketSearchPredicate(q, [ticket, other]);
    expect(p(ticket)).toBe(true);
    expect(p(other)).toBe(false);
  });

  it('applies no filter for empty or whitespace queries', () => {
    expect(buildTicketSearchPredicate('', [other])(other)).toBe(true);
    expect(buildTicketSearchPredicate('   ', [other])(other)).toBe(true);
  });

  it('finds a row by reference when the portal payload lacks status and priority', () => {
    const rows = [
      { title: ticket.title, ticket_number: ticket.ticket_number, status_name: null },
      { title: other.title, ticket_number: other.ticket_number, priority_name: null },
    ];
    const matches = buildTicketSearchPredicate('Ticket #ALGA-2026-0002826', rows);
    expect(matches({ title: ticket.title, ticket_number: ticket.ticket_number, status_name: null })).toBe(true);
    expect(matches({ title: other.title, ticket_number: other.ticket_number, priority_name: null })).toBe(false);
  });

  it.each([
    ['Ticket #TIC0002826', ['TIC0002826-A'], []],
    ['Ticket #TIC-0002826', ['TIC0002826-A'], []],
    ['Ticket #TIC 0002826', ['TIC0002826-A'], []],
    ['Ticket #TIC0002826', ['TIC0002826-A', 'TIC0002826'], ['exact']],
    ['Ticket #TIC-0002826', ['TIC0002826-A', 'TIC0002826'], ['exact']],
    ['Ticket #TIC 0002826', ['TIC0002826-A', 'TIC0002826'], ['exact']],
  ])('matches the expected row identities for %j with loaded numbers %j', (query, numbers, expectedIds) => {
    const rows = numbers.map((ticket_number, index) => ({
      id: ticket_number === 'TIC0002826' ? 'exact' : `suffix-${index}`,
      title: `Unrelated subject ${index}`,
      ticket_number,
      status_name: `Unrelated status ${index}`,
      priority_name: `Unrelated priority ${index}`,
    }));
    expect(rows.filter(buildTicketSearchPredicate(query, rows)).map(({ id }) => id)).toEqual(expectedIds);
  });

  it.each([
    ['TICKET 2026 0002826', ['TICKET-2026-0002826']],
    ['TICKET  2026 0002826', ['TICKET-2026-0002826']],
    ['TICKET - 2026 - 0002826', ['TICKET-2026-0002826']],
    ['TICKET-2026-0002826', ['TICKET-2026-0002826']],
    ['TICKET20260002826', ['TICKET-2026-0002826']],
    ['Ticket #ALGA-2026-0002826', ['ALGA-2026-0002826']],
    ['2826', ['TICKET-2026-0002826', 'ALGA-2026-0002826']],
  ])('returns exact ticket numbers for %j', (query, expectedNumbers) => {
    const rows = [ticketPrefixNumber, algaNumber];
    const results = rows.filter(buildTicketSearchPredicate(query, rows));
    expect(results.map(({ ticket_number }) => ticket_number)).toEqual(expectedNumbers);
  });

  it.each([
    'TICKET ALGA 2026 0002826',
    'TICKET-ALGA-2026-0002826',
    'TICKETALGA20260002826',
  ])('matches a loaded literal TICKET-prefixed number for %j', (query) => {
    const rows = [ticketAlgaNumber];
    const results = rows.filter(buildTicketSearchPredicate(query, rows));
    expect(results.map(({ ticket_number }) => ticket_number)).toEqual(['TICKET-ALGA-2026-0002826']);
  });

  it.each([
    'TICKET -ALGA-2026-0002826',
    'TICKET- ALGA-2026-0002826',
    'TICKET - ALGA-2026-0002826',
  ])('preserves separators around the literal TICKET prefix for %j', (query) => {
    const rows = [ticketAlgaNumber];
    const results = rows.filter(buildTicketSearchPredicate(query, rows));
    expect(results.map(({ ticket_number }) => ticket_number)).toEqual(['TICKET-ALGA-2026-0002826']);
  });

  it('returns only the exact ALGA number for a full labeled reference and both numbers for its suffix', () => {
    const overlappingNumbers = [
      { title: 'No matching title', ticket_number: 'ALGA-2026-0002826', status_name: 'No matching status', priority_name: 'No matching priority' },
      { title: 'No matching title', ticket_number: 'TICKET-ALGA-2026-0002826', status_name: 'No matching status', priority_name: 'No matching priority' },
    ];
    const run = (query: string) => overlappingNumbers
      .filter(buildTicketSearchPredicate(query, overlappingNumbers))
      .map(({ ticket_number }) => ticket_number);

    expect(run('Ticket #ALGA-2026-0002826')).toEqual(['ALGA-2026-0002826']);
    expect(run('#ALGA-2026-0002826')).toEqual(['ALGA-2026-0002826']);
    expect(run('Ticket ALGA-2026-0002826')).toEqual(['TICKET-ALGA-2026-0002826']);
    expect(run('Ticket #ALGA-2026')).toEqual(['ALGA-2026-0002826', 'TICKET-ALGA-2026-0002826']);
    expect(run('2826')).toEqual(['ALGA-2026-0002826', 'TICKET-ALGA-2026-0002826']);
    expect(run('Ticket 2826')).toEqual(['ALGA-2026-0002826', 'TICKET-ALGA-2026-0002826']);
    expect(run('Ticket #2826')).toEqual([]);
  });

  it('resolves the concrete ALGA and TICKET-ALGA references by ticket identity', () => {
    const rows = [
      {
        id: 'A',
        title: 'Unrelated printer issue',
        ticket_number: 'ALGA-2026-0002826',
        status_name: 'Waiting on vendor',
        priority_name: 'Low',
      },
      {
        id: 'B',
        title: 'Unrelated VPN issue',
        ticket_number: 'TICKET-ALGA-2026-0002826',
        status_name: 'In progress',
        priority_name: 'Urgent',
      },
    ];
    const run = (loaded: typeof rows, query: string) => loaded
      .filter(buildTicketSearchPredicate(query, loaded))
      .map(({ id }) => id);

    expect(run([rows[1]], 'Ticket #ALGA-2026-0002826')).toEqual([]);
    expect(run(rows, 'Ticket No #ALGA-2026-0002826')).toEqual(['A']);
    expect(run(rows, 'Ticket No ALGA-2026-0002826')).toEqual([]);
    expect(run(rows, 'Ticket #ALGA-2026-0002826')).toEqual(['A']);
    expect(run([rows[0]], '#TICKET ALGA 2026 0002826')).toEqual([]);
    expect(run(rows, '#TICKET ALGA 2026 0002826')).toEqual(['B']);
    expect(run([rows[0]], 'Ticket 2826')).toEqual(['A']);
    expect(run([rows[0]], 'Ticket #2826')).toEqual([]);
    expect(run([rows[0]], '2826')).toEqual(['A']);
    expect(run(rows, 'Ticket #ALGA-2026')).toEqual(['A', 'B']);
    expect(run(rows, '2826')).toEqual(['A', 'B']);
    expect(run(rows, 'Ticket ALGA-2026-0002826')).toEqual(['B']);
  });

  it.each([
    'TICKET-ALGA-2026-0002826',
    'TICKET -ALGA-2026-0002826',
    'TICKET- ALGA-2026-0002826',
    'TICKET - ALGA-2026-0002826',
    'TICKETALGA20260002826',
  ])('keeps literal query %j bound to B for either loaded-row set', (query) => {
    const rows = [
      { id: 'A', title: 'Printer queue delayed', ticket_number: 'ALGA-2026-0002826', status_name: 'Waiting', priority_name: 'Low' },
      { id: 'B', title: 'VPN renewal pending', ticket_number: 'TICKET-ALGA-2026-0002826', status_name: 'Escalated', priority_name: 'Urgent' },
    ];
    const run = (loaded: typeof rows) => loaded.filter(buildTicketSearchPredicate(query, loaded)).map(({ id }) => id);

    expect(run([rows[0]])).toEqual([]);
    expect(run(rows)).toEqual(['B']);
  });

  it('keeps unmarked Ticket ALGA literal and explicit email label bound to A', () => {
    const rows = [
      { id: 'A', title: 'Printer queue delayed', ticket_number: 'ALGA-2026-0002826', status_name: 'Waiting', priority_name: 'Low' },
      { id: 'B', title: 'VPN renewal pending', ticket_number: 'TICKET-ALGA-2026-0002826', status_name: 'Escalated', priority_name: 'Urgent' },
    ];
    const run = (loaded: typeof rows, query: string) => loaded.filter(buildTicketSearchPredicate(query, loaded)).map(({ id }) => id);

    expect(run([rows[0]], 'Ticket ALGA-2026-0002826')).toEqual([]);
    expect(run(rows, 'Ticket ALGA-2026-0002826')).toEqual(['B']);
    expect(run([rows[0]], 'Ticket #ALGA-2026-0002826')).toEqual(['A']);
    expect(run(rows, 'Ticket #ALGA-2026-0002826')).toEqual(['A']);
  });

  it('selects short complete identifiers by exact loaded row identity', () => {
    const rows = [
      { id: 'short', title: 'Unrelated printer', ticket_number: 'ABC123', status_name: 'Waiting', priority_name: 'Low' },
      { id: 'long', title: 'Unrelated VPN', ticket_number: 'ABC1234', status_name: 'Escalated', priority_name: 'Urgent' },
    ];
    for (const query of ['ABC123', 'ABC-123', 'ABC 123']) {
      expect(rows.filter(buildTicketSearchPredicate(query, rows)).map(({ id }) => id)).toEqual(['short']);
      expect(rows.slice(1).filter(buildTicketSearchPredicate(query, rows.slice(1))).map(({ id }) => id)).toEqual([]);
    }
  });

  it('does not treat arbitrary bare Ticket prefixes as numeric rules', () => {
    const rows = [
      { id: 'abc-short', title: 'Unrelated printer', ticket_number: 'ABC123', status_name: 'Waiting', priority_name: 'Low' },
      { id: 'abc-long', title: 'Unrelated VPN', ticket_number: 'ABC1234', status_name: 'Escalated', priority_name: 'Urgent' },
    ];
    for (const query of ['Ticket ABC123', 'Ticket ABC-123', 'Ticket ABC 123']) {
      expect(rows.filter(buildTicketSearchPredicate(query, rows)).map(({ id }) => id)).toEqual([]);
      expect(rows.slice(1).filter(buildTicketSearchPredicate(query, rows.slice(1))).map(({ id }) => id)).toEqual([]);
    }
  });

  it('keeps explicit Ticket hash exact for short mixed references', () => {
    const rows = [
      { id: 'abc-short', title: 'Unrelated printer', ticket_number: 'ABC123', status_name: 'Waiting', priority_name: 'Low' },
      { id: 'abc-long', title: 'Unrelated VPN', ticket_number: 'ABC1234', status_name: 'Escalated', priority_name: 'Urgent' },
    ];
    expect(rows.filter(buildTicketSearchPredicate('Ticket #ABC123', rows)).map(({ id }) => id)).toEqual(['abc-short']);
    expect(rows.slice(1).filter(buildTicketSearchPredicate('Ticket #ABC123', rows.slice(1))).map(({ id }) => id)).toEqual([]);
  });

  it('matches the named Ticket Number hash paste to the ALGA row by identity', () => {
    const rows = [
      { id: 'alga', title: 'Unrelated printer', ticket_number: 'ALGA-2026-0002826', status_name: 'Waiting', priority_name: 'Low' },
      { id: 'lookalike', title: 'Unrelated VPN', ticket_number: 'ALGA-2026-00028260', status_name: 'Escalated', priority_name: 'Urgent' },
    ];
    expect(rows.filter(buildTicketSearchPredicate('Ticket Number #ALGA-2026-0002826', rows)).map(({ id }) => id)).toEqual(['alga']);
  });

  it('matches suffix-letter identifiers exactly while numeric fragments remain incremental', () => {
    const rows = [
      { id: 'suffix-a', title: 'Unrelated printer', ticket_number: 'TIC0002826-A', status_name: 'Waiting', priority_name: 'Low' },
      { id: 'suffix-ab', title: 'Unrelated VPN', ticket_number: 'TIC0002826-AB', status_name: 'Escalated', priority_name: 'Urgent' },
    ];
    for (const query of ['TIC0002826-A', 'TIC0002826 A', 'TIC0002826A']) {
      expect(rows.filter(buildTicketSearchPredicate(query, rows)).map(({ id }) => id)).toEqual(['suffix-a']);
      expect(rows.slice(1).filter(buildTicketSearchPredicate(query, rows.slice(1))).map(({ id }) => id)).toEqual([]);
    }
    expect(rows.filter(buildTicketSearchPredicate('2826', rows)).map(({ id }) => id)).toEqual(['suffix-a', 'suffix-ab']);
  });

  it('keeps TICKET NO complete references literal instead of matching numeric lookalikes', () => {
    const rows = [
      { id: 'literal', title: 'Unrelated printer', ticket_number: 'TICKET-NO-2026-0002826', status_name: 'Waiting', priority_name: 'Low' },
      { id: 'numeric', title: 'Unrelated VPN', ticket_number: '2026-0002826', status_name: 'Escalated', priority_name: 'Urgent' },
    ];
    for (const query of ['TICKET NO 2026 0002826', 'TICKET NO-2026-0002826', 'TICKET-NO-2026-0002826', 'TICKETNO20260002826']) {
      expect(rows.filter(buildTicketSearchPredicate(query, rows)).map(({ id }) => id)).toEqual(['literal']);
      expect(rows.slice(1).filter(buildTicketSearchPredicate(query, rows.slice(1))).map(({ id }) => id)).toEqual([]);
    }
    for (const loaded of [rows, rows.slice(1)]) {
      expect(loaded.filter(buildTicketSearchPredicate('Ticket No. #2026-0002826', loaded)).map(({ id }) => id)).toEqual(['numeric']);
    }
  });

  it('returns the required TICKET NO identities for every spelling and fixture state', () => {
    const literal = { id: 'literal', title: 'Printer outage', ticket_number: 'TICKET-NO-2026-0002826', status_name: 'Waiting', priority_name: 'Low' };
    const numeric = { id: 'numeric', title: 'VPN renewal', ticket_number: '2026-0002826', status_name: 'Escalated', priority_name: 'Urgent' };
    const matrix: Array<[string, string[]]> = [
      ['TICKET NO 2026 0002826', ['literal']],
      ['TICKET NO-2026-0002826', ['literal']],
      ['TICKET-NO-2026-0002826', ['literal']],
      ['TICKETNO20260002826', ['literal']],
      ['Ticket No. #2026-0002826', ['numeric']],
    ];
    for (const [query, expectedBoth] of matrix) {
      const expectedNumericOnly = query.startsWith('Ticket No.') ? ['numeric'] : [];
      expect([literal, numeric].filter(buildTicketSearchPredicate(query, [literal, numeric])).map(({ id }) => id)).toEqual(expectedBoth);
      expect([numeric].filter(buildTicketSearchPredicate(query, [numeric])).map(({ id }) => id)).toEqual(expectedNumericOnly);
    }
  });

  it('returns the required numeric overlap identities in both fixture states', () => {
    const numeric = { id: 'whole', title: 'Printer details', ticket_number: '2826', status_name: 'Queued', priority_name: 'Medium' };
    const alga = { id: 'alga', title: 'VPN renewal', ticket_number: 'ALGA-2026-0002826', status_name: 'Escalated', priority_name: 'Urgent' };
    for (const fragment of ['2826', '28 26', '28-26']) {
      for (const query of [fragment, `Ticket ${fragment}`]) {
        expect([numeric, alga].filter(buildTicketSearchPredicate(query, [numeric, alga])).map(({ id }) => id)).toEqual(['whole', 'alga']);
        expect([alga].filter(buildTicketSearchPredicate(query, [alga])).map(({ id }) => id)).toEqual(['alga']);
      }
      const hash = `Ticket #${fragment}`;
      expect([numeric, alga].filter(buildTicketSearchPredicate(hash, [numeric, alga])).map(({ id }) => id)).toEqual(['whole']);
      expect([alga].filter(buildTicketSearchPredicate(hash, [alga])).map(({ id }) => id)).toEqual([]);
    }
  });

  it('keeps TICKET NO and TICKET NUMBER payloads bound to their literal identities', () => {
    const cases = [
      {
        literal: 'TICKET-NO-2026-0002826',
        queries: ['Ticket #TICKET NO-2026-0002826', 'Ticket #TICKET-NO-2026-0002826', 'Ticket #TICKETNO20260002826'],
      },
      {
        literal: 'TICKET-NUMBER-2026-0002826',
        queries: ['TICKET NUMBER-2026-0002826', 'TICKET-NUMBER-2026-0002826', 'TICKETNUMBER20260002826'],
      },
    ];
    for (const { literal, queries } of cases) {
      const rows = [
        { id: 'literal', title: 'Unrelated printer', ticket_number: literal, status_name: 'Waiting', priority_name: 'Low' },
        { id: 'numeric', title: 'Unrelated VPN', ticket_number: '2026-0002826', status_name: 'Escalated', priority_name: 'Urgent' },
      ];
      for (const query of queries) {
        expect(rows.filter(buildTicketSearchPredicate(query, rows)).map(({ id }) => id)).toEqual(['literal']);
        expect(rows.slice(1).filter(buildTicketSearchPredicate(query, rows.slice(1))).map(({ id }) => id)).toEqual([]);
      }
    }
  });

  it.each([
    ['TICKET-NO-2026-0002826', 'NO-2026-0002826', 'TICKET NO-2026-0002826'],
    ['TICKET-NUMBER-2026-0002826', 'NUMBER-2026-0002826', 'TICKET NUMBER-2026-0002826'],
  ])('does not fall back from literal %s to stripped lookalike', (literal, lookalike, query) => {
    const literalRow = { id: 'literal', title: 'Unrelated printer', ticket_number: literal, status_name: 'Waiting', priority_name: 'Low' };
    const lookalikeRow = { id: 'lookalike', title: 'Unrelated VPN', ticket_number: lookalike, status_name: 'Escalated', priority_name: 'Urgent' };
    expect([lookalikeRow].filter(buildTicketSearchPredicate(query, [lookalikeRow])).map(({ id }) => id)).toEqual([]);
    expect([lookalikeRow, literalRow].filter(buildTicketSearchPredicate(query, [lookalikeRow, literalRow])).map(({ id }) => id)).toEqual(['literal']);
  });

  it('keeps long bare numeric references incremental and hash-marked references exact', () => {
    const longNumber = '12345678901';
    const rows = [
      { id: 'long', title: 'Unrelated printer', ticket_number: 'ABC12345678901', status_name: 'Waiting', priority_name: 'Low' },
      { id: 'extended', title: 'Unrelated VPN', ticket_number: 'ABC123456789012', status_name: 'Escalated', priority_name: 'Urgent' },
    ];
    for (const digits of [longNumber, '123 456 789 01', '123-456-789-01']) {
      for (const query of [digits, `Ticket ${digits}`]) {
        expect(rows.filter(buildTicketSearchPredicate(query, rows)).map(({ id }) => id)).toEqual(['long', 'extended']);
      }
      const hashQuery = `Ticket #${digits}`;
      expect(rows.filter(buildTicketSearchPredicate(hashQuery, rows)).map(({ id }) => id)).toEqual([]);
    }
  });

  it('rejects longer-only ALGAX numeric lookalikes by row identity', () => {
    const rows = [{ id: 'long', title: 'Different subject', ticket_number: 'ALGAX1234', status_name: 'Waiting', priority_name: 'Low' }];
    expect(rows.filter(buildTicketSearchPredicate('ALGAX123', rows)).map(({ id }) => id)).toEqual([]);
  });

  it('uses padded ALGA references without allowing unrelated fields to satisfy the lookup', () => {
    const row = { id: 'alga', title: 'Unrelated printer', ticket_number: 'ALGA-2026-0002826', status_name: 'Waiting', priority_name: 'Low' };
    for (const query of ['ALGA-2026-0002826', 'alga 2026 0002826', 'ALGA20260002826', 'Ticket #ALGA-2026-000282']) {
      expect([row].filter(buildTicketSearchPredicate(query, [row])).map(({ id }) => id)).toEqual(['alga']);
    }
  });

  it.each([
    ['Ticket 28A', '28A'],
    ['Ticket ABC123', 'ABC123'],
  ])('does not strip arbitrary bare Ticket prefix from %j', (query, ticket_number) => {
    const rows = [{
      id: 'unrelated',
      title: 'Different subject',
      ticket_number,
      status_name: 'Different status',
      priority_name: 'Different priority',
    }];
    expect(rows.filter(buildTicketSearchPredicate(query, rows)).map(({ id }) => id)).toEqual([]);
  });

  it.each([
    ['  ticket #alga-2026-0002826  ', ['ALGA-2026-0002826']],
    ['ALGA 2026 0002826', ['ALGA-2026-0002826']],
    ['alga20260002826', ['ALGA-2026-0002826']],
  ])('matches the normalized number form for %j', (query, expectedNumbers) => {
    const rows = [algaNumber, ticketAlgaNumber];
    const results = rows.filter(buildTicketSearchPredicate(query, rows)).map(({ ticket_number }) => ticket_number);
    expect(results).toEqual(expectedNumbers);
  });

  it('does not return a TICKET-prefixed identifier for the complete email reference', () => {
    const rows = [ticketAlgaNumber];
    const results = rows
      .filter(buildTicketSearchPredicate('Ticket #ALGA-2026-0002826', rows))
      .map(({ ticket_number }) => ticket_number);
    expect(results).toEqual([]);
  });

  it('treats hash-only and Ticket-hash complete references the same', () => {
    const rows = [{ ...ticketPrefixNumber, ticket_number: 'TICKET-ALGA-2026-0002826' }];
    for (const query of ['#ALGA-2026-0002826', 'Ticket #ALGA-2026-0002826']) {
      expect(rows.filter(buildTicketSearchPredicate(query, rows)).map(({ ticket_number }) => ticket_number)).toEqual([]);
    }
  });

  it('keeps partial labeled references matching across hyphenated and compact separators', () => {
    const rows = [algaNumber];
    for (const query of ['Ticket #ALGA-2026-0', 'Ticket #ALGA20260']) {
      expect(rows.filter(buildTicketSearchPredicate(query, rows)).map(({ ticket_number }) => ticket_number)).toEqual([algaNumber.ticket_number]);
    }
  });

  it('keeps matching a partial explicit reference as more digits are typed', () => {
    const rows = [algaNumber];
    for (const query of ['Ticket #ALGA-2026-00028', 'Ticket #ALGA-2026-000282']) {
      expect(rows.filter(buildTicketSearchPredicate(query, rows)).map(({ ticket_number }) => ticket_number)).toEqual([algaNumber.ticket_number]);
    }
    expect(rows.filter(buildTicketSearchPredicate('Ticket #ALGA-2026-0002826', rows)).map(({ ticket_number }) => ticket_number)).toEqual(['ALGA-2026-0002826']);
  });

  it('does not let an explicit reference match a longer ticket number that only contains it', () => {
    const rows = [
      { id: 'A', title: 'Unrelated printer issue', ticket_number: 'ALGA-2026-0002826', status_name: 'Waiting on vendor', priority_name: 'Low' },
      { id: 'L', title: 'Unrelated VPN issue', ticket_number: 'ALGA-2026-00028260', status_name: 'In progress', priority_name: 'Urgent' },
    ];
    const run = (loaded: typeof rows, query: string) => loaded
      .filter(buildTicketSearchPredicate(query, loaded))
      .map(({ id }) => id);

    for (const query of [
      'Ticket #ALGA-2026-0002826',
      'Ticket #ALGA 2026 0002826',
      'Ticket #ALGA20260002826',
    ]) {
      expect(run([rows[1]], query)).toEqual([]);
      expect(run(rows, query)).toEqual(['A']);
    }
    expect(run([rows[0]], 'Ticket #ALGA-2026-000282')).toEqual(['A']);
    expect(run([rows[1]], 'Ticket #ALGA-2026-000282')).toEqual(['L']);
    expect(run(rows, '2826')).toEqual(['A', 'L']);

    const literalTicketRow = {
      id: 'T', title: 'Unrelated account issue', ticket_number: 'TICKET-ALGA-2026-0002826',
      status_name: 'Awaiting customer', priority_name: 'Medium',
    };
    expect(run([rows[0], literalTicketRow], '2826')).toEqual(['A', 'T']);
  });

  it.each([
    ['Ticket #TIC0002826', ['TIC00028260'], []],
    ['Ticket #TIC-0002826', ['TIC00028260'], []],
    ['Ticket #TIC 0002826', ['TIC00028260'], []],
    ['Ticket #TIC0002826', ['TIC0002826', 'TIC00028260'], ['short']],
    ['Ticket #TIC-0002826', ['TIC0002826', 'TIC00028260'], ['short']],
    ['Ticket #TIC 0002826', ['TIC0002826', 'TIC00028260'], ['short']],
    ['Ticket #ALGA-2026-0002826', ['ALGA-2026-00028260'], []],
    ['Ticket #ALGA20260002826', ['ALGA-2026-00028260'], []],
    ['Ticket #ALGA 2026 0002826', ['ALGA-2026-00028260'], []],
    ['Ticket #ALGA-2026-0002826', ['ALGA-2026-0002826', 'ALGA-2026-00028260'], ['short']],
    ['Ticket #ALGA20260002826', ['ALGA-2026-0002826', 'ALGA-2026-00028260'], ['short']],
    ['Ticket #ALGA 2026 0002826', ['ALGA-2026-0002826', 'ALGA-2026-00028260'], ['short']],
  ])('matches only expected row identities for %j with loaded numbers %j', (query, numbers, expectedIds) => {
    const rows = numbers.map((ticket_number, index) => ({
      id: ticket_number.endsWith('60') ? 'long' : 'short',
      title: `Unrelated subject ${index}`,
      ticket_number,
      status_name: `Unrelated status ${index}`,
      priority_name: `Unrelated priority ${index}`,
    }));
    expect(rows.filter(buildTicketSearchPredicate(query, rows)).map(({ id }) => id)).toEqual(expectedIds);
  });

  it('keeps exact numeric rows alongside every loaded ticket number containing those digits', () => {
    const rows = [
      { id: 'numeric', title: 'Unrelated subject', ticket_number: '2826', status_name: 'Unrelated state', priority_name: 'Unrelated priority' },
      { id: 'alga', title: 'Unrelated subject', ticket_number: 'ALGA-2026-0002826', status_name: 'Unrelated state', priority_name: 'Unrelated priority' },
    ];
    expect(rows.filter(buildTicketSearchPredicate('2826', rows)).map(({ id }) => id)).toEqual(['numeric', 'alga']);
    expect(rows.filter(buildTicketSearchPredicate('Ticket #ALGA-2026-0002826', rows)).map(({ id }) => id)).toEqual(['alga']);
  });

  it('applies the full numeric overlap matrix through the portal predicate', () => {
    const alga = { id: 'alga', title: 'Unrelated printer', ticket_number: 'ALGA-2026-0002826', status_name: 'Waiting', priority_name: 'Low' };
    const numeric = { id: 'numeric', title: 'Unrelated VPN', ticket_number: '2826', status_name: 'Escalated', priority_name: 'Urgent' };
    const forms = ['', 'Ticket ', 'Ticket #'];
    const spellings = ['2826', '28 26', '28-26'];
    for (const prefix of forms) {
      for (const digits of spellings) {
        const query = `${prefix}${digits}`;
        const oneRow = [alga];
        const twoRows = [alga, numeric];
        const expectedWithAlgaOnly = prefix === 'Ticket #' ? [] : ['alga'];
        const expectedWithBoth = prefix === 'Ticket #' ? ['numeric'] : ['alga', 'numeric'];
        expect(oneRow.filter(buildTicketSearchPredicate(query, oneRow)).map(({ id }) => id)).toEqual(expectedWithAlgaOnly);
        expect(twoRows.filter(buildTicketSearchPredicate(query, twoRows)).map(({ id }) => id)).toEqual(expectedWithBoth);
      }
    }
  });

  it('uses exact matching for explicitly labeled numeric references', () => {
    const rows = [
      { id: 'exact', title: 'Unrelated subject', ticket_number: '2826', status_name: 'Unrelated state', priority_name: 'Unrelated priority' },
      { id: 'longer', title: 'Unrelated subject', ticket_number: '28260', status_name: 'Unrelated state', priority_name: 'Unrelated priority' },
    ];
    expect(rows.filter(buildTicketSearchPredicate('Ticket #2826', rows)).map(({ id }) => id)).toEqual(['exact']);
    expect(rows.filter(buildTicketSearchPredicate('2826', rows)).map(({ id }) => id)).toEqual(['exact', 'longer']);
  });

  it('keeps the labeled year partial across numbers that continue with digits', () => {
    const rows = [
      { id: 'alga', title: 'Unrelated subject', ticket_number: 'ALGA-2026-0002826', status_name: 'Unrelated state', priority_name: 'Unrelated priority' },
      { id: 'ticket-alga', title: 'Unrelated subject', ticket_number: 'TICKET-ALGA-2026-0002826', status_name: 'Unrelated state', priority_name: 'Unrelated priority' },
    ];
    expect(rows.filter(buildTicketSearchPredicate('Ticket #ALGA-2026', rows)).map(({ id }) => id)).toEqual(['alga', 'ticket-alga']);
  });

  it.each([
    'TICKET-ALGA-2026-0002826',
    'TICKET ALGA 2026 0002826',
    'TICKETALGA20260002826',
  ])('matches a partial email reference independently of how %s is stored', (ticket_number) => {
    const rows = [{ ticket_number }];
    expect(rows.filter(buildTicketSearchPredicate('Ticket #ALGA-2026', rows))).toEqual(rows);
    expect(rows.filter(buildTicketSearchPredicate('Ticket #ALGA-2026-0002826', rows))).toEqual([]);
  });

  it('does not match a complete explicit reference at the end of a longer identifier', () => {
    const rows = [{ ...ticketPrefixNumber, ticket_number: 'OLD-TIC0002826' }];
    const results = rows
      .filter(buildTicketSearchPredicate('Ticket #TIC0002826', rows))
      .map(({ ticket_number }) => ticket_number);
    expect(results).toEqual([]);
  });

  it('treats hyphenated and compact complete TICKET references the same', () => {
    const rows = [{ ...ticketPrefixNumber, ticket_number: 'OLD-TICKET-ALGA-2026-0002826' }];
    for (const query of [
      'Ticket #TICKET-ALGA-2026-0002826',
      'Ticket #TICKETALGA20260002826',
    ]) {
      expect(rows.filter(buildTicketSearchPredicate(query, rows)).map(({ ticket_number }) => ticket_number)).toEqual([]);
    }
  });

  it('keeps the TICKET prefix in a hash-introduced identifier', () => {
    expect([algaNumber]
      .filter(buildTicketSearchPredicate('#TICKET ALGA 2026 0002826', [algaNumber]))
      .map(({ ticket_number }) => ticket_number)).toEqual([]);
    const rows = [algaNumber, ticketAlgaNumber];
    const results = rows
      .filter(buildTicketSearchPredicate('#TICKET ALGA 2026 0002826', rows))
      .map(({ ticket_number }) => ticket_number);
    expect(results).toEqual(['TICKET-ALGA-2026-0002826']);
  });

  it('finds a number from the short query Ticket 2826', () => {
    const rows = [algaNumber];
    const results = rows
      .filter(buildTicketSearchPredicate('Ticket 2826', rows))
      .map(({ ticket_number }) => ticket_number);
    expect(results).toEqual(['ALGA-2026-0002826']);
  });

  it.each(['Ticket 2826', 'Ticket 28-26', 'Ticket 28 26'])(
    'finds only the loaded ALGA ticket for %j when title, status, and priority cannot match',
    (query) => {
      const rows = [{
        id: 'alga-2026-0002826',
        title: 'Unrelated printer issue',
        ticket_number: 'ALGA-2026-0002826',
        status_name: 'Waiting on vendor',
        priority_name: 'Low',
      }];
      expect(rows.filter(buildTicketSearchPredicate(query, rows)).map(({ id }) => id)).toEqual([
        'alga-2026-0002826',
      ]);
    }
  );

  it.each([
    ['TICKET 2026 0002826', 'ticket'],
    ['TICKET-2026-0002826', 'ticket'],
    ['TICKET20260002826', 'ticket'],
  ])('keeps literal TICKET precedence for %j when both identities are loaded', (query) => {
    const rows = [
      { id: 'ticket', title: 'Unrelated printer issue', ticket_number: 'TICKET-2026-0002826', status_name: 'Waiting on vendor', priority_name: 'Low' },
      { id: 'alga', title: 'Unrelated VPN issue', ticket_number: 'ALGA-2026-0002826', status_name: 'In progress', priority_name: 'Urgent' },
    ];
    expect(rows.filter(buildTicketSearchPredicate(query, rows)).map(({ id }) => id)).toEqual(['ticket']);
  });

  it.each([
    ['TIC00028260', 'TIC000282600'],
    ['TIC-00028260', 'TIC000282600'],
    ['TIC 00028260', 'TIC000282600'],
  ])('returns no rows for complete query %j when only longer number %j is loaded', (query, number) => {
    const rows = [{ id: 'long', title: 'Unrelated title', ticket_number: number, status_name: 'Waiting', priority_name: 'Critical' }];
    expect(rows.filter(buildTicketSearchPredicate(query, rows)).map(({ id }) => id)).toEqual([]);
  });

  it.each([
    'TIC00028260',
    'TIC-00028260',
    'TIC 00028260',
  ])('returns only the exact identity for complete query %j when exact and longer rows are loaded', (query) => {
    const rows = [
      { id: 'exact', title: 'Unrelated title', ticket_number: 'TIC00028260', status_name: 'Waiting', priority_name: 'Critical' },
      { id: 'long', title: 'Different title', ticket_number: 'TIC000282600', status_name: 'Open', priority_name: 'Low' },
    ];
    expect(rows.filter(buildTicketSearchPredicate(query, rows)).map(({ id }) => id)).toEqual(['exact']);
  });

  it.each([
    ['TIC0002826', 'TIC00028260'],
    ['TIC00028260', 'TIC000282600'],
    ['TIC000282600', 'TIC0002826000'],
  ])('uses complete equality for %j against longer %j with exact row present or absent', (query, longer) => {
    const exact = query;
    const longerRow = { id: 'long', title: 'Unrelated title', ticket_number: longer, status_name: 'Waiting', priority_name: 'Critical' };
    const exactRow = { id: 'exact', title: 'Different title', ticket_number: exact, status_name: 'Open', priority_name: 'Low' };
    expect([longerRow].filter(buildTicketSearchPredicate(query, [longerRow])).map(({ id }) => id)).toEqual([]);
    expect([exactRow, longerRow].filter(buildTicketSearchPredicate(query, [exactRow, longerRow])).map(({ id }) => id)).toEqual(['exact']);
  });

  it.each(['2826', '28-26', '28 26'])('returns both identities for numeric substring query %j', (query) => {
    const rows = [
      { id: 'short', title: 'Unrelated title', ticket_number: 'TIC00028260', status_name: 'Waiting', priority_name: 'Critical' },
      { id: 'long', title: 'Different title', ticket_number: 'TIC000282600', status_name: 'Open', priority_name: 'Low' },
    ];
    expect(rows.filter(buildTicketSearchPredicate(query, rows)).map(({ id }) => id)).toEqual(['short', 'long']);
  });

  it.each([
    ['TIC-0002826', 'TIC0002826-A'],
    ['CVB-2026-0002826', 'CVB2026-0002826-A'],
  ])('does not match a suffix row for structurally complete query %j', (query, number) => {
    const rows = [{ id: 'suffix', title: 'Unrelated title', ticket_number: number, status_name: 'Waiting', priority_name: 'Critical' }];
    expect(rows.filter(buildTicketSearchPredicate(query, rows)).map(({ id }) => id)).toEqual([]);
  });

  it.each([
    ['TIC - 00028260', 'TIC000282600', 'TIC00028260'],
    ['TICKET-ALGA-2026-0002826', 'TICKETALGA202600028260', 'TICKETALGA20260002826'],
  ])('requires exact identity for %j with exact row absent or present', (query, longer, exact) => {
    const makeRow = (id: string, ticket_number: string) => ({ id, title: 'Unrelated title', ticket_number, status_name: 'Waiting', priority_name: 'Critical' });
    const longerRow = makeRow('long', longer);
    const exactRow = makeRow('exact', exact);
    expect([longerRow].filter(buildTicketSearchPredicate(query, [longerRow])).map(({ id }) => id)).toEqual([]);
    expect([exactRow, longerRow].filter(buildTicketSearchPredicate(query, [exactRow, longerRow])).map(({ id }) => id)).toEqual(['exact']);
  });

  it('preserves literal TICKET-ALGA precedence for the unmarked full identifier', () => {
    const rows = [
      { id: 'ticket-alga', title: 'Unrelated printer issue', ticket_number: 'TICKET-ALGA-2026-0002826', status_name: 'Waiting on vendor', priority_name: 'Low' },
      { id: 'alga', title: 'Unrelated VPN issue', ticket_number: 'ALGA-2026-0002826', status_name: 'In progress', priority_name: 'Urgent' },
    ];
    expect(rows.filter(buildTicketSearchPredicate('Ticket ALGA-2026-0002826', rows)).map(({ id }) => id)).toEqual([
      'ticket-alga',
    ]);
  });

  it('prefers an exact literal TICKET number over the label interpretation when both rows are loaded', () => {
    const rows = [algaNumber, ticketAlgaNumber];
    const results = rows
      .filter(buildTicketSearchPredicate('TICKET ALGA 2026 0002826', rows))
      .map(({ ticket_number }) => ticket_number);
    expect(results).toEqual(['TICKET-ALGA-2026-0002826']);
  });

  it.each([
    ['TIC0002826', [], ['short']],
    ['TIC 0002 826', [], ['short']],
    ['TIC-0002-826', [], ['short']],
    ['TIC - 0002 -- 826', [], ['short']],
  ])('returns matching row identities for compact reference %j', (query, longerOnlyExpected, bothExpected) => {
    const rows = [
      { id: 'short', title: 'Unrelated subject', ticket_number: 'TIC0002826', status_name: 'Unrelated status', priority_name: 'Unrelated priority' },
      { id: 'long', title: 'Another unrelated subject', ticket_number: 'TIC00028260', status_name: 'Another status', priority_name: 'Another priority' },
    ];
    const longerOnly = rows.slice(1);
    expect(longerOnly.filter(buildTicketSearchPredicate(query, longerOnly)).map(({ id }) => id)).toEqual(longerOnlyExpected);
    expect(rows.filter(buildTicketSearchPredicate(query, rows)).map(({ id }) => id)).toEqual(bothExpected);
  });

  it('keeps the unmarked numeric query as a substring search over both TIC rows', () => {
    const rows = [
      { id: 'short', title: 'Unrelated subject', ticket_number: 'TIC0002826', status_name: 'Unrelated status', priority_name: 'Unrelated priority' },
      { id: 'long', title: 'Another unrelated subject', ticket_number: 'TIC00028260', status_name: 'Another status', priority_name: 'Another priority' },
    ];
    expect(rows.filter(buildTicketSearchPredicate('2826', rows)).map(({ id }) => id)).toEqual(['short', 'long']);
  });

  it('keeps numeric substring search, partial ALGA references, and complete suffix rejection', () => {
    const rows = [
      { id: 'long', title: 'Unrelated title', ticket_number: 'TIC00028260', status_name: 'Unrelated status', priority_name: 'Unrelated priority' },
      { id: 'alga', title: 'Unrelated title', ticket_number: 'ALGA-2026-0002826', status_name: 'Unrelated status', priority_name: 'Unrelated priority' },
      { id: 'suffix', title: 'Unrelated title', ticket_number: 'TIC0002826-A', status_name: 'Unrelated status', priority_name: 'Unrelated priority' },
    ];
    expect(rows.slice(0, 2).filter(buildTicketSearchPredicate('2826', rows)).map(({ id }) => id)).toEqual(['long', 'alga']);
    expect(rows.filter(buildTicketSearchPredicate('Ticket #ALGA-2026-000282', rows)).map(({ id }) => id)).toEqual(['alga']);
    expect(rows.filter(buildTicketSearchPredicate('TIC0002826', rows)).map(({ id }) => id)).toEqual([]);
  });
  it('keeps unmarked partial ALGA serials incremental while labels and complete references stay exact', () => {
    const row = (id: string, ticket_number: string) => ({ id, ticket_number, title: 'Unrelated', status_name: 'Waiting', priority_name: 'Low' });
    const longer = row('longer', 'ALGA-2026-0002826');
    expect([longer].filter(buildTicketSearchPredicate('ALGA-2026-000282', [longer])).map(({ id }) => id)).toEqual(['longer']);
    expect([longer].filter(buildTicketSearchPredicate('Ticket #ALGA-2026-000282', [longer])).map(({ id }) => id)).toEqual(['longer']);
    const distractor = row('distractor', 'ALGA-2026-00028260');
    expect([distractor].filter(buildTicketSearchPredicate('ALGA-2026-0002826', [distractor])).map(({ id }) => id)).toEqual([]);
  });

});
