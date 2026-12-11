import { describe, expect, it } from 'vitest';
import {
  claimMatchesCall,
  CLAIM_CALL_WINDOW_MS,
  MANUAL_CALL_PROVIDER,
  type CallTicketClaimRow,
} from './callTicketClaims';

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
});
