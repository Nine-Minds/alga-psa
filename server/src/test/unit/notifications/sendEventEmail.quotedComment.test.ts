import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// A message says which comment it quotes and where that comment's body sits in its context, and
// the send prepares that comment's files for the recipient. The close email and the board reply
// emails quote a comment too, so they carry its files — and, unlike the comment email, they are
// notifications in their own right: a comment that stopped being public costs them the quote, not
// the send. Neither claims the comment's delivery row, which belongs to the comment email alone.

const state = vi.hoisted(() => ({
  rows: {} as Record<string, unknown>,
  publicComment: true,
  renderActualFiles: false,
  domainReads: 0,
  claims: [] as Array<{ ledger: string; key: Record<string, unknown> }>,
  finishes: [] as Array<{ ledger: string; key: Record<string, unknown>; state: string }>,
  copies: [] as Array<{ ledger: string; key: Record<string, unknown>; extra?: Record<string, unknown>; state: string }>,
  claimGranted: true,
  existingDelivery: null as null | { state?: string },
  prepared: { html: '<p>Prepared resolution body</p>', text: 'Prepared resolution body', attachments: [{ filename: 'report.pdf', content: Buffer.from('%PDF') }], managed: true, downloadLinks: [] as string[] },
  prepareError: null as Error | null,
  /** Stands in for the inline-image rewrite of the rebuilt body (untracked pasted images). */
  inlineImages: null as null | { html: string; attachments: Array<Record<string, unknown>> },
  redactedFields: [] as readonly string[],
}));

const sendEmail = vi.fn();

vi.mock('@alga-psa/db', () => {
  const makeChain = (table: string, tenant: string) => {
    let email: string | undefined;
    const rows = () => {
      const value = state.rows[table];
      if (!Array.isArray(value)) return value;
      return value.filter((row) => (!row.tenant || row.tenant === tenant) && (!email || row.email === email));
    };
    const chain: any = new Proxy(function () {}, {
      get(_target, prop) {
        if (prop === 'then') return (resolve: (value: unknown) => unknown) => resolve(rows() ?? []);
        if (prop === 'first') return () => Promise.resolve(rows());
        if (prop === 'whereRaw') return (_sql: string, values: string[]) => { email = values[0]; return chain; };
        if (prop === 'select' && table === 'portal_domains') {
          return async () => { state.domainReads += 1; return rows() ?? []; };
        }
        if (prop === 'toSQL') return () => ({ sql: '', bindings: [] });
        return () => chain;
      },
    });
    return chain;
  };
  return {
    tenantDb: (_db: unknown, tenant: string) => ({
      table: (name: string) => makeChain(name, tenant),
      tenantJoin: () => undefined,
    }),
    withTransaction: (db: unknown, run: (trx: unknown) => unknown) => run(db),
  };
});

vi.mock('../../../lib/db/db', () => ({
  getConnection: async () => ({
    client: { config: { connection: { database: 'test' } } },
    schema: { hasTable: async () => true },
    raw: () => 'raw',
  }),
}));

vi.mock('@alga-psa/email', () => ({
  TenantEmailService: { getInstance: () => ({
    sendEmail,
    getAttachmentCapabilities: async () => ({ supportsAttachments: true, maxAttachmentSize: 10_000_000, blockedAttachmentExtensions: [] }),
  }) },
  StaticTemplateProcessor: class {
    constructor(public subject: string, public html: string, public text: string) {}
  },
}));

vi.mock('@alga-psa/notifications/notifications/emailLocaleResolver', () => ({
  getUserInfoForEmail: async () => null,
  resolveEmailLocale: async () => 'en',
}));

vi.mock('../../../lib/notifications/emailTemplateLookup', () => ({
  lookupEmailTemplate: async () => ({
    source: 'system',
    template: { id: 't1', name: 'quoted', language_code: 'en', subject: 'Quoted {{ticket.id}}',
      html_content: 'RESOLUTION[{{{ticket.resolution}}}] COMMENT[{{{comment.html}}}]' },
  }),
}));

vi.mock('../../../lib/notifications/replyTokenPersistence', () => ({ persistReplyToken: async () => undefined }));

vi.mock('@shared/lib/ticketCommentAttachments', () => ({
  isPublicAttachmentComment: async () => state.publicComment,
  canAccessAttachmentTicket: async () => true,
  listAudienceCommentAttachments: async () => state.rows.documents ? [state.rows.documents] : [],
}));

vi.mock('@alga-psa/documents/actions/documentActions', () => ({
  authorizeAndRedactDocuments: async (_db: unknown, _tenant: string, _user: unknown, documents: unknown[]) => documents,
}));
vi.mock('@/lib/auth/rbac', () => ({ hasPermission: async () => true }));
vi.mock('@alga-psa/storage/StorageService', () => ({ StorageService: {} }));
vi.mock('@alga-psa/core/secrets', () => ({
  getSecretProviderInstance: async () => ({ getAppSecret: async () => 'test-attachment-secret' }),
}));
vi.mock('@alga-psa/shared/lib/commentAudience', () => ({
  admitInternalReaderAudienceSql: () => null,
  mainStreamCommentSql: () => null,
}));
vi.mock('@alga-psa/shared/lib/tickets/boardNotificationRules', () => ({}));
vi.mock('@alga-psa/formatting/blocknoteUtils', () => ({
  formatBlockNoteContent: () => ({ html: '<p>Example comment</p>', text: 'Example comment' }),
}));

vi.mock('../../../lib/notifications/ticketCommentAttachmentEmail', (importOriginal) => ({
  prepareCommentAttachmentEmail: async (input: Parameters<typeof import('../../../lib/notifications/ticketCommentAttachmentEmail').prepareCommentAttachmentEmail>[0]) => {
    if (state.renderActualFiles) {
      const actual = await importOriginal<typeof import('../../../lib/notifications/ticketCommentAttachmentEmail')>();
      return actual.prepareCommentAttachmentEmail(input);
    }
    if (state.prepareError) throw state.prepareError;
    return state.prepared;
  },
  recipientCanReceiveCommentFiles: async () => true,
}));

vi.mock('../../../lib/eventBus/subscribers/ticketCommentInlineImageEmail', () => ({
  isInlineTicketImageCid: (cid?: string) => Boolean(cid?.startsWith('ticket-comment-')),
  rewriteTicketImagesToCid: async ({ html }: { html: string }) =>
    ({ html: state.inlineImages?.html ?? html, attachments: state.inlineImages?.attachments ?? [], outcomes: [] }),
}));

vi.mock('@shared/lib/coManagedDelivery', () => ({
  coManagedDeliverySeam: { resolve: async () => ({
    reauthorizeCommentRecipient: async () => ({ email: 'sponsor@example.test', principalId: 'sponsor-1', redactedFields: state.redactedFields }),
  }) },
}));

vi.mock('@shared/lib/deliveryLedger', () => ({
  COMMENT_EMAIL_LEDGER: 'comment-ledger',
  CO_MANAGED_LEDGER: 'co-managed-ledger',
  TICKET_CLOSE_EMAIL_LEDGER: 'close-ledger',
  claimDelivery: vi.fn(async (_db: unknown, ledger: string, _tenant: string, key: Record<string, unknown>) => {
    state.claims.push({ ledger, key });
    return state.claimGranted;
  }),
  finishDelivery: vi.fn(async (_db: unknown, ledger: string, _tenant: string, key: Record<string, unknown>, finishState: string) => {
    state.finishes.push({ ledger, key, state: finishState });
  }),
  readDelivery: vi.fn(async () => state.existingDelivery),
  recordCopyDeliveries: vi.fn(async (
    _db: unknown, ledger: string, _tenant: string,
    copies: Array<{ key: Record<string, unknown>; extra?: Record<string, unknown> }>, finishState: string,
  ) => {
    for (const copy of copies) state.copies.push({ ledger, key: copy.key, extra: copy.extra, state: finishState });
  }),
}));

import { verifyAttachmentLink } from '@shared/lib/ticketCommentAttachmentToken';
import { sendEventEmail, writeQuotedCommentBody } from '../../../lib/notifications/sendEventEmail';

const TENANT = '11111111-1111-1111-1111-111111111111';
const TICKET = '22222222-2222-4222-8222-222222222222';
const COMMENT = '33333333-3333-4333-8333-333333333333';
const CLOSE_EVENT = '44444444-4444-4444-8444-444444444444';

const baseParams = {
  mailClass: 'ticket' as const,
  tenantId: TENANT,
  to: 'watcher@example.test',
  subject: 'Ticket Closed: Printer down',
  template: 'ticket-closed',
  locale: 'en' as const,
  context: { ticket: { id: 'T-42', title: 'Printer down', resolution: '<p>Original resolution</p>' } },
  replyContext: { ticketId: TICKET, issueReplyToken: false },
  quotedComment: { ticketId: TICKET, commentId: COMMENT, contextTarget: 'ticket.resolution' as const },
};

const lastSend = () => sendEmail.mock.calls.at(-1)![0];

/** The quoted paragraph as it is sent: inside the email-safe wrapper, with inline wrapping styles. */
const quotedBody = (slot: string, text: string) =>
  new RegExp(`${slot}\\[<div data-alga-email-safe="1"[^>]*><p[^>]*>${text}</p></div>\\]`);

describe('sendEventEmail quotedComment', () => {
  beforeEach(() => {
    sendEmail.mockReset();
    sendEmail.mockResolvedValue({ success: true, messageId: 'm1' });
    state.claims.length = 0;
    state.finishes.length = 0;
    state.copies.length = 0;
    state.claimGranted = true;
    state.existingDelivery = null;
    state.publicComment = true;
    state.renderActualFiles = false;
    state.domainReads = 0;
    state.prepareError = null;
    state.inlineImages = null;
    state.redactedFields = [];
    // A managed comment: `ticket_comment_attachments` has a row for it.
    state.rows = {
      ticket_comment_attachments: { attachment_id: 1, comment_id: COMMENT },
      comments: { comment_id: COMMENT, publish_state: 'published', deleted_at: null },
      users: undefined,
      tickets: undefined,
    };
  });

  afterEach(() => vi.unstubAllEnvs());

  it.each([
    [['internal'], 'msp', 'active', true],
    [['client'], 'client_portal', 'active', true],
    [['internal'], 'both', 'active', true],
    [['client'], 'both', 'active', true],
    [['client'], 'msp', 'active', false],
    [['internal'], 'client_portal', 'active', false],
    [['internal'], 'msp', 'disabled', false],
    [['client'], null, 'active', false],
    [[], 'both', 'active', false],
    [['internal', 'client'], 'both', 'active', false],
    [['internal'], 'msp', 'active', false, true],
  ])('routes the signed link for %j accounts and a %s %s domain', async (userTypes, surface, status, custom, copy) => {
    const docId = '55555555-5555-5555-5555-555555555555';
    const otherTenant = '66666666-6666-6666-6666-666666666666';
    vi.stubEnv('NEXTAUTH_URL', 'https://canonical.example.test');
    vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://different-config.example.test');
    state.renderActualFiles = true;
    state.rows = {
      ticket_comment_attachments: { comment_id: COMMENT, ticket_id: TICKET, document_id: docId, state: 'attached' },
      comments: { comment_id: COMMENT, publish_state: 'published' },
      tickets: { ticket_id: TICKET, contact_name_id: 'client-contact' },
      contacts: { email: baseParams.to },
      users: [
        ...userTypes.map((user_type) => ({ tenant: TENANT, user_type, email: baseParams.to, is_inactive: false })),
        { tenant: otherTenant, user_type: 'internal', email: baseParams.to, is_inactive: false },
      ],
      documents: { document_id: docId, document_name: 'large.pdf', file_size: 100_000_000, is_client_visible: true },
      portal_domains: [
        { tenant: otherTenant, domain: 'other-tenant.example.test', surface: 'both', status: 'active' },
        ...(surface ? [{ tenant: TENANT, domain: 'files.example.test', surface, status }] : []),
      ],
    };

    await sendEventEmail({ ...baseParams, cc: copy ? [{ email: 'copy@example.test' }] : undefined });

    expect(sendEmail).toHaveBeenCalledOnce();
    const { html, text } = lastSend().templateProcessor;
    const link = html.match(/href="([^"]+\/api\/ticket-comment-attachments\/download\?token=[^"]+)"/)?.[1];
    expect(link).toBeDefined();
    const url = new URL(link!);
    expect(url.origin).toBe(custom ? 'https://files.example.test' : 'https://canonical.example.test');
    expect(url.pathname).toBe('/api/ticket-comment-attachments/download');
    expect([...url.searchParams.keys()]).toEqual(['token']);
    expect(verifyAttachmentLink(url.searchParams.get('token')!, 'test-attachment-secret', baseParams.to)).toMatchObject({
      tenant: TENANT, ticketId: TICKET, commentId: COMMENT, documentId: docId,
    });
    expect(text).toContain(link);
    expect(state.domainReads).toBe(userTypes.length === 1 && !copy ? 1 : 0);
  });

  it('prepares the quoted resolution and its files for a close email', async () => {
    await sendEventEmail(baseParams);

    const sent = lastSend();
    expect(sent.templateProcessor.html).toMatch(quotedBody('RESOLUTION', 'Prepared resolution body'));
    expect(sent.attachments).toEqual(state.prepared.attachments);
    // The close email must never claim the resolution comment's delivery row: an already-sent row
    // (the resolution was emailed first, or the ticket was closed twice) would drop the close mail.
    expect(state.claims).toEqual([]);
    expect(sent.revalidateCommentOnRetry).toBe(true);
  });

  it('prepares a board reply email into the quoted comment body', async () => {
    await sendEventEmail({
      ...baseParams,
      template: 'ticket-board-customer-reply',
      subject: 'Customer Reply on Support',
      context: { ticket: { id: 'T-42' }, comment: { html: '<p>Original reply</p>', author: 'Rosa' } },
      quotedComment: { ticketId: TICKET, commentId: COMMENT, contextTarget: 'comment' as const },
    });

    const sent = lastSend();
    expect(sent.templateProcessor.html).toMatch(quotedBody('COMMENT', 'Prepared resolution body'));
    expect(sent.attachments).toEqual(state.prepared.attachments);
    expect(state.claims).toEqual([]);
  });

  it('still claims the comment ledger for the comment email itself', async () => {
    await sendEventEmail({
      ...baseParams,
      template: 'ticket-comment-added',
      subject: 'New Comment on Ticket: Printer down',
      context: { ticket: { id: 'T-42' }, comment: { html: '<p>Original reply</p>' } },
      replyContext: { ticketId: TICKET, commentId: COMMENT, issueReplyToken: false },
      quotedComment: { ticketId: TICKET, commentId: COMMENT, contextTarget: 'comment' as const },
    });

    expect(state.claims).toEqual([{ ledger: 'comment-ledger', key: { comment_id: COMMENT, recipient: 'watcher@example.test' } }]);
  });

  it('strips the quote but still sends the close email when the comment is no longer public', async () => {
    state.publicComment = false;

    await sendEventEmail(baseParams);

    const sent = lastSend();
    expect(sent.templateProcessor.html).toContain('RESOLUTION[]');
    expect(sent.templateProcessor.html).not.toContain('Original resolution');
    expect(sent.attachments).toEqual([]);
  });

  it('drops the comment email when the comment is no longer public', async () => {
    state.publicComment = false;

    await sendEventEmail({
      ...baseParams,
      template: 'ticket-comment-added',
      context: { ticket: { id: 'T-42' }, comment: { html: '<p>Original reply</p>' } },
      replyContext: { ticketId: TICKET, commentId: COMMENT, issueReplyToken: false },
      quotedComment: { ticketId: TICKET, commentId: COMMENT, contextTarget: 'comment' as const },
    });

    expect(sendEmail).not.toHaveBeenCalled();
  });

  // A pasted image is not tracked in `ticket_comment_attachments`, so the body rebuilt from the
  // comment row still points at its authenticated URL. Both renderings of the quote must come back:
  // the attached file and the inline part the body links to.
  it('keeps the inline images of a quoted comment that also carries a tracked file', async () => {
    state.inlineImages = {
      html: '<p>Prepared resolution body <img src="cid:ticket-comment-shot@alga-psa"></p>',
      attachments: [{ filename: 'pasted.png', content: Buffer.from('PNG'), cid: 'ticket-comment-shot@alga-psa' }],
    };

    await sendEventEmail(baseParams);

    const sent = lastSend();
    expect(sent.templateProcessor.html).toContain('cid:ticket-comment-shot@alga-psa');
    expect(sent.attachments.map((attachment: { filename: string }) => attachment.filename)).toEqual(['pasted.png', 'report.pdf']);
  });

  // A storage or provider failure is not a policy decision: the close notification is owed to the
  // recipient either way, and it has no comment-keyed claim that would stop a duplicate.
  it('still sends the close email when the quoted files cannot be read', async () => {
    state.prepareError = new Error('object storage unavailable');

    await sendEventEmail({ ...baseParams, attachments: [{ filename: 'inline.png', content: Buffer.from('PNG') }] });

    const sent = lastSend();
    expect(sent.templateProcessor.html).toMatch(quotedBody('RESOLUTION', 'Original resolution'));
    expect(sent.attachments.map((attachment: { filename: string }) => attachment.filename)).toEqual(['inline.png']);
  });

  it('lets a failed preparation retry the comment email instead of sending it without files', async () => {
    state.prepareError = new Error('object storage unavailable');

    await expect(sendEventEmail({
      ...baseParams,
      template: 'ticket-comment-added',
      context: { ticket: { id: 'T-42' }, comment: { html: '<p>Original reply</p>' } },
      quotedComment: { ticketId: TICKET, commentId: COMMENT, contextTarget: 'comment' as const },
    })).rejects.toThrow('object storage unavailable');
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('writes the download links in the language the message renders in', async () => {
    state.prepared = { ...state.prepared, downloadLinks: ['big.zip: http://localhost/download'] };

    await sendEventEmail({ ...baseParams, locale: 'de' });

    expect(lastSend().templateProcessor.text).toContain('Laden Sie die Anhänge innerhalb einer Stunde herunter');
    state.prepared = { ...state.prepared, downloadLinks: [] };
  });

  // A sponsor projection that hides the conversation keeps no quoted body and none of its files,
  // wherever the body sat in the context.
  it('strips the quoted resolution and its files for a suppressed co-managed conversation', async () => {
    state.redactedFields = ['comments'];

    await sendEventEmail({ ...baseParams, coManagedRecipient: { tenant: TENANT, principalId: 'sponsor-1', kind: 'customer_user' } as any });

    const sent = lastSend();
    expect(sent.templateProcessor.html).toContain('RESOLUTION[]');
    expect(sent.templateProcessor.html).not.toContain('Prepared resolution body');
    expect(sent.attachments).toEqual([]);
  });

  // The close email's own delivery identity: the close event, not the comment it quotes. Its
  // Cc/Bcc are real recipients of that one message, so they are recorded with its outcome.
  it('claims the close ledger for the close event and records its copies', async () => {
    await sendEventEmail({
      ...baseParams,
      cc: [{ email: 'Copied@Example.test' }],
      bcc: [{ email: 'blind@example.test' }],
      delivery: {
        ledger: 'close-ledger' as never,
        key: { close_event_id: CLOSE_EVENT, recipient: 'watcher@example.test' },
        extra: { recipient_role: 'to' },
        copies: [
          { key: { close_event_id: CLOSE_EVENT, recipient: 'Copied@Example.test' }, extra: { recipient_role: 'cc' } },
          { key: { close_event_id: CLOSE_EVENT, recipient: 'blind@example.test' }, extra: { recipient_role: 'bcc' } },
        ],
      },
    });

    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect(state.claims).toEqual([
      { ledger: 'close-ledger', key: { close_event_id: CLOSE_EVENT, recipient: 'watcher@example.test' } },
    ]);
    expect(state.finishes).toEqual([
      { ledger: 'close-ledger', key: { close_event_id: CLOSE_EVENT, recipient: 'watcher@example.test' }, state: 'sent' },
    ]);
    expect(state.copies).toEqual([
      { ledger: 'close-ledger', key: { close_event_id: CLOSE_EVENT, recipient: 'Copied@Example.test' }, extra: { recipient_role: 'cc' }, state: 'sent' },
      { ledger: 'close-ledger', key: { close_event_id: CLOSE_EVENT, recipient: 'blind@example.test' }, extra: { recipient_role: 'bcc' }, state: 'sent' },
    ]);
  });

  // A redelivery of the same close event must not mail anyone a second time.
  it('sends nothing when this close was already delivered to the recipient', async () => {
    state.claimGranted = false;
    state.existingDelivery = { state: 'sent' };

    await sendEventEmail({
      ...baseParams,
      delivery: { ledger: 'close-ledger' as never, key: { close_event_id: CLOSE_EVENT, recipient: 'watcher@example.test' } },
    });

    expect(sendEmail).not.toHaveBeenCalled();
    expect(state.finishes).toEqual([]);
  });

  // An unknown provider outcome is not retried blindly: the row stays claimed for reconciliation.
  it('refuses to resend a close delivery whose outcome is unknown', async () => {
    state.claimGranted = false;
    state.existingDelivery = { state: 'sending' };

    await expect(sendEventEmail({
      ...baseParams,
      delivery: { ledger: 'close-ledger' as never, key: { close_event_id: CLOSE_EVENT, recipient: 'watcher@example.test' } },
    })).rejects.toThrow(/reconcile/i);
    expect(sendEmail).not.toHaveBeenCalled();
  });

  // A confirmed failure is the one state a claim may take over, so the close can be retried.
  it('marks a confirmed send failure failed for both the recipient and the copies', async () => {
    sendEmail.mockResolvedValue({ success: false, error: 'mailbox unavailable', metadata: { definitelyNotSent: true, errorCode: 'NOT_SENT', retryable: true } });

    await expect(sendEventEmail({
      ...baseParams,
      delivery: {
        ledger: 'close-ledger' as never,
        key: { close_event_id: CLOSE_EVENT, recipient: 'watcher@example.test' },
        copies: [{ key: { close_event_id: CLOSE_EVENT, recipient: 'blind@example.test' }, extra: { recipient_role: 'bcc' } }],
      },
    })).rejects.toThrow(/mailbox unavailable/);

    expect(state.finishes.map((finish) => finish.state)).toEqual(['failed']);
    expect(state.copies.map((copy) => copy.state)).toEqual(['failed']);
  });

  it('writes a quoted body to the value its template reads', () => {
    expect(writeQuotedCommentBody({ ticket: { id: 'T-42' } }, 'ticket.resolution', { html: '<p>R</p>', text: 'R' }))
      .toEqual({ ticket: { id: 'T-42', resolution: '<p>R</p>' } });
    expect(writeQuotedCommentBody({ comment: { author: 'Rosa' } }, 'comment', { html: '<p>C</p>', text: 'C' }))
      .toEqual({ comment: { author: 'Rosa', content: '<p>C</p>', html: '<p>C</p>', text: 'C', plainText: 'C' } });
  });
});
