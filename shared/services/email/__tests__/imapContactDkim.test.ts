import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { simpleParser } from 'mailparser';
import { coManagedDeliverySeam, coManagedInboundCommentSeam } from '../../../lib/coManagedDelivery';

/**
 * (harness copied from senderAuthProvenance.test.ts)
 * Header provenance regression: only the topmost Authentication-Results block, written by a
 * trusted authserv-id, may admit an internal actor on a cm2 reply. Ingestion (Gmail adapter /
 * MIME mapper) stamps typed evidence; processInboundEmailInApp consumes nothing else.
 * The co-managed provider here mirrors the real admission rule (internal actor requires
 * internalAttributionTrusted, otherwise `sender_unauthenticated`).
 */
const found = { ticketId: 'ticket-1', commentId: null as string | null, metadata: {} as unknown };
const findTicketByReplyTokenMock = vi.fn();
const findTicketByEmailThreadMock = vi.fn();
const createCommentFromEmailMock = vi.fn();
const findContactByEmailMock = vi.fn();
const upsertTicketWatchListRecipientsMock = vi.fn(async (..._args: unknown[]) => ({ updated: false, watchList: [] }));
const servesMock = vi.fn(async () => ({ served: true }));
const threadRow: { value: unknown } = { value: undefined };
const parsed: { tokens: Record<string, string> } = { tokens: {} };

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
  tenantDb: (conn: any, tenant: string) => ({
    table: (table: string) => conn(table).where({ tenant }),
    tenantJoin: (builder: any) => builder,
  }),
}));
vi.mock('../../../workflow/actions/emailWorkflowActions', () => ({
  parseEmailReplyBody: async () => ({ sanitizedText: 'the reply', sanitizedHtml: undefined, confidence: 1, strategy: 'plain', appliedHeuristics: [], warnings: [], tokens: parsed.tokens }),
  findTicketByReplyToken: (...a: unknown[]) => findTicketByReplyTokenMock(...a),
  findTicketByEmailThread: (...a: unknown[]) => findTicketByEmailThreadMock(...a),
  resolveInboundTicketDefaults: async () => null, resolveEffectiveInboundTicketDefaults: async () => null,
  findContactByEmail: (...a: unknown[]) => findContactByEmailMock(...a), findInboundEmailDomainMapping: async () => null, createContactForInboundSender: async () => null,
  findValidClientPrimaryContactId: async () => null, findInboundEmailProviderMailbox: async () => ({ address: 'support@example.com', conversationReplyAcceptedAt: null }),
  upsertTicketWatchListRecipients: (...a: unknown[]) => upsertTicketWatchListRecipientsMock(...a), createTicketFromEmail: async () => ({ ticket_id: 'new', ticket_number: 'T' }),
  createCommentFromEmail: (...a: unknown[]) => createCommentFromEmailMock(...a), processEmailAttachment: async () => ({ success: true }),
}));
vi.mock('../processInboundEmailArtifacts', () => ({ processInboundEmailArtifactsBestEffort: async () => undefined }));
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
const admitSpy = vi.fn(async (_tenant: string, _token: string, _meta: unknown, ctx: { internalAttributionTrusted: boolean }) =>
  ctx.internalAttributionTrusted
    ? { admitted: true, audience: 'shared_it', relationshipId: 'rel', threadId: 'thr', ticketId: 'ticket-1', parentCommentId: null, actor: { tenant: 'msp', userId: 'u1' } }
    : { admitted: false, reason: 'sender_unauthenticated', acknowledge: false });

import { generateKeyPairSync } from 'node:crypto';
import { dkimSign } from 'mailauth';
import { mapImapMessageWithContactDkim } from '../unifiedInboundEmailQueueJobProcessor';
import { verifyContactDkim } from '../../../lib/email/contactDkimEvidence';
import {
  allowsInternalSenderAttribution, contactDkimAlignedFromEvidence, senderAuthResultsFromEvidence,
} from '../../../lib/email/senderAuthVerification';
import { normalizeTrustedAuthservIds } from '../../../lib/email/trustedAuthservIds';

/**
 * IMAP contact-only DKIM fallback. With no trusted authserv-id configured, a routine contact
 * reply carrying a valid, From-aligned DKIM signature (verified by us over the raw MIME)
 * keeps being credited. The evidence can never produce internal-user attribution.
 */
const SIGNER = 'tenant.example';
const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const pubB64 = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
const stubResolver = vi.fn(async (name: string, rrtype: string) => {
  if (rrtype.toUpperCase() === 'TXT' && /^sel\._domainkey\.(tenant|other)\.example$/i.test(name)) {
    return [[`v=DKIM1; k=rsa; p=${pubB64}`]];
  }
  const error: any = new Error('ENOTFOUND'); error.code = 'ENOTFOUND'; throw error;
});

const FORGED = 'attacker; dkim=pass header.d=tenant.example header.i=@tenant.example; dmarc=pass header.from=tenant.example; spf=pass smtp.mailfrom=tenant.example';

async function signedMime(opts: { from?: string; signDomain?: string; arHeaders?: string[]; unsigned?: boolean } = {}): Promise<Buffer> {
  const from = opts.from ?? 'Jane <jane@tenant.example>';
  const unsigned = [
    `From: ${from}`, 'To: support@example.com', 'Subject: Re: ticket', 'Message-ID: <m1@tenant.example>',
    'Date: Fri, 18 Dec 2026 10:00:00 +0000', 'MIME-Version: 1.0', 'Content-Type: text/plain; charset=utf-8', '', 'the reply', '',
  ].join('\r\n');
  if (opts.unsigned) return Buffer.from([...(opts.arHeaders ?? []).map((v) => `Authentication-Results: ${v}`), unsigned].join('\r\n'));
  const signed = await dkimSign(unsigned, {
    signatureData: [{ signingDomain: opts.signDomain ?? SIGNER, selector: 'sel', privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() }],
  });
  const full = `${signed.signatures}${unsigned}`;
  return Buffer.from([...(opts.arHeaders ?? []).map((v) => `Authentication-Results: ${v}`), full].join('\r\n').replace(/^(.*)\r\n\r\n/, '$1\r\n\r\n'));
}

async function imapMessage(raw: Buffer, trusted: string[] = []) {
  return mapImapMessageWithContactDkim({
    provider: 'imap', providerId: 'p1', tenant: 'tenant-1', rawMimeBuffer: raw, parsed: await simpleParser(raw),
    fallbackMessageId: 'msg-1', imapTrustedAuthservIds: trusted, dkimResolver: stubResolver as any,
  });
}

const contact = { contact_id: 'c1', client_id: 'cl1', user_type: 'client', email: 'jane@tenant.example', matched_email: 'jane@tenant.example' };
const internalUser = { contact_id: 'u-contact', user_id: 'u1', client_id: 'msp', user_type: 'internal', email: 'jane@tenant.example', matched_email: 'jane@tenant.example' };

async function run(details: any) {
  const { processInboundEmailInApp } = await import('../processInboundEmailInApp');
  return processInboundEmailInApp(
    { tenantId: 'tenant-1', providerId: 'p1', emailData: { ...details, inReplyTo: '<thread@x>' } },
    { collectDiagnostics: true }
  ) as Promise<any>;
}
const creditedContactId = () => (createCommentFromEmailMock.mock.calls[0]?.[0] as any)?.contact_id;
/** The reply is still processed (a comment is written) but is not attributed to the contact. */
function expectProcessedWithoutContactCredit() {
  expect(createCommentFromEmailMock).toHaveBeenCalledTimes(1);
  expect(creditedContactId()).toBeUndefined();
}

describe('IMAP contact-only DKIM fallback', () => {
  beforeEach(() => {
    vi.clearAllMocks(); writes.length = 0; servesMock.mockResolvedValue({ served: true });
    coManagedDeliverySeam.reset(); coManagedInboundCommentSeam.reset();
    coManagedDeliverySeam.register(() => ({ admitReplyToken: admitSpy } as any));
    coManagedInboundCommentSeam.register(() => ({
      write: async (input: any) => { writes.push(input); return { commentId: 'cm-comment' }; },
      acknowledgeRefusal: async () => undefined,
    }));
    parsed.tokens = { conversationToken: 'plain-token' };
    findTicketByReplyTokenMock.mockResolvedValue(found);
    findTicketByEmailThreadMock.mockResolvedValue(null);
    createCommentFromEmailMock.mockResolvedValue('native-comment');
    findContactByEmailMock.mockResolvedValue(contact);
  });
  afterEach(() => { coManagedDeliverySeam.reset(); coManagedInboundCommentSeam.reset(); });

  it('1. no trusted ids + valid aligned signature => contact credited', async () => {
    const details = await imapMessage(await signedMime());
    expect(details.senderAuth).toMatchObject({ trusted: false, results: null, contactDkim: { verified: true, signingDomain: 'tenant.example', aligned: true } });
    await run(details);
    expect(creditedContactId()).toBe('c1');
  });

  it('1b. a subdomain signer aligned to the From domain also credits', async () => {
    const raw = await signedMime({ signDomain: 'mail.tenant.example' });
    stubResolver.mockImplementationOnce(async () => [[`v=DKIM1; k=rsa; p=${pubB64}`]]);
    const details = await imapMessage(raw);
    expect(details.senderAuth!.contactDkim).toMatchObject({ verified: true, signingDomain: 'mail.tenant.example', aligned: true });
  });

  it('2. DKIM never yields internal attribution: internal-user From stays quarantined', async () => {
    findContactByEmailMock.mockResolvedValue(internalUser);
    parsed.tokens = { conversationToken: 'cm2:abc' };
    const details = await imapMessage(await signedMime());
    expect(details.senderAuth!.contactDkim).toMatchObject({ verified: true, aligned: true });
    const result = await run(details);
    expect(result).toMatchObject({ outcome: 'quarantined', reason: 'co_managed_sender_unauthenticated' });
    expect(admitSpy.mock.calls.every((c: any[]) => c[3].internalAttributionTrusted === false)).toBe(true);
    expect(writes).toHaveLength(0);
  });

  it('2b. an internal-user match gets no internal identity from DKIM on the plain reply path either', async () => {
    findContactByEmailMock.mockResolvedValue(internalUser);
    await run(await imapMessage(await signedMime()));
    const call = createCommentFromEmailMock.mock.calls[0]?.[0] as any;
    expect(call?.author_type).not.toBe('internal');
    expect(call?.author_id).toBeUndefined();
  });

  it('3. forged Authentication-Results and no valid signature => no contact credit, no internal credit', async () => {
    const raw = await signedMime({ unsigned: true, arHeaders: [FORGED] });
    const details = await imapMessage(raw);
    expect(details.senderAuth).toMatchObject({ trusted: false, contactDkim: { verified: false, aligned: false } });
    await run(details);
    expectProcessedWithoutContactCredit();
    findContactByEmailMock.mockResolvedValue(internalUser);
    parsed.tokens = { conversationToken: 'cm2:abc' };
    vi.clearAllMocks();
    expect(await run(details)).toMatchObject({ outcome: 'quarantined', reason: 'co_managed_sender_unauthenticated' });
  });

  it('3b. a forged header cannot ride on top of a real signature to change the From', async () => {
    const raw = await signedMime({ from: 'Jane <jane@tenant.example>', arHeaders: [FORGED] });
    const details = await imapMessage(raw);
    expect(details.senderAuth).toMatchObject({ trusted: false, results: null });
  });

  it('4. valid signature not aligned to the From domain => no contact credit', async () => {
    const details = await imapMessage(await signedMime({ signDomain: 'other.example' }));
    expect(details.senderAuth!.contactDkim).toMatchObject({ verified: true, signingDomain: 'other.example', aligned: false });
    await run(details);
    expectProcessedWithoutContactCredit();
  });

  it('5. body tampered after signing => not verified', async () => {
    const raw = await signedMime();
    const tampered = Buffer.from(raw.toString().replace('the reply', 'the repLy'));
    const details = await imapMessage(tampered);
    expect(details.senderAuth!.contactDkim).toEqual({ verified: false, signingDomain: null, aligned: false });
    await run(details);
    expectProcessedWithoutContactCredit();
  });

  it('5b. signed header tampered after signing (From swapped) => not verified', async () => {
    const raw = await signedMime();
    const tampered = Buffer.from(raw.toString().replace('Subject: Re: ticket', 'Subject: Re: tickets'));
    expect((await imapMessage(tampered)).senderAuth!.contactDkim).toMatchObject({ verified: false, aligned: false });
  });

  it('6. trusted_authserv_ids (as stored by the settings action) + topmost trusted header => admitted as before', async () => {
    findContactByEmailMock.mockResolvedValue(null);
    parsed.tokens = { conversationToken: 'cm2:abc' };
    const stored = normalizeTrustedAuthservIds(JSON.stringify(['MX.Corp.Example']));
    const raw = await signedMime({ unsigned: true, arHeaders: ['mx.corp.example; dmarc=pass header.from=tenant.example', FORGED] });
    const details = await imapMessage(raw, stored);
    expect(details.senderAuth).toMatchObject({ trusted: true });
    const result = await run(details);
    expect(result).toMatchObject({ outcome: 'replied', commentId: 'cm-comment' });
  });

  it('DNS error or timeout => not verified, message still mapped', async () => {
    const failing = vi.fn(async () => { throw new Error('SERVFAIL'); });
    const raw = await signedMime();
    expect(await verifyContactDkim({ rawMime: raw, fromEmail: 'jane@tenant.example', resolver: failing as any })).toEqual({ verified: false, signingDomain: null, aligned: false });
    const hanging = vi.fn(() => new Promise<never>(() => undefined));
    const started = Date.now();
    expect(await verifyContactDkim({ rawMime: raw, fromEmail: 'jane@tenant.example', resolver: hanging as any, timeoutMs: 50 })).toMatchObject({ verified: false });
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('does no DKIM work when the provider results already credit the contact', async () => {
    const resolver = vi.fn(async () => { throw new Error('should not be called'); });
    const raw = await signedMime({ unsigned: true, arHeaders: ['mx.corp.example; spf=pass smtp.mailfrom=tenant.example'] });
    const details = await mapImapMessageWithContactDkim({
      provider: 'imap', providerId: 'p1', tenant: 'tenant-1', rawMimeBuffer: raw, parsed: await simpleParser(raw),
      fallbackMessageId: 'msg-1', imapTrustedAuthservIds: ['mx.corp.example'], dkimResolver: resolver as any,
    });
    expect(resolver).not.toHaveBeenCalled();
    expect(details.senderAuth!.contactDkim).toBeUndefined();
  });

  it('structural boundary: DKIM evidence is invisible to SenderAuthResults and the internal gate; only the contact accessor sees it', () => {
    const evidence = {
      provider: 'imap' as const, authservId: null, trusted: false, fromDomain: 'tenant.example', results: null,
      contactDkim: { verified: true, signingDomain: 'tenant.example', aligned: true },
    };
    expect(senderAuthResultsFromEvidence(evidence, 'jane@tenant.example')).toBeNull();
    expect(allowsInternalSenderAttribution(senderAuthResultsFromEvidence(evidence, 'jane@tenant.example'))).toBe(false);
    expect(contactDkimAlignedFromEvidence(evidence, 'jane@tenant.example')).toBe(true);
    expect(contactDkimAlignedFromEvidence(evidence, 'jane@elsewhere.example')).toBe(false);
    expect(contactDkimAlignedFromEvidence({ ...evidence, contactDkim: { ...evidence.contactDkim, aligned: false } }, 'jane@tenant.example')).toBe(false);
    expect(contactDkimAlignedFromEvidence(undefined, 'jane@tenant.example')).toBe(false);
  });
});
