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

function multipartReply(html: string) {
  return { ...input, emailData: { ...input.emailData, body: { text: 'Ordinary reply', html } } };
}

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

    expect(await admitTicketConversationInbound(multipartReply('<p>An <em>ordinary</em> reply.</p>'))).toEqual(notOurs);
    expect(participate).not.toHaveBeenCalled();
    expect(eligible).not.toHaveBeenCalled();
    expect(match).not.toHaveBeenCalled();
  });

  it.each([
    ['inline formatting', '[ALGA-REPLY-TOKEN <span>tc1</span>:abcdefgh1234]'],
    ['named colon', '[ALGA-REPLY-TOKEN tc1&colon;abcdefgh1234]'],
    ['standalone inline token', '<p><strong>tc</strong><em>1</em>&colon;abcdefgh1234</p>'],
    ['hidden comment', '<!-- alga:reply-token: tc1:abcdefgh1234 -->'],
    ['encoded unquoted attribute', '<div data-alga-reply-token=tc1&colon;abcdefgh1234></div>'],
    ['encoded HTML attribute', '<html data-alga-reply-token="tc1&colon;abcdefgh1234"><body>Reply</body></html>'],
    ['encoded head attribute', '<html><head data-alga-reply-token="tc1&#x3a;abcdefgh1234"></head><body>Reply</body></html>'],
    ['encoded body attribute', '<html><body data-alga-reply-token="tc1&#58;abcdefgh1234">Reply</body></html>'],
  ])('holds multipart mail with %s', async (_name, html) => {
    expect(await admitTicketConversationInbound(multipartReply(html))).toEqual(held);
  });

  it.each([
    '[ALGA-REPLY-TOKEN <span>tc1</span> : example]',
    '<div>[ALGA-REPLY-TOKEN tc1</div><div>:example]</div>',
    '<div>[ALGA-REPLY-TOKEN tc1<br>:example]</div>',
    '<table><tr><td>[ALGA-REPLY-TOKEN tc1</td><td>:example]</td></tr></table>',
    '<p>tc1&amp;colon;example</p>',
    '<p>data-alga-reply-token="tc1&colon;example"</p>',
    '<html><body other-data-alga-reply-token="tc1&colon;example">Reply</body></html>',
    '<!-- <html data-alga-reply-token="tc1&colon;example"> -->',
    '<html data-alga-reply-token="tc1&amp;colon;example"><body>Reply</body></html>',
  ])('keeps ordinary HTML whitespace and boundaries (%s)', async (html) => {
    expect(await admitTicketConversationInbound(multipartReply(html))).toEqual(notOurs);
  });

  it.each([
    { body: { text: '[ALGA-REPLY-TOKEN native-valid]\n[ALGA-REPLY-TOKEN tc1:?!]' } },
    { body: { text: 'tc1:' } },
    { body: { text: '', html: '<div data-alga-reply-token="tc1:forged"></div>' } },
    { inReplyTo: '<external@test> <rfc822:ALGA-TC1.opaque@SENDING.test>' },
    { headers: { References: '<external@test>\r\n<alga-tc1.opaque@untrusted.test>' } },
  { id: '<alga-tc1.unknown@untrusted.test>' },
  ])('quarantines evidence without a matcher (%j)', async (patch) => {
    expect(await admitTicketConversationInbound({ ...input, emailData: { ...input.emailData, ...patch } })).toEqual(held);
  });

  it('passes every token marker and normalized reference to the matcher', async () => {
    registerCapabilityParticipation('ticket-conversations', async () => new Set([tenantId]));
    const match = vi.fn(async () => notOurs);
    unregister = registerTicketConversationInboundMatcher({ isTenantEligible: async () => true, match });
    const reply = multipartReply(
      '<p>[ALGA-REPLY-TOKEN tc1&colon;inline]</p>'
      + '<div data-alga-reply-token="tc1:attribute"></div><!-- alga:reply-token: tc1:comment -->',
    );
    await admitTicketConversationInbound({
      ...reply, replyToken: 'tc1:selected',
      emailData: {
        ...reply.emailData, inReplyTo: '<Vendor@UPPER.TEST>',
        headers: { references: '<alga-tc1.issued@TEST.EXAMPLE>\n<Hidden@UPPER.TEST>' },
        body: { ...reply.emailData.body, text: '[ALGA-REPLY-TOKEN tc1:malformed?!]' },
      },
    });
    expect(match).toHaveBeenCalledOnce();
    expect(match).toHaveBeenCalledWith(expect.objectContaining({
      tokenCandidates: expect.arrayContaining([
        'tc1:malformed?!', 'tc1:inline', 'tc1:attribute', 'tc1:comment', 'tc1:selected',
      ]),
      referenceIds: expect.arrayContaining(['Vendor@upper.test', 'alga-tc1.issued@test.example', 'Hidden@upper.test']),
    }));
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
    const stamped = { ...input, replyToken: 'tc1:example', mailbox: { ...input.mailbox, conversationReplyAcceptedAt: new Date() } };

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
