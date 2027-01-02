import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { UnifiedInboundEmailQueueJob } from '@alga-psa/shared/interfaces/inbound-email.interfaces';
import { createHash } from 'node:crypto';

const getAdminConnectionMock = vi.fn();
const processInboundEmailInAppMock = vi.fn();
const microsoftConnectMock = vi.fn();
const microsoftDownloadMessageSourceMock = vi.fn();
const microsoftGetMessageDetailsMock = vi.fn();
const microsoftGetMessageParentFolderIdMock = vi.fn();
const microsoftResolveFolderIdsMock = vi.fn();
const gmailConnectMock = vi.fn();
const gmailListMessagesSinceMock = vi.fn();
const gmailGetMessageDetailsMock = vi.fn();
const gmailDownloadMessageSourceMock = vi.fn();
const simpleParserMock = vi.fn();
const imapConnectMock = vi.fn();
const imapGetMailboxLockMock = vi.fn();
const imapFetchMock = vi.fn();
const imapLogoutMock = vi.fn();
const imapCloseMock = vi.fn();
const imapOnMock = vi.fn();
const getTenantSecretMock = vi.fn();
const imapClientOptionsMock: any[] = [];
const dnsLookupMock = vi.fn();
const imapOptionsMock = vi.fn();

vi.mock('@alga-psa/db/admin', () => ({
  getAdminConnection: (...args: any[]) => getAdminConnectionMock(...args),
}));

vi.mock('node:dns/promises', () => ({
  default: { lookup: (...args: any[]) => dnsLookupMock(...args) },
  lookup: (...args: any[]) => dnsLookupMock(...args),
}));

vi.mock('@alga-psa/db', () => ({
  tenantDb: (conn: any, _tenant: string) => ({
    table: (t: string) => conn(t),
    tenantJoin: (q: any, t: string, _l?: any, _r?: any, o: any = {}) =>
      o?.type === 'left' ? (q.leftJoin?.(t) ?? q) : (q.join?.(t) ?? q),
  }),
}));

vi.mock('@alga-psa/shared/services/email/processInboundEmailInApp', () => ({
  processInboundEmailInApp: (...args: any[]) => processInboundEmailInAppMock(...args),
}));

vi.mock('@alga-psa/shared/services/email/microsoftEmailProviderConfig', () => ({
  buildMicrosoftEmailProviderConfig: vi.fn(async (config) => config),
}));

vi.mock('@alga-psa/shared/services/email/providers/MicrosoftGraphAdapter', () => ({
  MicrosoftGraphAdapter: class MicrosoftGraphAdapter {
    connect(...args: any[]) {
      return microsoftConnectMock(...args);
    }
    downloadMessageSource(...args: any[]) {
      return microsoftDownloadMessageSourceMock(...args);
    }
    getMessageDetails(...args: any[]) {
      return microsoftGetMessageDetailsMock(...args);
    }
    getMessageParentFolderId(...args: any[]) {
      return microsoftGetMessageParentFolderIdMock(...args);
    }
    resolveFolderIds(...args: any[]) {
      return microsoftResolveFolderIdsMock(...args);
    }
  },
}));

vi.mock('@alga-psa/shared/services/email/providers/GmailAdapter', () => ({
  GmailAdapter: class GmailAdapter {
    connect(...args: any[]) {
      return gmailConnectMock(...args);
    }
    listMessagesSince(...args: any[]) {
      return gmailListMessagesSinceMock(...args);
    }
    getMessageDetails(...args: any[]) {
      return gmailGetMessageDetailsMock(...args);
    }
    downloadMessageSource(...args: any[]) {
      return gmailDownloadMessageSourceMock(...args);
    }
  },
}));

vi.mock('mailparser', () => ({
  simpleParser: (...args: any[]) => simpleParserMock(...args),
}));

vi.mock('imapflow', () => ({
  ImapFlow: class ImapFlow {
    constructor(options: any) { imapClientOptionsMock.push(options); imapOptionsMock(options); }
    connect(...args: any[]) {
      return imapConnectMock(...args);
    }
    getMailboxLock(...args: any[]) {
      return imapGetMailboxLockMock(...args);
    }
    fetch(...args: any[]) {
      return imapFetchMock(...args);
    }
    on(...args: any[]) {
      return imapOnMock(...args);
    }
    logout(...args: any[]) {
      return imapLogoutMock(...args);
    }
    close(...args: any[]) {
      return imapCloseMock(...args);
    }
  },
}));

vi.mock('@alga-psa/core/secrets', () => ({
  getSecretProviderInstance: async () => ({
    getTenantSecret: (...args: any[]) => getTenantSecretMock(...args),
  }),
}));

function createDbMock(params: {
  microsoftRow?: any;
  googleProviderRow?: any;
  googleConfigRow?: any;
  imapRow?: any;
}) {
  const emailProcessedInsertMock = vi.fn(async () => undefined);
  const emailProcessedUpdateMock = vi.fn(async () => 1);
  const googleConfigUpdateMock = vi.fn(async () => 1);

  const db = vi.fn((table: string) => {
    if (table === 'microsoft_email_provider_config as mc') {
      const builder = {
        join() {
          return builder;
        },
        where() {
          return builder;
        },
        andWhere() {
          return builder;
        },
        whereNull() {
          return builder;
        },
        async first() {
          return params.microsoftRow || null;
        },
      };
      return builder;
    }

    if (table === 'email_providers') {
      const builder = {
        where() {
          return builder;
        },
        andWhere() {
          return builder;
        },
        whereNull() {
          return builder;
        },
        async first() {
          return params.googleProviderRow || null;
        },
        async update() {
          return 1;
        },
      };
      return builder;
    }

    if (table === 'google_email_provider_config') {
      const builder = {
        where() {
          return builder;
        },
        whereRaw() {
          return builder;
        },
        async first() {
          return params.googleConfigRow || null;
        },
        async update(...args: any[]) {
          return googleConfigUpdateMock(...args);
        },
      };
      return builder;
    }

    if (table === 'imap_email_provider_config as ic') {
      const builder = {
        join() {
          return builder;
        },
        where() {
          return builder;
        },
        andWhere() {
          return builder;
        },
        whereNull() {
          return builder;
        },
        async first() {
          return params.imapRow || null;
        },
      };
      return builder;
    }

    if (table === 'email_processed_messages') {
      return {
        insert: (...args: any[]) => emailProcessedInsertMock(...args),
        where: () => ({
          update: (...args: any[]) => emailProcessedUpdateMock(...args),
        }),
      };
    }

    throw new Error(`Unexpected table access in test: ${table}`);
  }) as any;

  db.raw = (value: string) => value;
  db.fn = {
    now: () => new Date().toISOString(),
  };

  return { db, emailProcessedInsertMock, emailProcessedUpdateMock, googleConfigUpdateMock };
}

describe('unified inbound queue processor consume-time provider fetch', () => {
  beforeEach(() => {
    getAdminConnectionMock.mockReset();
    processInboundEmailInAppMock.mockReset();
    microsoftConnectMock.mockReset();
    microsoftDownloadMessageSourceMock.mockReset();
    microsoftGetMessageDetailsMock.mockReset();
    microsoftGetMessageParentFolderIdMock.mockReset();
    microsoftResolveFolderIdsMock.mockReset();
    // Default: fetched message lives inside a monitored folder so the
    // fetch-time folder-scope guard admits it; folder-scope rejection has
    // dedicated coverage in microsoftFolderScope.test.ts.
    microsoftGetMessageParentFolderIdMock.mockResolvedValue('monitored-folder');
    microsoftResolveFolderIdsMock.mockResolvedValue(new Set(['monitored-folder']));
    gmailConnectMock.mockReset();
    gmailListMessagesSinceMock.mockReset();
    gmailGetMessageDetailsMock.mockReset();
    gmailDownloadMessageSourceMock.mockReset();
    simpleParserMock.mockReset();
    imapConnectMock.mockReset();
    imapOptionsMock.mockReset();
    imapGetMailboxLockMock.mockReset();
    imapFetchMock.mockReset();
    imapLogoutMock.mockReset();
    imapCloseMock.mockReset();
    imapOnMock.mockReset();
    getTenantSecretMock.mockReset();
    imapClientOptionsMock.length = 0;
    dnsLookupMock.mockReset();
    dnsLookupMock.mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);

    processInboundEmailInAppMock.mockResolvedValue({
      outcome: 'created',
      ticketId: 'ticket-1',
      commentId: 'comment-1',
    });

    imapConnectMock.mockResolvedValue(undefined);
    imapGetMailboxLockMock.mockResolvedValue({ release: vi.fn() });
    imapLogoutMock.mockResolvedValue(undefined);
    imapCloseMock.mockResolvedValue(undefined);
    getTenantSecretMock.mockResolvedValue('password-1');
  });

  it.each([
    ['T009', 'microsoft', true, '2026-07-23T18:00:00.000Z', 'provider_paused'],
    ['T010', 'google', true, '2026-07-23T18:00:00.000Z', 'provider_paused'],
    ['T011', 'imap', true, '2026-07-23T18:00:00.000Z', 'provider_paused'],
    ['T012', 'microsoft', false, null, 'provider_inactive'],
  ])('%s: %s gated jobs complete as skips without processing records', async (
    _id,
    provider,
    isActive,
    inboundPausedAt,
    expectedReason
  ) => {
    const { db, emailProcessedInsertMock } = createDbMock({
      googleProviderRow: {
        id: `provider-${provider}-gated`,
        tenant: 'tenant-1',
        provider_type: provider,
        is_active: isActive,
        inbound_paused_at: inboundPausedAt,
      },
    });
    getAdminConnectionMock.mockResolvedValue(db);
    const { processUnifiedInboundEmailQueueJob } = await import(
      '../../services/email/unifiedInboundEmailQueueJobProcessor'
    );

    const result = await processUnifiedInboundEmailQueueJob({
      jobId: `job-${provider}-gated`,
      schemaVersion: 1,
      tenantId: 'tenant-1',
      providerId: `provider-${provider}-gated`,
      provider,
      pointer: provider === 'microsoft'
        ? { subscriptionId: 'sub-1', messageId: 'msg-1', resource: '/messages/msg-1', changeType: 'created' }
        : provider === 'google'
          ? { historyId: '42', emailAddress: 'support@example.com' }
          : { mailbox: 'INBOX', uid: '77', messageId: 'msg-1' },
      enqueuedAt: new Date().toISOString(),
      attempt: 0,
      maxAttempts: 5,
    } as UnifiedInboundEmailQueueJob);

    expect(result).toMatchObject({
      outcome: 'skipped',
      skippedCount: 1,
      reason: expectedReason,
    });
    expect(processInboundEmailInAppMock).not.toHaveBeenCalled();
    expect(emailProcessedInsertMock).not.toHaveBeenCalled();
  });

  it('T012: Microsoft pointer fetch resolves full email payload before processing', async () => {
    // email-service runs in production without any web address setting.
    vi.stubEnv('NODE_ENV', 'production');
    for (const name of ['PUBLIC_WEBHOOK_BASE_URL', 'APPLICATION_URL', 'NEXT_PUBLIC_BASE_URL', 'NEXTAUTH_URL']) {
      vi.stubEnv(name, '');
    }
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });

    const { db } = createDbMock({
      microsoftRow: {
        id: 'provider-ms-1',
        tenant: 'tenant-1',
        mailbox: 'support@example.com',
        is_active: true,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      },
    });
    getAdminConnectionMock.mockResolvedValue(db);

    // Direct mail can carry arbitrary X-* headers. It has no list markers or
    // Authentication-Results, so this forged processor metadata must not reach
    // the contact-attribution gate as a verified list rewrite.
    const rawMimeBuffer = Buffer.from([
      'From: Sender <sender@example.com>',
      'To: Support <support@example.com>',
      'Subject: Microsoft Subject',
      'x-resolved-original-sender: victim@example.com',
      '',
      'Microsoft Body',
    ].join('\r\n'));
    microsoftDownloadMessageSourceMock.mockResolvedValue(rawMimeBuffer);
    simpleParserMock.mockResolvedValue({
      messageId: '<ms-msg-1@example.com>',
      date: new Date('2026-03-01T00:00:00.000Z'),
      from: { value: [{ address: 'sender@example.com', name: 'Sender' }] },
      to: { value: [{ address: 'support@example.com', name: 'Support' }] },
      cc: { value: [] },
      subject: 'Microsoft Subject',
      text: 'Microsoft Body',
      html: '<p>Microsoft Body<img src="cid:inline-image-1" /></p>',
      headers: new Map([
        ['x-resolved-original-sender', 'victim@example.com'],
      ]),
      attachments: [
        {
          contentId: 'inline-image-1',
          filename: 'image.png',
          contentType: 'image/png',
          size: 4,
          contentDisposition: 'inline',
          content: Buffer.from('png!'),
        },
      ],
    });

    const { processUnifiedInboundEmailQueueJob } = await import(
      '../../services/email/unifiedInboundEmailQueueJobProcessor'
    );
    const result = await processUnifiedInboundEmailQueueJob({
      jobId: 'job-ms-1',
      schemaVersion: 1,
      tenantId: 'tenant-1',
      providerId: 'provider-ms-1',
      provider: 'microsoft',
      pointer: {
        subscriptionId: 'sub-ms-1',
        messageId: 'ms-msg-1',
        resource: '/users/user/messages/ms-msg-1',
        changeType: 'created',
      },
      enqueuedAt: new Date().toISOString(),
      attempt: 0,
      maxAttempts: 5,
    } as UnifiedInboundEmailQueueJob);

    expect(result).toMatchObject({
      outcome: 'processed',
      processedCount: 1,
      dedupedCount: 0,
    });
    expect(microsoftConnectMock).toHaveBeenCalledTimes(1);
    expect(microsoftDownloadMessageSourceMock).toHaveBeenCalledWith('ms-msg-1');
    expect(microsoftGetMessageDetailsMock).not.toHaveBeenCalled();
    expect(simpleParserMock).toHaveBeenCalledWith(rawMimeBuffer, { keepCidLinks: true });
    const processedEmail = processInboundEmailInAppMock.mock.calls[0][0].emailData;
    expect(processedEmail).toMatchObject({
      id: '<ms-msg-1@example.com>',
      providerIdentity: 'provider:microsoft:ms-msg-1',
      sourceSha256: createHash('sha256').update(rawMimeBuffer).digest('hex'),
      subject: 'Microsoft Subject',
      rawMimeBase64: rawMimeBuffer.toString('base64'),
    });
    expect(processedEmail.attachments).toEqual([
      expect.objectContaining({
        contentId: 'inline-image-1',
        isInline: true,
        content: Buffer.from('png!').toString('base64'),
      }),
    ]);
    expect(processedEmail.headers).toBeUndefined();
    expect(processInboundEmailInAppMock).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: 'tenant-1',
        providerId: 'provider-ms-1',
        emailData: expect.objectContaining({
          id: '<ms-msg-1@example.com>',
          subject: 'Microsoft Subject',
          rawMimeBase64: rawMimeBuffer.toString('base64'),
        }),
      }),
      { collectDiagnostics: true, mayRetryConversationFiles: true }
    );
  });

  it('repairs sender-side double-encoded UTF-8 subjects before processing', async () => {
    const { db } = createDbMock({
      microsoftRow: { id: 'provider-ms-1', tenant: 'tenant-1', mailbox: 'support@example.com', is_active: true },
    });
    getAdminConnectionMock.mockResolvedValue(db);
    microsoftDownloadMessageSourceMock.mockResolvedValue(Buffer.from('raw mime with mojibake subject'));
    simpleParserMock.mockResolvedValue({
      messageId: '<mojibake@example.com>', date: new Date('2026-03-01T00:00:00.000Z'),
      from: { value: [{ address: 'sender@example.com' }] }, to: { value: [] }, cc: { value: [] },
      subject: '[MICT Support] Claude fÃ¼r mich', text: 'Body', attachments: [],
    });

    const { processUnifiedInboundEmailQueueJob } = await import('../../services/email/unifiedInboundEmailQueueJobProcessor');
    await processUnifiedInboundEmailQueueJob({
      jobId: 'job-mojibake', schemaVersion: 1, tenantId: 'tenant-1', providerId: 'provider-ms-1', provider: 'microsoft',
      pointer: { subscriptionId: 'sub-1', messageId: 'ms-msg-mojibake' }, enqueuedAt: new Date().toISOString(), attempt: 0, maxAttempts: 5,
    } as UnifiedInboundEmailQueueJob);

    expect(processInboundEmailInAppMock.mock.calls[0][0].emailData.subject).toBe('[MICT Support] Claude für mich');
  });

  it('binds the V1 processing record to provider identity and raw MIME bytes, not the RFC Message-ID', async () => {
    const { db, emailProcessedInsertMock } = createDbMock({
      microsoftRow: { id: 'provider-ms-1', tenant: 'tenant-1', mailbox: 'support@example.com', is_active: true },
    });
    getAdminConnectionMock.mockResolvedValue(db);
    microsoftDownloadMessageSourceMock.mockResolvedValue(Buffer.from('different content with the same header'));
    simpleParserMock.mockResolvedValue({
      messageId: '<forgeable@example.com>', date: new Date(),
      from: { value: [{ address: 'sender@example.com' }] }, to: { value: [] }, cc: { value: [] },
      subject: 'Subject', text: 'Body', attachments: [],
    });

    const { processUnifiedInboundEmailQueueJob } = await import('../../services/email/unifiedInboundEmailQueueJobProcessor');
    await processUnifiedInboundEmailQueueJob({
      jobId: 'job-provider-bound', schemaVersion: 1, tenantId: 'tenant-1', providerId: 'provider-ms-1', provider: 'microsoft',
      pointer: { subscriptionId: 'sub-1', messageId: 'provider-assigned-id' }, enqueuedAt: new Date().toISOString(), attempt: 0, maxAttempts: 5,
    } as UnifiedInboundEmailQueueJob);

    expect(emailProcessedInsertMock).toHaveBeenCalledWith(expect.objectContaining({
      message_id: 'provider:microsoft:provider-assigned-id',
      provider_message_id: 'provider:microsoft:provider-assigned-id',
      source_sha256: createHash('sha256').update('different content with the same header').digest('hex'),
    }));
  });

  it('persists parser and threading diagnostics in email_processed_messages metadata', async () => {
    const { db, emailProcessedInsertMock, emailProcessedUpdateMock } = createDbMock({
      microsoftRow: {
        id: 'provider-ms-1',
        tenant: 'tenant-1',
        mailbox: 'support@example.com',
        is_active: true,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      },
    });
    getAdminConnectionMock.mockResolvedValue(db);

    const rawMimeBuffer = Buffer.from('microsoft diagnostics raw mime payload');
    microsoftDownloadMessageSourceMock.mockResolvedValue(rawMimeBuffer);
    simpleParserMock.mockResolvedValue({
      messageId: 'ms-diagnostics-1',
      date: new Date(),
      from: { value: [{ address: 'sender@example.com', name: 'Sender' }] },
      to: { value: [{ address: 'support@example.com', name: 'Support' }] },
      cc: { value: [] },
      subject: 'Diagnostics Subject',
      text: 'Body',
      html: '<p>Body</p>',
      attachments: [],
      inReplyTo: '<prior@example.com>',
      references: ['<prior@example.com>'],
    });
    processInboundEmailInAppMock.mockResolvedValue({
      outcome: 'replied',
      matchedBy: 'reply_token',
      ticketId: 'ticket-1',
      commentId: 'comment-1',
      diagnostics: {
        parser: {
          confidence: 0.98,
          strategy: 'custom-boundary',
          heuristics: ['token-strip'],
          warnings: [],
          parseError: null,
          tokenPresent: true,
          replyTokenHash: 'a'.repeat(64),
          replyTokenSuffix: 'deadbeef',
        },
        headersSnapshot: {
          messageId: 'ms-diagnostics-1',
          threadId: 'thread-1',
          inReplyTo: '<prior@example.com>',
          references: ['<prior@example.com>'],
          from: 'sender@example.com',
          to: ['support@example.com'],
          subject: 'Diagnostics Subject',
        },
        threading: {
          tokenLookupAttempted: true,
          tokenLookupMatched: true,
          tokenLookupMissReason: null,
          tokenLookupError: null,
          headerLookupAttempted: false,
          headerLookupMatched: false,
          headerLookupMissReason: null,
          headerLookupError: null,
          matchedBy: 'reply_token',
          matchedTicketId: 'ticket-1',
          matchedCommentId: 'comment-1',
          threadId: 'thread-1',
          inReplyTo: '<prior@example.com>',
          references: ['<prior@example.com>'],
          originalMessageIdCandidate: '<prior@example.com>',
          failureReason: null,
        },
        outcome: {
          kind: 'replied',
          matchedBy: 'reply_token',
          ticketId: 'ticket-1',
          commentId: 'comment-1',
        },
      },
    });

    const { processUnifiedInboundEmailQueueJob } = await import(
      '../../services/email/unifiedInboundEmailQueueJobProcessor'
    );
    await processUnifiedInboundEmailQueueJob({
      jobId: 'job-ms-diagnostics-1',
      schemaVersion: 1,
      tenantId: 'tenant-1',
      providerId: 'provider-ms-1',
      provider: 'microsoft',
      pointer: {
        subscriptionId: 'sub-ms-1',
        messageId: 'ms-diagnostics-1',
      },
      enqueuedAt: new Date().toISOString(),
      attempt: 0,
      maxAttempts: 5,
    } as UnifiedInboundEmailQueueJob);

    const insertedMetadata = JSON.parse(emailProcessedInsertMock.mock.calls[0][0].metadata);
    expect(insertedMetadata).toMatchObject({
      queueJobId: 'job-ms-diagnostics-1',
      queueProvider: 'microsoft',
      headersSnapshot: {
        messageId: 'ms-diagnostics-1',
        threadId: '<prior@example.com>',
        inReplyTo: '<prior@example.com>',
      },
    });

    const updatedMetadata = JSON.parse(emailProcessedUpdateMock.mock.calls[0][0].metadata);
    expect(updatedMetadata).toMatchObject({
      queueJobId: 'job-ms-diagnostics-1',
      queueProvider: 'microsoft',
      parser: {
        strategy: 'custom-boundary',
        tokenPresent: true,
        replyTokenSuffix: 'deadbeef',
      },
      threading: {
        tokenLookupAttempted: true,
        tokenLookupMatched: true,
        matchedBy: 'reply_token',
        matchedTicketId: 'ticket-1',
      },
      outcome: {
        kind: 'replied',
        matchedBy: 'reply_token',
        ticketId: 'ticket-1',
        commentId: 'comment-1',
      },
    });
  });

  it('T013: Google pointer fetch resolves full email payload before processing', async () => {
    const { db, googleConfigUpdateMock } = createDbMock({
      googleProviderRow: {
        id: 'provider-g-1',
        tenant: 'tenant-1',
        mailbox: 'support@example.com',
        is_active: true,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      },
      googleConfigRow: {
        email_provider_id: 'provider-g-1',
        tenant: 'tenant-1',
        project_id: 'project-1',
        history_id: '40',
      },
    });
    getAdminConnectionMock.mockResolvedValue(db);

    gmailListMessagesSinceMock.mockResolvedValue(['g-msg-1']);
    gmailGetMessageDetailsMock.mockResolvedValue({
      id: 'g-msg-1',
      provider: 'google',
      providerId: 'provider-g-1',
      tenant: 'tenant-1',
      receivedAt: new Date().toISOString(),
      from: { email: 'sender@example.com' },
      to: [{ email: 'support@example.com' }],
      subject: 'Google Subject',
      body: { text: 'Body', html: '<p>Body</p>' },
      attachments: [],
      inReplyTo: '<parent@example.com>',
      references: ['<root@example.com>', '<parent@example.com>'],
      threadId: 'gmail-thread-1',
    } as any);

    const { processUnifiedInboundEmailQueueJob } = await import(
      '../../services/email/unifiedInboundEmailQueueJobProcessor'
    );
    const result = await processUnifiedInboundEmailQueueJob({
      jobId: 'job-g-1',
      schemaVersion: 1,
      tenantId: 'tenant-1',
      providerId: 'provider-g-1',
      provider: 'google',
      pointer: {
        historyId: '41',
        emailAddress: 'support@example.com',
      },
      enqueuedAt: new Date().toISOString(),
      attempt: 0,
      maxAttempts: 5,
    } as UnifiedInboundEmailQueueJob);

    expect(result).toMatchObject({
      outcome: 'processed',
      processedCount: 1,
      dedupedCount: 0,
    });
    expect(gmailConnectMock).toHaveBeenCalledTimes(1);
    expect(gmailListMessagesSinceMock).toHaveBeenCalledWith('40');
    expect(gmailGetMessageDetailsMock).toHaveBeenCalledWith('g-msg-1');
    expect(googleConfigUpdateMock).toHaveBeenCalledTimes(1);
    expect(processInboundEmailInAppMock).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: 'tenant-1',
        providerId: 'provider-g-1',
        emailData: expect.objectContaining({
          id: 'g-msg-1',
          subject: 'Google Subject',
          inReplyTo: '<parent@example.com>',
          references: ['<root@example.com>', '<parent@example.com>'],
          threadId: 'gmail-thread-1',
        }),
      }),
      { collectDiagnostics: true, loadSourceMime: expect.any(Function), mayRetryConversationFiles: true }
    );
    expect(gmailDownloadMessageSourceMock).not.toHaveBeenCalled();
    const rawMime = Buffer.from('Message-ID: <actual-rfc-id@example.com>\r\n\r\nBody');
    gmailDownloadMessageSourceMock.mockResolvedValue(rawMime);
    const [, { loadSourceMime }] = processInboundEmailInAppMock.mock.calls[0];
    // Admission may need the bytes twice (digest, then held source); they are downloaded once.
    expect(await loadSourceMime()).toBe(rawMime);
    expect(await loadSourceMime()).toBe(rawMime);
    expect(gmailDownloadMessageSourceMock).toHaveBeenCalledExactlyOnceWith('g-msg-1');
  });

  it('names every Gmail message still waiting when one waits for files and another for a ticket', async () => {
    const { db } = createDbMock({
      googleProviderRow: { id: 'provider-google-wait', tenant: 'tenant-1', is_active: true, mailbox: 'support@example.com' },
      googleConfigRow: { email_provider_id: 'provider-google-wait', history_id: '90' },
    });
    getAdminConnectionMock.mockResolvedValue(db);
    gmailListMessagesSinceMock.mockResolvedValue(['files', 'ticket', 'done']);
    gmailGetMessageDetailsMock.mockImplementation(async (id: string) => ({
      id, provider: 'google', providerId: 'provider-google-wait', tenant: 'tenant-1',
      receivedAt: new Date().toISOString(), from: { email: 'a@example.com' }, to: [], subject: id, body: { text: id },
    }));
    processInboundEmailInAppMock.mockImplementation(async ({ emailData }: any) => ({
      files: { outcome: 'conversation_accepted', filesPending: true },
      ticket: { outcome: 'skipped', reason: 'self_notification', ticketMayFollow: true },
      done: { outcome: 'created', ticketId: 'ticket-1' },
    } as Record<string, unknown>)[emailData.id]);
    const job: UnifiedInboundEmailQueueJob = {
      jobId: 'job-google-wait', schemaVersion: 1, tenantId: 'tenant-1', providerId: 'provider-google-wait',
      provider: 'google', pointer: { historyId: '100', emailAddress: 'support@example.com' },
      enqueuedAt: new Date().toISOString(), attempt: 0, maxAttempts: 5,
    };

    const { processUnifiedInboundEmailQueueJob } = await import(
      '@alga-psa/shared/services/email/unifiedInboundEmailQueueJobProcessor'
    );
    const result = await processUnifiedInboundEmailQueueJob(job);

    expect(result).toMatchObject({ outcome: 'deferred', retryMessageIds: ['files', 'ticket'] });
    expect([...result.waits!].sort()).toEqual(['fileWaits', 'ticketWaits']);
  });

  it('T013b: Google history cursor is not advanced when processing fails', async () => {
    const { db, googleConfigUpdateMock } = createDbMock({
      googleProviderRow: {
        id: 'provider-g-1',
        tenant: 'tenant-1',
        mailbox: 'support@example.com',
        is_active: true,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      },
      googleConfigRow: {
        email_provider_id: 'provider-g-1',
        tenant: 'tenant-1',
        project_id: 'project-1',
        history_id: '40',
      },
    });
    getAdminConnectionMock.mockResolvedValue(db);

    gmailListMessagesSinceMock.mockResolvedValue(['g-msg-1']);
    gmailGetMessageDetailsMock.mockResolvedValue({
      id: 'g-msg-1',
      provider: 'google',
      providerId: 'provider-g-1',
      tenant: 'tenant-1',
      receivedAt: new Date().toISOString(),
      from: { email: 'sender@example.com' },
      to: [{ email: 'support@example.com' }],
      subject: 'Google Subject',
      body: { text: 'Body', html: '<p>Body</p>' },
      attachments: [],
    } as any);
    processInboundEmailInAppMock.mockRejectedValueOnce(new Error('processing failed'));

    const { processUnifiedInboundEmailQueueJob } = await import(
      '../../services/email/unifiedInboundEmailQueueJobProcessor'
    );

    await expect(
      processUnifiedInboundEmailQueueJob({
        jobId: 'job-g-1b',
        schemaVersion: 1,
        tenantId: 'tenant-1',
        providerId: 'provider-g-1',
        provider: 'google',
        pointer: {
          historyId: '41',
          emailAddress: 'support@example.com',
        },
        enqueuedAt: new Date().toISOString(),
        attempt: 0,
        maxAttempts: 5,
      } as UnifiedInboundEmailQueueJob)
    ).rejects.toThrow('processing failed');

    expect(googleConfigUpdateMock).not.toHaveBeenCalled();
  });

  it.each([
    ['rollback keeps the old committed generation usable', 'generation-old', 'password-old', true],
    ['successful scope change selects only the new generation', 'generation-new', 'password-new', true],
    ['missing committed-generation credentials fail before authentication', 'generation-missing', undefined, false],
  ])('T014: IMAP pointer fetch uses %s', async (_scenario, generation, password, credentialsPresent) => {
    const { db } = createDbMock({
      imapRow: {
        id: 'provider-imap-1',
        tenant: 'tenant-1',
        mailbox: 'support@example.com',
        host: 'imap.example.com',
        port: 993,
        secure: true,
        allow_starttls: false,
        auth_type: 'password',
        username: 'imap-user',
        access_token: null,
        credential_generation: generation,
      },
    });
    getAdminConnectionMock.mockResolvedValue(db);
    getTenantSecretMock.mockImplementation(async (_tenant: string, key: string) =>
      key === `imap_password_provider-imap-1_${generation}` ? password : undefined);

    imapFetchMock.mockReturnValue(
      (async function* () {
        yield {
          uid: 300,
          source: Buffer.from('raw mime payload'),
        };
      })()
    );

    simpleParserMock.mockResolvedValue({
      messageId: '<imap-msg-300@example.com>',
      date: new Date('2026-03-01T00:00:00.000Z'),
      from: { value: [{ address: 'sender@example.com', name: 'Sender' }] },
      to: { value: [{ address: 'support@example.com', name: 'Support' }] },
      cc: { value: [] },
      subject: 'IMAP Subject',
      text: 'IMAP Body',
      html: '<p>IMAP Body</p>',
      references: ['<thread-1@example.com>'],
      inReplyTo: '<reply-1@example.com>',
      attachments: [],
    });

    const { processUnifiedInboundEmailQueueJob } = await import(
      '../../services/email/unifiedInboundEmailQueueJobProcessor'
    );
    const result = await processUnifiedInboundEmailQueueJob({
      jobId: 'job-imap-1',
      schemaVersion: 1,
      tenantId: 'tenant-1',
      providerId: 'provider-imap-1',
      provider: 'imap',
      pointer: {
        mailbox: 'INBOX',
        uid: '300',
        uidValidity: '400',
      },
      enqueuedAt: new Date().toISOString(),
      attempt: 0,
      maxAttempts: 5,
    } as UnifiedInboundEmailQueueJob);

    if (credentialsPresent) {
      expect(result).toMatchObject({ outcome: 'processed', processedCount: 1, dedupedCount: 0 });
      expect(imapConnectMock).toHaveBeenCalledTimes(1);
      expect(imapClientOptionsMock.at(-1).auth.pass).toBe(password);
      const pinned = await new Promise((resolve, reject) => imapClientOptionsMock.at(-1).tls.lookup('imap.example.com', { all: true }, (error: Error | null, addresses: unknown) => error ? reject(error) : resolve(addresses)));
      expect(pinned).toEqual([{ address: '93.184.216.34', family: 4 }]);
      expect(simpleParserMock).toHaveBeenCalledTimes(1);
    } else {
      expect(result).toMatchObject({ outcome: 'skipped', reason: 'source_unavailable:imap_credentials_missing' });
      expect(imapConnectMock).not.toHaveBeenCalled();
      expect(imapFetchMock).not.toHaveBeenCalled();
      expect(simpleParserMock).not.toHaveBeenCalled();
    }
    expect(getTenantSecretMock).toHaveBeenCalledWith('tenant-1', `imap_password_provider-imap-1_${generation}`);
    expect(getTenantSecretMock).not.toHaveBeenCalledWith('tenant-1', 'imap_password_provider-imap-1');
    if (credentialsPresent) {
      expect(processInboundEmailInAppMock).toHaveBeenCalledWith(
        expect.objectContaining({
          tenantId: 'tenant-1',
          providerId: 'provider-imap-1',
          emailData: expect.objectContaining({
            id: '<imap-msg-300@example.com>',
            subject: 'IMAP Subject',
            threadId: '<thread-1@example.com>',
            references: ['<thread-1@example.com>', '<reply-1@example.com>'],
            inReplyTo: '<reply-1@example.com>',
            rawMimeBase64: expect.any(String),
          }),
        }),
        { collectDiagnostics: true, mayRetryConversationFiles: true }
      );
    } else {
      expect(processInboundEmailInAppMock).not.toHaveBeenCalled();
    }
  });

  it('rejects a prohibited IMAP host before the worker constructs a socket', async () => {
    const { db } = createDbMock({
      imapRow: {
        id: 'provider-imap-private', tenant: 'tenant-1', mailbox: 'support@example.com',
        host: '127.0.0.1', port: 993, secure: true, allow_starttls: false,
        auth_type: 'password', username: 'imap-user', access_token: null,
      },
    });
    getAdminConnectionMock.mockResolvedValue(db);
    const { fetchImapMessageForPointer } = await import(
      '../../services/email/unifiedInboundEmailQueueJobProcessor'
    );

    await expect(fetchImapMessageForPointer({
      jobId: 'job-imap-private', schemaVersion: 1, tenantId: 'tenant-1',
      providerId: 'provider-imap-private', provider: 'imap',
      pointer: { mailbox: 'INBOX', uid: '77', messageId: 'msg-private' },
      enqueuedAt: new Date().toISOString(), attempt: 0, maxAttempts: 5,
    } as UnifiedInboundEmailQueueJob)).rejects.toThrow(/non-public address/);

    expect(imapConnectMock).not.toHaveBeenCalled();
    expect(getTenantSecretMock).not.toHaveBeenCalled();
  });

  it('T015: first consume processes and persists consume-time idempotency marker', async () => {
    const { db, emailProcessedInsertMock } = createDbMock({
      microsoftRow: {
        id: 'provider-ms-1',
        tenant: 'tenant-1',
        mailbox: 'support@example.com',
        is_active: true,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      },
    });
    getAdminConnectionMock.mockResolvedValue(db);

    microsoftDownloadMessageSourceMock.mockResolvedValue(Buffer.from('idempotent microsoft mime'));
    simpleParserMock.mockResolvedValue({
      messageId: '<ms-idempotent-1@example.com>',
      date: new Date('2026-03-01T00:00:00.000Z'),
      from: { value: [{ address: 'sender@example.com' }] },
      to: { value: [{ address: 'support@example.com' }] },
      cc: { value: [] },
      subject: 'Idempotent Subject',
      text: 'Body',
      html: '<p>Body</p>',
      attachments: [],
    });

    const { processUnifiedInboundEmailQueueJob } = await import(
      '../../services/email/unifiedInboundEmailQueueJobProcessor'
    );
    const result = await processUnifiedInboundEmailQueueJob({
      jobId: 'job-ms-idempotent-1',
      schemaVersion: 1,
      tenantId: 'tenant-1',
      providerId: 'provider-ms-1',
      provider: 'microsoft',
      pointer: {
        subscriptionId: 'sub-ms-1',
        messageId: 'ms-idempotent-1',
      },
      enqueuedAt: new Date().toISOString(),
      attempt: 0,
      maxAttempts: 5,
    } as UnifiedInboundEmailQueueJob);

    expect(result).toMatchObject({
      outcome: 'processed',
      processedCount: 1,
      dedupedCount: 0,
    });
    expect(emailProcessedInsertMock).toHaveBeenCalledWith(
      expect.objectContaining({
        message_id: 'provider:microsoft:ms-idempotent-1',
        provider_id: 'provider-ms-1',
        tenant: 'tenant-1',
        processing_status: 'processing',
      })
    );
    expect(processInboundEmailInAppMock).toHaveBeenCalledTimes(1);
  });

  it('T016: duplicate consume of the same normalized identity no-ops downstream processing', async () => {
    const { db, emailProcessedInsertMock } = createDbMock({
      microsoftRow: {
        id: 'provider-ms-1',
        tenant: 'tenant-1',
        mailbox: 'support@example.com',
        is_active: true,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      },
    });
    getAdminConnectionMock.mockResolvedValue(db);

    emailProcessedInsertMock.mockRejectedValueOnce({ code: '23505' });
    microsoftDownloadMessageSourceMock.mockResolvedValue(Buffer.from('duplicate microsoft mime'));
    simpleParserMock.mockResolvedValue({
      messageId: '<ms-idempotent-dup-1@example.com>',
      date: new Date('2026-03-01T00:00:00.000Z'),
      from: { value: [{ address: 'sender@example.com' }] },
      to: { value: [{ address: 'support@example.com' }] },
      cc: { value: [] },
      subject: 'Duplicate Subject',
      text: 'Body',
      html: '<p>Body</p>',
      attachments: [],
    });

    const { processUnifiedInboundEmailQueueJob } = await import(
      '../../services/email/unifiedInboundEmailQueueJobProcessor'
    );
    const result = await processUnifiedInboundEmailQueueJob({
      jobId: 'job-ms-idempotent-dup-1',
      schemaVersion: 1,
      tenantId: 'tenant-1',
      providerId: 'provider-ms-1',
      provider: 'microsoft',
      pointer: {
        subscriptionId: 'sub-ms-1',
        messageId: 'ms-idempotent-dup-1',
      },
      enqueuedAt: new Date().toISOString(),
      attempt: 0,
      maxAttempts: 5,
    } as UnifiedInboundEmailQueueJob);

    expect(result).toMatchObject({
      outcome: 'skipped',
      processedCount: 0,
      dedupedCount: 1,
      skippedCount: 1,
    });
    expect(processInboundEmailInAppMock).not.toHaveBeenCalled();
  });

  it('T075: duplicate threaded inbound email no-ops before thread routing can create a comment', async () => {
    const { db, emailProcessedInsertMock } = createDbMock({
      microsoftRow: {
        id: 'provider-ms-1',
        tenant: 'tenant-1',
        mailbox: 'support@example.com',
        is_active: true,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      },
    });
    getAdminConnectionMock.mockResolvedValue(db);

    emailProcessedInsertMock.mockRejectedValueOnce({ code: '23505' });
    microsoftDownloadMessageSourceMock.mockResolvedValue(Buffer.from('duplicate threaded microsoft mime'));
    simpleParserMock.mockResolvedValue({
      messageId: '<ms-threaded-dup-1@example.com>',
      date: new Date('2026-03-01T00:00:00.000Z'),
      from: { value: [{ address: 'client@example.com' }] },
      to: { value: [{ address: 'support@example.com' }] },
      cc: { value: [] },
      subject: 'Re: Threaded Ticket Subject',
      text: 'Threaded reply body',
      html: '<p>Threaded reply body</p>',
      attachments: [],
      inReplyTo: '<outbound-thread-message@example.com>',
      references: '<root-thread-message@example.com> <outbound-thread-message@example.com>',
    });

    const { processUnifiedInboundEmailQueueJob } = await import(
      '../../services/email/unifiedInboundEmailQueueJobProcessor'
    );
    const result = await processUnifiedInboundEmailQueueJob({
      jobId: 'job-ms-threaded-dup-1',
      schemaVersion: 1,
      tenantId: 'tenant-1',
      providerId: 'provider-ms-1',
      provider: 'microsoft',
      pointer: {
        subscriptionId: 'sub-ms-1',
        messageId: 'ms-threaded-dup-1',
      },
      enqueuedAt: new Date().toISOString(),
      attempt: 0,
      maxAttempts: 5,
    } as UnifiedInboundEmailQueueJob);

    expect(result).toMatchObject({
      outcome: 'skipped',
      processedCount: 0,
      dedupedCount: 1,
      skippedCount: 1,
    });
    expect(emailProcessedInsertMock).toHaveBeenCalledWith(
      expect.objectContaining({
        message_id: 'provider:microsoft:ms-threaded-dup-1',
        processing_status: 'processing',
      })
    );
    expect(processInboundEmailInAppMock).not.toHaveBeenCalled();
  });

  it('T023: source-unavailable IMAP pointer is marked skipped with deterministic reason', async () => {
    const { db, emailProcessedInsertMock } = createDbMock({
      imapRow: {
        id: 'provider-imap-1',
        tenant: 'tenant-1',
        mailbox: 'support@example.com',
        host: 'imap.example.com',
        port: 993,
        secure: true,
        allow_starttls: false,
        auth_type: 'password',
        username: 'imap-user',
        access_token: null,
      },
    });
    getAdminConnectionMock.mockResolvedValue(db);

    imapFetchMock.mockReturnValue((async function* () {})());

    const { processUnifiedInboundEmailQueueJob } = await import(
      '../../services/email/unifiedInboundEmailQueueJobProcessor'
    );
    const result = await processUnifiedInboundEmailQueueJob({
      jobId: 'job-imap-missing-1',
      schemaVersion: 1,
      tenantId: 'tenant-1',
      providerId: 'provider-imap-1',
      provider: 'imap',
      pointer: {
        mailbox: 'INBOX',
        uid: '301',
      },
      enqueuedAt: new Date().toISOString(),
      attempt: 0,
      maxAttempts: 5,
    } as UnifiedInboundEmailQueueJob);

    expect(result).toMatchObject({
      outcome: 'skipped',
      processedCount: 0,
      skippedCount: 1,
      reason: 'source_unavailable:imap_message_not_found',
    });
    expect(emailProcessedInsertMock).toHaveBeenCalledWith(
      expect.objectContaining({
        message_id: 'imap:uid:301',
        processing_status: 'processing',
      })
    );
    expect(processInboundEmailInAppMock).not.toHaveBeenCalled();
  });
});
