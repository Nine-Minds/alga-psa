import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { simpleParser } from 'mailparser';
import { coManagedDeliverySeam, coManagedInboundCommentSeam } from '../../../lib/coManagedDelivery';
import { GmailAdapter } from '../providers/GmailAdapter';
import { mapParsedMimeToEmailMessageDetails } from '../unifiedInboundEmailQueueJobProcessor';

/**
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

const FROM = 'Tech <tech@tenant.example>';
const GOOGLE_TOP_FAIL = 'mx.google.com; dkim=fail header.d=tenant.example; dmarc=fail header.from=tenant.example';
const GOOGLE_TOP_PASS = 'mx.google.com; dkim=pass header.d=tenant.example; spf=pass smtp.mailfrom=tenant.example; dmarc=pass header.from=tenant.example';
const FORGED = 'attacker; dmarc=pass header.from=tenant.example; spf=pass smtp.mailfrom=tenant.example';

async function gmailMessage(authResults: string[]) {
  const adapter = new GmailAdapter({
    id: 'p1', tenant: 'tenant-1', name: 'Support', provider_type: 'google', mailbox: 'support@example.com', active: true,
    provider_config: {},
  } as any);
  (adapter as any).gmail = {
    users: { messages: { get: async () => ({ data: {
      id: 'msg-1', labelIds: ['INBOX'],
      payload: {
        headers: [
          { name: 'From', value: FROM }, { name: 'To', value: 'support@example.com' }, { name: 'Subject', value: 'Re: ticket' },
          ...authResults.map((value) => ({ name: 'Authentication-Results', value })),
        ],
        body: { data: Buffer.from('the reply').toString('base64') },
      },
    } }) } },
  };
  return adapter.getMessageDetails('msg-1');
}

async function mimeMessage(provider: 'microsoft' | 'imap', authResults: string[], imapTrustedAuthservIds: string[] = []) {
  const raw = [
    ...authResults.map((value) => `Authentication-Results: ${value}`),
    `From: ${FROM}`, 'To: support@example.com', 'Subject: Re: ticket', 'Message-ID: <m1@tenant.example>', '', 'the reply', '',
  ].join('\r\n');
  const buffer = Buffer.from(raw);
  return mapParsedMimeToEmailMessageDetails({
    provider, providerId: 'p1', tenant: 'tenant-1', rawMimeBuffer: buffer, parsed: await simpleParser(buffer),
    fallbackMessageId: 'msg-1', imapTrustedAuthservIds,
  });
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

describe('sender-auth header provenance', () => {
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

  describe('Gmail', () => {
    it('keeps duplicate Authentication-Results headers in wire order at the adapter boundary', async () => {
      const details = await gmailMessage([GOOGLE_TOP_FAIL, FORGED]);
      expect(details.senderAuth?.assertions?.map(assertion => assertion.value)).toEqual([GOOGLE_TOP_FAIL, FORGED]);
      expect(details.senderAuth).toMatchObject({ provider: 'google', authservId: 'mx.google.com', trusted: true });
      expect(details.senderAuth!.results).toMatchObject({ dmarc: 'fail' });
    });

    it('a forged lower header cannot admit an internal actor under a failing Google block', async () => {
      expectQuarantined(await run(await gmailMessage([GOOGLE_TOP_FAIL, FORGED])));
    });

    it('a forged lower header cannot admit an internal actor when Google stamped nothing for the From domain', async () => {
      expectQuarantined(await run(await gmailMessage(['mx.google.com; spf=pass smtp.mailfrom=elsewhere.example', FORGED])));
    });

    it('a forged topmost block with a non-Google authserv-id is rejected', async () => {
      expectQuarantined(await run(await gmailMessage([FORGED, GOOGLE_TOP_PASS])));
    });

    it('raw headers alone (no typed evidence) never admit', async () => {
      const details = await gmailMessage([GOOGLE_TOP_PASS]);
      delete (details as any).senderAuth;
      expectQuarantined(await run(details));
    });

    it('a trusted, correctly ordered Google header still admits the internal actor', async () => {
      expectAdmitted(await run(await gmailMessage([GOOGLE_TOP_PASS, FORGED])));
    });
  });

  describe('Microsoft', () => {
    it('rejects a topmost block whose authserv-id is not a Microsoft identifier', async () => {
      expectQuarantined(await run(await mimeMessage('microsoft', [FORGED])));
    });
    it('rejects a trusted id that appears only in a lower block', async () => {
      expectQuarantined(await run(await mimeMessage('microsoft', [FORGED, 'mx.microsoft.com; dmarc=pass header.from=tenant.example'])));
    });
    it('admits a trusted Microsoft authserv-id on the topmost block', async () => {
      expectAdmitted(await run(await mimeMessage('microsoft', ['mx.microsoft.com 1; dmarc=pass header.from=tenant.example; auth=pass smtp.auth=tech@tenant.example policy.auth-mechanism=mailbox', FORGED])));
    });
  });

  describe('IMAP', () => {
    const PASS = 'mx.corp.example; dmarc=pass header.from=tenant.example';
    it('ignores an aligned dmarc=pass header when no trust is configured', async () => {
      const details = await mimeMessage('imap', [PASS]);
      expect(details.senderAuth).toMatchObject({ trusted: false, results: null });
      expectQuarantined(await run(details));
    });
    it('rejects an authserv-id that is not among the configured ones', async () => {
      expectQuarantined(await run(await mimeMessage('imap', [PASS], ['mx.other.example'])));
    });
    it('rejects a configured id that appears only in a lower block', async () => {
      expectQuarantined(await run(await mimeMessage('imap', [FORGED, PASS], ['mx.corp.example'])));
    });
    it('admits when the topmost block names a configured authserv-id', async () => {
      expectAdmitted(await run(await mimeMessage('imap', [PASS, FORGED], ['MX.Corp.Example'])));
    });
  });
});
