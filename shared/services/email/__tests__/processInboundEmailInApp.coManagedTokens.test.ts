import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { coManagedDeliverySeam, coManagedInboundCommentSeam, coManagedInboundOperationId } from '../../../lib/coManagedDelivery';

/**
 * CM L5 inbound token matrix. A psa (native) token never consults the seam; cm2:/cm1: tokens do.
 * Providers are stubbed on the real seams; the capability gate is mocked to serve the tenant.
 */
const found = { ticketId: 'ticket-1', commentId: null as string | null, metadata: {} as unknown };
const findTicketByReplyTokenMock = vi.fn();
const findTicketByEmailThreadMock = vi.fn();
const createCommentFromEmailMock = vi.fn();
const findContactByEmailMock = vi.fn();
const upsertTicketWatchListRecipientsMock = vi.fn(async (..._args: unknown[]) => ({ updated: false, watchList: [] }));
const servesMock = vi.fn(async () => ({ served: true }));
const threadRow: { value: unknown } = { value: undefined };
const parsed: { tokens: Record<string, string>; sanitizedText?: string; sanitizedHtml?: string } = { tokens: {} };

vi.mock('@alga-psa/core/capability', () => ({ serves: (...a: unknown[]) => (servesMock as any)(...a), admits: async () => ({ admitted: true }) }));
function qb(first: unknown) {
  const b: any = {};
  for (const m of ['select', 'where', 'whereNotNull', 'whereIn', 'andWhereRaw', 'whereRaw', 'orderBy']) b[m] = vi.fn().mockReturnThis();
  b.andWhere = vi.fn((arg: unknown) => { if (typeof arg === 'function') (arg as any).call({ whereRaw: vi.fn().mockReturnThis(), orWhereRaw: vi.fn().mockReturnThis() }); return b; });
  b.first = vi.fn().mockResolvedValue(first);
  b.then = (res: any, rej: any) => Promise.resolve([]).then(res, rej);
  return b;
}
vi.mock('@alga-psa/db', () => ({
  withAdminTransaction: async (cb: any) => cb(vi.fn((table: string) => {
    if (table === 'comment_threads') return qb(threadRow.value);
    if (['comments', 'tickets as t', 'comments as c', 'email_sending_logs', 'tickets', 'statuses', 'boards'].includes(table)) return qb(undefined);
    throw new Error(`Unexpected table in unit test: ${table}`);
  })),
  tenantDb: (conn: any, tenant: string) => ({ table: (table: string) => conn(table).where({ tenant }) }),
}));
vi.mock('../../../workflow/actions/emailWorkflowActions', () => ({
  parseEmailReplyBody: async () => ({ sanitizedText: parsed.sanitizedText ?? 'the reply', sanitizedHtml: parsed.sanitizedHtml, confidence: 1, strategy: 'plain', appliedHeuristics: [], warnings: [], tokens: parsed.tokens }),
  findTicketByReplyToken: (...a: unknown[]) => findTicketByReplyTokenMock(...a),
  findTicketByEmailThread: (...a: unknown[]) => findTicketByEmailThreadMock(...a),
  resolveInboundTicketDefaults: async () => null, resolveEffectiveInboundTicketDefaults: async () => null,
  findContactByEmail: (...a: unknown[]) => findContactByEmailMock(...a), findInboundEmailDomainMapping: async () => null, createContactForInboundSender: async () => null,
  findValidClientPrimaryContactId: async () => null, findEmailProviderMailboxAddress: async () => 'support@example.com',
  upsertTicketWatchListRecipients: (...a: unknown[]) => upsertTicketWatchListRecipientsMock(...a), createTicketFromEmail: async () => ({ ticket_id: 'new', ticket_number: 'T' }),
  createCommentFromEmail: (...a: unknown[]) => createCommentFromEmailMock(...a), processEmailAttachment: async () => ({ success: true }),
}));
vi.mock('../processInboundEmailArtifacts', () => ({ processInboundEmailArtifactsBestEffort: async () => undefined }));
// Every co-managed refusal must reach the single quarantine surfacing call (alga-2026-0003119).
const surfaceQuarantineMock = vi.fn(async (..._args: unknown[]) => undefined);
vi.mock('../inboundQuarantine', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../inboundQuarantine')>()),
  surfaceInboundQuarantine: (...a: unknown[]) => surfaceQuarantineMock(...a),
}));
function expectSurfaced(reason: string) {
  expect(surfaceQuarantineMock).toHaveBeenCalledTimes(1);
  expect(surfaceQuarantineMock).toHaveBeenCalledWith(expect.objectContaining({
    tenant: 'tenant-1', providerId: 'p1', messageId: 'msg-1', reason, ticketId: 'ticket-1', matchedBy: 'reply_token',
  }));
}

const writes: any[] = [];
const acks: any[] = [];
let admission: any;
const admitSpy = vi.fn(async () => admission);

function email(overrides: Record<string, unknown> = {}) {
  return {
    id: 'msg-1', provider: 'google', providerId: 'p1', tenant: 'tenant-1', receivedAt: '2026-10-30T00:00:00.000Z',
    from: { email: 'Agent@MSP.test', name: 'Agent' }, to: [{ email: 'support@example.com' }], subject: 'Re: ticket', body: { text: 'the reply' },
    attachments: [], headers: { 'authentication-results': 'mx; spf=pass smtp.mailfrom=msp.test' }, inReplyTo: '<thread@x>', ...overrides,
  } as any;
}
async function inbound(token: string, overrides: Record<string, unknown> = {}, options: Record<string, unknown> = {}) {
  parsed.tokens = { conversationToken: token };
  const { processInboundEmailInApp } = await import('../processInboundEmailInApp');
  return processInboundEmailInApp({ tenantId: 'tenant-1', providerId: 'p1', emailData: email(overrides) }, options);
}

describe('inbound reply token matrix (CM L5)', () => {
  beforeEach(() => {
    vi.clearAllMocks(); writes.length = 0; acks.length = 0; servesMock.mockResolvedValue({ served: true });
    parsed.sanitizedText = undefined; parsed.sanitizedHtml = undefined;
    coManagedDeliverySeam.reset(); coManagedInboundCommentSeam.reset();
    coManagedDeliverySeam.register(() => ({ admitReplyToken: admitSpy } as any));
    coManagedInboundCommentSeam.register(() => ({
      write: async (input: any) => { writes.push(input); return { commentId: 'cm-comment' }; },
      acknowledgeRefusal: async (input: any) => { acks.push(input); },
    }));
    findTicketByReplyTokenMock.mockResolvedValue(found);
    findTicketByEmailThreadMock.mockResolvedValue(null);
    createCommentFromEmailMock.mockResolvedValue('native-comment');
    findContactByEmailMock.mockResolvedValue(null);
    upsertTicketWatchListRecipientsMock.mockClear();
  });
  afterEach(() => { coManagedDeliverySeam.reset(); coManagedInboundCommentSeam.reset(); });

  it('cm2 shared_it reply lands in Shared IT with the admitted actor, thread and a deterministic operation id', async () => {
    admission = { admitted: true, audience: 'shared_it', relationshipId: 'rel', threadId: 'thr', ticketId: 'ticket-1', parentCommentId: null, actor: { tenant: 'msp', userId: 'u1' } };
    const result = await inbound('cm2:abc');
    expect(result).toMatchObject({ outcome: 'replied', commentId: 'cm-comment' });
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({ audience: 'shared_it', threadId: 'thr', actor: { tenant: 'msp', userId: 'u1' }, text: 'the reply',
      operationId: coManagedInboundOperationId('tenant-1', 'ticket-1', 'msg-1') });
    expect(createCommentFromEmailMock).not.toHaveBeenCalled();
  });

  it('an HTML-only reply reaches the writer as its visible text, not as an empty comment', async () => {
    // A successful parse of HTML-only mail returns an empty string, never undefined, so the
    // old `??` fallback never reached the HTML projection and the writer — which inserts the
    // text verbatim — stored a wordless comment (alga-2026-0003353).
    admission = { admitted: true, audience: 'shared_it', relationshipId: 'rel', threadId: 'thr', ticketId: 'ticket-1', parentCommentId: null, actor: { tenant: 'msp', userId: 'u1' } };
    parsed.sanitizedText = '';
    parsed.sanitizedHtml = '<div>Approved, go ahead.</div>';
    const result = await inbound('cm2:abc', { body: { html: '<div>Approved, go ahead.</div>' } });
    expect(result).toMatchObject({ outcome: 'replied', commentId: 'cm-comment' });
    expect(writes).toHaveLength(1);
    expect(writes[0].text).toBe('Approved, go ahead.');
  });

  it('a duplicate inbound message yields the same operation id (the writer receipt makes it exactly-once)', async () => {
    admission = { admitted: true, audience: 'shared_it', relationshipId: 'rel', threadId: 'thr', ticketId: 'ticket-1', parentCommentId: null, actor: { tenant: 'msp', userId: 'u1' } };
    await inbound('cm2:abc'); await inbound('cm2:abc');
    expect(writes).toHaveLength(2);
    expect(writes[0].operationId).toBe(writes[1].operationId);
  });

  it('a requester reply (no actor) keeps the native writer, in the requester thread', async () => {
    admission = { admitted: true, audience: 'requester', relationshipId: 'rel', threadId: 'thr', ticketId: 'ticket-1', parentCommentId: null, requesterContactId: 'contact-1', requesterClientId: 'client-1' };
    await inbound('cm2:abc');
    expect(writes).toHaveLength(0);
    expect(createCommentFromEmailMock).not.toHaveBeenCalled();
  });

  it.each([
    ['missing resolved contact', null],
    ['different resolved contact', { contact_id: 'contact-2', user_type: 'contact', is_inactive: false, client_id: 'client-1' }],
    ['same contact moved to another client', { contact_id: 'contact-1', user_type: 'contact', is_inactive: false, client_id: 'client-2' }],
    ['inactive resolved contact', { contact_id: 'contact-1', user_type: 'contact', is_inactive: true, client_id: 'client-1' }],
    ['identity without active state', { contact_id: 'contact-1', user_type: 'contact', client_id: 'client-1' }],
  ])('requester admission followed by %s is stopped before comment effects', async (_label, resolvedContact) => {
    admission = { admitted: true, audience: 'requester', relationshipId: 'rel', threadId: 'thr', ticketId: 'ticket-1', parentCommentId: null, requesterContactId: 'contact-1', requesterClientId: 'client-1' };
    findContactByEmailMock.mockResolvedValue(resolvedContact);
    await inbound('cm2:abc', { headers: { 'authentication-results': 'mx; spf=pass smtp.mailfrom=msp.test' } });
    expect(createCommentFromEmailMock).not.toHaveBeenCalled();
    expect(upsertTicketWatchListRecipientsMock).not.toHaveBeenCalled();
    expect(writes).toHaveLength(0);
  });

  it('a forged From cannot become an anonymous comment even if admission returned a contact identity', async () => {
    admission = { admitted: true, audience: 'requester', relationshipId: 'rel', threadId: 'thr', ticketId: 'ticket-1', parentCommentId: null, requesterContactId: 'contact-1', requesterClientId: 'client-1' };
    findContactByEmailMock.mockResolvedValue({ contact_id: 'contact-1', user_type: 'contact', is_inactive: false, client_id: 'client-1' });
    findTicketByEmailThreadMock.mockResolvedValue({ ticketId: 'fallback-ticket' });
    const result = await inbound('cm2:abc', { headers: {} });
    expect(result).toMatchObject({ outcome: 'quarantined', reason: 'co_managed_token_refused' });
    expectSurfaced('co_managed_token_refused');
    expect(createCommentFromEmailMock).not.toHaveBeenCalled();
    expect(upsertTicketWatchListRecipientsMock).not.toHaveBeenCalled();
    expect(findTicketByEmailThreadMock).not.toHaveBeenCalled();
    expect(writes).toHaveLength(0);
  });

  it('requester admission completes through the native writer only for the same trusted active contact', async () => {
    admission = { admitted: true, audience: 'requester', relationshipId: 'rel', threadId: 'thr', ticketId: 'ticket-1', parentCommentId: null, requesterContactId: 'contact-1', requesterClientId: 'client-1' };
    findContactByEmailMock.mockResolvedValue({ contact_id: 'contact-1', user_type: 'contact', is_inactive: false, client_id: 'client-1' });
    await inbound('cm2:abc', { headers: { 'authentication-results': 'mx; spf=pass smtp.mailfrom=msp.test' } });
    expect(createCommentFromEmailMock).toHaveBeenCalledTimes(1);
    expect(createCommentFromEmailMock.mock.calls[0][0]).toMatchObject({ author_type: 'contact', contact_id: 'contact-1' });
    expect(writes).toHaveLength(0);
  });

  it('requester identity lookup errors retry without falling through to an available thread-header target', async () => {
    const { InboundRetryLaterError } = await import('../inboundRetryLaterError');
    admission = { admitted: true, audience: 'requester', relationshipId: 'rel', threadId: 'thr', ticketId: 'ticket-1', parentCommentId: null, requesterContactId: 'contact-1', requesterClientId: 'client-1' };
    findContactByEmailMock.mockRejectedValueOnce(new Error('identity store unavailable'));
    findTicketByEmailThreadMock.mockResolvedValue({ ticketId: 'fallback-ticket' });

    await expect(inbound('cm2:abc')).rejects.toBeInstanceOf(InboundRetryLaterError);
    expect(findTicketByEmailThreadMock).not.toHaveBeenCalled();
    expect(createCommentFromEmailMock).not.toHaveBeenCalled();
    expect(upsertTicketWatchListRecipientsMock).not.toHaveBeenCalled();
    expect(writes).toHaveLength(0);
  });

  it.each([
    ['cm1 legacy token', 'cm1:abc', 'legacy_token'],
    ['stale generation', 'cm2:abc', 'stale_generation'],
    ['non-participant', 'cm2:abc', 'not_participant'],
  ])('%s is refused: one acknowledgement, no comment', async (_n, token, reason) => {
    admission = { admitted: false, reason, acknowledge: true };
    const result = await inbound(token);
    expect(result).toMatchObject({ outcome: 'quarantined', reason: 'co_managed_token_refused' });
    expectSurfaced('co_managed_token_refused');
    expect(writes).toHaveLength(0);
    expect(createCommentFromEmailMock).not.toHaveBeenCalled();
    expect(acks).toHaveLength(1);
    expect(acks[0]).toMatchObject({ tenant: 'tenant-1', to: expect.stringMatching(/^agent@msp\.test$/i), ticketId: 'ticket-1', reason });
  });

  describe('sender authentication (the cm2 reply must not let a forged From act as an internal user)', () => {
    const PASS = 'mx; dmarc=pass header.from=msp.test';
    const SPF_ONLY = 'mx; spf=pass smtp.mailfrom=msp.test';

    it('passes internalAttributionTrusted=true when Authentication-Results satisfy allowsInternalSenderAttribution', async () => {
      admission = { admitted: true, audience: 'shared_it', relationshipId: 'rel', threadId: 'thr', ticketId: 'ticket-1', parentCommentId: null, actor: { tenant: 'msp', userId: 'u1' } };
      await inbound('cm2:abc', { headers: { 'authentication-results': PASS } });
      expect(admitSpy).toHaveBeenCalledWith('tenant-1', 'cm2:abc', expect.anything(), { email: 'agent@msp.test', internalAttributionTrusted: true, contactAttributionTrusted: false });
    });

    it.each([
      ['spf only (not enough for internal attribution)', { 'authentication-results': SPF_ONLY }],
      ['absent Authentication-Results', {}],
      ['failing dmarc', { 'authentication-results': 'mx; dmarc=fail header.from=msp.test' }],
    ])('passes internalAttributionTrusted=false for %s', async (_n, headers) => {
      admission = { admitted: false, reason: 'sender_unauthenticated', acknowledge: false };
      await inbound('cm2:abc', { headers });
      expect(admitSpy).toHaveBeenCalledWith('tenant-1', 'cm2:abc', expect.anything(), { email: 'agent@msp.test', internalAttributionTrusted: false, contactAttributionTrusted: _n.startsWith('spf only') });
    });

    it('sender_unauthenticated is quarantined (not inert): no write, no native fallthrough, no acknowledgement', async () => {
      admission = { admitted: false, reason: 'sender_unauthenticated', acknowledge: false };
      const result: any = await inbound('cm2:abc', { headers: {} }, { collectDiagnostics: true });
      expect(result).toMatchObject({ outcome: 'quarantined', reason: 'co_managed_sender_unauthenticated', ticketId: 'ticket-1', matchedBy: 'reply_token' });
      expectSurfaced('co_managed_sender_unauthenticated');
      expect(writes).toHaveLength(0);
      expect(acks).toHaveLength(0);
      expect(createCommentFromEmailMock).not.toHaveBeenCalled();
      expect(findTicketByEmailThreadMock).not.toHaveBeenCalled();
    });
  });

  it('an auto-reply to a refused token is not acknowledged (no mail loop)', async () => {
    admission = { admitted: false, reason: 'stale_generation', acknowledge: true };
    const result = await inbound('cm2:abc', { headers: { 'auto-submitted': 'auto-replied', 'authentication-results': 'mx; spf=pass' } });
    expect(result).toMatchObject({ outcome: 'quarantined' });
    expect(acks).toHaveLength(0);
    expect(writes).toHaveLength(0);
  });

  it('a malformed cm2 token falls back to thread headers: no comment through the token, no acknowledgement', async () => {
    admission = { admitted: false, reason: 'not_served', acknowledge: false };
    await inbound('cm2:garbage');
    expect(acks).toHaveLength(0);
    expect(writes).toHaveLength(0);
    expect(findTicketByEmailThreadMock).toHaveBeenCalled();
  });

  it('a native (psa) token never consults the seam', async () => {
    servesMock.mockClear();
    await inbound('9f1c2d3e-4b5a-4c6d-8e7f-1a2b3c4d5e6f');
    expect(admitSpy).not.toHaveBeenCalled();
    expect(servesMock).not.toHaveBeenCalled();
    expect(acks).toHaveLength(0);
  });

  describe('no co-managed provider registered in this process', () => {
    beforeEach(() => { coManagedDeliverySeam.reset(); coManagedInboundCommentSeam.reset(); });

    it.each(['cm2:abc', 'cm1:abc'])('a %s token is retried, never written natively, never treated as inert', async (token) => {
      const { InboundRetryLaterError } = await import('../inboundRetryLaterError');
      await expect(inbound(token)).rejects.toBeInstanceOf(InboundRetryLaterError);
      expect(createCommentFromEmailMock).not.toHaveBeenCalled();
      expect(findTicketByEmailThreadMock).not.toHaveBeenCalled();
      expect(writes).toHaveLength(0);
      expect(acks).toHaveLength(0);
    });

    it('an admitted reply with no inbound writer registered is retried, not handed to the native path', async () => {
      const { InboundRetryLaterError } = await import('../inboundRetryLaterError');
      admission = { admitted: true, audience: 'shared_it', relationshipId: 'rel', threadId: 'thr', ticketId: 'ticket-1', parentCommentId: null, actor: { tenant: 'msp', userId: 'u1' } };
      coManagedDeliverySeam.register(() => ({ admitReplyToken: admitSpy } as any));
      await expect(inbound('cm2:abc')).rejects.toBeInstanceOf(InboundRetryLaterError);
      expect(createCommentFromEmailMock).not.toHaveBeenCalled();
    });

    it('a native (psa) token still takes the native path with no provider (0 seam work)', async () => {
      await inbound('9f1c2d3e-4b5a-4c6d-8e7f-1a2b3c4d5e6f');
      expect(admitSpy).not.toHaveBeenCalled();
      expect(servesMock).not.toHaveBeenCalled();
    });

    it('a provider that says "not served" keeps the token inert: thread headers decide', async () => {
      coManagedDeliverySeam.register(() => ({ admitReplyToken: async () => ({ admitted: false, reason: 'not_served', acknowledge: false }) } as any));
      await inbound('cm2:garbage');
      expect(findTicketByEmailThreadMock).toHaveBeenCalled();
      expect(writes).toHaveLength(0);
    });
  });

  describe('the capability gate does not serve the tenant (seam resolves null)', () => {
    const cm2Meta = (threadId: string | null) => ({ namespace: 'cm', version: 2, relationshipId: 'rel', grantGeneration: 1, threadId });
    const verdict = (served: string) => ({ served: false, reasons: { admitted: 'not-evaluated', served } });
    beforeEach(() => { threadRow.value = undefined; found.metadata = {}; });
    afterEach(() => { found.metadata = {}; threadRow.value = undefined; });

    it.each(['resolver-unregistered', 'participation-error'])('(%s) is a boot/transient gap: retried, no write, no native path', async (reason) => {
      const { InboundRetryLaterError } = await import('../inboundRetryLaterError');
      servesMock.mockResolvedValue(verdict(reason) as any);
      found.metadata = cm2Meta('thr');
      await expect(inbound('cm2:abc')).rejects.toBeInstanceOf(InboundRetryLaterError);
      expect(createCommentFromEmailMock).not.toHaveBeenCalled();
      expect(findTicketByEmailThreadMock).not.toHaveBeenCalled();
      expect(writes).toHaveLength(0);
    });

    it('forced off + shared_it token: terminal quarantine, no writer called', async () => {
      servesMock.mockResolvedValue(verdict('forced-off') as any);
      found.metadata = cm2Meta('thr');
      threadRow.value = { collaboration_audience: 'shared_it', is_internal: true };
      const result: any = await inbound('cm2:abc', {}, { collectDiagnostics: true });
      expect(result).toMatchObject({ outcome: 'quarantined', reason: 'co_managed_token_unserved', ticketId: 'ticket-1' });
      expectSurfaced('co_managed_token_unserved');
      expect(result.diagnostics?.threading?.failureReason).toBe('co_managed_token_unserved');
      expect(createCommentFromEmailMock).not.toHaveBeenCalled();
      expect(findTicketByEmailThreadMock).not.toHaveBeenCalled();
      expect(writes).toHaveLength(0);
      expect(acks).toHaveLength(0);
    });

    it('not served + requester-thread token: inert, the native writer takes it', async () => {
      servesMock.mockResolvedValue(verdict('not-participating') as any);
      found.metadata = cm2Meta(null);
      const result: any = await inbound('cm2:abc', {}, { collectDiagnostics: true });
      expect(result.outcome).not.toBe('quarantined');
      // Today's inert behaviour: the token carries no authority, the native thread-header path decides.
      expect(result.diagnostics.threading.tokenLookupMatched).toBe(false);
      expect(findTicketByEmailThreadMock).toHaveBeenCalled();
      expect(writes).toHaveLength(0);
    });

    it('a psa token makes no seam or gate call', async () => {
      servesMock.mockResolvedValue(verdict('resolver-unregistered') as any);
      const resolveSpy = vi.spyOn(coManagedDeliverySeam, 'resolve');
      await inbound('9f1c2d3e-4b5a-4c6d-8e7f-1a2b3c4d5e6f');
      expect(resolveSpy).not.toHaveBeenCalled();
      expect(servesMock).not.toHaveBeenCalled();
      resolveSpy.mockRestore();
    });
  });
});
