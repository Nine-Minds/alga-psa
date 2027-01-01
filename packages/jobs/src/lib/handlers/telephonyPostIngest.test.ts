import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The auto-ticket tail decides whether a call gets a ticket at all. The rule
 * that matters most here is the one nobody asked for: a tenant that has only
 * ever used the on/off toggle must keep getting a ticket for every matched
 * call, with no silent change.
 */
const autoCreate = vi.hoisted(() => vi.fn(async () => ({ status: 'created' })));

vi.mock('@alga-psa/telephony', () => ({
  autoCreateTicketForCall: autoCreate,
}));

import {
  autoTicketCallKind,
  autoTicketPolicyAllows,
  runTelephonyAutoTicketTail,
} from './telephonyPostIngest';

const ingested = { status: 'ingested', created: true, matchStatus: 'matched', callRecordId: 'call-record-1' };

function deps(overrides: Partial<Parameters<typeof runTelephonyAutoTicketTail>[2]> = {}) {
  return {
    getAutoCreateTickets: vi.fn(async () => true),
    getTicketDefaults: vi.fn(async () => ({ boardId: 'board-1', statusId: 'status-1' })),
    getPriorityForBoard: vi.fn(async () => 'priority-1'),
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('autoTicketCallKind', () => {
  it('reads the canonical direction as the kind an admin ticks', () => {
    expect(autoTicketCallKind('inbound')).toBe('answered_incoming');
    expect(autoTicketCallKind('outbound')).toBe('outgoing');
    expect(autoTicketCallKind('missed')).toBe('missed');
    expect(autoTicketCallKind(null)).toBe('answered_incoming');
  });
});

describe('autoTicketPolicyAllows', () => {
  it('null is every matched call — what the toggle alone has always meant', () => {
    for (const direction of ['inbound', 'outbound', 'missed']) {
      expect(autoTicketPolicyAllows(null, direction)).toBe(true);
      expect(autoTicketPolicyAllows(undefined, direction)).toBe(true);
    }
  });

  it('an empty list is a deliberate none', () => {
    expect(autoTicketPolicyAllows([], 'inbound')).toBe(false);
    expect(autoTicketPolicyAllows([], 'missed')).toBe(false);
  });

  it('each kind is its own choice', () => {
    expect(autoTicketPolicyAllows(['answered_incoming'], 'inbound')).toBe(true);
    expect(autoTicketPolicyAllows(['answered_incoming'], 'missed')).toBe(false);
    expect(autoTicketPolicyAllows(['missed'], 'missed')).toBe(true);
    expect(autoTicketPolicyAllows(['outgoing'], 'outbound')).toBe(true);
    expect(autoTicketPolicyAllows(['outgoing'], 'inbound')).toBe(false);
  });
});

describe('runTelephonyAutoTicketTail', () => {
  it('only a freshly ingested, matched call may mint a ticket', async () => {
    await runTelephonyAutoTicketTail('tenant-1', { ...ingested, created: false }, deps());
    await runTelephonyAutoTicketTail('tenant-1', { ...ingested, matchStatus: 'ambiguous' }, deps());
    await runTelephonyAutoTicketTail('tenant-1', { ...ingested, callRecordId: undefined }, deps());
    expect(autoCreate).not.toHaveBeenCalled();
  });

  it('respects the tenant toggle before anything else is even read', async () => {
    const d = deps({ getAutoCreateTickets: vi.fn(async () => false) });
    await runTelephonyAutoTicketTail('tenant-1', ingested, d);
    expect(autoCreate).not.toHaveBeenCalled();
    expect(d.getTicketDefaults).not.toHaveBeenCalled();
  });

  it('an existing tenant with no call-kind policy behaves exactly as before', async () => {
    const d = deps({ getAutoTicketCallKinds: vi.fn(async () => null) });
    for (const direction of ['inbound', 'outbound', 'missed']) {
      await runTelephonyAutoTicketTail('tenant-1', ingested, d, direction);
    }
    expect(autoCreate).toHaveBeenCalledTimes(3);
  });

  it('a tenant that never grew the policy at all (no reader) behaves as before', async () => {
    await runTelephonyAutoTicketTail('tenant-1', ingested, deps(), 'missed');
    expect(autoCreate).toHaveBeenCalledTimes(1);
  });

  it('filters by the kind of call once a policy exists', async () => {
    const d = deps({ getAutoTicketCallKinds: vi.fn(async () => ['answered_incoming']) });
    await runTelephonyAutoTicketTail('tenant-1', ingested, d, 'inbound');
    expect(autoCreate).toHaveBeenCalledTimes(1);

    await runTelephonyAutoTicketTail('tenant-1', ingested, d, 'missed');
    await runTelephonyAutoTicketTail('tenant-1', ingested, d, 'outbound');
    expect(autoCreate).toHaveBeenCalledTimes(1);
  });

  it('passes the resolved defaults through', async () => {
    await runTelephonyAutoTicketTail('tenant-1', ingested, deps(), 'inbound');
    expect(autoCreate).toHaveBeenCalledWith({
      tenantId: 'tenant-1',
      callRecordId: 'call-record-1',
      defaults: { boardId: 'board-1', statusId: 'status-1', priorityId: 'priority-1' },
    });
  });
});
