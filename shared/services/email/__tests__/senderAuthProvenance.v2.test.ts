import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { coManagedDeliverySeam, coManagedInboundCommentSeam } from '../../../lib/coManagedDelivery';
import { parseStagedMimeIntoEmailDetails } from '../inboundEmailSourceStager';

/**
 * Same provenance regression as senderAuthProvenance.test.ts, but through the durable (V2)
 * staged-source path: raw MIME -> parseStagedMimeIntoEmailDetails -> processInboundEmailInApp.
 * Original doc: only the topmost Authentication-Results block, written by a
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

const FROM = 'Tech <tech@tenant.example>';
const GOOGLE_TOP_FAIL = 'mx.google.com; dkim=fail header.d=tenant.example; dmarc=fail header.from=tenant.example';
const GOOGLE_TOP_PASS = 'mx.google.com; dkim=pass header.d=tenant.example; spf=pass smtp.mailfrom=tenant.example; dmarc=pass header.from=tenant.example';
const FORGED = 'attacker; dmarc=pass header.from=tenant.example; spf=pass smtp.mailfrom=tenant.example';


async function staged(
  providerType: 'google' | 'microsoft' | 'imap',
  authResults: string[],
  imapTrustedAuthservIds?: string[]
) {
  const raw = [
    ...authResults.map((value) => `Authentication-Results: ${value}`),
    `From: ${FROM}`, 'To: support@example.com', 'Subject: Re: ticket', 'Message-ID: <m1@tenant.example>', '', 'the reply', '',
  ].join('\r\n');
  const { emailData } = await parseStagedMimeIntoEmailDetails({
    tenant: 'tenant-1', providerId: 'p1', providerType, rawMime: Buffer.from(raw),
    fallbackProviderMessageId: 'msg-1', imapTrustedAuthservIds,
  });
  return { ...emailData, id: 'msg-1' };
}

async function run(details: any) {
  const { processInboundEmailInApp } = await import('../processInboundEmailInApp');
  return processInboundEmailInApp(
    { tenantId: 'tenant-1', providerId: 'p1', emailData: { ...details, inReplyTo: '<thread@x>' } },
    { collectDiagnostics: true }
  ) as Promise<any>;
}

function expectQuarantined(result: any) {
  expect(result).toMatchObject({ outcome: 'quarantined', reason: 'co_managed_sender_unauthenticated' });
  expect(surfaceQuarantineMock).toHaveBeenCalledWith(expect.objectContaining({ reason: 'co_managed_sender_unauthenticated' }));
  expect(writes).toHaveLength(0);
  expect(createCommentFromEmailMock).not.toHaveBeenCalled();
}
function expectAdmitted(result: any) {
  expect(result).toMatchObject({ outcome: 'replied', commentId: 'cm-comment' });
  expect(writes).toHaveLength(1);
  expect(writes[0]).toMatchObject({ audience: 'shared_it', actor: { tenant: 'msp', userId: 'u1' }, text: 'the reply' });
}

describe('sender-auth header provenance (durable V2 path)', () => {
  beforeEach(() => {
    vi.stubEnv('INBOUND_MICROSOFT_TRUSTED_RECEIVER_PROVIDER_IDS', 'p1');
    vi.clearAllMocks(); writes.length = 0; servesMock.mockResolvedValue({ served: true });
    coManagedDeliverySeam.reset(); coManagedInboundCommentSeam.reset();
    coManagedDeliverySeam.register(() => ({ admitReplyToken: admitSpy } as any));
    coManagedInboundCommentSeam.register(() => ({
      write: async (input: any) => { writes.push(input); return { commentId: 'cm-comment' }; },
      acknowledgeRefusal: async () => undefined,
    }));
    parsed.tokens = { conversationToken: 'cm2:abc' };
    findTicketByReplyTokenMock.mockResolvedValue(found);
    findTicketByEmailThreadMock.mockResolvedValue(null);
    createCommentFromEmailMock.mockResolvedValue('native-comment');
    findContactByEmailMock.mockResolvedValue(null);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    coManagedDeliverySeam.reset();
    coManagedInboundCommentSeam.reset();
  });

  describe('google', () => {
    it('failing topmost mx.google.com block plus a forged lower dmarc=pass is refused', async () => {
      const details = await staged('google', [GOOGLE_TOP_FAIL, FORGED]);
      expect(details.senderAuth).toMatchObject({ provider: 'google', authservId: 'mx.google.com', trusted: true });
      expect(details.senderAuth!.results).toMatchObject({ dmarc: 'fail', aligned: { dmarc: false } });
      expectQuarantined(await run(details));
    });
    it('a forged non-Google topmost block is refused even with a Google pass below', async () => {
      const details = await staged('google', [FORGED, GOOGLE_TOP_PASS]);
      expect(details.senderAuth).toMatchObject({ trusted: false, results: null });
      expectQuarantined(await run(details));
    });
    it('a trusted topmost mx.google.com pass is admitted', async () => {
      const details = await staged('google', [GOOGLE_TOP_PASS, FORGED]);
      expect(details.senderAuth).toMatchObject({ trusted: true });
      expectAdmitted(await run(details));
    });
  });

  describe('microsoft', () => {
    it('an untrusted topmost authserv-id is refused', async () => {
      const details = await staged('microsoft', [FORGED, 'mx.microsoft.com; dmarc=pass header.from=tenant.example']);
      expect(details.senderAuth).toMatchObject({ trusted: false, results: null });
      expectQuarantined(await run(details));
    });
    it('a trusted topmost mx.microsoft.com block is admitted', async () => {
      const details = await staged('microsoft', ['mx.microsoft.com 1; dmarc=pass header.from=tenant.example; auth=pass smtp.auth=tech@tenant.example policy.auth-mechanism=mailbox', FORGED]);
      expectAdmitted(await run(details));
    });
  });

  describe('imap', () => {
    const PASS = 'mx.corp.example; dmarc=pass header.from=tenant.example';
    it('no imapTrustedAuthservIds: nothing is trusted', async () => {
      const details = await staged('imap', [PASS]);
      expect(details.senderAuth).toMatchObject({ provider: 'imap', trusted: false, results: null });
      expectQuarantined(await run(details));
    });
    it('a topmost id that differs from the configured ids is refused', async () => {
      const details = await staged('imap', [PASS], ['mx.other.example']);
      expect(details.senderAuth).toMatchObject({ authservId: 'mx.corp.example', trusted: false, results: null });
      expectQuarantined(await run(details));
    });
    it('a configured id that appears only in a lower block is refused', async () => {
      expectQuarantined(await run(await staged('imap', [FORGED, PASS], ['mx.corp.example'])));
    });
    it('a topmost id that is configured is admitted', async () => {
      const details = await staged('imap', [PASS, FORGED], ['MX.Corp.Example']);
      expect(details.senderAuth).toMatchObject({ trusted: true });
      expectAdmitted(await run(details));
    });
  });
});
