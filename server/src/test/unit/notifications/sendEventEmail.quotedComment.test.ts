import { beforeEach, describe, expect, it, vi } from 'vitest';

// A message says which comment it quotes and where that comment's body sits in its context, and
// the send prepares that comment's files for the recipient. The close email and the board reply
// emails quote a comment too, so they carry its files — and, unlike the comment email, they are
// notifications in their own right: a comment that stopped being public costs them the quote, not
// the send. Neither claims the comment's delivery row, which belongs to the comment email alone.

const state = vi.hoisted(() => ({
  rows: {} as Record<string, unknown>,
  publicComment: true,
  claims: [] as Array<{ ledger: string; key: Record<string, unknown> }>,
  prepared: { html: '<p>Prepared resolution body</p>', text: 'Prepared resolution body', attachments: [{ filename: 'report.pdf', content: Buffer.from('%PDF') }], managed: true, downloadLinks: [] as string[] },
}));

const sendEmail = vi.fn();

vi.mock('@alga-psa/db', () => {
  const makeChain = (table: string) => {
    const chain: any = new Proxy(function () {}, {
      get(_target, prop) {
        if (prop === 'then') return (resolve: (value: unknown) => unknown) => resolve(state.rows[table] ?? []);
        if (prop === 'first') return () => Promise.resolve(state.rows[table]);
        if (prop === 'toSQL') return () => ({ sql: '', bindings: [] });
        return () => chain;
      },
    });
    return chain;
  };
  return { tenantDb: () => ({ table: (name: string) => makeChain(name) }) };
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
}));

vi.mock('../../../lib/notifications/ticketCommentAttachmentEmail', () => ({
  prepareCommentAttachmentEmail: async () => state.prepared,
  recipientCanReceiveCommentFiles: async () => true,
}));

vi.mock('@shared/lib/deliveryLedger', () => ({
  COMMENT_EMAIL_LEDGER: 'comment-ledger',
  CO_MANAGED_LEDGER: 'co-managed-ledger',
  claimDelivery: vi.fn(async (_db: unknown, ledger: string, _tenant: string, key: Record<string, unknown>) => {
    state.claims.push({ ledger, key });
    return true;
  }),
  finishDelivery: vi.fn(async () => undefined),
  readDelivery: vi.fn(async () => null),
}));

import { sendEventEmail, writeQuotedCommentBody } from '../../../lib/notifications/sendEventEmail';

const TENANT = '11111111-1111-1111-1111-111111111111';
const TICKET = '22222222-2222-4222-8222-222222222222';
const COMMENT = '33333333-3333-4333-8333-333333333333';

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

describe('sendEventEmail quotedComment', () => {
  beforeEach(() => {
    sendEmail.mockReset();
    sendEmail.mockResolvedValue({ success: true, messageId: 'm1' });
    state.claims.length = 0;
    state.publicComment = true;
    // A managed comment: `ticket_comment_attachments` has a row for it.
    state.rows = {
      ticket_comment_attachments: { attachment_id: 1, comment_id: COMMENT },
      comments: { comment_id: COMMENT, publish_state: 'published', deleted_at: null },
      users: undefined,
      tickets: undefined,
    };
  });

  it('prepares the quoted resolution and its files for a close email', async () => {
    await sendEventEmail(baseParams);

    const sent = lastSend();
    expect(sent.templateProcessor.html).toContain('RESOLUTION[<p>Prepared resolution body</p>]');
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
    expect(sent.templateProcessor.html).toContain('COMMENT[<p>Prepared resolution body</p>]');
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

  it('writes a quoted body to the value its template reads', () => {
    expect(writeQuotedCommentBody({ ticket: { id: 'T-42' } }, 'ticket.resolution', { html: '<p>R</p>', text: 'R' }))
      .toEqual({ ticket: { id: 'T-42', resolution: '<p>R</p>' } });
    expect(writeQuotedCommentBody({ comment: { author: 'Rosa' } }, 'comment', { html: '<p>C</p>', text: 'C' }))
      .toEqual({ comment: { author: 'Rosa', content: '<p>C</p>', html: '<p>C</p>', text: 'C', plainText: 'C' } });
  });
});
