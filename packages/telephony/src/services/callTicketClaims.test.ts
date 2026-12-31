import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Just enough of Postgres to play out the one race `openCallTicketClaim` reads
 * before it writes: the claims table with its partial unique index, and a
 * winner whose row commits between this transaction's read and its insert.
 */
const hoisted = vi.hoisted(() => {
  const state = {
    rows: [] as any[],
    /** Rows a reader in this transaction cannot see yet (the late-committing winner). */
    hidden: new Set<any>(),
    inserts: 0,
    insertError: null as any,
  };

  const builder = (rows: () => any[]) => {
    let filters: Array<(row: any) => boolean> = [];
    const query: any = {
      where(criteria: Record<string, unknown>) {
        filters.push((row) => Object.entries(criteria).every(([key, value]) => row[key] === value));
        return query;
      },
      whereIn(column: string, values: unknown[]) {
        filters.push((row) => values.includes(row[column]));
        return query;
      },
      orderBy() {
        return query;
      },
      async first() {
        return rows().filter((row) => filters.every((keep) => keep(row)))[0];
      },
      async update(values: Record<string, unknown>) {
        const matched = rows().filter((row) => filters.every((keep) => keep(row)));
        matched.forEach((row) => Object.assign(row, values));
        return matched.length;
      },
      insert(values: Record<string, unknown>) {
        return {
          async returning() {
            state.inserts += 1;
            if (state.insertError) throw state.insertError;
            // The partial unique index: one pending claim per identified call.
            const clash = state.rows.some((row) =>
              row.status === 'pending'
              && row.provider_call_id
              && row.provider === values.provider
              && row.provider_call_id === values.provider_call_id);
            if (clash) {
              const error: any = new Error('duplicate key value violates unique constraint');
              error.code = '23505';
              throw error;
            }
            const row = { claim_id: `claim-${state.rows.length + 1}`, ...values };
            state.rows.push(row);
            return [row];
          },
        };
      },
    };
    return query;
  };

  const knexMock: any = () => undefined;

  return { state, builder, knexMock };
});

vi.mock('@alga-psa/core/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('@alga-psa/db', () => ({
  createTenantKnex: async () => ({ knex: hoisted.knexMock }),
  // Every attempt is its own transaction, and a reader only reveals the rows
  // committed before it began — which is what makes the race reachable here.
  withTransaction: async (_knex: any, fn: (trx: any) => Promise<unknown>) => {
    const visible = hoisted.state.rows.filter((row) => !hoisted.state.hidden.has(row));
    hoisted.state.hidden.clear();
    return fn({ visible });
  },
  tenantDb: (trx: any) => ({
    table: () => hoisted.builder(() => trx.visible),
  }),
}));

import {
  claimAlreadyFiled,
  claimMatchesCall,
  CLAIM_CALL_WINDOW_MS,
  MANUAL_CALL_PROVIDER,
  openCallTicketClaim,
  type CallTicketClaimRow,
} from './callTicketClaims';
import { buildQuickCallHref, parseQuickCallRingAt } from '../lib/quickCallRoute';

/**
 * Which claim belongs to which call (#alga-2026-0003510).
 *
 * The rule has to hold for providers whose card call id *is* the ledger's
 * (Yeastar) and for those whose ledger id is a hash of the finished call that
 * no ring-time card could know (3CX) — otherwise the technician's ticket and
 * the automatic one both exist for the same call.
 */

const ringAt = '2026-12-11T09:00:00.000Z';

const claim = (overrides: Partial<CallTicketClaimRow> = {}): CallTicketClaimRow => ({
  tenant: 't-1',
  claim_id: 'claim-1',
  provider: '3cx',
  provider_call_id: null,
  phone_number_e164: '+15551234567',
  direction: 'inbound',
  user_id: 'u-1',
  client_id: null,
  contact_id: null,
  ticket_id: null,
  status: 'pending',
  source: 'card',
  ring_at: ringAt,
  expires_at: '2026-12-11T09:30:00.000Z',
  settled_at: null,
  created_at: ringAt,
  updated_at: ringAt,
  ...overrides,
});

const call = {
  provider: '3cx',
  providerCallId: 'c0ffee'.repeat(10),
  phoneNumbers: ['+15551234567', null],
  startedAt: '2026-12-11T09:00:10.000Z',
};

describe('claimMatchesCall', () => {
  it('matches a 3CX card claim on the number, although its call id is the card’s', () => {
    // The card knows the PBX's live call id; the ledger id is a hash of the
    // finished call. They never match, so the number and the window do.
    expect(claimMatchesCall(claim({ provider_call_id: '1834' }), call)).toBe('number');
  });

  it('takes an exact provider call id as proof', () => {
    expect(claimMatchesCall(claim({ provider: 'yeastar', provider_call_id: call.providerCallId }), {
      ...call,
      provider: 'yeastar',
    })).toBe('exact');
  });

  it('matches a link claim with no provider against whichever provider journaled the call', () => {
    expect(claimMatchesCall(claim({ provider: MANUAL_CALL_PROVIDER, source: 'link' }), call)).toBe('number');
    expect(claimMatchesCall(claim({ provider: MANUAL_CALL_PROVIDER }), { ...call, provider: 'yeastar' })).toBe('number');
  });

  it('never crosses providers otherwise', () => {
    expect(claimMatchesCall(claim({ provider: 'yeastar' }), call)).toBeNull();
  });

  it('matches the number on either end of the call', () => {
    expect(claimMatchesCall(claim(), { ...call, phoneNumbers: [null, '+15551234567'] })).toBe('number');
    expect(claimMatchesCall(claim(), { ...call, phoneNumbers: ['+15559999999'] })).toBeNull();
  });

  it('refuses a call outside the window, so the same caller’s next call is not consumed', () => {
    const later = new Date(Date.parse(ringAt) + CLAIM_CALL_WINDOW_MS + 1_000).toISOString();
    expect(claimMatchesCall(claim(), { ...call, startedAt: later })).toBeNull();
    const inside = new Date(Date.parse(ringAt) + CLAIM_CALL_WINDOW_MS - 1_000).toISOString();
    expect(claimMatchesCall(claim(), { ...call, startedAt: inside })).toBe('number');
  });

  it('needs a number and a start time to match on the number', () => {
    expect(claimMatchesCall(claim({ phone_number_e164: null }), call)).toBeNull();
    expect(claimMatchesCall(claim(), { ...call, startedAt: null })).toBeNull();
  });

  it('still matches when the technician opened the screen long into the call', () => {
    // The window is clock-skew tolerance between the claim's ring time and the
    // call's start — not a deadline for the technician. The quick screen is
    // routinely opened minutes in (or from the wrap-up card after hangup), so
    // what it must carry is the call's ring time, through the link the card
    // builds. Taking "now" instead is what silently stopped suppression after
    // five minutes and minted a second ticket for one call.
    const href = buildQuickCallHref({
      number: '+15551234567',
      ringAt,
      claim: true,
    });
    const openedAt = Date.parse(ringAt) + 7 * 60_000;
    const carried = parseQuickCallRingAt(
      new URL(`https://example.test${href}`).searchParams.get('ringAt'),
      openedAt,
    );
    expect(carried).toBe(ringAt);
    expect(claimMatchesCall(claim({ ring_at: carried, created_at: new Date(openedAt).toISOString() }), call))
      .toBe('number');

    // What the old path stored — the moment the screen opened — finds nothing.
    expect(
      claimMatchesCall(
        claim({ ring_at: new Date(openedAt).toISOString(), created_at: new Date(openedAt).toISOString() }),
        call,
      ),
    ).toBeNull();
  });
});

describe('claimAlreadyFiled', () => {
  const linkClaim = claim({ ticket_id: 'ticket-1', status: 'linked' });

  it('does not count the chosen ticket’s older call history', () => {
    // "Link this call to that ticket" is the common case, and a ticket worth
    // linking to usually has calls on it already. Counting those as proof
    // would hide the claim from ingestion: the automatic ticket would add a
    // second one and this call would never reach the ticket the agent chose.
    expect(
      claimAlreadyFiled(linkClaim, [
        {
          provider: '3cx',
          providerCallId: 'yesterday',
          phoneNumbers: ['+15551234567', null],
          startedAt: '2026-12-10T09:00:00.000Z',
        },
        {
          provider: '3cx',
          providerCallId: 'another-caller',
          phoneNumbers: ['+15559999999', null],
          startedAt: '2026-12-11T09:00:05.000Z',
        },
      ]),
    ).toBe(false);
  });

  it('counts the call it was already filed on, so the next call is not filed too', () => {
    expect(claimAlreadyFiled(linkClaim, [call])).toBe(true);
  });

  it('is false with nothing filed at all', () => {
    expect(claimAlreadyFiled(linkClaim, [])).toBe(false);
  });
});

/**
 * Two tabs, or two agents of one ring group, pressing "New ticket" in the same
 * instant. Both read no claim and both insert; one insert hits the partial
 * unique index. The loser must end up holding the winner's claim, because a
 * caller with no claim at all writes the second ticket for that call — the one
 * thing claims exist to prevent.
 */
describe('openCallTicketClaim', () => {
  const opening = {
    tenantId: 't-1',
    provider: 'yeastar',
    providerCallId: 'call-9',
    phoneNumberE164: '+15551234567',
    userId: 'u-2',
    knex: {},
  };

  beforeEach(() => {
    hoisted.state.rows = [];
    hoisted.state.hidden.clear();
    hoisted.state.inserts = 0;
    hoisted.state.insertError = null;
  });

  function winnerCommitsLate(): any {
    const winner = {
      tenant: 't-1',
      claim_id: 'claim-winner',
      provider: 'yeastar',
      provider_call_id: 'call-9',
      phone_number_e164: '+15551234567',
      status: 'pending',
      user_id: 'u-1',
      client_id: 'client-1',
      contact_id: null,
      ticket_id: null,
      ring_at: ringAt,
      created_at: ringAt,
      expires_at: '2026-12-11T09:30:00.000Z',
    };
    hoisted.state.rows.push(winner);
    // Committed after this attempt's read began, so only the index can see it.
    hoisted.state.hidden.add(winner);
    return winner;
  }

  it('joins the claim that won the race instead of leaving the loser with none', async () => {
    const winner = winnerCommitsLate();

    const joined = await openCallTicketClaim(opening);

    expect(joined.claim_id).toBe('claim-winner');
    // One call, one claim: the retry read the winner rather than inserting again.
    expect(hoisted.state.rows).toHaveLength(1);
    expect(hoisted.state.inserts).toBe(1);
    // And it is now the claim of whoever is writing the ticket, as re-opening
    // an existing claim always is.
    expect(winner.user_id).toBe('u-2');
  });

  it('keeps the party the winning claim already carries', async () => {
    const winner = winnerCommitsLate();

    const joined = await openCallTicketClaim(opening);

    // The agent who picked the caller is not overruled by a tab that named nobody.
    expect(joined.client_id).toBe('client-1');
    expect(winner.client_id).toBe('client-1');
  });

  it('lets a failure that is not the race through, unretried', async () => {
    hoisted.state.insertError = Object.assign(new Error('relation missing'), { code: '42P01' });

    await expect(openCallTicketClaim(opening)).rejects.toThrow('relation missing');
    expect(hoisted.state.inserts).toBe(1);
  });

  it('does not retry a call the index does not cover', async () => {
    // No provider call id (3CX, or the softphone link): nothing to re-read, so
    // a conflict there is a real failure and must not be mistaken for the race.
    hoisted.state.insertError = Object.assign(new Error('duplicate key'), { code: '23505' });

    await expect(openCallTicketClaim({ ...opening, providerCallId: null })).rejects.toThrow('duplicate key');
    expect(hoisted.state.inserts).toBe(1);
  });
});
