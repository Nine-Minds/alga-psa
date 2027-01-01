import { beforeEach, describe, expect, it, vi } from 'vitest';
import { stampSenderAuth } from '../../../lib/email/__tests__/senderAuthFixtures';
import type { EmailMessageDetails } from '../../../interfaces/inbound-email.interfaces';

const withAdminTransactionMock = vi.fn();
const parseEmailReplyBodyMock = vi.fn();
const findTicketByReplyTokenMock = vi.fn();
const findTicketByEmailThreadMock = vi.fn();
const resolveInboundTicketDefaultsMock = vi.fn();
const resolveEffectiveInboundTicketDefaultsMock = vi.fn();
const findContactByEmailMock = vi.fn();
const findInboundEmailDomainMappingMock = vi.fn();
const createContactForInboundSenderMock = vi.fn();
const findValidClientPrimaryContactIdMock = vi.fn();
const findEmailProviderMailboxAddressMock = vi.fn();
const upsertTicketWatchListRecipientsMock = vi.fn();
const createTicketFromEmailMock = vi.fn();
const createCommentFromEmailMock = vi.fn();
const processEmailAttachmentMock = vi.fn();
const processInboundEmailArtifactsBestEffortMock = vi.fn();

function makeQueryBuilder(firstResult: unknown) {
  const builder: any = {
    select: vi.fn().mockReturnThis(),
    where: vi.fn().mockReturnThis(),
    whereIn: vi.fn().mockReturnThis(),
    whereRaw: vi.fn().mockReturnThis(),
    whereNotNull: vi.fn().mockReturnThis(),
    andWhereRaw: vi.fn().mockReturnThis(),
    andWhere: vi.fn((arg: unknown) => {
      if (typeof arg === 'function') {
        const scopedWhere: any = {
          whereRaw: vi.fn().mockReturnThis(),
          orWhereRaw: vi.fn().mockReturnThis(),
        };
        arg.call(scopedWhere);
      }
      return builder;
    }),
    orderBy: vi.fn().mockReturnThis(),
    first: vi.fn().mockResolvedValue(firstResult),
  };

  return builder;
}

/** `comments` rows the per-ticket one-off Cc/Bcc lookup reads. Reset per test. */
const oneOffRecipientRows: { rows: unknown[] } = { rows: [] };

function makeRowListQueryBuilder(rows: unknown[]) {
  const builder: any = {
    select: vi.fn().mockReturnThis(),
    where: vi.fn().mockReturnThis(),
    whereRaw: vi.fn().mockReturnThis(),
    whereNotNull: vi.fn().mockReturnThis(),
    orderBy: vi.fn().mockReturnThis(),
    first: vi.fn().mockResolvedValue(rows[0]),
    then: (resolve: any, reject: any) => Promise.resolve(rows).then(resolve, reject),
  };

  return builder;
}

function buildEmailData(
  overrides: Partial<EmailMessageDetails> = {}
): EmailMessageDetails {
  return stampSenderAuth({
    id: 'email-1',
    provider: 'google',
    providerId: 'provider-1',
    tenant: 'tenant-1',
    receivedAt: '2026-02-11T00:00:00.000Z',
    from: { email: 'sender@example.com', name: 'Sender' },
    to: [{ email: 'support@example.com', name: 'Support' }],
    subject: 'Inbound subject',
    body: { text: 'Hello from client', html: undefined },
    attachments: [],
    headers: {
      'authentication-results': 'mx.example; spf=pass smtp.mailfrom=example.com',
    },
    ...overrides,
  });
}

vi.mock('@alga-psa/authorization/rbac', () => ({ hasPermission: async () => true }));
vi.mock('@alga-psa/authorization/ticketRecordAuthorization', async original => ({
  ...(await original<typeof import('@alga-psa/authorization/ticketRecordAuthorization')>()),
  authorizeTicketRecordAccess: async () => ({}),
}));

vi.mock('@alga-psa/db', () => ({
  withAdminTransaction: (callback: (trx: any) => Promise<any>) =>
    withAdminTransactionMock(callback),
  tenantDb: (conn: any, tenant: string) => ({
    tenantJoin: (builder: any) => builder,
    table: (table: string) => conn(table).where({ tenant }),
  }),
}));

// The sender-organization lookup is a database read of its own (covered against the real schema by
// the seat technician journey test). Here every internal sender is ordinary MSP staff.
vi.mock('../../../lib/notificationAudience', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/notificationAudience')>()),
  resolveInboundReplyAudience: vi.fn(async () => ({ seat: false })),
}));

vi.mock('../../../workflow/actions/emailWorkflowActions', () => ({
  parseEmailReplyBody: (...args: any[]) => parseEmailReplyBodyMock(...args),
  findTicketByReplyToken: (...args: any[]) => findTicketByReplyTokenMock(...args),
  findTicketByEmailThread: (...args: any[]) => findTicketByEmailThreadMock(...args),
  resolveInboundTicketDefaults: (...args: any[]) => resolveInboundTicketDefaultsMock(...args),
  resolveEffectiveInboundTicketDefaults: (...args: any[]) => resolveEffectiveInboundTicketDefaultsMock(...args),
  findContactByEmail: (...args: any[]) => findContactByEmailMock(...args),
  findInboundEmailDomainMapping: (...args: any[]) => findInboundEmailDomainMappingMock(...args),
  createContactForInboundSender: (...args: any[]) => createContactForInboundSenderMock(...args),
  findValidClientPrimaryContactId: (...args: any[]) => findValidClientPrimaryContactIdMock(...args),
  findInboundEmailProviderMailbox: async (...args: any[]) => ({
    address: await findEmailProviderMailboxAddressMock(...args),
    conversationReplyAcceptedAt: null,
  }),
  upsertTicketWatchListRecipients: (...args: any[]) => upsertTicketWatchListRecipientsMock(...args),
  createTicketFromEmail: (...args: any[]) => createTicketFromEmailMock(...args),
  createCommentFromEmail: (...args: any[]) => createCommentFromEmailMock(...args),
  processEmailAttachment: (...args: any[]) => processEmailAttachmentMock(...args),
}));

vi.mock('../processInboundEmailArtifacts', () => ({
  canArchiveOriginalEmail: async () => false,
  processInboundEmailArtifactsBestEffort: (...args: any[]) =>
    processInboundEmailArtifactsBestEffortMock(...args),
}));

describe('processInboundEmailInApp additional authorship paths', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    oneOffRecipientRows.rows = [];

    withAdminTransactionMock.mockImplementation(async (callback: (trx: any) => Promise<any>) => {
      const trx: any = vi.fn((table: string) => {
        if (table === 'tickets') return makeQueryBuilder({ ticket_id: 'fixture', board_id: 'board', client_id: 'client-1' });
        if (table === 'tenants') return makeQueryBuilder({ product_code: 'psa' });
        if (table === 'users') return makeQueryBuilder({ user_id: 'internal-user-1', user_type: 'internal' });
        if (table === 'comments') {
          return makeRowListQueryBuilder(oneOffRecipientRows.rows);
        }
        if (
          table === 'tickets as t' ||
          table === 'comments as c' ||
          table === 'email_sending_logs' ||
          table === 'comment_threads' ||
          table === 'statuses' ||
          table === 'boards'
        ) {
          return makeQueryBuilder(undefined);
        }
        throw new Error(`Unexpected table in unit test: ${table}`);
      });

      trx.raw = (sql: string) => sql;
      return callback(trx);
    });

    parseEmailReplyBodyMock.mockResolvedValue({
      sanitizedText: 'Sanitized inbound body',
      sanitizedHtml: undefined,
      confidence: 0.95,
      strategy: 'plain',
      appliedHeuristics: [],
      warnings: [],
      tokens: {},
    });
    findTicketByReplyTokenMock.mockResolvedValue(null);
    findTicketByEmailThreadMock.mockResolvedValue(null);
    resolveInboundTicketDefaultsMock.mockResolvedValue({
      client_id: 'default-client-id',
      board_id: 'board-id',
      status_id: 'status-id',
      priority_id: 'priority-id',
      category_id: undefined,
      subcategory_id: undefined,
      location_id: undefined,
      entered_by: 'entered-by-user',
    });
    findInboundEmailDomainMappingMock.mockResolvedValue(null);
    findValidClientPrimaryContactIdMock.mockResolvedValue(null);
    findEmailProviderMailboxAddressMock.mockResolvedValue('support@example.com');
    upsertTicketWatchListRecipientsMock.mockResolvedValue({ updated: true, watchList: [] });
    resolveEffectiveInboundTicketDefaultsMock.mockResolvedValue({
      defaults: {
        client_id: 'default-client-id',
        board_id: 'board-id',
        status_id: 'status-id',
        priority_id: 'priority-id',
        category_id: undefined,
        subcategory_id: undefined,
        location_id: undefined,
        entered_by: 'entered-by-user',
      },
      source: 'provider_default',
    });
    findInboundEmailDomainMappingMock.mockResolvedValue(null);
    findValidClientPrimaryContactIdMock.mockResolvedValue(null);
    createTicketFromEmailMock.mockResolvedValue({
      ticket_id: 'ticket-1',
      ticket_number: 'T-1',
    });
    createCommentFromEmailMock.mockResolvedValue('comment-1');
    processEmailAttachmentMock.mockResolvedValue({
      success: true,
    });
    processInboundEmailArtifactsBestEffortMock.mockResolvedValue(undefined);
  });

  it('T015: unmatched new-ticket sender keeps fallback path without contact_id', async () => {
    findContactByEmailMock.mockResolvedValue(null);

    const { processInboundEmailInApp } = await import('../processInboundEmailInApp');

    const result = await processInboundEmailInApp({
      tenantId: 'tenant-1',
      providerId: 'provider-1',
      emailData: buildEmailData(),
    });

    expect(result.outcome).toBe('created');
    expect(findContactByEmailMock).toHaveBeenCalledWith('sender@example.com', 'tenant-1', {
      defaultClientId: 'default-client-id',
    });
    expect(createTicketFromEmailMock).toHaveBeenCalledWith(
      expect.objectContaining({
        contact_id: undefined,
        attributes: {
          watch_list: [
            {
              email: 'sender@example.com',
              active: true,
              name: 'Sender',
              source: 'inbound_from',
            },
          ],
        },
      }),
      'tenant-1'
    );
    expect(createCommentFromEmailMock).toHaveBeenCalledWith(
      expect.objectContaining({
        author_type: 'contact',
        author_id: undefined,
        contact_id: undefined,
        metadata: expect.objectContaining({
          unmatchedSender: true,
        }),
      }),
      'tenant-1'
    );
  });

  it('T017: reply-token path forwards both author_id and contact_id when contact has user', async () => {
    findContactByEmailMock.mockResolvedValue({
      is_inactive: false,
      contact_id: 'contact-reply-1',
      client_id: 'client-1',
      user_id: 'client-user-1',
      email: 'sender@example.com',
      name: 'Sender',
      client_name: 'Client',
    });
    parseEmailReplyBodyMock.mockResolvedValue({
      sanitizedText: 'Reply body',
      sanitizedHtml: undefined,
      confidence: 0.95,
      strategy: 'plain',
      appliedHeuristics: [],
      warnings: [],
      tokens: { conversationToken: 'reply-token-1' },
    });
    findTicketByReplyTokenMock.mockResolvedValue({ ticketId: 'ticket-reply-1' });

    const { processInboundEmailInApp } = await import('../processInboundEmailInApp');

    const result = await processInboundEmailInApp({
      tenantId: 'tenant-1',
      providerId: 'provider-1',
      emailData: buildEmailData({ id: 'email-reply-1' }),
    });

    expect(result).toMatchObject({
      outcome: 'replied',
      matchedBy: 'reply_token',
      ticketId: 'ticket-reply-1',
    });
    expect(findContactByEmailMock).toHaveBeenCalledWith('sender@example.com', 'tenant-1', {
      ticketId: 'ticket-reply-1',
    });
    expect(createCommentFromEmailMock).toHaveBeenCalledWith(
      expect.objectContaining({
        ticket_id: 'ticket-reply-1',
        author_type: 'contact',
        author_id: 'client-user-1',
        contact_id: 'contact-reply-1',
      }),
      'tenant-1'
    );
  });

  it('T018: reply-token path promotes exact internal-user email matches to internal authorship', async () => {
    findContactByEmailMock.mockResolvedValue({
      is_inactive: false,
      user_id: 'internal-user-1',
      user_type: 'internal',
      email: 'robert@nineminds.com',
      name: 'Robert Isaacs',
    });
    parseEmailReplyBodyMock.mockResolvedValue({
      sanitizedText: 'Reply body',
      sanitizedHtml: undefined,
      confidence: 0.95,
      strategy: 'plain',
      appliedHeuristics: [],
      warnings: [],
      tokens: { conversationToken: 'reply-token-1' },
    });
    findTicketByReplyTokenMock.mockResolvedValue({ ticketId: 'ticket-reply-1' });

    const { processInboundEmailInApp } = await import('../processInboundEmailInApp');

    const result = await processInboundEmailInApp({
      tenantId: 'tenant-1',
      providerId: 'provider-1',
      emailData: buildEmailData({
        id: 'email-reply-internal-1',
        from: { email: 'ROBERT@NINEMINDS.COM', name: 'Robert Isaacs' },
        headers: { 'authentication-results': 'mx.nineminds.com; dmarc=pass header.from=nineminds.com' },
      }),
    });

    expect(result).toMatchObject({
      outcome: 'replied',
      matchedBy: 'reply_token',
      ticketId: 'ticket-reply-1',
    });
    expect(createCommentFromEmailMock).toHaveBeenCalledWith(
      expect.objectContaining({
        ticket_id: 'ticket-reply-1',
        author_type: 'internal',
        author_id: 'internal-user-1',
        contact_id: undefined,
      }),
      'tenant-1'
    );
  });

  it('T019: thread-header path without an authorized sender contact is quarantined', async () => {
    // A thread-header match whose sender resolves to no contact (and is neither
    // an internal user nor an active watcher) is the spoofed-reply hijack vector:
    // the hijack guard quarantines it instead of appending a comment to the
    // originating ticket.
    findContactByEmailMock.mockResolvedValue(null);
    findTicketByReplyTokenMock.mockResolvedValue(null);
    findTicketByEmailThreadMock.mockResolvedValue({ ticketId: 'ticket-thread-1' });

    const { processInboundEmailInApp } = await import('../processInboundEmailInApp');

    const result = await processInboundEmailInApp({
      tenantId: 'tenant-1',
      providerId: 'provider-1',
      emailData: buildEmailData({
        id: 'email-thread-1',
        threadId: 'thread-1',
        inReplyTo: 'message-parent',
        references: ['message-parent'],
      }),
    });

    expect(result).toMatchObject({
      outcome: 'quarantined',
      reason: 'unauthorized_thread_header_sender',
      matchedBy: 'thread_headers',
      ticketId: 'ticket-thread-1',
    });
    expect(findContactByEmailMock).toHaveBeenCalledWith('sender@example.com', 'tenant-1', {
      ticketId: 'ticket-thread-1',
    });
    expect(createCommentFromEmailMock).not.toHaveBeenCalled();
  });

  it('T036: new-ticket inbound processing preserves the exact sender email separately when the contact matched through an additional email row', async () => {
    findContactByEmailMock.mockResolvedValue({
      is_inactive: false,
      contact_id: 'contact-additional-1',
      client_id: 'client-1',
      user_id: 'client-user-1',
      email: 'primary@example.com',
      matched_email: 'billing@example.com',
      name: 'Billing Sender',
      client_name: 'Client',
    });

    const { processInboundEmailInApp } = await import('../processInboundEmailInApp');

    const result = await processInboundEmailInApp({
      tenantId: 'tenant-1',
      providerId: 'provider-1',
      emailData: buildEmailData({
        from: { email: 'billing@example.com', name: 'Billing Sender' },
        headers: { 'authentication-results': 'mx.example; spf=pass smtp.mailfrom=example.com' },
      }),
    });

    expect(result.outcome).toBe('created');
    expect(createTicketFromEmailMock).toHaveBeenCalledWith(
      expect.objectContaining({
        client_id: 'client-1',
        contact_id: 'contact-additional-1',
      }),
      'tenant-1'
    );
    expect(createCommentFromEmailMock).toHaveBeenCalledWith(
      expect.objectContaining({
        author_type: 'contact',
        author_id: 'client-user-1',
        contact_id: 'contact-additional-1',
        metadata: expect.objectContaining({
          unmatchedSender: false,
          email: expect.objectContaining({
            fromAddress: 'billing@example.com',
          }),
        }),
      }),
      'tenant-1'
    );
  });

  it('T036: preserves the exact matched sender email separately from the contact primary email when an additional email matches', async () => {
    findContactByEmailMock.mockResolvedValue({
      is_inactive: false,
      contact_id: 'contact-additional-1',
      client_id: 'client-1',
      user_id: 'client-user-1',
      email: 'primary@example.com',
      matched_email: 'billing@example.com',
      name: 'Billing Contact',
      client_name: 'Client 1',
    });

    const { processInboundEmailInApp } = await import('../processInboundEmailInApp');

    const result = await processInboundEmailInApp({
      tenantId: 'tenant-1',
      providerId: 'provider-1',
      emailData: buildEmailData({
        from: { email: 'billing@example.com', name: 'Billing Contact' },
        headers: { 'authentication-results': 'mx.example; spf=pass smtp.mailfrom=example.com' },
      }),
    });

    expect(result).toMatchObject({
      outcome: 'created',
      ticketId: 'ticket-1',
      commentId: 'comment-1',
    });
    expect(createCommentFromEmailMock).toHaveBeenCalledWith(
      expect.objectContaining({
        ticket_id: 'ticket-1',
        author_type: 'contact',
        author_id: 'client-user-1',
        contact_id: 'contact-additional-1',
        metadata: expect.objectContaining({
          unmatchedSender: false,
          email: expect.objectContaining({
            fromAddress: 'billing@example.com',
            matchedAddress: 'billing@example.com',
            contactEmail: 'primary@example.com',
          }),
        }),
      }),
      'tenant-1'
    );
  });

  it('T040: Gmail-shaped Authentication-Results resolves a known contact as email_match', async () => {
    findContactByEmailMock.mockResolvedValue({
      is_inactive: false,
      contact_id: 'contact-gmail-1',
      client_id: 'client-gmail-1',
      user_id: 'client-user-gmail-1',
      email: 'munjal@joymode.io',
      name: 'Munjal Thakkar',
      client_name: 'Joymode Business Solutions',
    });

    const { processInboundEmailInApp } = await import('../processInboundEmailInApp');

    const result = await processInboundEmailInApp({
      tenantId: 'tenant-1',
      providerId: 'provider-1',
      emailData: buildEmailData({
        from: { email: 'munjal@joymode.io', name: 'Munjal Thakkar' },
        headers: {
          'authentication-results': `mx.google.com;
       dkim=pass header.i=@techff.onmicrosoft.com header.s=selector1-techff-onmicrosoft-com header.b="cmLi/gLS";
       arc=pass (i=1 spf=pass spfdomain=joymode.io dkim=pass dkdomain=joymode.io dmarc=pass fromdomain=joymode.io);
       spf=pass (google.com: domain of munjal@joymode.io designates 2a01:111:f403:c005::5 as permitted sender) smtp.mailfrom=munjal@joymode.io`,
        },
      }),
    });

    expect(result.outcome).toBe('created');
    expect(findContactByEmailMock).toHaveBeenCalledWith('munjal@joymode.io', 'tenant-1', {
      defaultClientId: 'default-client-id',
    });
    expect(createTicketFromEmailMock).toHaveBeenCalledWith(
      expect.objectContaining({
        client_id: 'client-gmail-1',
        contact_id: 'contact-gmail-1',
        email_metadata: expect.objectContaining({
          clientMatchSource: 'email_match',
          authResults: expect.objectContaining({
            aligned: { spf: true, dkim: false, dmarc: false },
            dmarc: null,
          }),
        }),
      }),
      'tenant-1'
    );
    expect(createCommentFromEmailMock).toHaveBeenCalledWith(
      expect.objectContaining({
        author_type: 'contact',
        author_id: 'client-user-gmail-1',
        contact_id: 'contact-gmail-1',
        metadata: expect.objectContaining({
          unmatchedSender: false,
        }),
      }),
      'tenant-1'
    );
  });
  it('T038: a token-matched reply from a one-off Cc recipient creates a comment without adding a watcher', async () => {
    findContactByEmailMock.mockResolvedValue(null);
    parseEmailReplyBodyMock.mockResolvedValue({
      sanitizedText: 'Reply body',
      sanitizedHtml: undefined,
      confidence: 0.95,
      strategy: 'plain',
      appliedHeuristics: [],
      warnings: [],
      tokens: { conversationToken: 'reply-token-oneoff' },
    });
    findTicketByReplyTokenMock.mockResolvedValue({ ticketId: 'ticket-oneoff-1' });
    oneOffRecipientRows.rows = [
      { metadata: { email_recipients: { cc: [{ email: 'Vendor@Example.com' }], bcc: [] } } },
    ];

    const { processInboundEmailInApp } = await import('../processInboundEmailInApp');

    const result = await processInboundEmailInApp({
      tenantId: 'tenant-1',
      providerId: 'provider-1',
      emailData: buildEmailData({
        id: 'email-oneoff-1',
        from: { email: 'vendor@example.com', name: 'Vendor' },
      }),
    });

    expect(result).toMatchObject({ outcome: 'replied', matchedBy: 'reply_token' });
    expect(createCommentFromEmailMock).toHaveBeenCalled();
    expect(upsertTicketWatchListRecipientsMock).not.toHaveBeenCalled();
  });

  it('T039/T040: reply-all keeps one-off recipients off the watch list but still adds a brand-new address', async () => {
    findContactByEmailMock.mockResolvedValue({
      is_inactive: false,
      contact_id: 'contact-requester-1',
      client_id: 'client-1',
      email: 'requester@example.com',
      matched_email: 'requester@example.com',
      user_type: 'client',
    });
    parseEmailReplyBodyMock.mockResolvedValue({
      sanitizedText: 'Reply body',
      sanitizedHtml: undefined,
      confidence: 0.95,
      strategy: 'plain',
      appliedHeuristics: [],
      warnings: [],
      tokens: { conversationToken: 'reply-token-replyall' },
    });
    findTicketByReplyTokenMock.mockResolvedValue({ ticketId: 'ticket-oneoff-2' });
    oneOffRecipientRows.rows = [
      { metadata: { email_recipients: { cc: [{ email: 'vendor@example.com' }], bcc: [{ email: 'boss@msp.test' }] } } },
    ];

    const { processInboundEmailInApp } = await import('../processInboundEmailInApp');

    await processInboundEmailInApp({
      tenantId: 'tenant-1',
      providerId: 'provider-1',
      emailData: buildEmailData({
        id: 'email-oneoff-2',
        from: { email: 'requester@example.com', name: 'Requester' },
        headers: {
          'authentication-results': 'mx.example; spf=pass smtp.mailfrom=example.com',
        },
        cc: [
          { email: 'vendor@example.com', name: 'Vendor' },
          { email: 'boss@msp.test', name: 'Boss' },
          { email: 'newcomer@example.com', name: 'Newcomer' },
        ],
      }),
    });

    expect(upsertTicketWatchListRecipientsMock).toHaveBeenCalledWith(
      {
        ticketId: 'ticket-oneoff-2',
        recipients: [
          { email: 'newcomer@example.com', active: true, source: 'inbound_cc', name: 'Newcomer' },
        ],
      },
      'tenant-1'
    );
  });

  it('T041: a thread-header-only reply from a one-off Cc recipient is accepted, not quarantined', async () => {
    findContactByEmailMock.mockResolvedValue(null);
    findTicketByReplyTokenMock.mockResolvedValue(null);
    findTicketByEmailThreadMock.mockResolvedValue({ ticketId: 'ticket-oneoff-3' });
    oneOffRecipientRows.rows = [
      { metadata: { email_recipients: { cc: [], bcc: [{ email: 'vendor@example.com' }] } } },
    ];

    const { processInboundEmailInApp } = await import('../processInboundEmailInApp');

    const result = await processInboundEmailInApp({
      tenantId: 'tenant-1',
      providerId: 'provider-1',
      emailData: buildEmailData({
        id: 'email-oneoff-3',
        threadId: 'thread-oneoff-3',
        inReplyTo: 'message-parent',
        references: ['message-parent'],
        from: { email: 'vendor@example.com', name: 'Vendor' },
      }),
    });

    expect(result).toMatchObject({ outcome: 'replied', matchedBy: 'thread_headers' });
    expect(createCommentFromEmailMock).toHaveBeenCalled();
  });

  it('T042: a thread-header-only reply from an address never copied on this ticket is still quarantined', async () => {
    findContactByEmailMock.mockResolvedValue(null);
    findTicketByReplyTokenMock.mockResolvedValue(null);
    findTicketByEmailThreadMock.mockResolvedValue({ ticketId: 'ticket-oneoff-4' });
    // Copied on some other ticket only: the lookup is ticket-scoped, so this
    // ticket's set is empty.
    oneOffRecipientRows.rows = [];

    const { processInboundEmailInApp } = await import('../processInboundEmailInApp');

    const result = await processInboundEmailInApp({
      tenantId: 'tenant-1',
      providerId: 'provider-1',
      emailData: buildEmailData({
        id: 'email-oneoff-4',
        threadId: 'thread-oneoff-4',
        inReplyTo: 'message-parent',
        references: ['message-parent'],
        from: { email: 'stranger@example.com', name: 'Stranger' },
      }),
    });

    expect(result).toMatchObject({
      outcome: 'quarantined',
      reason: 'unauthorized_thread_header_sender',
    });
    expect(createCommentFromEmailMock).not.toHaveBeenCalled();
  });
});
