import { afterEach, describe, expect, it, vi } from 'vitest';
import { registerCapabilityParticipation } from '@alga-psa/core/capability';
import { snapshotCapabilityRegistry } from '@alga-psa/core/capability/testing';
import {
  admitTicketConversationInbound,
  registerTicketConversationInboundMatcher,
  type TicketConversationInboundMatcher,
} from '../ticketConversationInboundAdmission';

const tenantId = 'tenant';
const input: Parameters<typeof admitTicketConversationInbound>[0] = {
  tenantId,
  providerId: 'provider',
  mailbox: { address: 'support@example.com', conversationReplyAcceptedAt: null },
  options: {},
  emailData: {
    id: 'vendor@example.com',
    tenant: tenantId,
    provider: 'imap',
    providerId: 'provider',
    receivedAt: '2026-12-27T00:00:00Z',
    from: { email: 'vendor@example.com' },
    to: [{ email: 'support@example.com' }],
    subject: 'Re: [Ticket #123] tc1:subject-only',
    body: { text: 'Ordinary reply' },
    references: ['<external@example.com>'],
  },
};

const held = { outcome: 'quarantined', reason: 'conversation_reply_unserved' };
const notOurs = { outcome: 'not_ours' } as const;

describe('conversation inbound admission', () => {
  const restoreCapability = snapshotCapabilityRegistry();
  let unregister: (() => void) | undefined;

  afterEach(() => {
    unregister?.();
    unregister = undefined;
    restoreCapability();
    vi.unstubAllEnvs();
  });

  it('does not resolve service participation or matcher eligibility on ordinary mail', async () => {
    // The participation resolver is S5's SQL boundary, even when a matcher is registered.
    vi.stubEnv('CAPABILITY_CACHE_TTL_MS', '0');
    const participate = vi.fn(async () => new Set([tenantId]));
    const eligible = vi.fn(async () => true);
    const match = vi.fn(async () => notOurs);
    registerCapabilityParticipation('ticket-conversations', participate);
    unregister = registerTicketConversationInboundMatcher({ isTenantEligible: eligible, match });

    expect(await admitTicketConversationInbound(input)).toEqual(notOurs);
    expect(participate).not.toHaveBeenCalled();
    expect(eligible).not.toHaveBeenCalled();
    expect(match).not.toHaveBeenCalled();
  });

  it.each([
    { body: { text: '[ALGA-REPLY-TOKEN native-valid]\n[ALGA-REPLY-TOKEN tc1:?!]' } },
    { body: { text: 'tc1:' } },
    { body: { text: '', html: '<div data-alga-reply-token="tc1:forged"></div>' } },
    { inReplyTo: '<external@test> <rfc822:ALGA-TC1.opaque@SENDING.test>' },
    { headers: { References: '<external@test>\r\n<alga-tc1.opaque@untrusted.test>' } },
  ])('quarantines evidence without a matcher (%j)', async (patch) => {
    expect(await admitTicketConversationInbound({ ...input, emailData: { ...input.emailData, ...patch } })).toEqual(held);
  });

  it('serves existing participants without consulting rollout, and denies downgraded or killed tenants', async () => {
    vi.stubEnv('CAPABILITY_CACHE_TTL_MS', '0');
    vi.stubEnv('FORCE_CAPABILITIES', '');
    const participate = vi.fn(async () => new Set([tenantId]));
    const eligible = vi.fn(async () => true);
    const match = vi.fn<TicketConversationInboundMatcher['match']>()
      .mockResolvedValueOnce(notOurs)
      .mockResolvedValueOnce({ outcome: 'conversation_accepted' })
      .mockResolvedValueOnce({ outcome: 'quarantined', reason: 'conversation_reply_unserved' });
    registerCapabilityParticipation('ticket-conversations', participate);
    unregister = registerTicketConversationInboundMatcher({ isTenantEligible: eligible, match });
    const stamped = { ...input, mailbox: { ...input.mailbox, conversationReplyAcceptedAt: new Date() } };

    expect(await admitTicketConversationInbound(stamped)).toEqual(notOurs);
    expect(await admitTicketConversationInbound(stamped)).toEqual({ outcome: 'conversation_accepted' });
    expect(await admitTicketConversationInbound(stamped)).toEqual(held);
    eligible.mockResolvedValue(false);
    expect(await admitTicketConversationInbound(stamped)).toEqual(held);
    participate.mockResolvedValue(new Set());
    expect(await admitTicketConversationInbound(stamped)).toEqual(held);
    vi.stubEnv('FORCE_CAPABILITIES', 'ticket-conversations:off');
    expect(await admitTicketConversationInbound(stamped)).toEqual(held);
    expect(match).toHaveBeenCalledTimes(3);
    expect(eligible).toHaveBeenCalledTimes(4);
    expect(participate).toHaveBeenCalledTimes(5);
  });
});
