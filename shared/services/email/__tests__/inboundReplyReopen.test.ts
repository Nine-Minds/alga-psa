import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  calls: [] as string[],
  decide: vi.fn(),
  rateLimit: vi.fn(),
  explicitStatus: vi.fn(),
  defaultStatusId: vi.fn(),
}));
vi.mock('../inboundReplyAcknowledgementDecider', () => ({
  resolveInboundReplyAcknowledgementDecider: async () => ({ decide: mocks.decide }),
}));
vi.mock('../inboundReopenRateLimiter', () => ({ checkInboundReopenRateLimit: mocks.rateLimit }));
vi.mock('../tenantAdminTransaction', () => ({
  withTenantAdminTransaction: async (_tenant: string, callback: any) => callback({}, {
    table: () => ({ select: () => ({ where: () => ({ first: mocks.explicitStatus }) }) }),
  }),
}));
vi.mock('../../../models/ticketModel', () => ({ TicketModel: { getDefaultStatusId: mocks.defaultStatusId } }));

import { decideInboundReplyReopen, type InboundReplyReopenPolicyContext } from '../inboundReplyReopen';

const closedAt = '2026-01-01T00:00:00.000Z';
const insideCutoff = '2026-01-01T01:00:00.000Z';
const pastCutoff = '2026-01-03T00:00:00.000Z';

function policy(overrides: Partial<InboundReplyReopenPolicyContext> = {}): InboundReplyReopenPolicyContext {
  return {
    ticketId: 'ticket', boardId: 'board', statusId: 'closed', statusIsClosed: true, ticketIsClosed: true, closedAt,
    inboundReplyReopenEnabled: true, inboundReplyReopenCutoffHours: 24, inboundReplyReopenStatusId: 'explicit',
    inboundReplyAiAckSuppressionEnabled: true, clientId: null, contactId: null, attributes: null, ...overrides,
  };
}

type Params = Parameters<typeof decideInboundReplyReopen>[0];
const decide = (overrides: Partial<Params> = {}) => decideInboundReplyReopen({
  tenantId: 'tenant', ticketId: 'ticket', policy: policy(), sideEnabled: true, receivedAt: insideCutoff,
  automaticMail: false, automated: false, senderIsInternal: false, reply: { subject: 'Re: help', text: 'Still broken' }, ...overrides,
});

beforeEach(() => {
  mocks.calls.length = 0;
  mocks.decide.mockReset().mockImplementation(async () => {
    mocks.calls.push('acknowledgement');
    return { decision: 'NOT_ACK', source: 'ee_ai', attempted: true, reason: 'ai_classified' };
  });
  mocks.rateLimit.mockReset().mockImplementation(async () => {
    mocks.calls.push('rate_limit');
    return { allowed: true, count: 1, limit: 3, windowSeconds: 3600 };
  });
  mocks.explicitStatus.mockReset().mockImplementation(async () => {
    mocks.calls.push('target');
    return { status_id: 'explicit', is_closed: false };
  });
  mocks.defaultStatusId.mockReset().mockResolvedValue('default');
});

describe('decideInboundReplyReopen', () => {
  it('reopens a candidate after the acknowledgment check, the rate limit and the target status, in that order', async () => {
    await expect(decide()).resolves.toMatchObject({
      result: 'reopen', target: { statusId: 'explicit', source: 'explicit' },
      acknowledgement: { decision: 'NOT_ACK' }, rateLimit: { allowed: true },
    });
    expect(mocks.calls).toEqual(['acknowledgement', 'rate_limit', 'target']);
    expect(mocks.decide).toHaveBeenCalledWith({
      tenantId: 'tenant', boardId: 'board', ticketId: 'ticket', subject: 'Re: help', text: 'Still broken',
    });
  });

  // Each row also trips every later rule, so the result shows which one is checked first.
  const everything = { sideEnabled: false, receivedAt: pastCutoff, automaticMail: true, automated: true };
  it.each<[string, Partial<Params>]>([
    ['ticket_open', { ...everything, policy: policy({ ticketIsClosed: false, inboundReplyReopenEnabled: false }) }],
    ['reopen_disabled', { ...everything, policy: policy({ inboundReplyReopenEnabled: false }) }],
    ['side_disabled', everything],
    // Automatic mail is recorded however late it is.
    ['automated', { receivedAt: pastCutoff, automaticMail: true, automated: true, senderIsInternal: true }],
    // The broader signals (list, bulk) do not hold back a late reply a person may have sent.
    ['past_cutoff', { receivedAt: pastCutoff, automated: true }],
    ['automated', { automated: true, senderIsInternal: true }],
  ])('stops at %s without calling anything', async (result, overrides) => {
    await expect(decide(overrides)).resolves.toEqual({ result });
    expect(mocks.calls).toEqual([]);
  });

  it('leaves an acknowledged reply closed without counting a reopen attempt', async () => {
    mocks.decide.mockResolvedValue({ decision: 'ACK' });
    await expect(decide()).resolves.toMatchObject({ result: 'acknowledgement' });
    expect(mocks.rateLimit).not.toHaveBeenCalled();
  });

  it('uses a classification the caller already made', async () => {
    await expect(decide({ acknowledgement: { decision: 'ACK' } as any })).resolves.toMatchObject({ result: 'acknowledgement' });
    expect(mocks.decide).not.toHaveBeenCalled();
  });

  it.each<[string, Partial<Params>]>([
    ['an internal sender', { senderIsInternal: true }],
    ['a board without acknowledgment suppression', { policy: policy({ inboundReplyAiAckSuppressionEnabled: false }) }],
  ])('skips the acknowledgment check for %s', async (_label, overrides) => {
    await expect(decide(overrides)).resolves.toMatchObject({ result: 'reopen' });
    expect(mocks.decide).not.toHaveBeenCalled();
    expect(mocks.calls).toEqual(['rate_limit', 'target']);
  });

  it('stops at the rate limit before looking for a status', async () => {
    mocks.rateLimit.mockResolvedValue({ allowed: false, count: 4, limit: 3, windowSeconds: 3600 });
    await expect(decide()).resolves.toMatchObject({ result: 'rate_limited', rateLimit: { count: 4 } });
    expect(mocks.explicitStatus).not.toHaveBeenCalled();
  });

  it('falls back to the board default status, and reports a board without one', async () => {
    mocks.explicitStatus.mockResolvedValue({ status_id: 'explicit', is_closed: true });
    await expect(decide()).resolves.toMatchObject({
      result: 'reopen', target: { statusId: 'default', source: 'board_default' },
    });
    mocks.defaultStatusId.mockResolvedValue(null);
    const unusable = await decide();
    expect(unusable.result).toBe('no_open_status');
    expect(unusable.target).toBeUndefined();
  });
});
