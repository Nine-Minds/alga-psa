import { beforeAll, afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';

import { createTestDbConnection, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';
import { NextRequest } from 'next/server';
import { processInboundEmailInApp as processInboundEmailInAppUnstamped } from '@alga-psa/shared/services/email/processInboundEmailInApp';
import { stampSenderAuth } from '@alga-psa/shared/lib/email/__tests__/senderAuthFixtures';
import { describeWithDb } from '../../../test-utils/requireDb';
import { tenantDb } from '@alga-psa/db';
import { TokenBucketRateLimiter } from '@alga-psa/core/rateLimit';
import { interleavingRateLimitRedis } from '../unit/api/interleavingRateLimitRedis';

// Ingestion normally stamps trusted senderAuth evidence; fixtures here carry a raw
// Authentication-Results header, so stamp it before the (typed-evidence-only) pipeline.
const processInboundEmailInApp = (...args: Parameters<typeof processInboundEmailInAppUnstamped>) => {
  const [input, ...rest] = args;
  return processInboundEmailInAppUnstamped({ ...input, emailData: stampSenderAuth(input.emailData) }, ...rest);
};

const describeDb = await describeWithDb();

let db: Knex;
let tenantId: string;
let clientId: string;
let boardId: string;
let statusId: string;
let priorityId: string;
let enteredByUserId: string;

const TEST_TENANT_DISCOVERY = '__test_discovery__';
const SEEDED_TENANT_DISCOVERY_REASON = 'seeded test tenant discovery before tenant context is known';

let gmailListMessagesSinceMock = vi.fn();
let gmailGetMessageDetailsMock = vi.fn();
let microsoftGetMessageDetailsMock = vi.fn();
/** Embedded images are checked by content, so their fixtures must be real image bytes. */
const PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

let microsoftDownloadMessageSourceMock = vi.fn(async (_messageId: string) => Buffer.from('From: sender@example.com\r\n\r\nmessage source'));
const enqueueUnifiedInboundEmailQueueJobMock = vi.fn(async () => ({
  job: { jobId: 'test-enqueued-job' },
  queueDepth: 1,
}));
let storageUploadMock = vi.fn(async (_buffer: Buffer, storagePath: string) => ({ path: storagePath }));
/**
 * In-memory provider. Inbound artifacts are written through the ingest pipeline's write session
 * (beginWrite / writePart / completeWrite), so the session collects the parts and hands the whole
 * body to `storageUploadMock` on complete, keeping the assertions written against `upload`.
 */
function fakeStorageProvider() {
  const sessions = new Map<string, { path: string; mime?: string; parts: Map<number, Buffer> }>();
  const toBuffer = async (part: any): Promise<Buffer> => {
    if (Buffer.isBuffer(part)) return part;
    const chunks: Buffer[] = [];
    for await (const chunk of part) chunks.push(Buffer.from(chunk));
    return Buffer.concat(chunks);
  };
  return {
    upload: (...args: any[]) => storageUploadMock(...args),
    beginWrite: async (path: string, options: { mimeType?: string } = {}) => {
      const uploadId = `fake-${sessions.size + 1}-${path}`;
      sessions.set(uploadId, { path, mime: options.mimeType, parts: new Map() });
      return { provider: 'fake', path, uploadId };
    },
    writePart: async (handle: { uploadId: string }, partNumber: number, part: any, size: number) => {
      sessions.get(handle.uploadId)!.parts.set(partNumber, await toBuffer(part));
      return { partNumber, etag: `p${partNumber}`, size };
    },
    completeWrite: async (handle: { uploadId: string }) => {
      const session = sessions.get(handle.uploadId)!;
      sessions.delete(handle.uploadId);
      const body = Buffer.concat([...session.parts.entries()].sort(([a], [b]) => a - b).map(([, b]) => b));
      return storageUploadMock(body, session.path, { mime_type: session.mime });
    },
    abortWrite: async (handle: { uploadId: string }) => {
      sessions.delete(handle.uploadId);
    },
  };
}
let inboundReplyAckDeciderDecideMock = vi.fn(async () => ({
  decision: 'NOT_ACK',
  source: 'default',
  attempted: false,
  reason: 'default_non_ai',
  model: null,
  rawOutput: null,
  error: null,
}));

vi.mock('@alga-psa/core/secrets', () => ({
  getSecretProviderInstance: vi.fn(async () => ({
    getAppSecret: async () => '',
    getTenantSecret: async () => null,
  })),
}));

// Reopen transitions publish TICKET_STATUS_CHANGED/TICKET_REOPENED after commit. This file
// mocks @alga-psa/core/secrets without getSecret, so a real publish would build the
// process-wide EventBus singleton (globalThis) around that broken mock and leak it into
// later files in the same worker. Nothing here asserts on bus delivery.
vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishEvent: vi.fn(async () => undefined),
  publishWorkflowEvent: vi.fn(async () => undefined),
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
  publishStoredWorkflowEvent: vi.fn(async () => undefined),
  publishBuiltWorkflowPayload: vi.fn(async () => undefined),
  publishNonCatalogEventByName: vi.fn(async () => undefined),
  publishUnregisteredEventType: vi.fn(async () => undefined),
}));

vi.mock('@alga-psa/db/admin', () => ({
  getAdminConnection: vi.fn(async () => {
    if (!db) throw new Error('Test DB not initialized');
    return db;
  }),
  destroyAdminConnection: vi.fn(async () => {}),
}));

vi.mock('google-auth-library', () => {
  class OAuth2Client {
    async verifyIdToken(_opts: any) {
      return {
        getPayload: () => ({
          email: 'pubsub-publishing@system.gserviceaccount.com',
          aud: _opts?.audience,
          sub: 'sub',
        }),
      };
    }
  }
  return { OAuth2Client };
});

// The unified queue job processor fetches Gmail payloads through the shared adapter.
vi.mock('@alga-psa/shared/services/email/providers/GmailAdapter', () => {
  return {
    GmailAdapter: class GmailAdapter {
      async connect() {}
      async downloadMessageSource() {
        return Buffer.from('From: sender@example.com\r\n\r\nmessage source');
      }
      async listMessagesSince() {
        return gmailListMessagesSinceMock();
      }
      async getMessageDetails(messageId: string) {
        return gmailGetMessageDetailsMock(messageId);
      }
    },
  };
});

const MONITORED_FOLDER_ID = vi.hoisted(() => 'monitored-inbox-folder-id');
const inboundReopenCounters = vi.hoisted(() => new Map<string, number>());

vi.mock('@alga-psa/shared/services/email/providers/MicrosoftGraphAdapter', () => {
  return {
    MicrosoftGraphAdapter: class MicrosoftGraphAdapter {
      async connect() {}
      async getMessageDetails(messageId: string) {
        return microsoftGetMessageDetailsMock(messageId);
      }
      async downloadMessageSource(messageId: string) {
        return microsoftDownloadMessageSourceMock(messageId);
      }
      // fetchMicrosoftMessageForPointer refuses any message that does not live in
      // a monitored folder; the fixture's messages always do.
      async getMessageParentFolderId(_messageId: string) {
        return MONITORED_FOLDER_ID;
      }
      async resolveFolderIds(_folderFilters: unknown) {
        return new Set([MONITORED_FOLDER_ID]);
      }
    },
  };
});

// Webhooks are pointer-only ingress now: capture enqueued pointers so tests can
// run them through the real unified queue job processor.
vi.mock('@alga-psa/shared/services/email/unifiedInboundEmailQueue', () => ({
  enqueueUnifiedInboundEmailQueueJob: (...args: any[]) =>
    enqueueUnifiedInboundEmailQueueJobMock(...args),
  // checkInboundReopenRateLimit fails CLOSED, so a missing export here silently
  // downgrades every reopen to comment-only. In-memory counters keep the
  // backstop real without a Redis dependency; reset per test in afterEach.
  getInboundEmailRedisClient: async () => ({
    incr: async (key: string) => {
      const next = (inboundReopenCounters.get(key) ?? 0) + 1;
      inboundReopenCounters.set(key, next);
      return next;
    },
    expire: async () => 1,
    ttl: async () => 3600,
  }),
}));

vi.mock('@alga-psa/storage', () => ({
  StorageProviderFactory: {
    createProvider: vi.fn(async () => fakeStorageProvider()),
  },
  generateStoragePath: vi.fn((tenant: string, _prefix: string, fileName: string) => `${tenant}/${fileName}`),
}));

// The artifact orchestrator imports the subpath directly.
vi.mock('@alga-psa/storage/StorageProviderFactory', () => ({
  StorageProviderFactory: {
    createProvider: vi.fn(async () => fakeStorageProvider()),
  },
  generateStoragePath: vi.fn((tenant: string, _prefix: string, fileName: string) => `${tenant}/${fileName}`),
}));

vi.mock('@alga-psa/shared/services/email/inboundReplyAcknowledgementDecider', () => ({
  resolveInboundReplyAcknowledgementDecider: vi.fn(async () => ({
    decide: (input: any) => inboundReplyAckDeciderDecideMock(input),
  })),
}));

function makeFakeJwt(payload: Record<string, any>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${header}.${body}.sig`;
}

function expectedOriginalEmailFileName(messageId: string): string {
  const sanitizedMessageId = String(messageId)
    .trim()
    .replace(/^<|>$/g, '')
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  return `original-email-${sanitizedMessageId || 'unknown-message'}.eml`;
}

// Consume the pointers the webhook enqueued by running them through the real
// unified queue job processor (what the email service does in production).
async function processEnqueuedUnifiedJobs(): Promise<void> {
  const { processUnifiedInboundEmailQueueJob } = await import(
    '@alga-psa/shared/services/email/unifiedInboundEmailQueueJobProcessor'
  );
  const calls = enqueueUnifiedInboundEmailQueueJobMock.mock.calls.splice(0);
  for (const [payload] of calls) {
    await processUnifiedInboundEmailQueueJob({
      jobId: `test-job-${uuidv4().slice(0, 8)}`,
      schemaVersion: 1,
      enqueuedAt: new Date().toISOString(),
      attempt: 1,
      maxAttempts: 1,
      ...payload,
    } as any);
  }
}

function buildMicrosoftMime(params: {
  from: string;
  to: string;
  subject: string;
  messageId: string;
  text: string;
  html?: string;
  attachment?: { name: string; contentType: string; content: Buffer };
}): Buffer {
  const outer = 'mime-outer-boundary';
  const inner = 'mime-inner-boundary';
  const lines: string[] = [
    `From: Sender <${params.from}>`,
    `To: Support <${params.to}>`,
    `Subject: ${params.subject}`,
    `Message-ID: <${params.messageId}>`,
    'MIME-Version: 1.0',
    `Content-Type: multipart/mixed; boundary="${outer}"`,
    '',
    `--${outer}`,
    `Content-Type: multipart/alternative; boundary="${inner}"`,
    '',
    `--${inner}`,
    'Content-Type: text/plain; charset=utf-8',
    '',
    params.text,
  ];
  if (params.html) {
    lines.push(`--${inner}`, 'Content-Type: text/html; charset=utf-8', '', params.html);
  }
  lines.push(`--${inner}--`);
  if (params.attachment) {
    lines.push(
      `--${outer}`,
      `Content-Type: ${params.attachment.contentType}; name="${params.attachment.name}"`,
      `Content-Disposition: attachment; filename="${params.attachment.name}"`,
      'Content-Transfer-Encoding: base64',
      '',
      params.attachment.content.toString('base64')
    );
  }
  lines.push(`--${outer}--`, '');
  return Buffer.from(lines.join('\r\n'));
}

function tenantTable<Row extends object = Record<string, any>>(tableExpression: string): Knex.QueryBuilder<Row, Row[]> {
  return tenantDb(db, tenantId).table<Row>(tableExpression);
}

function discoveryTable<Row extends object = Record<string, any>>(
  tableExpression: string,
  reason: string,
): Knex.QueryBuilder<Row, Row[]> {
  return tenantDb(db, TEST_TENANT_DISCOVERY).unscoped<Row>(tableExpression, reason);
}

// Inbound processing writes audit/threading rows that FK to tickets; clear
// them before deleting the ticket itself.
async function deleteTicketRows(ticketId: string): Promise<void> {
  const childTables = [
    'email_reply_tokens',
    'ticket_audit_logs',
    'sla_audit_log',
    'sla_notifications_sent',
    'ticket_auto_close_state',
    'comment_threads',
    'comments',
  ];
  for (const table of childTables) {
    await tenantTable(table).where({ ticket_id: ticketId }).delete();
  }
  await tenantTable('tickets').where({ ticket_id: ticketId }).delete();
}

function ticketDocumentQuery(ticketId: string): Knex.QueryBuilder {
  const query = tenantTable('documents as d');
  tenantDb(db, tenantId).tenantJoin(query, 'document_associations as da', 'd.document_id', 'da.document_id');
  return query
    .andWhere('da.entity_type', 'ticket')
    .andWhere('da.entity_id', ticketId);
}

async function setupInboundDefaults(params: { providerId: string; mailbox: string }) {
  const defaultsId = uuidv4();
  await tenantTable('inbound_ticket_defaults').insert({
    id: defaultsId,
    tenant: tenantId,
    short_name: `email-${defaultsId.slice(0, 6)}`,
    display_name: `Email Defaults ${defaultsId.slice(0, 6)}`,
    description: 'Test defaults',
    board_id: boardId,
    status_id: statusId,
    priority_id: priorityId,
    client_id: clientId,
    entered_by: enteredByUserId,
    is_active: true,
    is_default: false,
    created_at: db.fn.now(),
    updated_at: db.fn.now(),
  });

  await tenantTable('email_providers').insert({
    id: params.providerId,
    tenant: tenantId,
    provider_type: 'google',
    provider_name: 'Test Gmail Provider',
    mailbox: params.mailbox,
    is_active: true,
    status: 'connected',
    inbound_ticket_defaults_id: defaultsId,
    created_at: db.fn.now(),
    updated_at: db.fn.now(),
  });

  const subscriptionName = `sub-${uuidv4().slice(0, 6)}`;
  await tenantTable('google_email_provider_config').insert({
    email_provider_id: params.providerId,
    tenant: tenantId,
    client_id: 'client-id',
    client_secret: 'secret',
    project_id: 'project-id',
    redirect_uri: 'http://localhost/callback',
    pubsub_topic_name: 'topic',
    pubsub_subscription_name: subscriptionName,
    auto_process_emails: true,
    max_emails_per_sync: 50,
    label_filters: JSON.stringify([]),
    access_token: 'access',
    refresh_token: 'refresh',
    token_expires_at: null,
    history_id: '1',
    watch_expiration: null,
    created_at: db.fn.now(),
    updated_at: db.fn.now(),
  });

  return { defaultsId, subscriptionName };
}

// handleMicrosoftWebhookPost fails closed: a notification is rejected with 401
// unless the provider has a stored verification token and the notification's
// clientState matches it exactly.
const MS_WEBHOOK_CLIENT_STATE = 'test-microsoft-webhook-client-state';

async function setupMicrosoftProvider(params: {
  providerId: string;
  mailbox: string;
  subscriptionId: string;
}) {
  const defaultsId = uuidv4();
  await tenantTable('inbound_ticket_defaults').insert({
    id: defaultsId,
    tenant: tenantId,
    short_name: `ms-email-${defaultsId.slice(0, 6)}`,
    display_name: `MS Email Defaults ${defaultsId.slice(0, 6)}`,
    description: 'Test defaults',
    board_id: boardId,
    status_id: statusId,
    priority_id: priorityId,
    client_id: clientId,
    entered_by: enteredByUserId,
    is_active: true,
    is_default: false,
    created_at: db.fn.now(),
    updated_at: db.fn.now(),
  });

  await tenantTable('email_providers').insert({
    id: params.providerId,
    tenant: tenantId,
    provider_type: 'microsoft',
    provider_name: 'Test Microsoft Provider',
    mailbox: params.mailbox,
    is_active: true,
    status: 'connected',
    inbound_ticket_defaults_id: defaultsId,
    created_at: db.fn.now(),
    updated_at: db.fn.now(),
  });

  await tenantTable('microsoft_email_provider_config').insert({
    email_provider_id: params.providerId,
    tenant: tenantId,
    client_id: 'client-id',
    client_secret: 'secret',
    tenant_id: 'ms-tenant-id',
    redirect_uri: 'http://localhost/callback',
    auto_process_emails: true,
    max_emails_per_sync: 50,
    folder_filters: JSON.stringify(['Inbox']),
    access_token: 'access',
    refresh_token: 'refresh',
    token_expires_at: null,
    webhook_subscription_id: params.subscriptionId,
    webhook_expires_at: null,
    webhook_verification_token: MS_WEBHOOK_CLIENT_STATE,
    created_at: db.fn.now(),
    updated_at: db.fn.now(),
  });

  return { defaultsId };
}

async function setupImapProvider(params: { providerId: string; mailbox: string }) {
  const defaultsId = uuidv4();
  await tenantTable('inbound_ticket_defaults').insert({
    id: defaultsId,
    tenant: tenantId,
    short_name: `imap-email-${defaultsId.slice(0, 6)}`,
    display_name: `IMAP Email Defaults ${defaultsId.slice(0, 6)}`,
    description: 'Test defaults',
    board_id: boardId,
    status_id: statusId,
    priority_id: priorityId,
    client_id: clientId,
    entered_by: enteredByUserId,
    is_active: true,
    is_default: false,
    created_at: db.fn.now(),
    updated_at: db.fn.now(),
  });

  await tenantTable('email_providers').insert({
    id: params.providerId,
    tenant: tenantId,
    provider_type: 'imap',
    provider_name: 'Test IMAP Provider',
    mailbox: params.mailbox,
    is_active: true,
    status: 'connected',
    inbound_ticket_defaults_id: defaultsId,
    created_at: db.fn.now(),
    updated_at: db.fn.now(),
  });

  return { defaultsId };
}

async function createRoutingBoardVariant(namePrefix: string): Promise<string> {
  const sourceBoard = await tenantTable('boards')
    .where({ board_id: boardId })
    .first<any>();
  if (!sourceBoard) {
    throw new Error('Expected source board for routing variant');
  }

  const newBoardId = uuidv4();
  const {
    board_id: _sourceBoardId,
    created_at: _sourceCreatedAt,
    updated_at: _sourceUpdatedAt,
    ...sourceRest
  } = sourceBoard;

  await tenantTable('boards').insert({
    ...sourceRest,
    board_id: newBoardId,
    board_name: `${namePrefix}-${newBoardId.slice(0, 6)}`,
    is_default: false,
  });

  // Statuses are board-scoped: clone the default open ticket status so
  // defaults/tickets on the variant board validate.
  const sourceStatus = await tenantTable('statuses')
    .where({ board_id: boardId, status_type: 'ticket', is_default: true })
    .first<any>();
  if (!sourceStatus) {
    throw new Error('Expected default ticket status on source board');
  }
  const {
    status_id: _sourceStatusId,
    created_at: _sourceStatusCreatedAt,
    ...statusRest
  } = sourceStatus;
  await tenantTable('statuses').insert({
    ...statusRest,
    status_id: uuidv4(),
    board_id: newBoardId,
    created_at: db.fn.now(),
  });

  return newBoardId;
}

async function createInboundRoutingDefaults(params: {
  boardId: string;
  clientId?: string | null;
  descriptionPrefix: string;
}): Promise<string> {
  const boardStatus = await tenantTable('statuses')
    .where({ board_id: params.boardId, status_type: 'ticket', is_default: true })
    .first<{ status_id: string }>('status_id');

  const defaultsId = uuidv4();
  await tenantTable('inbound_ticket_defaults').insert({
    id: defaultsId,
    tenant: tenantId,
    short_name: `${params.descriptionPrefix}-${defaultsId.slice(0, 6)}`,
    display_name: `${params.descriptionPrefix}-${defaultsId.slice(0, 6)}`,
    description: `${params.descriptionPrefix} defaults`,
    board_id: params.boardId,
    status_id: boardStatus?.status_id ?? statusId,
    priority_id: priorityId,
    client_id: params.clientId ?? null,
    entered_by: enteredByUserId,
    is_active: true,
    is_default: false,
    created_at: db.fn.now(),
    updated_at: db.fn.now(),
  });
  return defaultsId;
}

async function ensureSecondaryOpenStatus(boardIdForStatus: string): Promise<string> {
  const openStatuses = await tenantTable('statuses')
    .where({
      board_id: boardIdForStatus,
      status_type: 'ticket',
      is_closed: false,
    })
    .orderBy('is_default', 'desc')
    .orderBy('order_number', 'asc');

  if (openStatuses.length >= 2 && openStatuses[1]?.status_id) {
    return openStatuses[1].status_id;
  }

  if (!openStatuses[0]) {
    throw new Error('Expected at least one open status on board');
  }

  const source = openStatuses[0];
  const newStatusId = uuidv4();
  const {
    status_id: _sourceStatusId,
    created_at: _sourceCreatedAt,
    updated_at: _sourceUpdatedAt,
    ...sourceRest
  } = source;

  await tenantTable('statuses').insert({
    ...sourceRest,
    status_id: newStatusId,
    board_id: boardIdForStatus,
    name: `Reopen ${newStatusId.slice(0, 6)}`,
    is_default: false,
    is_closed: false,
    order_number: (source.order_number || 10) + 5,
    created_at: db.fn.now(),
  });

  return newStatusId;
}

describeDb('Inbound email in-app processing via webhooks (integration)', () => {
  const cleanup: Array<() => Promise<void>> = [];

  // Thread-header correlation is not sender-authenticated, so a reply matched by
  // In-Reply-To/References is only applied to the ticket when the sender is the
  // ticket's own client contact, an internal user, or an active watcher —
  // otherwise it is quarantined as a thread-header hijack. Sender attribution
  // additionally requires aligned SPF/DKIM (DMARC for internal identities), so a
  // legitimate-reply fixture needs both a contact row and an auth-results header.
  async function seedClientContactSender(email: string, fullName = 'Client Sender') {
    const contactId = uuidv4();
    await tenantTable('contacts').insert({
      tenant: tenantId,
      contact_name_id: contactId,
      full_name: fullName,
      email,
      client_id: clientId,
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    });
    // afterEach pops LIFO; unshift so the contact outlives the comments that
    // reference it (comments_tenant_contact_id_fk).
    cleanup.unshift(async () => {
      await tenantTable('contacts').where({ contact_name_id: contactId }).delete();
    });
    return contactId;
  }

  // Aligned DKIM authorizes contact attribution; aligned DMARC is required
  // before an internal identity is granted (see allowsInternalSenderAttribution).
  function dkimPassHeaders(email: string) {
    return { 'authentication-results': `mx.example.com; dkim=pass header.d=${email.split('@')[1]}` };
  }

  function dmarcPassHeaders(email: string) {
    return { 'authentication-results': `mx.example.com; dmarc=pass header.from=${email.split('@')[1]}` };
  }

  beforeAll(async () => {
    process.env.NEXTAUTH_URL = 'http://localhost:3000';
    // The public webhook budget fails closed without an initialized limiter.
    TokenBucketRateLimiter.resetInstance();
    await TokenBucketRateLimiter.getInstance().initialize(async () => interleavingRateLimitRedis(), {});
    wireLocalTestDbEnv();
    db = await createTestDbConnection();

    const tenant = await discoveryTable<{ tenant: string }>(
      'tenants',
      SEEDED_TENANT_DISCOVERY_REASON,
    ).first('tenant');
    if (!tenant?.tenant) throw new Error('Expected seeded tenant');
    tenantId = tenant.tenant;

    const client = await tenantTable('clients').first<{ client_id: string }>('client_id');
    if (!client?.client_id) throw new Error('Expected seeded client');
    clientId = client.client_id;

    // Statuses are board-scoped: pick a coherent board/status pair.
    const status = await tenantTable('statuses')
      .where({ status_type: 'ticket', is_default: true })
      .whereNotNull('board_id')
      .first<{ status_id: string; board_id: string }>('status_id', 'board_id');
    if (!status?.status_id) throw new Error('Expected seeded default ticket status');
    statusId = status.status_id;
    boardId = status.board_id;

    // The reopen-policy tests need a closed status on the board; the dev seed
    // ships none, so ensure one exists as a fixture.
    const closedStatus = await tenantTable('statuses')
      .where({ board_id: boardId, status_type: 'ticket', is_closed: true })
      .first<{ status_id: string }>('status_id');
    if (!closedStatus?.status_id) {
      await tenantTable('statuses').insert({
        tenant: tenantId,
        status_id: uuidv4(),
        name: 'Closed (test fixture)',
        status_type: 'ticket',
        board_id: boardId,
        is_closed: true,
        is_default: false,
        order_number: 90,
        created_at: db.fn.now(),
      });
    }

    const priority = await tenantTable('priorities').first<{ priority_id: string }>('priority_id');
    if (!priority?.priority_id) throw new Error('Expected seeded priority');
    priorityId = priority.priority_id;

    const user = await tenantTable('users').first<{ user_id: string }>('user_id');
    if (!user?.user_id) throw new Error('Expected seeded user');
    enteredByUserId = user.user_id;
  }, 180_000);

  afterEach(async () => {
    while (cleanup.length) {
      const fn = cleanup.pop();
      if (fn) await fn();
    }
    process.env.INBOUND_EMAIL_IN_APP_PROVIDER_IDS = '';
    process.env.INBOUND_EMAIL_IN_APP_PROCESSING_ENABLED = '';
    process.env.IMAP_INBOUND_EMAIL_IN_APP_PROCESSING_ENABLED = '';
    inboundReopenCounters.clear();
    enqueueUnifiedInboundEmailQueueJobMock.mockClear();
    storageUploadMock.mockReset();
    storageUploadMock.mockImplementation(async (_buffer: Buffer, storagePath: string) => ({
      path: storagePath,
    }));
    inboundReplyAckDeciderDecideMock.mockReset();
    inboundReplyAckDeciderDecideMock.mockImplementation(async () => ({
      decision: 'NOT_ACK',
      source: 'default',
      attempted: false,
      reason: 'default_non_ai',
      model: null,
      rawOutput: null,
      error: null,
    }));
  });

  afterAll(async () => {
    if (db) await db.destroy();
  });

  it('Gmail: webhook processes a new inbound email and creates 1 ticket + 1 initial comment', async () => {
    const providerId = uuidv4();
    const mailbox = `support-${uuidv4().slice(0, 6)}@example.com`;
    const { defaultsId, subscriptionName } = await setupInboundDefaults({ providerId, mailbox });

    cleanup.push(async () => {
      await tenantTable('email_processed_messages').where({ provider_id: providerId }).delete();
      await tenantTable('gmail_processed_history').where({ provider_id: providerId }).delete();
      await tenantTable('google_email_provider_config').where({ email_provider_id: providerId }).delete();
      await tenantTable('email_providers').where({ id: providerId }).delete();
      await tenantTable('inbound_ticket_defaults').where({ id: defaultsId }).delete();
    });

    gmailListMessagesSinceMock = vi.fn().mockResolvedValue(['gmail-msg-1']);
    gmailGetMessageDetailsMock = vi.fn().mockResolvedValue({
      id: 'gmail-msg-1',
      provider: 'google',
      providerId,
      tenant: tenantId,
      receivedAt: new Date().toISOString(),
      from: { email: 'sender@example.com', name: 'Sender' },
      to: [{ email: mailbox, name: 'Support' }],
      subject: 'Inbound email subject',
      body: { text: 'Hello from email', html: '<p>Hello from <strong>email</strong></p>' },
      attachments: [],
      threadId: 'thread-1',
      references: [],
    });

    const token = makeFakeJwt({
      aud: 'http://localhost:3000/api/email/webhooks/google',
      iss: 'issuer',
      sub: 'subject',
      email: 'pubsub-publishing@system.gserviceaccount.com',
    });

    const notification = { emailAddress: mailbox, historyId: '2' };
    const payload = {
      message: {
        data: Buffer.from(JSON.stringify(notification)).toString('base64'),
        messageId: 'pubsub-msg-1',
        publishTime: new Date().toISOString(),
      },
      subscription: `projects/project/subscriptions/${subscriptionName}`,
    };

    const { handleGoogleWebhook } = await import(
      '@alga-psa/integrations/webhooks/email/handlers/googleWebhookHandler'
    );

    const req = new NextRequest('http://localhost:3000/api/email/webhooks/google', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(payload),
    });

    const res = await handleGoogleWebhook(req);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      success: true,
      queued: true,
      handoff: 'unified_pointer_queue',
      providerId,
      tenant: tenantId,
    });

    await processEnqueuedUnifiedJobs();

    const tickets = await tenantTable('tickets').where({ title: 'Inbound email subject' });
    expect(tickets).toHaveLength(1);

    const ticketId = tickets[0].ticket_id;
    cleanup.push(async () => {
      await tenantTable('comments').where({ ticket_id: ticketId }).delete();
      await deleteTicketRows(ticketId);
    });

    const comments = await tenantTable('comments').where({ ticket_id: ticketId });
    expect(comments).toHaveLength(1);
    expect(() => JSON.parse(comments[0].note)).not.toThrow();
  });

  it('Google: in-app path persists regular attachment, embedded image, and original .eml via shared artifact orchestrator', async () => {
    const providerId = uuidv4();
    const mailbox = `support-gmail-artifacts-${uuidv4().slice(0, 6)}@example.com`;
    const { defaultsId, subscriptionName } = await setupInboundDefaults({ providerId, mailbox });

    cleanup.push(async () => {
      await tenantTable('email_processed_attachments').where({ provider_id: providerId }).delete();
      await tenantTable('email_processed_messages').where({ provider_id: providerId }).delete();
      await tenantTable('gmail_processed_history').where({ provider_id: providerId }).delete();
      await tenantTable('google_email_provider_config').where({ email_provider_id: providerId }).delete();
      await tenantTable('email_providers').where({ id: providerId }).delete();
      await tenantTable('inbound_ticket_defaults').where({ id: defaultsId }).delete();
    });

    const messageId = `gmail-artifacts-${uuidv4()}@example.com`;
    const subject = `Gmail artifacts ${uuidv4().slice(0, 6)}`;
    gmailListMessagesSinceMock = vi.fn().mockResolvedValue([messageId]);
    gmailGetMessageDetailsMock = vi.fn().mockResolvedValue({
      id: messageId,
      provider: 'google',
      providerId,
      tenant: tenantId,
      receivedAt: new Date().toISOString(),
      from: { email: 'sender@example.com', name: 'Sender' },
      to: [{ email: mailbox, name: 'Support' }],
      subject,
      body: {
        text: 'Google inbound body',
        html: `<p>Body<img src="data:image/png;base64,${PNG_BASE64}" /></p>`,
      },
      attachments: [
        {
          id: 'att-google-1',
          name: 'google-regular.txt',
          contentType: 'text/plain',
          size: Buffer.from('google-regular').length,
          content: Buffer.from('google-regular').toString('base64'),
        },
      ],
      rawMimeBase64: Buffer.from('From: sender@example.com\r\n\r\ngmail').toString('base64'),
      threadId: 'gmail-thread-1',
      references: [],
    });

    const token = makeFakeJwt({
      aud: 'http://localhost:3000/api/email/webhooks/google',
      iss: 'issuer',
      sub: 'subject',
      email: 'pubsub-publishing@system.gserviceaccount.com',
    });
    const notification = { emailAddress: mailbox, historyId: '300' };
    const payload = {
      message: {
        data: Buffer.from(JSON.stringify(notification)).toString('base64'),
        messageId: 'pubsub-gmail-artifacts',
        publishTime: new Date().toISOString(),
      },
      subscription: `projects/project/subscriptions/${subscriptionName}`,
    };

    const { POST } = await import('@alga-psa/integrations/webhooks/email/google');
    const req = new NextRequest('http://localhost:3000/api/email/webhooks/google', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(payload),
    });
    const res = await POST(req);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ queued: true, handoff: 'unified_pointer_queue' });

    await processEnqueuedUnifiedJobs();

    const ticket = await tenantTable('tickets')
      .where({ title: subject })
      .first<any>();
    expect(ticket).toBeDefined();

    cleanup.push(async () => {
      await tenantTable('comments').where({ ticket_id: ticket.ticket_id }).delete();
      await tenantTable('document_associations').where({ entity_id: ticket.ticket_id }).delete();
      await deleteTicketRows(ticket.ticket_id);
    });

    const docs = await ticketDocumentQuery(ticket.ticket_id)
      .select('d.document_name');
    const docNames = docs.map((d: any) => d.document_name);
    expect(docNames).toContain('google-regular.txt');
    expect(docNames).toContain('embedded-image-1.png');
    expect(docNames).toContain(expectedOriginalEmailFileName(messageId));
  });

  it('Microsoft: webhook processes a new inbound email and creates 1 ticket + 1 initial comment', async () => {
    const providerId = uuidv4();
    const mailbox = `support-ms-${uuidv4().slice(0, 6)}@example.com`;
    const subscriptionId = `sub-ms-${uuidv4()}`;
    const { defaultsId } = await setupMicrosoftProvider({ providerId, mailbox, subscriptionId });

    const messageId = `ms-msg-${uuidv4()}`;
    cleanup.push(async () => {
      await tenantTable('email_processed_messages').where({ provider_id: providerId }).delete();
      await tenantTable('microsoft_email_provider_config').where({ email_provider_id: providerId }).delete();
      await tenantTable('email_providers').where({ id: providerId }).delete();
      await tenantTable('inbound_ticket_defaults').where({ id: defaultsId }).delete();
    });

    microsoftDownloadMessageSourceMock = vi.fn().mockResolvedValue(
      buildMicrosoftMime({
        from: 'sender@example.com',
        to: mailbox,
        subject: 'Inbound MS email subject',
        messageId,
        text: 'Hello from MS email',
        html: '<p>Hello from <strong>MS</strong></p>',
      })
    );

    const payload = {
      value: [
        {
          changeType: 'created',
          clientState: MS_WEBHOOK_CLIENT_STATE,
          resource: `/users/${uuidv4()}/messages/${messageId}`,
          resourceData: {
            '@odata.type': '#microsoft.graph.message',
            '@odata.id': 'ignored',
            id: messageId,
            subject: 'Inbound MS email subject',
          },
          subscriptionExpirationDateTime: new Date(Date.now() + 60_000).toISOString(),
          subscriptionId,
          tenantId: 'ignored',
        },
      ],
    };

    const { handleMicrosoftWebhookPost } = await import(
      '@alga-psa/integrations/webhooks/email/handlers/microsoftWebhookHandler'
    );

    const req = new NextRequest('http://localhost:3000/api/email/webhooks/microsoft', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });

    const res = await handleMicrosoftWebhookPost(req);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      success: true,
      queued: true,
      handoff: 'unified_pointer_queue',
      unifiedQueuedCount: 1,
    });

    await processEnqueuedUnifiedJobs();

    const tickets = await tenantTable('tickets').where({ title: 'Inbound MS email subject' });
    expect(tickets).toHaveLength(1);

    const ticketId = tickets[0].ticket_id;
    cleanup.push(async () => {
      await tenantTable('comments').where({ ticket_id: ticketId }).delete();
      await deleteTicketRows(ticketId);
    });

    const comments = await tenantTable('comments').where({ ticket_id: ticketId });
    expect(comments).toHaveLength(1);
    expect(() => JSON.parse(comments[0].note)).not.toThrow();
  });

  // Run one raw multipart MIME message through the real path a live inbound email
  // takes (webhook pointer -> unified queue job -> simpleParser -> reply parser ->
  // ticket + comment) and return what landed in the database. The replyParser unit
  // tests cannot catch a stale bundle or a divergence between fixture HTML and what
  // mailparser actually emits; this can (alga0002339 shipped exactly that way).
  async function processMicrosoftRawMime(params: {
    subject: string;
    text: string;
    html: string;
  }): Promise<{ ticket: any; comment: any; parserMeta: any }> {
    const providerId = uuidv4();
    const mailbox = `support-mime-${uuidv4().slice(0, 6)}@example.com`;
    const subscriptionId = `sub-mime-${uuidv4()}`;
    const { defaultsId } = await setupMicrosoftProvider({ providerId, mailbox, subscriptionId });
    const messageId = `ms-mime-${uuidv4()}`;
    cleanup.push(async () => {
      await tenantTable('email_processed_messages').where({ provider_id: providerId }).delete();
      await tenantTable('microsoft_email_provider_config').where({ email_provider_id: providerId }).delete();
      await tenantTable('email_providers').where({ id: providerId }).delete();
      await tenantTable('inbound_ticket_defaults').where({ id: defaultsId }).delete();
    });

    microsoftDownloadMessageSourceMock = vi.fn().mockResolvedValue(
      buildMicrosoftMime({
        from: 'sender@example.com',
        to: mailbox,
        subject: params.subject,
        messageId,
        text: params.text,
        html: params.html,
      })
    );

    const payload = {
      value: [
        {
          changeType: 'created',
          clientState: MS_WEBHOOK_CLIENT_STATE,
          resource: `/users/${uuidv4()}/messages/${messageId}`,
          resourceData: {
            '@odata.type': '#microsoft.graph.message',
            '@odata.id': 'ignored',
            id: messageId,
            subject: params.subject,
          },
          subscriptionExpirationDateTime: new Date(Date.now() + 60_000).toISOString(),
          subscriptionId,
          tenantId: 'ignored',
        },
      ],
    };

    const { handleMicrosoftWebhookPost } = await import(
      '@alga-psa/integrations/webhooks/email/handlers/microsoftWebhookHandler'
    );
    const req = new NextRequest('http://localhost:3000/api/email/webhooks/microsoft', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const res = await handleMicrosoftWebhookPost(req);
    expect(res.status).toBe(200);

    await processEnqueuedUnifiedJobs();

    const tickets = await tenantTable('tickets').where({ title: params.subject });
    expect(tickets).toHaveLength(1);
    const ticketId = tickets[0].ticket_id;
    cleanup.push(async () => {
      await tenantTable('comments').where({ ticket_id: ticketId }).delete();
      await deleteTicketRows(ticketId);
    });

    const comments = await tenantTable('comments').where({ ticket_id: ticketId });
    expect(comments).toHaveLength(1);
    const metadata =
      typeof comments[0].metadata === 'string' ? JSON.parse(comments[0].metadata) : comments[0].metadata;
    return { ticket: tickets[0], comment: comments[0], parserMeta: metadata?.parser ?? {} };
  }

  it('Raw MIME: inline Outlook elementToProof blockquote does not truncate the body (alga0002339)', async () => {
    const { comment, parserMeta } = await processMicrosoftRawMime({
      subject: `Inline blockquote survives ${uuidv4().slice(0, 6)}`,
      text: [
        'Hi support team,',
        '',
        'For example, today I told a customer:',
        '',
        '> I will follow up with you on Friday morning.',
        '',
        'POST BLOCKQUOTE SURVIVES CLEAN BOOT',
        '',
        'Follow-up types we need:',
        '- Call the customer back',
        '- Send a summary email',
        '',
        'Kept promises are the whole ballgame.',
      ].join('\r\n'),
      html: [
        '<html><body>',
        '<p>Hi support team,</p>',
        '<p>For example, today I told a customer:</p>',
        '<blockquote class="elementToProof" style="border-left:3px solid rgb(200,200,200); padding-left:8px">',
        'I will follow up with you on Friday morning.',
        '</blockquote>',
        '<p>POST BLOCKQUOTE SURVIVES CLEAN BOOT</p>',
        '<p>Follow-up types we need:</p>',
        '<ul><li>Call the customer back</li><li>Send a summary email</li></ul>',
        '<p>Kept promises are the whole ballgame.</p>',
        '</body></html>',
      ].join(''),
    });

    // The authored content after the inline quote must reach the stored comment.
    expect(comment.note).toContain('POST BLOCKQUOTE SURVIVES CLEAN BOOT');
    expect(comment.note).toContain('Call the customer back');
    expect(comment.note).toContain('Kept promises are the whole ballgame');
    // And the parser must not claim a high-confidence blockquote cut it did not earn.
    expect(parserMeta.heuristics ?? []).not.toContain('html-blockquote-trim');
    expect(`${parserMeta.strategy}/${parserMeta.confidence}`).not.toBe('custom-boundary/high');
  });

  it('Raw MIME: inline blockquote followed by quoted history keeps the authored suffix and cuts the history', async () => {
    const { comment } = await processMicrosoftRawMime({
      subject: `Inline then history ${uuidv4().slice(0, 6)}`,
      text: [
        'The vendor told me:',
        '',
        '> The replacement part ships Monday.',
        '',
        'Please plan the install for Wednesday.',
        '',
        'On Tue, Sep 1, 2026 at 9:00 AM Support <support@example.com> wrote:',
        '> Vendor has not confirmed a ship date yet.',
      ].join('\r\n'),
      html: [
        '<html><body>',
        '<p>The vendor told me:</p>',
        '<blockquote class="elementToProof">The replacement part ships Monday.</blockquote>',
        '<p>Please plan the install for Wednesday.</p>',
        '<div class="gmail_quote"><div>On Tue, Sep 1, 2026 at 9:00 AM Support wrote:</div>',
        '<blockquote class="gmail_quote"><p>Vendor has not confirmed a ship date yet.</p></blockquote></div>',
        '</body></html>',
      ].join(''),
    });

    expect(comment.note).toContain('The replacement part ships Monday');
    expect(comment.note).toContain('Please plan the install for Wednesday');
    expect(comment.note).not.toContain('has not confirmed a ship date');
  });

  it('Raw MIME: bottom-posted reply keeps the answer below the quoted block', async () => {
    const { comment } = await processMicrosoftRawMime({
      subject: `Bottom post answer ${uuidv4().slice(0, 6)}`,
      text: [
        '> Could you confirm the maintenance window for tonight?',
        '',
        'Yes, use 10pm Eastern.',
      ].join('\r\n'),
      html: [
        '<html><body>',
        '<blockquote type="cite"><p>Could you confirm the maintenance window for tonight?</p></blockquote>',
        '<p>Yes, use 10pm Eastern.</p>',
        '</body></html>',
      ].join(''),
    });

    expect(comment.note).toContain('10pm Eastern');
    expect(comment.note).not.toContain('Could you confirm the maintenance window');
  });

  it('Microsoft: in-app path persists regular attachment, embedded image, and original .eml via shared artifact orchestrator', async () => {
    const providerId = uuidv4();
    const mailbox = `support-ms-artifacts-${uuidv4().slice(0, 6)}@example.com`;
    const subscriptionId = `sub-ms-artifacts-${uuidv4()}`;
    const { defaultsId } = await setupMicrosoftProvider({ providerId, mailbox, subscriptionId });

    cleanup.push(async () => {
      await tenantTable('email_processed_attachments').where({ provider_id: providerId }).delete();
      await tenantTable('email_processed_messages').where({ provider_id: providerId }).delete();
      await tenantTable('microsoft_email_provider_config').where({ email_provider_id: providerId }).delete();
      await tenantTable('email_providers').where({ id: providerId }).delete();
      await tenantTable('inbound_ticket_defaults').where({ id: defaultsId }).delete();
    });

    const messageId = `ms-artifacts-${uuidv4()}@example.com`;
    const subject = `MS artifacts ${uuidv4().slice(0, 6)}`;
    microsoftDownloadMessageSourceMock = vi.fn().mockResolvedValue(
      buildMicrosoftMime({
        from: 'sender@example.com',
        to: mailbox,
        subject,
        messageId,
        text: 'MS inbound body',
        html: `<p>Body<img src="data:image/png;base64,${PNG_BASE64}" /></p>`,
        attachment: {
          name: 'ms-regular.txt',
          contentType: 'text/plain',
          content: Buffer.from('ms-regular'),
        },
      })
    );

    const payload = {
      value: [
        {
          changeType: 'created',
          clientState: MS_WEBHOOK_CLIENT_STATE,
          resource: `/users/${uuidv4()}/messages/${messageId}`,
          resourceData: {
            '@odata.type': '#microsoft.graph.message',
            '@odata.id': 'ignored',
            id: messageId,
            subject,
          },
          subscriptionExpirationDateTime: new Date(Date.now() + 60_000).toISOString(),
          subscriptionId,
          tenantId: 'ignored',
        },
      ],
    };

    const { POST } = await import('@alga-psa/integrations/webhooks/email/microsoft');
    const req = new NextRequest('http://localhost:3000/api/email/webhooks/microsoft', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const res = await POST(req);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ queued: true, handoff: 'unified_pointer_queue' });

    await processEnqueuedUnifiedJobs();

    const ticket = await tenantTable('tickets')
      .where({ title: subject })
      .first<any>();
    expect(ticket).toBeDefined();

    cleanup.push(async () => {
      await tenantTable('comments').where({ ticket_id: ticket.ticket_id }).delete();
      await tenantTable('document_associations').where({ entity_id: ticket.ticket_id }).delete();
      await deleteTicketRows(ticket.ticket_id);
    });

    const docs = await ticketDocumentQuery(ticket.ticket_id)
      .select('d.document_name');
    const docNames = docs.map((d: any) => d.document_name);
    expect(docNames).toContain('ms-regular.txt');
    expect(docNames).toContain('embedded-image-1.png');
    expect(docNames).toContain(expectedOriginalEmailFileName(messageId));
  });

  it('IMAP in-app path persists regular attachment, embedded image, and original .eml as ticket documents', async () => {
    const providerId = uuidv4();
    const mailbox = `support-imap-${uuidv4().slice(0, 6)}@example.com`;
    const { defaultsId } = await setupImapProvider({ providerId, mailbox });

    cleanup.push(async () => {
      await tenantTable('email_processed_attachments').where({ provider_id: providerId }).delete();
      await tenantTable('email_providers').where({ id: providerId }).delete();
      await tenantTable('inbound_ticket_defaults').where({ id: defaultsId }).delete();
    });

    process.env.IMAP_INBOUND_EMAIL_IN_APP_PROCESSING_ENABLED = 'true';

    const regularAttachmentBase64 = Buffer.from('regular-attachment-body').toString('base64');
    const embeddedDataBase64 = PNG_BASE64;
    const embeddedDecodedSize = Buffer.from(PNG_BASE64, 'base64').length;
    const rawMimeBase64 = Buffer.from('From: sender@example.com\r\n\r\nbody').toString('base64');
    const subject = `IMAP artifacts subject ${uuidv4().slice(0, 6)}`;
    const messageId = `imap-artifacts-${uuidv4()}@example.com`;

    const result = await processInboundEmailInApp({
      tenantId,
      providerId,
      emailData: {
        id: messageId,
        provider: 'imap',
        providerId,
        tenant: tenantId,
        receivedAt: new Date().toISOString(),
        from: { email: 'sender@example.com', name: 'Sender' },
        to: [{ email: mailbox, name: 'Support' }],
        subject,
        body: {
          text: 'Inbound body',
          html: `<p>Body<img src="data:image/png;base64,${embeddedDataBase64}" /></p>`,
        },
        attachments: [
          {
            id: 'att-regular-1',
            name: 'regular.txt',
            contentType: 'text/plain',
            size: Buffer.from('regular-attachment-body').length,
            content: regularAttachmentBase64,
          },
        ],
        rawMimeBase64,
      } as any,
    });

    expect(result.outcome).toBe('created');

    const ticket = await tenantTable('tickets')
      .where({ title: subject })
      .first<any>();
    expect(ticket).toBeDefined();

    cleanup.push(async () => {
      await tenantTable('comments').where({ ticket_id: ticket.ticket_id }).delete();
      await tenantTable('document_associations').where({ entity_id: ticket.ticket_id }).delete();
      await deleteTicketRows(ticket.ticket_id);
    });

    const docs = await ticketDocumentQuery(ticket.ticket_id)
      .select('d.document_name', 'd.file_id', 'd.mime_type');

    const documentNames = docs.map((d: any) => d.document_name).sort();
    expect(documentNames).toContain('regular.txt');
    expect(documentNames).toContain('embedded-image-1.png');
    expect(documentNames).toContain(expectedOriginalEmailFileName(messageId));
    const emlDocs = docs.filter((d: any) => d.document_name.endsWith('.eml'));
    expect(emlDocs).toHaveLength(1);

    const embeddedDoc = docs.find((d: any) => d.document_name === 'embedded-image-1.png');
    expect(embeddedDoc?.mime_type).toBe('image/png');

    const fileIds = docs.map((d: any) => d.file_id).filter(Boolean);
    expect(fileIds.length).toBeGreaterThanOrEqual(3);

    const files = await tenantTable('external_files')
      .whereIn('file_id', fileIds)
      .select('file_id', 'mime_type', 'file_size');
    expect(files).toHaveLength(fileIds.length);

    const embeddedFile = files.find((f: any) => f.file_id === embeddedDoc?.file_id);
    expect(embeddedFile?.mime_type).toBe('image/png');
    expect(Number(embeddedFile?.file_size)).toBe(embeddedDecodedSize);
  });

  it('Idempotency: duplicate inbound message does not duplicate provider, embedded, or .eml artifact documents', async () => {
    const providerId = uuidv4();
    const mailbox = `support-imap-dupe-${uuidv4().slice(0, 6)}@example.com`;
    const { defaultsId } = await setupImapProvider({ providerId, mailbox });

    cleanup.push(async () => {
      await tenantTable('email_processed_attachments').where({ provider_id: providerId }).delete();
      await tenantTable('email_providers').where({ id: providerId }).delete();
      await tenantTable('inbound_ticket_defaults').where({ id: defaultsId }).delete();
    });

    process.env.IMAP_INBOUND_EMAIL_IN_APP_PROCESSING_ENABLED = 'true';

    const regularAttachmentBase64 = Buffer.from('duplicate-regular-attachment').toString('base64');
    const embeddedDataBase64 = PNG_BASE64;
    const rawMimeBase64 = Buffer.from('From: sender@example.com\r\n\r\nduplicate-body').toString('base64');
    const subject = `IMAP duplicate artifacts ${uuidv4().slice(0, 6)}`;
    const messageId = `imap-dupe-${uuidv4()}@example.com`;
    const emlName = expectedOriginalEmailFileName(messageId);

    const emailData = {
      id: messageId,
      provider: 'imap',
      providerId,
      tenant: tenantId,
      receivedAt: new Date().toISOString(),
      from: { email: 'sender@example.com', name: 'Sender' },
      to: [{ email: mailbox, name: 'Support' }],
      subject,
      body: {
        text: 'Inbound body',
        html: `<p>Body<img src="data:image/png;base64,${embeddedDataBase64}" /></p>`,
      },
      attachments: [
        {
          id: 'att-regular-1',
          name: 'regular-dupe.txt',
          contentType: 'text/plain',
          size: Buffer.from('duplicate-regular-attachment').length,
          content: regularAttachmentBase64,
        },
      ],
      rawMimeBase64,
    } as any;

    const first = await processInboundEmailInApp({
      tenantId,
      providerId,
      emailData,
    });
    expect(first.outcome).toBe('created');

    const second = await processInboundEmailInApp({
      tenantId,
      providerId,
      emailData,
    });
    expect(second.outcome).toBe('deduped');

    const ticket = await tenantTable('tickets')
      .where({ title: subject })
      .first<any>();
    expect(ticket).toBeDefined();

    cleanup.push(async () => {
      await tenantTable('comments').where({ ticket_id: ticket.ticket_id }).delete();
      await tenantTable('document_associations').where({ entity_id: ticket.ticket_id }).delete();
      await deleteTicketRows(ticket.ticket_id);
    });

    const docs = await ticketDocumentQuery(ticket.ticket_id)
      .select('d.document_name');

    const countByName = docs.reduce<Record<string, number>>((acc, item: any) => {
      const key = String(item.document_name);
      acc[key] = (acc[key] || 0) + 1;
      return acc;
    }, {});

    expect(countByName['regular-dupe.txt']).toBe(1);
    expect(countByName['embedded-image-1.png']).toBe(1);
    expect(countByName[emlName]).toBe(1);
  });

  it('Artifact failure: attachment persistence failure is recorded while ticket/comment creation still succeeds', async () => {
    const providerId = uuidv4();
    const mailbox = `support-imap-failure-${uuidv4().slice(0, 6)}@example.com`;
    const { defaultsId } = await setupImapProvider({ providerId, mailbox });

    cleanup.push(async () => {
      await tenantTable('email_processed_attachments').where({ provider_id: providerId }).delete();
      await tenantTable('email_providers').where({ id: providerId }).delete();
      await tenantTable('inbound_ticket_defaults').where({ id: defaultsId }).delete();
    });

    process.env.IMAP_INBOUND_EMAIL_IN_APP_PROCESSING_ENABLED = 'true';
    // Fail the regular attachment's upload specifically (artifact upload order
    // is not part of the contract).
    storageUploadMock.mockImplementation(async (buffer: Buffer, storagePath: string) => {
      if (Buffer.isBuffer(buffer) && buffer.toString() === 'failure-content') {
        throw new Error('simulated upload failure');
      }
      return { path: storagePath };
    });

    const subject = `IMAP artifact failure ${uuidv4().slice(0, 6)}`;
    const messageId = `imap-failure-${uuidv4()}@example.com`;
    const result = await processInboundEmailInApp({
      tenantId,
      providerId,
      emailData: {
        id: messageId,
        provider: 'imap',
        providerId,
        tenant: tenantId,
        receivedAt: new Date().toISOString(),
        from: { email: 'sender@example.com', name: 'Sender' },
        to: [{ email: mailbox, name: 'Support' }],
        subject,
        body: {
          text: 'Inbound body',
          html: '<p>Inbound body</p>',
        },
        attachments: [
          {
            id: 'att-failure-1',
            name: 'failure.txt',
            contentType: 'text/plain',
            size: Buffer.from('failure-content').length,
            content: Buffer.from('failure-content').toString('base64'),
          },
        ],
        rawMimeBase64: Buffer.from('From: sender@example.com\r\n\r\nfailure').toString('base64'),
      } as any,
    });

    expect(result.outcome).toBe('created');

    const ticket = await tenantTable('tickets')
      .where({ title: subject })
      .first<any>();
    expect(ticket).toBeDefined();

    cleanup.push(async () => {
      await tenantTable('comments').where({ ticket_id: ticket.ticket_id }).delete();
      await tenantTable('document_associations').where({ entity_id: ticket.ticket_id }).delete();
      await deleteTicketRows(ticket.ticket_id);
    });

    const comments = await tenantTable('comments').where({ ticket_id: ticket.ticket_id });
    expect(comments).toHaveLength(2);
    expect(comments.filter(comment => !comment.is_internal)).toHaveLength(1);
    const trail = comments.find(comment => comment.is_internal);
    expect(trail).toMatchObject({ is_system_generated: true, user_id: null, contact_id: null });
    expect(trail.metadata.inboundAttachmentTrail.files).toEqual([expect.objectContaining({
      status: 'failed', reason: 'simulated upload failure',
    })]);

    const failedAttachmentRow = await tenantTable('email_processed_attachments')
      .where({
        provider_id: providerId,
        email_id: messageId,
        attachment_id: 'att-failure-1',
      })
      .first<any>();
    expect(failedAttachmentRow).toBeDefined();
    expect(failedAttachmentRow.processing_status).toBe('failed');
    expect(String(failedAttachmentRow.error_message || '')).toContain('simulated upload failure');
  });

  it('Reply threading: reply token resolves ticket and creates exactly 1 new comment', async () => {
    const providerId = uuidv4();
    const mailbox = `support-reply-${uuidv4().slice(0, 6)}@example.com`;
    const { defaultsId } = await setupMicrosoftProvider({
      providerId,
      mailbox,
      subscriptionId: `sub-ms-${uuidv4()}`,
    });

    cleanup.push(async () => {
      await tenantTable('microsoft_email_provider_config').where({ email_provider_id: providerId }).delete();
      await tenantTable('email_providers').where({ id: providerId }).delete();
      await tenantTable('inbound_ticket_defaults').where({ id: defaultsId }).delete();
    });

    const ticketId = uuidv4();
    await tenantTable('tickets').insert({
      tenant: tenantId,
      ticket_id: ticketId,
      ticket_number: `REPLY-${Math.floor(Math.random() * 1_000_000)}`,
      title: 'Token threaded ticket',
      client_id: clientId,
      status_id: statusId,
      priority_id: priorityId,
      board_id: boardId,
      entered_by: enteredByUserId,
      entered_at: db.fn.now(),
      updated_at: db.fn.now(),
    });
    cleanup.push(async () => {
      await tenantTable('comments').where({ ticket_id: ticketId }).delete();
      await deleteTicketRows(ticketId);
    });

    const replyToken = `token-${uuidv4()}`;
    await tenantTable('email_reply_tokens').insert({
      tenant: tenantId,
      token: replyToken,
      ticket_id: ticketId,
      comment_id: null,
      project_id: null,
      created_at: db.fn.now(),
      expires_at: new Date(Date.now() + 60_000),
    });
    cleanup.push(async () => {
      await tenantTable('email_reply_tokens').where({ token: replyToken }).delete();
    });

    const result = await processInboundEmailInApp({
      tenantId,
      providerId,
      emailData: {
        id: `reply-email-${uuidv4()}`,
        provider: 'microsoft',
        providerId,
        tenant: tenantId,
        receivedAt: new Date().toISOString(),
        from: { email: 'sender@example.com', name: 'Sender' },
        to: [{ email: mailbox, name: 'Support' }],
        subject: 'Re: Token threaded ticket',
        body: {
          text: `Customer reply\n\n[ALGA-REPLY-TOKEN ${replyToken}]\n\nOlder content`,
          html: undefined,
        },
        attachments: [],
      } as any,
    });

    expect(result.outcome).toBe('replied');
    expect(result.outcome === 'replied' ? result.ticketId : null).toBe(ticketId);

    const comments = await tenantTable('comments').where({ ticket_id: ticketId });
    expect(comments).toHaveLength(1);

    const ticketAfterReply = await tenantTable('tickets')
      .where({ ticket_id: ticketId })
      .first<any>();
    expect(ticketAfterReply).toBeDefined();
    expect(ticketAfterReply.board_id).toBe(boardId);
  });

  it('Reply threading: In-Reply-To/References resolves ticket and creates exactly 1 new comment', async () => {
    const providerId = uuidv4();
    const mailbox = `support-thread-${uuidv4().slice(0, 6)}@example.com`;
    const { defaultsId } = await setupMicrosoftProvider({
      providerId,
      mailbox,
      subscriptionId: `sub-ms-${uuidv4()}`,
    });

    cleanup.push(async () => {
      await tenantTable('microsoft_email_provider_config').where({ email_provider_id: providerId }).delete();
      await tenantTable('email_providers').where({ id: providerId }).delete();
      await tenantTable('inbound_ticket_defaults').where({ id: defaultsId }).delete();
    });

    const ticketId = uuidv4();
    const originalMessageId = `orig-${uuidv4()}@mail`;
    await tenantTable('tickets').insert({
      tenant: tenantId,
      ticket_id: ticketId,
      ticket_number: `THREAD-${Math.floor(Math.random() * 1_000_000)}`,
      title: 'Header threaded ticket',
      client_id: clientId,
      status_id: statusId,
      priority_id: priorityId,
      board_id: boardId,
      entered_by: enteredByUserId,
      email_metadata: JSON.stringify({ messageId: originalMessageId, threadId: 'thread-x' }),
      entered_at: db.fn.now(),
      updated_at: db.fn.now(),
    });
    cleanup.push(async () => {
      await tenantTable('comments').where({ ticket_id: ticketId }).delete();
      await deleteTicketRows(ticketId);
    });

    const threadSenderEmail = `thread-sender-${uuidv4().slice(0, 6)}@example.com`;
    await seedClientContactSender(threadSenderEmail, 'Sender');

    const result = await processInboundEmailInApp({
      tenantId,
      providerId,
      emailData: {
        id: `reply-email-${uuidv4()}`,
        provider: 'microsoft',
        providerId,
        tenant: tenantId,
        receivedAt: new Date().toISOString(),
        from: { email: threadSenderEmail, name: 'Sender' },
        to: [{ email: mailbox, name: 'Support' }],
        subject: 'Re: Header threaded ticket',
        inReplyTo: originalMessageId,
        references: [originalMessageId],
        body: {
          text: 'Customer reply without embedded markers.',
          html: undefined,
        },
        attachments: [],
        headers: dkimPassHeaders(threadSenderEmail),
      } as any,
    });

    expect(result.outcome).toBe('replied');
    expect(result.outcome === 'replied' ? result.ticketId : null).toBe(ticketId);

    const comments = await tenantTable('comments').where({ ticket_id: ticketId });
    expect(comments).toHaveLength(1);

    const ticketAfterReply = await tenantTable('tickets')
      .where({ ticket_id: ticketId })
      .first<any>();
    expect(ticketAfterReply).toBeDefined();
    expect(ticketAfterReply.board_id).toBe(boardId);
  });

  it('T001: closed ticket internal threaded reply inside cutoff reopens to explicit board reopen status and adds comment', async () => {
    const providerId = uuidv4();
    const mailbox = `support-reopen-internal-${uuidv4().slice(0, 6)}@example.com`;
    const { defaultsId } = await setupMicrosoftProvider({
      providerId,
      mailbox,
      subscriptionId: `sub-ms-${uuidv4()}`,
    });

    cleanup.push(async () => {
      await tenantTable('microsoft_email_provider_config').where({ email_provider_id: providerId }).delete();
      await tenantTable('email_providers').where({ id: providerId }).delete();
      await tenantTable('inbound_ticket_defaults').where({ id: defaultsId }).delete();
    });

    const closedStatus = await tenantTable('statuses')
      .where({
        board_id: boardId,
        status_type: 'ticket',
        is_closed: true,
      })
      .first<any>();
    if (!closedStatus?.status_id) throw new Error('Expected a closed status on seeded board');

    const explicitReopenStatusId = await ensureSecondaryOpenStatus(boardId);
    const originalBoard = await tenantTable('boards')
      .where({ board_id: boardId })
      .first<any>();
    if (!originalBoard) throw new Error('Expected board row');

    await tenantTable('boards')
      .where({ board_id: boardId })
      .update({
        inbound_reply_reopen_enabled: true,
        inbound_reply_reopen_cutoff_hours: 72,
        inbound_reply_reopen_status_id: explicitReopenStatusId,
        inbound_reply_ai_ack_suppression_enabled: false,
      });
    cleanup.push(async () => {
      await tenantTable('boards')
        .where({ board_id: boardId })
        .update({
          inbound_reply_reopen_enabled: originalBoard.inbound_reply_reopen_enabled ?? false,
          inbound_reply_reopen_cutoff_hours: originalBoard.inbound_reply_reopen_cutoff_hours ?? 168,
          inbound_reply_reopen_status_id: originalBoard.inbound_reply_reopen_status_id ?? null,
          inbound_reply_ai_ack_suppression_enabled: originalBoard.inbound_reply_ai_ack_suppression_enabled ?? false,
        });
    });

    const internalReplyUserId = uuidv4();
    const internalReplyEmail = `internal-reopen-${uuidv4().slice(0, 6)}@example.com`;
    await tenantTable('users').insert({
      user_id: internalReplyUserId,
      tenant: tenantId,
      username: `int-reopen-${internalReplyUserId.slice(0, 8)}`,
      email: internalReplyEmail,
      first_name: 'Internal',
      last_name: 'Reopener',
      hashed_password: 'not-a-real-hash',
      user_type: 'internal',
      is_inactive: false,
      created_at: db.fn.now(),
    });
    cleanup.push(async () => {
      await tenantTable('users').where({ user_id: internalReplyUserId }).delete();
    });

    const ticketId = uuidv4();
    const originalMessageId = `orig-internal-${uuidv4()}@mail`;
    await tenantTable('tickets').insert({
      tenant: tenantId,
      ticket_id: ticketId,
      ticket_number: `REOPEN-${Math.floor(Math.random() * 1_000_000)}`,
      title: 'Closed ticket for internal reopen test',
      client_id: clientId,
      status_id: closedStatus.status_id,
      priority_id: priorityId,
      board_id: boardId,
      entered_by: enteredByUserId,
      updated_by: enteredByUserId,
      is_closed: true,
      closed_at: db.raw(`now() - interval '2 hours'`),
      closed_by: enteredByUserId,
      email_metadata: JSON.stringify({ messageId: originalMessageId, threadId: `thread-${uuidv4()}` }),
      entered_at: db.fn.now(),
      updated_at: db.fn.now(),
    });
    cleanup.push(async () => {
      await tenantTable('comments').where({ ticket_id: ticketId }).delete();
      await deleteTicketRows(ticketId);
    });

    const result = await processInboundEmailInApp({
      tenantId,
      providerId,
      emailData: {
        id: `reply-internal-${uuidv4()}`,
        provider: 'microsoft',
        providerId,
        tenant: tenantId,
        receivedAt: new Date().toISOString(),
        from: { email: internalReplyEmail, name: 'Internal Reopener' },
        to: [{ email: mailbox, name: 'Support' }],
        subject: 'Re: Closed ticket for internal reopen test',
        inReplyTo: originalMessageId,
        references: [originalMessageId],
        body: {
          text: 'Please reopen this and continue work.',
          html: undefined,
        },
        attachments: [],
        headers: dmarcPassHeaders(internalReplyEmail),
      } as any,
    });

    expect(result.outcome).toBe('replied');
    expect(result.outcome === 'replied' ? result.ticketId : null).toBe(ticketId);

    const ticketAfter = await tenantTable('tickets').where({ ticket_id: ticketId }).first<any>();
    expect(ticketAfter).toBeDefined();
    expect(ticketAfter.status_id).toBe(explicitReopenStatusId);
    expect(ticketAfter.is_closed).toBe(false);
    expect(ticketAfter.closed_at).toBeNull();
    expect(ticketAfter.closed_by).toBeNull();

    const comments = await tenantTable('comments').where({ ticket_id: ticketId });
    expect(comments).toHaveLength(1);
  });

  it('T002: closed ticket internal threaded reply inside cutoff falls back to board default open status when explicit reopen status is unset', async () => {
    const providerId = uuidv4();
    const mailbox = `support-reopen-fallback-${uuidv4().slice(0, 6)}@example.com`;
    const { defaultsId } = await setupMicrosoftProvider({
      providerId,
      mailbox,
      subscriptionId: `sub-ms-${uuidv4()}`,
    });

    cleanup.push(async () => {
      await tenantTable('microsoft_email_provider_config').where({ email_provider_id: providerId }).delete();
      await tenantTable('email_providers').where({ id: providerId }).delete();
      await tenantTable('inbound_ticket_defaults').where({ id: defaultsId }).delete();
    });

    const closedStatus = await tenantTable('statuses')
      .where({ board_id: boardId, status_type: 'ticket', is_closed: true })
      .first<any>();
    const defaultOpenStatus = await tenantTable('statuses')
      .where({ board_id: boardId, status_type: 'ticket', is_closed: false, is_default: true })
      .first<any>();
    if (!closedStatus?.status_id || !defaultOpenStatus?.status_id) {
      throw new Error('Expected closed and default open statuses on seeded board');
    }

    const originalBoard = await tenantTable('boards')
      .where({ board_id: boardId })
      .first<any>();
    if (!originalBoard) throw new Error('Expected board row');

    await tenantTable('boards')
      .where({ board_id: boardId })
      .update({
        inbound_reply_reopen_enabled: true,
        inbound_reply_reopen_cutoff_hours: 72,
        inbound_reply_reopen_status_id: null,
        inbound_reply_ai_ack_suppression_enabled: false,
      });
    cleanup.push(async () => {
      await tenantTable('boards')
        .where({ board_id: boardId })
        .update({
          inbound_reply_reopen_enabled: originalBoard.inbound_reply_reopen_enabled ?? false,
          inbound_reply_reopen_cutoff_hours: originalBoard.inbound_reply_reopen_cutoff_hours ?? 168,
          inbound_reply_reopen_status_id: originalBoard.inbound_reply_reopen_status_id ?? null,
          inbound_reply_ai_ack_suppression_enabled: originalBoard.inbound_reply_ai_ack_suppression_enabled ?? false,
        });
    });

    const internalReplyUserId = uuidv4();
    const internalReplyEmail = `internal-default-${uuidv4().slice(0, 6)}@example.com`;
    await tenantTable('users').insert({
      user_id: internalReplyUserId,
      tenant: tenantId,
      username: `int-default-${internalReplyUserId.slice(0, 8)}`,
      email: internalReplyEmail,
      first_name: 'Internal',
      last_name: 'Fallback',
      hashed_password: 'not-a-real-hash',
      user_type: 'internal',
      is_inactive: false,
      created_at: db.fn.now(),
    });
    cleanup.push(async () => {
      await tenantTable('users').where({ user_id: internalReplyUserId }).delete();
    });

    const ticketId = uuidv4();
    const originalMessageId = `orig-default-${uuidv4()}@mail`;
    await tenantTable('tickets').insert({
      tenant: tenantId,
      ticket_id: ticketId,
      ticket_number: `REOPEN-DEFAULT-${Math.floor(Math.random() * 1_000_000)}`,
      title: 'Closed ticket for default reopen status test',
      client_id: clientId,
      status_id: closedStatus.status_id,
      priority_id: priorityId,
      board_id: boardId,
      entered_by: enteredByUserId,
      is_closed: true,
      closed_at: db.raw(`now() - interval '1 hour'`),
      closed_by: enteredByUserId,
      email_metadata: JSON.stringify({ messageId: originalMessageId, threadId: `thread-${uuidv4()}` }),
      entered_at: db.fn.now(),
      updated_at: db.fn.now(),
    });
    cleanup.push(async () => {
      await tenantTable('comments').where({ ticket_id: ticketId }).delete();
      await deleteTicketRows(ticketId);
    });

    const result = await processInboundEmailInApp({
      tenantId,
      providerId,
      emailData: {
        id: `reply-default-${uuidv4()}`,
        provider: 'microsoft',
        providerId,
        tenant: tenantId,
        receivedAt: new Date().toISOString(),
        from: { email: internalReplyEmail, name: 'Internal Fallback' },
        to: [{ email: mailbox, name: 'Support' }],
        subject: 'Re: Closed ticket for default reopen status test',
        inReplyTo: originalMessageId,
        references: [originalMessageId],
        body: { text: 'Follow-up requiring reopen', html: undefined },
        attachments: [],
        headers: dmarcPassHeaders(internalReplyEmail),
      } as any,
    });

    expect(result.outcome).toBe('replied');
    const ticketAfter = await tenantTable('tickets').where({ ticket_id: ticketId }).first<any>();
    expect(ticketAfter.status_id).toBe(defaultOpenStatus.status_id);
    expect(ticketAfter.is_closed).toBe(false);
  });

  it('T003: when board reopen-on-reply is disabled, threaded reply on closed ticket adds comment without reopening', async () => {
    const providerId = uuidv4();
    const mailbox = `support-reopen-disabled-${uuidv4().slice(0, 6)}@example.com`;
    const { defaultsId } = await setupMicrosoftProvider({
      providerId,
      mailbox,
      subscriptionId: `sub-ms-${uuidv4()}`,
    });

    cleanup.push(async () => {
      await tenantTable('microsoft_email_provider_config').where({ email_provider_id: providerId }).delete();
      await tenantTable('email_providers').where({ id: providerId }).delete();
      await tenantTable('inbound_ticket_defaults').where({ id: defaultsId }).delete();
    });

    const closedStatus = await tenantTable('statuses')
      .where({ board_id: boardId, status_type: 'ticket', is_closed: true })
      .first<any>();
    if (!closedStatus?.status_id) throw new Error('Expected closed status');

    const originalBoard = await tenantTable('boards').where({ board_id: boardId }).first<any>();
    await tenantTable('boards')
      .where({ board_id: boardId })
      .update({
        inbound_reply_reopen_enabled: false,
        inbound_reply_reopen_cutoff_hours: 72,
        inbound_reply_reopen_status_id: null,
        inbound_reply_ai_ack_suppression_enabled: false,
      });
    cleanup.push(async () => {
      await tenantTable('boards')
        .where({ board_id: boardId })
        .update({
          inbound_reply_reopen_enabled: originalBoard?.inbound_reply_reopen_enabled ?? false,
          inbound_reply_reopen_cutoff_hours: originalBoard?.inbound_reply_reopen_cutoff_hours ?? 168,
          inbound_reply_reopen_status_id: originalBoard?.inbound_reply_reopen_status_id ?? null,
          inbound_reply_ai_ack_suppression_enabled: originalBoard?.inbound_reply_ai_ack_suppression_enabled ?? false,
        });
    });

    const ticketId = uuidv4();
    const originalMessageId = `orig-disabled-${uuidv4()}@mail`;
    await tenantTable('tickets').insert({
      tenant: tenantId,
      ticket_id: ticketId,
      ticket_number: `REOPEN-OFF-${Math.floor(Math.random() * 1_000_000)}`,
      title: 'Closed ticket for reopen-disabled test',
      client_id: clientId,
      status_id: closedStatus.status_id,
      priority_id: priorityId,
      board_id: boardId,
      entered_by: enteredByUserId,
      is_closed: true,
      closed_at: db.raw(`now() - interval '1 hour'`),
      closed_by: enteredByUserId,
      email_metadata: JSON.stringify({ messageId: originalMessageId, threadId: `thread-${uuidv4()}` }),
      entered_at: db.fn.now(),
      updated_at: db.fn.now(),
    });
    cleanup.push(async () => {
      await tenantTable('comments').where({ ticket_id: ticketId }).delete();
      await deleteTicketRows(ticketId);
    });

    const threadSenderEmail = `client-${uuidv4().slice(0, 6)}@example.com`;
    await seedClientContactSender(threadSenderEmail);

    const result = await processInboundEmailInApp({
      tenantId,
      providerId,
      emailData: {
        id: `reply-disabled-${uuidv4()}`,
        provider: 'microsoft',
        providerId,
        tenant: tenantId,
        receivedAt: new Date().toISOString(),
        from: { email: threadSenderEmail, name: 'Client Sender' },
        to: [{ email: mailbox, name: 'Support' }],
        subject: 'Re: Closed ticket for reopen-disabled test',
        inReplyTo: originalMessageId,
        references: [originalMessageId],
        body: { text: 'Any update?', html: undefined },
        attachments: [],
        headers: dkimPassHeaders(threadSenderEmail),
      } as any,
    });

    expect(result.outcome).toBe('replied');

    const ticketAfter = await tenantTable('tickets').where({ ticket_id: ticketId }).first<any>();
    expect(ticketAfter.status_id).toBe(closedStatus.status_id);
    expect(ticketAfter.is_closed).toBe(true);

    const comments = await tenantTable('comments').where({ ticket_id: ticketId });
    expect(comments).toHaveLength(1);
  });

  it('T004: client threaded reply beyond cutoff creates a new ticket instead of attaching to closed ticket', async () => {
    const providerId = uuidv4();
    const mailbox = `support-reopen-cutoff-${uuidv4().slice(0, 6)}@example.com`;
    const { defaultsId } = await setupMicrosoftProvider({
      providerId,
      mailbox,
      subscriptionId: `sub-ms-${uuidv4()}`,
    });

    cleanup.push(async () => {
      await tenantTable('microsoft_email_provider_config').where({ email_provider_id: providerId }).delete();
      await tenantTable('email_providers').where({ id: providerId }).delete();
      await tenantTable('inbound_ticket_defaults').where({ id: defaultsId }).delete();
    });

    const closedStatus = await tenantTable('statuses')
      .where({ board_id: boardId, status_type: 'ticket', is_closed: true })
      .first<any>();
    if (!closedStatus?.status_id) throw new Error('Expected closed status');

    const originalBoard = await tenantTable('boards').where({ board_id: boardId }).first<any>();
    await tenantTable('boards')
      .where({ board_id: boardId })
      .update({
        inbound_reply_reopen_enabled: true,
        inbound_reply_reopen_cutoff_hours: 1,
        inbound_reply_reopen_status_id: null,
        inbound_reply_ai_ack_suppression_enabled: false,
      });
    cleanup.push(async () => {
      await tenantTable('boards')
        .where({ board_id: boardId })
        .update({
          inbound_reply_reopen_enabled: originalBoard?.inbound_reply_reopen_enabled ?? false,
          inbound_reply_reopen_cutoff_hours: originalBoard?.inbound_reply_reopen_cutoff_hours ?? 168,
          inbound_reply_reopen_status_id: originalBoard?.inbound_reply_reopen_status_id ?? null,
          inbound_reply_ai_ack_suppression_enabled: originalBoard?.inbound_reply_ai_ack_suppression_enabled ?? false,
        });
    });

    const oldTicketId = uuidv4();
    const originalMessageId = `orig-cutoff-${uuidv4()}@mail`;
    await tenantTable('tickets').insert({
      tenant: tenantId,
      ticket_id: oldTicketId,
      ticket_number: `REOPEN-CUTOFF-${Math.floor(Math.random() * 1_000_000)}`,
      title: 'Closed ticket for cutoff reroute test',
      client_id: clientId,
      status_id: closedStatus.status_id,
      priority_id: priorityId,
      board_id: boardId,
      entered_by: enteredByUserId,
      is_closed: true,
      closed_at: db.raw(`now() - interval '8 hours'`),
      closed_by: enteredByUserId,
      email_metadata: JSON.stringify({ messageId: originalMessageId, threadId: `thread-${uuidv4()}` }),
      entered_at: db.fn.now(),
      updated_at: db.fn.now(),
    });
    cleanup.push(async () => {
      await tenantTable('comments').where({ ticket_id: oldTicketId }).delete();
      await deleteTicketRows(oldTicketId);
    });

    const subject = `Re: Closed ticket for cutoff reroute test ${uuidv4().slice(0, 6)}`;
    const threadSenderEmail = `client-cutoff-${uuidv4().slice(0, 6)}@example.com`;
    await seedClientContactSender(threadSenderEmail);

    const result = await processInboundEmailInApp({
      tenantId,
      providerId,
      emailData: {
        id: `reply-cutoff-${uuidv4()}`,
        provider: 'microsoft',
        providerId,
        tenant: tenantId,
        receivedAt: new Date().toISOString(),
        from: { email: threadSenderEmail, name: 'Client Sender' },
        to: [{ email: mailbox, name: 'Support' }],
        subject,
        inReplyTo: originalMessageId,
        references: [originalMessageId],
        body: { text: 'Need more work on this issue.', html: undefined },
        attachments: [],
        headers: dkimPassHeaders(threadSenderEmail),
      } as any,
    });

    expect(result.outcome).toBe('created');
    expect(result.outcome === 'created' ? result.ticketId : null).not.toBe(oldTicketId);

    // The reroute creates a ticket the fixture never inserted; it pins the
    // sender's contact row (tickets_tenant_contact_name_id_foreign).
    const reroutedTicketId = result.outcome === 'created' ? result.ticketId : null;
    if (reroutedTicketId) {
      cleanup.push(async () => {
        await tenantTable('comments').where({ ticket_id: reroutedTicketId }).delete();
        await deleteTicketRows(reroutedTicketId);
      });
    }

    const oldTicketAfter = await tenantTable('tickets').where({ ticket_id: oldTicketId }).first<any>();
    expect(oldTicketAfter.status_id).toBe(closedStatus.status_id);
    expect(oldTicketAfter.is_closed).toBe(true);

    const oldComments = await tenantTable('comments').where({ ticket_id: oldTicketId });
    expect(oldComments).toHaveLength(0);
  });

  it.each<[string, Record<string, string>, 'replied' | 'created']>([
    ['an automatic reply is recorded on the closed ticket', { 'auto-submitted': 'auto-replied' }, 'replied'],
    [
      "a person's reply with only list headers creates a new ticket",
      { 'list-id': '<parts.example.com>', precedence: 'list' },
      'created',
    ],
  ])('beyond the reopen cutoff, %s', async (_label, extraHeaders, outcome) => {
    const providerId = uuidv4();
    const mailbox = `support-reopen-late-${uuidv4().slice(0, 6)}@example.com`;
    const { defaultsId } = await setupMicrosoftProvider({
      providerId,
      mailbox,
      subscriptionId: `sub-ms-${uuidv4()}`,
    });
    cleanup.push(async () => {
      await tenantTable('microsoft_email_provider_config').where({ email_provider_id: providerId }).delete();
      await tenantTable('email_providers').where({ id: providerId }).delete();
      await tenantTable('inbound_ticket_defaults').where({ id: defaultsId }).delete();
    });

    const closedStatus = await tenantTable('statuses')
      .where({ board_id: boardId, status_type: 'ticket', is_closed: true })
      .first<any>();
    if (!closedStatus?.status_id) throw new Error('Expected closed status');

    const originalBoard = await tenantTable('boards').where({ board_id: boardId }).first<any>();
    await tenantTable('boards').where({ board_id: boardId }).update({
      inbound_reply_reopen_enabled: true,
      inbound_reply_reopen_cutoff_hours: 1,
      inbound_reply_reopen_status_id: null,
      inbound_reply_ai_ack_suppression_enabled: false,
    });
    cleanup.push(async () => {
      await tenantTable('boards').where({ board_id: boardId }).update({
        inbound_reply_reopen_enabled: originalBoard?.inbound_reply_reopen_enabled ?? false,
        inbound_reply_reopen_cutoff_hours: originalBoard?.inbound_reply_reopen_cutoff_hours ?? 168,
        inbound_reply_reopen_status_id: originalBoard?.inbound_reply_reopen_status_id ?? null,
        inbound_reply_ai_ack_suppression_enabled: originalBoard?.inbound_reply_ai_ack_suppression_enabled ?? false,
      });
    });

    const oldTicketId = uuidv4();
    const originalMessageId = `orig-late-${uuidv4()}@mail`;
    await tenantTable('tickets').insert({
      tenant: tenantId,
      ticket_id: oldTicketId,
      ticket_number: `REOPEN-LATE-${Math.floor(Math.random() * 1_000_000)}`,
      title: 'Closed ticket for late reply test',
      client_id: clientId,
      status_id: closedStatus.status_id,
      priority_id: priorityId,
      board_id: boardId,
      entered_by: enteredByUserId,
      is_closed: true,
      closed_at: db.raw(`now() - interval '8 hours'`),
      closed_by: enteredByUserId,
      email_metadata: JSON.stringify({ messageId: originalMessageId, threadId: `thread-${uuidv4()}` }),
      entered_at: db.fn.now(),
      updated_at: db.fn.now(),
    });
    cleanup.push(async () => {
      await tenantTable('comments').where({ ticket_id: oldTicketId }).delete();
      await deleteTicketRows(oldTicketId);
    });

    const senderEmail = `client-late-${uuidv4().slice(0, 6)}@example.com`;
    await seedClientContactSender(senderEmail);
    const ticketCount = async () => (await tenantTable('tickets').select('ticket_id')).length;
    const ticketsBefore = await ticketCount();

    const result = await processInboundEmailInApp({
      tenantId,
      providerId,
      emailData: {
        id: `reply-late-${uuidv4()}`,
        provider: 'microsoft',
        providerId,
        tenant: tenantId,
        receivedAt: new Date().toISOString(),
        from: { email: senderEmail, name: 'Client Sender' },
        to: [{ email: mailbox, name: 'Support' }],
        subject: 'Re: Closed ticket for late reply test',
        inReplyTo: originalMessageId,
        references: [originalMessageId],
        body: { text: 'I am away until Monday.', html: undefined },
        attachments: [],
        headers: { ...dkimPassHeaders(senderEmail), ...extraHeaders },
      } as any,
    });

    if (result.outcome === 'created') {
      cleanup.push(async () => {
        await tenantTable('comments').where({ ticket_id: result.ticketId }).delete();
        await deleteTicketRows(result.ticketId);
      });
    }

    expect(result.outcome).toBe(outcome);
    expect(await ticketCount()).toBe(ticketsBefore + (outcome === 'created' ? 1 : 0));
    expect(await tenantTable('tickets').where({ ticket_id: oldTicketId }).first<any>())
      .toMatchObject({ status_id: closedStatus.status_id, is_closed: true });
    expect(await tenantTable('comments').where({ ticket_id: oldTicketId })).toHaveLength(outcome === 'replied' ? 1 : 0);
  });

  it('T005: client threaded reply with AI suppression disabled reopens closed ticket and adds comment', async () => {
    const providerId = uuidv4();
    const mailbox = `support-reopen-client-${uuidv4().slice(0, 6)}@example.com`;
    const { defaultsId } = await setupMicrosoftProvider({
      providerId,
      mailbox,
      subscriptionId: `sub-ms-${uuidv4()}`,
    });

    cleanup.push(async () => {
      await tenantTable('microsoft_email_provider_config').where({ email_provider_id: providerId }).delete();
      await tenantTable('email_providers').where({ id: providerId }).delete();
      await tenantTable('inbound_ticket_defaults').where({ id: defaultsId }).delete();
    });

    const closedStatus = await tenantTable('statuses')
      .where({ board_id: boardId, status_type: 'ticket', is_closed: true })
      .first<any>();
    const defaultOpenStatus = await tenantTable('statuses')
      .where({ board_id: boardId, status_type: 'ticket', is_closed: false, is_default: true })
      .first<any>();
    if (!closedStatus?.status_id || !defaultOpenStatus?.status_id) {
      throw new Error('Expected closed and default open statuses');
    }

    const originalBoard = await tenantTable('boards').where({ board_id: boardId }).first<any>();
    await tenantTable('boards')
      .where({ board_id: boardId })
      .update({
        inbound_reply_reopen_enabled: true,
        inbound_reply_reopen_cutoff_hours: 72,
        inbound_reply_reopen_status_id: null,
        inbound_reply_ai_ack_suppression_enabled: false,
      });
    cleanup.push(async () => {
      await tenantTable('boards')
        .where({ board_id: boardId })
        .update({
          inbound_reply_reopen_enabled: originalBoard?.inbound_reply_reopen_enabled ?? false,
          inbound_reply_reopen_cutoff_hours: originalBoard?.inbound_reply_reopen_cutoff_hours ?? 168,
          inbound_reply_reopen_status_id: originalBoard?.inbound_reply_reopen_status_id ?? null,
          inbound_reply_ai_ack_suppression_enabled: originalBoard?.inbound_reply_ai_ack_suppression_enabled ?? false,
        });
    });

    const ticketId = uuidv4();
    const originalMessageId = `orig-client-${uuidv4()}@mail`;
    await tenantTable('tickets').insert({
      tenant: tenantId,
      ticket_id: ticketId,
      ticket_number: `REOPEN-CLIENT-${Math.floor(Math.random() * 1_000_000)}`,
      title: 'Closed ticket for client reopen test',
      client_id: clientId,
      status_id: closedStatus.status_id,
      priority_id: priorityId,
      board_id: boardId,
      entered_by: enteredByUserId,
      is_closed: true,
      closed_at: db.raw(`now() - interval '30 minutes'`),
      closed_by: enteredByUserId,
      email_metadata: JSON.stringify({ messageId: originalMessageId, threadId: `thread-${uuidv4()}` }),
      entered_at: db.fn.now(),
      updated_at: db.fn.now(),
    });
    cleanup.push(async () => {
      await tenantTable('comments').where({ ticket_id: ticketId }).delete();
      await deleteTicketRows(ticketId);
    });

    const threadSenderEmail = `client-reopen-${uuidv4().slice(0, 6)}@example.com`;
    await seedClientContactSender(threadSenderEmail);

    const result = await processInboundEmailInApp({
      tenantId,
      providerId,
      emailData: {
        id: `reply-client-${uuidv4()}`,
        provider: 'microsoft',
        providerId,
        tenant: tenantId,
        receivedAt: new Date().toISOString(),
        from: { email: threadSenderEmail, name: 'Client Sender' },
        to: [{ email: mailbox, name: 'Support' }],
        subject: 'Re: Closed ticket for client reopen test',
        inReplyTo: originalMessageId,
        references: [originalMessageId],
        body: { text: 'Can you continue this work?', html: undefined },
        attachments: [],
        headers: dkimPassHeaders(threadSenderEmail),
      } as any,
    });

    expect(result.outcome).toBe('replied');

    const ticketAfter = await tenantTable('tickets').where({ ticket_id: ticketId }).first<any>();
    expect(ticketAfter.status_id).toBe(defaultOpenStatus.status_id);
    expect(ticketAfter.is_closed).toBe(false);

    const comments = await tenantTable('comments').where({ ticket_id: ticketId });
    expect(comments).toHaveLength(1);
  });

  it('T006: with board AI suppression enabled and decider ACK, client reply stays attached without reopening', async () => {
    const providerId = uuidv4();
    const mailbox = `support-reopen-ack-${uuidv4().slice(0, 6)}@example.com`;
    const { defaultsId } = await setupMicrosoftProvider({
      providerId,
      mailbox,
      subscriptionId: `sub-ms-${uuidv4()}`,
    });

    cleanup.push(async () => {
      await tenantTable('microsoft_email_provider_config').where({ email_provider_id: providerId }).delete();
      await tenantTable('email_providers').where({ id: providerId }).delete();
      await tenantTable('inbound_ticket_defaults').where({ id: defaultsId }).delete();
    });

    const closedStatus = await tenantTable('statuses')
      .where({ board_id: boardId, status_type: 'ticket', is_closed: true })
      .first<any>();
    if (!closedStatus?.status_id) throw new Error('Expected closed status');

    const originalBoard = await tenantTable('boards').where({ board_id: boardId }).first<any>();
    await tenantTable('boards')
      .where({ board_id: boardId })
      .update({
        inbound_reply_reopen_enabled: true,
        inbound_reply_reopen_cutoff_hours: 72,
        inbound_reply_reopen_status_id: null,
        inbound_reply_ai_ack_suppression_enabled: true,
      });
    cleanup.push(async () => {
      await tenantTable('boards')
        .where({ board_id: boardId })
        .update({
          inbound_reply_reopen_enabled: originalBoard?.inbound_reply_reopen_enabled ?? false,
          inbound_reply_reopen_cutoff_hours: originalBoard?.inbound_reply_reopen_cutoff_hours ?? 168,
          inbound_reply_reopen_status_id: originalBoard?.inbound_reply_reopen_status_id ?? null,
          inbound_reply_ai_ack_suppression_enabled: originalBoard?.inbound_reply_ai_ack_suppression_enabled ?? false,
        });
    });

    inboundReplyAckDeciderDecideMock.mockResolvedValue({
      decision: 'ACK',
      source: 'ee_ai',
      attempted: true,
      reason: 'ai_classified',
      model: 'test-model',
      rawOutput: 'ACK',
      error: null,
    });

    const ticketId = uuidv4();
    const originalMessageId = `orig-client-ack-${uuidv4()}@mail`;
    await tenantTable('tickets').insert({
      tenant: tenantId,
      ticket_id: ticketId,
      ticket_number: `REOPEN-ACK-${Math.floor(Math.random() * 1_000_000)}`,
      title: 'Closed ticket for client ACK suppression test',
      client_id: clientId,
      status_id: closedStatus.status_id,
      priority_id: priorityId,
      board_id: boardId,
      entered_by: enteredByUserId,
      is_closed: true,
      closed_at: db.raw(`now() - interval '25 minutes'`),
      closed_by: enteredByUserId,
      email_metadata: JSON.stringify({ messageId: originalMessageId, threadId: `thread-${uuidv4()}` }),
      entered_at: db.fn.now(),
      updated_at: db.fn.now(),
    });
    cleanup.push(async () => {
      await tenantTable('comments').where({ ticket_id: ticketId }).delete();
      await deleteTicketRows(ticketId);
    });

    const threadSenderEmail = `client-ack-${uuidv4().slice(0, 6)}@example.com`;
    await seedClientContactSender(threadSenderEmail);

    const result = await processInboundEmailInApp({
      tenantId,
      providerId,
      emailData: {
        id: `reply-client-ack-${uuidv4()}`,
        provider: 'microsoft',
        providerId,
        tenant: tenantId,
        receivedAt: new Date().toISOString(),
        from: { email: threadSenderEmail, name: 'Client Sender' },
        to: [{ email: mailbox, name: 'Support' }],
        subject: 'Re: Closed ticket for client ACK suppression test',
        inReplyTo: originalMessageId,
        references: [originalMessageId],
        body: { text: 'Thanks, all set.', html: undefined },
        attachments: [],
        headers: dkimPassHeaders(threadSenderEmail),
      } as any,
    });

    expect(result.outcome).toBe('replied');
    expect(inboundReplyAckDeciderDecideMock).toHaveBeenCalledTimes(1);

    const ticketAfter = await tenantTable('tickets').where({ ticket_id: ticketId }).first<any>();
    expect(ticketAfter.status_id).toBe(closedStatus.status_id);
    expect(ticketAfter.is_closed).toBe(true);

    const comment = await tenantTable('comments').where({ ticket_id: ticketId }).first<any>();
    expect(comment).toBeDefined();
    const decision = comment.metadata?.inboundReopenDecision ?? comment.metadata?.email?.inboundReopenDecision;
    expect(decision?.action).toBe('comment_only');
    expect(decision?.aiSuppression?.decision).toBe('ACK');
  });

  it('T007: with board AI suppression enabled and decider NOT_ACK, client reply reopens closed ticket', async () => {
    const providerId = uuidv4();
    const mailbox = `support-reopen-not-ack-${uuidv4().slice(0, 6)}@example.com`;
    const { defaultsId } = await setupMicrosoftProvider({
      providerId,
      mailbox,
      subscriptionId: `sub-ms-${uuidv4()}`,
    });

    cleanup.push(async () => {
      await tenantTable('microsoft_email_provider_config').where({ email_provider_id: providerId }).delete();
      await tenantTable('email_providers').where({ id: providerId }).delete();
      await tenantTable('inbound_ticket_defaults').where({ id: defaultsId }).delete();
    });

    const closedStatus = await tenantTable('statuses')
      .where({ board_id: boardId, status_type: 'ticket', is_closed: true })
      .first<any>();
    const defaultOpenStatus = await tenantTable('statuses')
      .where({ board_id: boardId, status_type: 'ticket', is_closed: false, is_default: true })
      .first<any>();
    if (!closedStatus?.status_id || !defaultOpenStatus?.status_id) {
      throw new Error('Expected closed and default open statuses');
    }

    const originalBoard = await tenantTable('boards').where({ board_id: boardId }).first<any>();
    await tenantTable('boards')
      .where({ board_id: boardId })
      .update({
        inbound_reply_reopen_enabled: true,
        inbound_reply_reopen_cutoff_hours: 72,
        inbound_reply_reopen_status_id: null,
        inbound_reply_ai_ack_suppression_enabled: true,
      });
    cleanup.push(async () => {
      await tenantTable('boards')
        .where({ board_id: boardId })
        .update({
          inbound_reply_reopen_enabled: originalBoard?.inbound_reply_reopen_enabled ?? false,
          inbound_reply_reopen_cutoff_hours: originalBoard?.inbound_reply_reopen_cutoff_hours ?? 168,
          inbound_reply_reopen_status_id: originalBoard?.inbound_reply_reopen_status_id ?? null,
          inbound_reply_ai_ack_suppression_enabled: originalBoard?.inbound_reply_ai_ack_suppression_enabled ?? false,
        });
    });

    inboundReplyAckDeciderDecideMock.mockResolvedValue({
      decision: 'NOT_ACK',
      source: 'ee_ai',
      attempted: true,
      reason: 'ai_classified',
      model: 'test-model',
      rawOutput: 'NOT_ACK',
      error: null,
    });

    const ticketId = uuidv4();
    const originalMessageId = `orig-client-not-ack-${uuidv4()}@mail`;
    await tenantTable('tickets').insert({
      tenant: tenantId,
      ticket_id: ticketId,
      ticket_number: `REOPEN-NOT-ACK-${Math.floor(Math.random() * 1_000_000)}`,
      title: 'Closed ticket for client NOT_ACK suppression test',
      client_id: clientId,
      status_id: closedStatus.status_id,
      priority_id: priorityId,
      board_id: boardId,
      entered_by: enteredByUserId,
      is_closed: true,
      closed_at: db.raw(`now() - interval '20 minutes'`),
      closed_by: enteredByUserId,
      email_metadata: JSON.stringify({ messageId: originalMessageId, threadId: `thread-${uuidv4()}` }),
      entered_at: db.fn.now(),
      updated_at: db.fn.now(),
    });
    cleanup.push(async () => {
      await tenantTable('comments').where({ ticket_id: ticketId }).delete();
      await deleteTicketRows(ticketId);
    });

    const threadSenderEmail = `client-not-ack-${uuidv4().slice(0, 6)}@example.com`;
    await seedClientContactSender(threadSenderEmail);

    const result = await processInboundEmailInApp({
      tenantId,
      providerId,
      emailData: {
        id: `reply-client-not-ack-${uuidv4()}`,
        provider: 'microsoft',
        providerId,
        tenant: tenantId,
        receivedAt: new Date().toISOString(),
        from: { email: threadSenderEmail, name: 'Client Sender' },
        to: [{ email: mailbox, name: 'Support' }],
        subject: 'Re: Closed ticket for client NOT_ACK suppression test',
        inReplyTo: originalMessageId,
        references: [originalMessageId],
        body: { text: 'Please reopen and continue work on this issue.', html: undefined },
        attachments: [],
        headers: dkimPassHeaders(threadSenderEmail),
      } as any,
    });

    expect(result.outcome).toBe('replied');
    expect(inboundReplyAckDeciderDecideMock).toHaveBeenCalledTimes(1);

    const ticketAfter = await tenantTable('tickets').where({ ticket_id: ticketId }).first<any>();
    expect(ticketAfter.status_id).toBe(defaultOpenStatus.status_id);
    expect(ticketAfter.is_closed).toBe(false);
  });

  it('T008: with AI suppression enabled but decider reports missing AI Assistant add-on, client reply reopens normally', async () => {
    const providerId = uuidv4();
    const mailbox = `support-reopen-addon-missing-${uuidv4().slice(0, 6)}@example.com`;
    const { defaultsId } = await setupMicrosoftProvider({
      providerId,
      mailbox,
      subscriptionId: `sub-ms-${uuidv4()}`,
    });

    cleanup.push(async () => {
      await tenantTable('microsoft_email_provider_config').where({ email_provider_id: providerId }).delete();
      await tenantTable('email_providers').where({ id: providerId }).delete();
      await tenantTable('inbound_ticket_defaults').where({ id: defaultsId }).delete();
    });

    const closedStatus = await tenantTable('statuses')
      .where({ board_id: boardId, status_type: 'ticket', is_closed: true })
      .first<any>();
    const defaultOpenStatus = await tenantTable('statuses')
      .where({ board_id: boardId, status_type: 'ticket', is_closed: false, is_default: true })
      .first<any>();
    if (!closedStatus?.status_id || !defaultOpenStatus?.status_id) {
      throw new Error('Expected closed and default open statuses');
    }

    const originalBoard = await tenantTable('boards').where({ board_id: boardId }).first<any>();
    await tenantTable('boards')
      .where({ board_id: boardId })
      .update({
        inbound_reply_reopen_enabled: true,
        inbound_reply_reopen_cutoff_hours: 72,
        inbound_reply_reopen_status_id: null,
        inbound_reply_ai_ack_suppression_enabled: true,
      });
    cleanup.push(async () => {
      await tenantTable('boards')
        .where({ board_id: boardId })
        .update({
          inbound_reply_reopen_enabled: originalBoard?.inbound_reply_reopen_enabled ?? false,
          inbound_reply_reopen_cutoff_hours: originalBoard?.inbound_reply_reopen_cutoff_hours ?? 168,
          inbound_reply_reopen_status_id: originalBoard?.inbound_reply_reopen_status_id ?? null,
          inbound_reply_ai_ack_suppression_enabled: originalBoard?.inbound_reply_ai_ack_suppression_enabled ?? false,
        });
    });

    inboundReplyAckDeciderDecideMock.mockResolvedValue({
      decision: 'NOT_ACK',
      source: 'ee_ai',
      attempted: false,
      reason: 'ai_addon_missing',
      model: null,
      rawOutput: null,
      error: null,
    });

    const ticketId = uuidv4();
    const originalMessageId = `orig-client-addon-missing-${uuidv4()}@mail`;
    await tenantTable('tickets').insert({
      tenant: tenantId,
      ticket_id: ticketId,
      ticket_number: `REOPEN-ADDON-MISSING-${Math.floor(Math.random() * 1_000_000)}`,
      title: 'Closed ticket for missing AI add-on fallback test',
      client_id: clientId,
      status_id: closedStatus.status_id,
      priority_id: priorityId,
      board_id: boardId,
      entered_by: enteredByUserId,
      is_closed: true,
      closed_at: db.raw(`now() - interval '20 minutes'`),
      closed_by: enteredByUserId,
      email_metadata: JSON.stringify({ messageId: originalMessageId, threadId: `thread-${uuidv4()}` }),
      entered_at: db.fn.now(),
      updated_at: db.fn.now(),
    });
    cleanup.push(async () => {
      await tenantTable('comments').where({ ticket_id: ticketId }).delete();
      await deleteTicketRows(ticketId);
    });

    const threadSenderEmail = `client-addon-missing-${uuidv4().slice(0, 6)}@example.com`;
    await seedClientContactSender(threadSenderEmail);

    const result = await processInboundEmailInApp({
      tenantId,
      providerId,
      emailData: {
        id: `reply-client-addon-missing-${uuidv4()}`,
        provider: 'microsoft',
        providerId,
        tenant: tenantId,
        receivedAt: new Date().toISOString(),
        from: { email: threadSenderEmail, name: 'Client Sender' },
        to: [{ email: mailbox, name: 'Support' }],
        subject: 'Re: Closed ticket for missing AI add-on fallback test',
        inReplyTo: originalMessageId,
        references: [originalMessageId],
        body: { text: 'Please proceed with additional work.', html: undefined },
        attachments: [],
        headers: dkimPassHeaders(threadSenderEmail),
      } as any,
    });

    expect(result.outcome).toBe('replied');
    expect(inboundReplyAckDeciderDecideMock).toHaveBeenCalledTimes(1);

    const ticketAfter = await tenantTable('tickets').where({ ticket_id: ticketId }).first<any>();
    expect(ticketAfter.status_id).toBe(defaultOpenStatus.status_id);
    expect(ticketAfter.is_closed).toBe(false);
  });

  it('T009: invalid AI classification output falls back to normal reopen behavior for client reply', async () => {
    const providerId = uuidv4();
    const mailbox = `support-reopen-ai-fallback-${uuidv4().slice(0, 6)}@example.com`;
    const { defaultsId } = await setupMicrosoftProvider({
      providerId,
      mailbox,
      subscriptionId: `sub-ms-${uuidv4()}`,
    });

    cleanup.push(async () => {
      await tenantTable('microsoft_email_provider_config').where({ email_provider_id: providerId }).delete();
      await tenantTable('email_providers').where({ id: providerId }).delete();
      await tenantTable('inbound_ticket_defaults').where({ id: defaultsId }).delete();
    });

    const closedStatus = await tenantTable('statuses')
      .where({ board_id: boardId, status_type: 'ticket', is_closed: true })
      .first<any>();
    const defaultOpenStatus = await tenantTable('statuses')
      .where({ board_id: boardId, status_type: 'ticket', is_closed: false, is_default: true })
      .first<any>();
    if (!closedStatus?.status_id || !defaultOpenStatus?.status_id) {
      throw new Error('Expected closed and default open statuses');
    }

    const originalBoard = await tenantTable('boards').where({ board_id: boardId }).first<any>();
    await tenantTable('boards')
      .where({ board_id: boardId })
      .update({
        inbound_reply_reopen_enabled: true,
        inbound_reply_reopen_cutoff_hours: 72,
        inbound_reply_reopen_status_id: null,
        inbound_reply_ai_ack_suppression_enabled: true,
      });
    cleanup.push(async () => {
      await tenantTable('boards')
        .where({ board_id: boardId })
        .update({
          inbound_reply_reopen_enabled: originalBoard?.inbound_reply_reopen_enabled ?? false,
          inbound_reply_reopen_cutoff_hours: originalBoard?.inbound_reply_reopen_cutoff_hours ?? 168,
          inbound_reply_reopen_status_id: originalBoard?.inbound_reply_reopen_status_id ?? null,
          inbound_reply_ai_ack_suppression_enabled: originalBoard?.inbound_reply_ai_ack_suppression_enabled ?? false,
        });
    });

    inboundReplyAckDeciderDecideMock.mockResolvedValue({
      decision: 'NOT_ACK',
      source: 'ee_ai',
      attempted: true,
      reason: 'ai_invalid_output',
      model: 'test-model',
      rawOutput: 'MAYBE',
      error: 'unexpected output',
    });

    const ticketId = uuidv4();
    const originalMessageId = `orig-client-ai-fallback-${uuidv4()}@mail`;
    await tenantTable('tickets').insert({
      tenant: tenantId,
      ticket_id: ticketId,
      ticket_number: `REOPEN-AI-FALLBACK-${Math.floor(Math.random() * 1_000_000)}`,
      title: 'Closed ticket for AI fallback reopen test',
      client_id: clientId,
      status_id: closedStatus.status_id,
      priority_id: priorityId,
      board_id: boardId,
      entered_by: enteredByUserId,
      is_closed: true,
      closed_at: db.raw(`now() - interval '15 minutes'`),
      closed_by: enteredByUserId,
      email_metadata: JSON.stringify({ messageId: originalMessageId, threadId: `thread-${uuidv4()}` }),
      entered_at: db.fn.now(),
      updated_at: db.fn.now(),
    });
    cleanup.push(async () => {
      await tenantTable('comments').where({ ticket_id: ticketId }).delete();
      await deleteTicketRows(ticketId);
    });

    const threadSenderEmail = `client-ai-fallback-${uuidv4().slice(0, 6)}@example.com`;
    await seedClientContactSender(threadSenderEmail);

    const result = await processInboundEmailInApp({
      tenantId,
      providerId,
      emailData: {
        id: `reply-client-ai-fallback-${uuidv4()}`,
        provider: 'microsoft',
        providerId,
        tenant: tenantId,
        receivedAt: new Date().toISOString(),
        from: { email: threadSenderEmail, name: 'Client Sender' },
        to: [{ email: mailbox, name: 'Support' }],
        subject: 'Re: Closed ticket for AI fallback reopen test',
        inReplyTo: originalMessageId,
        references: [originalMessageId],
        body: { text: 'Please continue work despite classification fallback.', html: undefined },
        attachments: [],
        headers: dkimPassHeaders(threadSenderEmail),
      } as any,
    });

    expect(result.outcome).toBe('replied');
    expect(inboundReplyAckDeciderDecideMock).toHaveBeenCalledTimes(1);

    const ticketAfter = await tenantTable('tickets').where({ ticket_id: ticketId }).first<any>();
    expect(ticketAfter.status_id).toBe(defaultOpenStatus.status_id);
    expect(ticketAfter.is_closed).toBe(false);
  });

  it('T010: token-only inbound replies are skipped before any reopen or comment work', async () => {
    const providerId = uuidv4();
    const mailbox = `support-token-only-${uuidv4().slice(0, 6)}@example.com`;
    const { defaultsId } = await setupMicrosoftProvider({
      providerId,
      mailbox,
      subscriptionId: `sub-ms-${uuidv4()}`,
    });

    cleanup.push(async () => {
      await tenantTable('microsoft_email_provider_config').where({ email_provider_id: providerId }).delete();
      await tenantTable('email_providers').where({ id: providerId }).delete();
      await tenantTable('inbound_ticket_defaults').where({ id: defaultsId }).delete();
    });

    const closedStatus = await tenantTable('statuses')
      .where({ board_id: boardId, status_type: 'ticket', is_closed: true })
      .first<any>();
    if (!closedStatus?.status_id) throw new Error('Expected closed status');

    const originalBoard = await tenantTable('boards').where({ board_id: boardId }).first<any>();
    await tenantTable('boards')
      .where({ board_id: boardId })
      .update({
        inbound_reply_reopen_enabled: true,
        inbound_reply_reopen_cutoff_hours: 72,
        inbound_reply_reopen_status_id: null,
        inbound_reply_ai_ack_suppression_enabled: false,
      });
    cleanup.push(async () => {
      await tenantTable('boards')
        .where({ board_id: boardId })
        .update({
          inbound_reply_reopen_enabled: originalBoard?.inbound_reply_reopen_enabled ?? false,
          inbound_reply_reopen_cutoff_hours: originalBoard?.inbound_reply_reopen_cutoff_hours ?? 168,
          inbound_reply_reopen_status_id: originalBoard?.inbound_reply_reopen_status_id ?? null,
          inbound_reply_ai_ack_suppression_enabled: originalBoard?.inbound_reply_ai_ack_suppression_enabled ?? false,
        });
    });

    const ticketId = uuidv4();
    await tenantTable('tickets').insert({
      tenant: tenantId,
      ticket_id: ticketId,
      ticket_number: `TOKEN-ONLY-${Math.floor(Math.random() * 1_000_000)}`,
      title: 'Closed ticket for token-only skip test',
      client_id: clientId,
      status_id: closedStatus.status_id,
      priority_id: priorityId,
      board_id: boardId,
      entered_by: enteredByUserId,
      is_closed: true,
      closed_at: db.raw(`now() - interval '10 minutes'`),
      closed_by: enteredByUserId,
      entered_at: db.fn.now(),
      updated_at: db.fn.now(),
    });
    cleanup.push(async () => {
      await tenantTable('comments').where({ ticket_id: ticketId }).delete();
      await deleteTicketRows(ticketId);
    });

    const replyToken = `token-${uuidv4()}`;
    await tenantTable('email_reply_tokens').insert({
      tenant: tenantId,
      token: replyToken,
      ticket_id: ticketId,
      comment_id: null,
      project_id: null,
      created_at: db.fn.now(),
      expires_at: new Date(Date.now() + 60_000),
    });
    cleanup.push(async () => {
      await tenantTable('email_reply_tokens').where({ token: replyToken }).delete();
    });

    const result = await processInboundEmailInApp({
      tenantId,
      providerId,
      emailData: {
        id: `reply-token-only-${uuidv4()}`,
        provider: 'microsoft',
        providerId,
        tenant: tenantId,
        receivedAt: new Date().toISOString(),
        from: { email: `token-only-${uuidv4().slice(0, 6)}@example.com`, name: 'Client Sender' },
        to: [{ email: mailbox, name: 'Support' }],
        subject: 'Re: Closed ticket for token-only skip test',
        body: {
          text: `[ALGA-REPLY-TOKEN ${replyToken}]`,
          html: undefined,
        },
        attachments: [],
      } as any,
    });

    expect(result).toEqual({
      outcome: 'skipped',
      reason: 'self_notification',
    });

    const ticketAfter = await tenantTable('tickets').where({ ticket_id: ticketId }).first<any>();
    expect(ticketAfter.status_id).toBe(closedStatus.status_id);
    expect(ticketAfter.is_closed).toBe(true);

    const comments = await tenantTable('comments').where({ ticket_id: ticketId });
    expect(comments).toHaveLength(0);
  });

  it('T012: threaded reply comment metadata stores reopen decision details for debugging', async () => {
    const providerId = uuidv4();
    const mailbox = `support-metadata-${uuidv4().slice(0, 6)}@example.com`;
    const { defaultsId } = await setupMicrosoftProvider({
      providerId,
      mailbox,
      subscriptionId: `sub-ms-${uuidv4()}`,
    });

    cleanup.push(async () => {
      await tenantTable('microsoft_email_provider_config').where({ email_provider_id: providerId }).delete();
      await tenantTable('email_providers').where({ id: providerId }).delete();
      await tenantTable('inbound_ticket_defaults').where({ id: defaultsId }).delete();
    });

    const closedStatus = await tenantTable('statuses')
      .where({ board_id: boardId, status_type: 'ticket', is_closed: true })
      .first<any>();
    if (!closedStatus?.status_id) throw new Error('Expected closed status');

    const originalBoard = await tenantTable('boards').where({ board_id: boardId }).first<any>();
    await tenantTable('boards')
      .where({ board_id: boardId })
      .update({
        inbound_reply_reopen_enabled: false,
        inbound_reply_reopen_cutoff_hours: 72,
        inbound_reply_reopen_status_id: null,
        inbound_reply_ai_ack_suppression_enabled: false,
      });
    cleanup.push(async () => {
      await tenantTable('boards')
        .where({ board_id: boardId })
        .update({
          inbound_reply_reopen_enabled: originalBoard?.inbound_reply_reopen_enabled ?? false,
          inbound_reply_reopen_cutoff_hours: originalBoard?.inbound_reply_reopen_cutoff_hours ?? 168,
          inbound_reply_reopen_status_id: originalBoard?.inbound_reply_reopen_status_id ?? null,
          inbound_reply_ai_ack_suppression_enabled: originalBoard?.inbound_reply_ai_ack_suppression_enabled ?? false,
        });
    });

    const ticketId = uuidv4();
    const originalMessageId = `orig-metadata-${uuidv4()}@mail`;
    await tenantTable('tickets').insert({
      tenant: tenantId,
      ticket_id: ticketId,
      ticket_number: `REOPEN-META-${Math.floor(Math.random() * 1_000_000)}`,
      title: 'Closed ticket for metadata test',
      client_id: clientId,
      status_id: closedStatus.status_id,
      priority_id: priorityId,
      board_id: boardId,
      entered_by: enteredByUserId,
      is_closed: true,
      closed_at: db.raw(`now() - interval '30 minutes'`),
      closed_by: enteredByUserId,
      email_metadata: JSON.stringify({ messageId: originalMessageId, threadId: `thread-${uuidv4()}` }),
      entered_at: db.fn.now(),
      updated_at: db.fn.now(),
    });
    cleanup.push(async () => {
      await tenantTable('comments').where({ ticket_id: ticketId }).delete();
      await deleteTicketRows(ticketId);
    });

    const threadSenderEmail = `client-meta-${uuidv4().slice(0, 6)}@example.com`;
    await seedClientContactSender(threadSenderEmail);

    const result = await processInboundEmailInApp({
      tenantId,
      providerId,
      emailData: {
        id: `reply-metadata-${uuidv4()}`,
        provider: 'microsoft',
        providerId,
        tenant: tenantId,
        receivedAt: new Date().toISOString(),
        from: { email: threadSenderEmail, name: 'Client Sender' },
        to: [{ email: mailbox, name: 'Support' }],
        subject: 'Re: Closed ticket for metadata test',
        inReplyTo: originalMessageId,
        references: [originalMessageId],
        body: { text: 'Thanks for closing this.', html: undefined },
        attachments: [],
        headers: dkimPassHeaders(threadSenderEmail),
      } as any,
    });

    expect(result.outcome).toBe('replied');
    const comment = await tenantTable('comments')
      .where({ ticket_id: ticketId })
      .first<any>();
    expect(comment).toBeDefined();
    expect(comment.metadata?.inboundReopenDecision ?? comment.metadata?.email?.inboundReopenDecision).toBeTruthy();
  });

  it("Contact match: sender email matches existing contact and ticket uses contact's client_id/contact_id", async () => {
    const providerId = uuidv4();
    const mailbox = `support-contact-${uuidv4().slice(0, 6)}@example.com`;
    const { defaultsId } = await setupInboundDefaults({ providerId, mailbox });

    cleanup.push(async () => {
      await tenantTable('gmail_processed_history').where({ provider_id: providerId }).delete();
      await tenantTable('google_email_provider_config').where({ email_provider_id: providerId }).delete();
      await tenantTable('email_providers').where({ id: providerId }).delete();
      await tenantTable('inbound_ticket_defaults').where({ id: defaultsId }).delete();
    });

    const contactClientId = uuidv4();
    const contactEmail = `contact-${uuidv4().slice(0, 6)}@example.com`;
    await tenantTable('clients').insert({
      tenant: tenantId,
      client_id: contactClientId,
      client_name: `Contact Client ${uuidv4().slice(0, 6)}`,
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    });
    cleanup.push(async () => {
      await tenantTable('clients').where({ client_id: contactClientId }).delete();
    });

    const contactId = uuidv4();
    await tenantTable('contacts').insert({
      tenant: tenantId,
      contact_name_id: contactId,
      full_name: 'Inbound Contact',
      email: contactEmail,
      client_id: contactClientId,
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    });
    cleanup.push(async () => {
      await tenantTable('contacts').where({ contact_name_id: contactId }).delete();
    });

    const result = await processInboundEmailInApp({
      tenantId,
      providerId,
      emailData: {
        id: `new-email-${uuidv4()}`,
        provider: 'google',
        providerId,
        tenant: tenantId,
        receivedAt: new Date().toISOString(),
        from: { email: contactEmail, name: 'Inbound Contact' },
        to: [{ email: mailbox, name: 'Support' }],
        subject: 'Contact matched subject',
        body: { text: 'Hello', html: undefined },
        attachments: [],
        headers: {
          'authentication-results': `mx.example.com; dkim=pass header.d=${contactEmail.split('@')[1]}`,
        },
      } as any,
    });

    expect(result.outcome).toBe('created');

    const ticket = await tenantTable('tickets')
      .where({ title: 'Contact matched subject' })
      .first<any>();
    expect(ticket).toBeDefined();
    expect(ticket.client_id).toBe(contactClientId);
    expect(ticket.contact_name_id).toBe(contactId);

    const comments = await tenantTable('comments').where({ ticket_id: ticket.ticket_id });
    expect(comments).toHaveLength(1);
    expect(comments[0].author_type).toBe('client');
    expect(comments[0].contact_id).toBe(contactId);
    expect(comments[0].user_id ?? null).toBeNull();

    cleanup.push(async () => {
      await tenantTable('comments').where({ ticket_id: ticket.ticket_id }).delete();
      await deleteTicketRows(ticket.ticket_id);
    });
  });

  it("Contact match (Microsoft): sender email matches existing contact and ticket stores contact-authored initial comment", async () => {
    const providerId = uuidv4();
    const mailbox = `support-ms-contact-${uuidv4().slice(0, 6)}@example.com`;
    const { defaultsId } = await setupMicrosoftProvider({
      providerId,
      mailbox,
      subscriptionId: `sub-ms-${uuidv4()}`,
    });

    cleanup.push(async () => {
      await tenantTable('microsoft_email_provider_config').where({ email_provider_id: providerId }).delete();
      await tenantTable('email_providers').where({ id: providerId }).delete();
      await tenantTable('inbound_ticket_defaults').where({ id: defaultsId }).delete();
    });

    const contactClientId = uuidv4();
    const contactEmail = `ms-contact-${uuidv4().slice(0, 6)}@example.com`;
    await tenantTable('clients').insert({
      tenant: tenantId,
      client_id: contactClientId,
      client_name: `MS Contact Client ${uuidv4().slice(0, 6)}`,
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    });
    cleanup.push(async () => {
      await tenantTable('clients').where({ client_id: contactClientId }).delete();
    });

    const contactId = uuidv4();
    await tenantTable('contacts').insert({
      tenant: tenantId,
      contact_name_id: contactId,
      full_name: 'Inbound Microsoft Contact',
      email: contactEmail,
      client_id: contactClientId,
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    });
    cleanup.push(async () => {
      await tenantTable('contacts').where({ contact_name_id: contactId }).delete();
    });

    const subject = `Microsoft contact matched subject ${uuidv4().slice(0, 6)}`;
    const result = await processInboundEmailInApp({
      tenantId,
      providerId,
      emailData: {
        id: `new-email-${uuidv4()}`,
        provider: 'microsoft',
        providerId,
        tenant: tenantId,
        receivedAt: new Date().toISOString(),
        from: { email: contactEmail, name: 'Inbound Microsoft Contact' },
        to: [{ email: mailbox, name: 'Support' }],
        subject,
        body: { text: 'Hello from microsoft contact', html: undefined },
        attachments: [],
        headers: {
          'authentication-results': `mx.example.com; dkim=pass header.d=${contactEmail.split('@')[1]}`,
        },
      } as any,
    });

    expect(result.outcome).toBe('created');

    const ticket = await tenantTable('tickets')
      .where({ title: subject })
      .first<any>();
    expect(ticket).toBeDefined();
    expect(ticket.client_id).toBe(contactClientId);
    expect(ticket.contact_name_id).toBe(contactId);

    const comments = await tenantTable('comments').where({ ticket_id: ticket.ticket_id });
    expect(comments).toHaveLength(1);
    expect(comments[0].author_type).toBe('client');
    expect(comments[0].contact_id).toBe(contactId);
    expect(comments[0].user_id ?? null).toBeNull();

    cleanup.push(async () => {
      await tenantTable('comments').where({ ticket_id: ticket.ticket_id }).delete();
      await deleteTicketRows(ticket.ticket_id);
    });
  });

  it('Contact match (Microsoft intra-org): same-tenant sender with no Authentication-Results is attributed via the Exchange internal-auth stamp', async () => {
    const providerId = uuidv4();
    const mailbox = `support-ms-intraorg-${uuidv4().slice(0, 6)}@example.com`;
    const { defaultsId } = await setupMicrosoftProvider({
      providerId,
      mailbox,
      subscriptionId: `sub-ms-${uuidv4()}`,
    });

    cleanup.push(async () => {
      await tenantTable('microsoft_email_provider_config').where({ email_provider_id: providerId }).delete();
      await tenantTable('email_providers').where({ id: providerId }).delete();
      await tenantTable('inbound_ticket_defaults').where({ id: defaultsId }).delete();
    });

    const contactClientId = uuidv4();
    const contactEmail = `ms-intraorg-${uuidv4().slice(0, 6)}@example.com`;
    await tenantTable('clients').insert({
      tenant: tenantId,
      client_id: contactClientId,
      client_name: `MS Intra-Org Client ${uuidv4().slice(0, 6)}`,
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    });
    cleanup.push(async () => {
      await tenantTable('clients').where({ client_id: contactClientId }).delete();
    });

    const contactId = uuidv4();
    await tenantTable('contacts').insert({
      tenant: tenantId,
      contact_name_id: contactId,
      full_name: 'Intra-Org Microsoft Contact',
      email: contactEmail,
      client_id: contactClientId,
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    });
    cleanup.push(async () => {
      await tenantTable('contacts').where({ contact_name_id: contactId }).delete();
    });

    const subject = `Microsoft intra-org contact subject ${uuidv4().slice(0, 6)}`;
    const result = await processInboundEmailInApp({
      tenantId,
      providerId,
      emailData: {
        id: `new-email-${uuidv4()}`,
        provider: 'microsoft',
        providerId,
        tenant: tenantId,
        receivedAt: new Date().toISOString(),
        from: { email: contactEmail, name: 'Intra-Org Microsoft Contact' },
        to: [{ email: mailbox, name: 'Support' }],
        subject,
        body: { text: 'Hello from the same M365 tenant', html: undefined },
        attachments: [],
        // Intra-tenant Exchange delivery: no Authentication-Results, only the org stamp.
        headers: { 'X-MS-Exchange-Organization-AuthAs': 'Internal' },
      } as any,
    });

    expect(result.outcome).toBe('created');

    const ticket = await tenantTable('tickets')
      .where({ title: subject })
      .first<any>();
    expect(ticket).toBeDefined();
    expect(ticket.client_id).toBe(contactClientId);
    expect(ticket.contact_name_id).toBe(contactId);

    const comments = await tenantTable('comments').where({ ticket_id: ticket.ticket_id });
    expect(comments).toHaveLength(1);
    expect(comments[0].author_type).toBe('client');
    expect(comments[0].contact_id).toBe(contactId);

    cleanup.push(async () => {
      await tenantTable('comments').where({ ticket_id: ticket.ticket_id }).delete();
      await deleteTicketRows(ticket.ticket_id);
    });
  });

  // Forwarded-sender attribution (plan 2026-11-23-inbound-forwarded-sender-attribution §7).
  async function seedForwardFixture(label: string) {
    const providerId = uuidv4();
    const mailbox = `support-fwd-${label}-${uuidv4().slice(0, 6)}@example.com`;
    const { defaultsId } = await setupMicrosoftProvider({
      providerId,
      mailbox,
      subscriptionId: `sub-ms-${uuidv4()}`,
    });
    cleanup.push(async () => {
      await tenantTable('microsoft_email_provider_config').where({ email_provider_id: providerId }).delete();
      await tenantTable('email_providers').where({ id: providerId }).delete();
      await tenantTable('inbound_ticket_defaults').where({ id: defaultsId }).delete();
    });

    const contactClientId = uuidv4();
    await tenantTable('clients').insert({
      tenant: tenantId,
      client_id: contactClientId,
      client_name: `Forward Client ${uuidv4().slice(0, 6)}`,
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    });
    cleanup.push(async () => {
      await tenantTable('clients').where({ client_id: contactClientId }).delete();
    });

    const contactEmail = `fwd-original-${uuidv4().slice(0, 6)}@example.com`;
    const contactId = uuidv4();
    await tenantTable('contacts').insert({
      tenant: tenantId,
      contact_name_id: contactId,
      full_name: 'Dana Whitfield',
      email: contactEmail,
      client_id: contactClientId,
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    });
    cleanup.push(async () => {
      await tenantTable('contacts').where({ contact_name_id: contactId }).delete();
    });

    // Gmail-shaped forward of the client's message.
    const forwardText = [
      'Please open a ticket for this one.',
      '',
      '---------- Forwarded message ---------',
      `From: Dana Whitfield <${contactEmail}>`,
      'Date: Tue, Nov 18, 2025 at 9:14 AM',
      'Subject: VPN keeps dropping',
      `To: Tom Technician <tom@msp.example>`,
      '',
      'Hello Tom, the VPN has dropped three times today.',
    ].join('\n');

    return { providerId, mailbox, contactClientId, contactEmail, contactId, forwardText };
  }

  it('Forwarded sender (Microsoft intra-org): technician forward of a client message files under the client with the technician as internal author', async () => {
    const fx = await seedForwardFixture('ms');

    const technicianId = uuidv4();
    const technicianEmail = `fwd-tech-${uuidv4().slice(0, 6)}@example.com`;
    await tenantTable('users').insert({
      user_id: technicianId,
      tenant: tenantId,
      username: `fwd-tech-${technicianId.slice(0, 8)}`,
      email: technicianEmail,
      first_name: 'Tom',
      last_name: 'Technician',
      hashed_password: 'not-a-real-hash',
      user_type: 'internal',
      is_inactive: false,
      created_at: db.fn.now(),
    });
    cleanup.push(async () => {
      await tenantTable('users').where({ user_id: technicianId }).delete();
    });

    const subject = `Fwd: VPN keeps dropping ${uuidv4().slice(0, 6)}`;
    const result = await processInboundEmailInApp({
      tenantId,
      providerId: fx.providerId,
      emailData: {
        id: `new-email-${uuidv4()}`,
        provider: 'microsoft',
        providerId: fx.providerId,
        tenant: tenantId,
        receivedAt: new Date().toISOString(),
        from: { email: technicianEmail, name: 'Tom Technician' },
        to: [{ email: fx.mailbox, name: 'Support' }],
        subject,
        body: { text: fx.forwardText, html: undefined },
        attachments: [],
        headers: { 'X-MS-Exchange-Organization-AuthAs': 'Internal' },
      } as any,
    });
    expect(result.outcome).toBe('created');

    const ticket = await tenantTable('tickets').where({ title: subject }).first<any>();
    expect(ticket).toBeDefined();
    cleanup.push(async () => {
      await tenantTable('comments').where({ ticket_id: ticket.ticket_id }).delete();
      await deleteTicketRows(ticket.ticket_id);
    });
    expect(ticket.client_id).toBe(fx.contactClientId);
    expect(ticket.contact_name_id).toBe(fx.contactId);

    const comments = await tenantTable('comments').where({ ticket_id: ticket.ticket_id });
    expect(comments).toHaveLength(1);
    expect(comments[0].author_type).toBe('internal');
    expect(comments[0].user_id).toBe(technicianId);
    expect(comments[0].contact_id ?? null).toBeNull();

    // The ticket is the client contact's, but the contact did not send this email: the audit
    // trail must not credit the recovered (unauthenticated) address as the email sender.
    const activity = await tenantTable('ticket_audit_logs')
      .where({ ticket_id: ticket.ticket_id })
      .whereIn('event_type', ['TICKET_CREATED', 'TICKET_INBOUND_EMAIL_RECEIVED']);
    expect(activity).toHaveLength(2);
    for (const row of activity) {
      expect(row.actor_type).toBe('system');
      expect(row.actor_contact_id ?? null).toBeNull();
    }
  });

  it('Forwarded sender (row 5): a contact forwarding a message quoting another client stays the forwarder', async () => {
    const fx = await seedForwardFixture('g');

    // The forwarder is a contact of the seeded default client, not an internal user.
    const forwarderEmail = `fwd-contact-${uuidv4().slice(0, 6)}@example.com`;
    const forwarderContactId = await seedClientContactSender(forwarderEmail, 'Forwarding Contact');

    const subject = `Fwd: contact forward ${uuidv4().slice(0, 6)}`;
    const result = await processInboundEmailInApp({
      tenantId,
      providerId: fx.providerId,
      emailData: {
        id: `new-email-${uuidv4()}`,
        provider: 'google',
        providerId: fx.providerId,
        tenant: tenantId,
        receivedAt: new Date().toISOString(),
        from: { email: forwarderEmail, name: 'Forwarding Contact' },
        to: [{ email: fx.mailbox, name: 'Support' }],
        subject,
        body: { text: fx.forwardText, html: undefined },
        attachments: [],
        headers: dkimPassHeaders(forwarderEmail),
      } as any,
    });
    expect(result.outcome).toBe('created');

    const ticket = await tenantTable('tickets').where({ title: subject }).first<any>();
    expect(ticket).toBeDefined();
    cleanup.push(async () => {
      await tenantTable('comments').where({ ticket_id: ticket.ticket_id }).delete();
      await deleteTicketRows(ticket.ticket_id);
    });
    expect(ticket.client_id).toBe(clientId);
    expect(ticket.client_id).not.toBe(fx.contactClientId);
    expect(ticket.contact_name_id).toBe(forwarderContactId);

    const comments = await tenantTable('comments').where({ ticket_id: ticket.ticket_id });
    expect(comments).toHaveLength(1);
    expect(comments[0].author_type).toBe('client');
    expect(comments[0].contact_id).toBe(forwarderContactId);

    // The forwarding contact really sent it, so it stays the email-sender actor.
    const created = await tenantTable('ticket_audit_logs')
      .where({ ticket_id: ticket.ticket_id, event_type: 'TICKET_CREATED' })
      .first<any>();
    expect(created?.actor_type).toBe('email_sender');
    expect(created?.actor_contact_id).toBe(forwarderContactId);
  });

  it('Contact match (Google): the Exchange internal-auth stamp alone does not authorize contact attribution', async () => {
    const providerId = uuidv4();
    const mailbox = `support-g-intraorg-${uuidv4().slice(0, 6)}@example.com`;
    const { defaultsId } = await setupInboundDefaults({ providerId, mailbox });

    cleanup.push(async () => {
      await tenantTable('gmail_processed_history').where({ provider_id: providerId }).delete();
      await tenantTable('google_email_provider_config').where({ email_provider_id: providerId }).delete();
      await tenantTable('email_providers').where({ id: providerId }).delete();
      await tenantTable('inbound_ticket_defaults').where({ id: defaultsId }).delete();
    });

    const contactClientId = uuidv4();
    const contactEmail = `g-intraorg-${uuidv4().slice(0, 6)}@example.com`;
    await tenantTable('clients').insert({
      tenant: tenantId,
      client_id: contactClientId,
      client_name: `Google Stamp Client ${uuidv4().slice(0, 6)}`,
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    });
    cleanup.push(async () => {
      await tenantTable('clients').where({ client_id: contactClientId }).delete();
    });

    const contactId = uuidv4();
    await tenantTable('contacts').insert({
      tenant: tenantId,
      contact_name_id: contactId,
      full_name: 'Forged Stamp Contact',
      email: contactEmail,
      client_id: contactClientId,
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    });
    cleanup.push(async () => {
      await tenantTable('contacts').where({ contact_name_id: contactId }).delete();
    });

    const subject = `Google forged stamp subject ${uuidv4().slice(0, 6)}`;
    const result = await processInboundEmailInApp({
      tenantId,
      providerId,
      emailData: {
        id: `new-email-${uuidv4()}`,
        provider: 'google',
        providerId,
        tenant: tenantId,
        receivedAt: new Date().toISOString(),
        from: { email: contactEmail, name: 'Forged Stamp Contact' },
        to: [{ email: mailbox, name: 'Support' }],
        subject,
        body: { text: 'Header injected by an external sender', html: undefined },
        attachments: [],
        headers: { 'X-MS-Exchange-Organization-AuthAs': 'Internal' },
      } as any,
    });

    expect(result.outcome).toBe('created');

    const ticket = await tenantTable('tickets')
      .where({ title: subject })
      .first<any>();
    expect(ticket).toBeDefined();
    expect(ticket.contact_name_id ?? null).toBeNull();
    expect(ticket.client_id).not.toBe(contactClientId);

    cleanup.push(async () => {
      await tenantTable('comments').where({ ticket_id: ticket.ticket_id }).delete();
      await deleteTicketRows(ticket.ticket_id);
    });
  });

  // alga-2026-0003119: an MSP technician forwarding a customer chain onto an existing
  // ticket from the same Microsoft 365 organization as the helpdesk mailbox. Intra-tenant
  // Exchange delivery carries no Authentication-Results, so before the fix the internal
  // identity was dropped and the thread-header gate quarantined the message silently.
  async function seedIntraOrgThreadFixture(params: {
    internalEmail: string;
  }): Promise<{ internalUserId: string; ticketId: string; originalMessageId: string }> {
    const internalUserId = uuidv4();
    await tenantTable('users').insert({
      user_id: internalUserId,
      tenant: tenantId,
      username: `intraorg-tech-${internalUserId.slice(0, 8)}`,
      email: params.internalEmail,
      first_name: 'Intra-Org',
      last_name: 'Technician',
      hashed_password: 'not-a-real-hash',
      user_type: 'internal',
      is_inactive: false,
      created_at: db.fn.now(),
    });
    cleanup.push(async () => {
      await tenantTable('users').where({ user_id: internalUserId }).delete();
    });

    const ticketId = uuidv4();
    const originalMessageId = `orig-intraorg-${uuidv4()}@mail`;
    await tenantTable('tickets').insert({
      tenant: tenantId,
      ticket_id: ticketId,
      ticket_number: `INTRAORG-${Math.floor(Math.random() * 1_000_000)}`,
      title: 'Forwarded customer chain',
      client_id: clientId,
      status_id: statusId,
      priority_id: priorityId,
      board_id: boardId,
      entered_by: enteredByUserId,
      email_metadata: JSON.stringify({ messageId: originalMessageId, threadId: `thread-intraorg-${uuidv4()}` }),
      entered_at: db.fn.now(),
      updated_at: db.fn.now(),
    });
    cleanup.push(async () => {
      await tenantTable('comments').where({ ticket_id: ticketId }).delete();
      await deleteTicketRows(ticketId);
    });

    return { internalUserId, ticketId, originalMessageId };
  }

  it('Internal reply (Microsoft intra-org): same-org technician with no Authentication-Results comments on the threaded ticket', async () => {
    const providerId = uuidv4();
    const mailbox = `helpdesk-intraorg-${uuidv4().slice(0, 6)}@example.com`;
    const { defaultsId } = await setupMicrosoftProvider({
      providerId,
      mailbox,
      subscriptionId: `sub-ms-${uuidv4()}`,
    });
    cleanup.push(async () => {
      await tenantTable('microsoft_email_provider_config').where({ email_provider_id: providerId }).delete();
      await tenantTable('email_providers').where({ id: providerId }).delete();
      await tenantTable('inbound_ticket_defaults').where({ id: defaultsId }).delete();
    });

    const internalEmail = `intraorg-tech-${uuidv4().slice(0, 6)}@example.com`;
    const { internalUserId, ticketId, originalMessageId } = await seedIntraOrgThreadFixture({ internalEmail });

    const result = await processInboundEmailInApp({
      tenantId,
      providerId,
      emailData: {
        id: `reply-intraorg-${uuidv4()}`,
        provider: 'microsoft',
        providerId,
        tenant: tenantId,
        receivedAt: new Date().toISOString(),
        from: { email: internalEmail, name: 'Intra-Org Technician' },
        to: [{ email: mailbox, name: 'Helpdesk' }],
        subject: 'FW: Forwarded customer chain',
        inReplyTo: originalMessageId,
        references: [originalMessageId],
        body: { text: 'Forwarding the rest of the customer chain.', html: undefined },
        attachments: [],
        // Intra-tenant Exchange delivery: no Authentication-Results, only the org stamp.
        headers: { 'X-MS-Exchange-Organization-AuthAs': 'Internal' },
      } as any,
    });

    expect(result.outcome).toBe('replied');
    expect(result.outcome === 'replied' ? result.ticketId : null).toBe(ticketId);

    const comments = await tenantTable('comments').where({ ticket_id: ticketId });
    expect(comments).toHaveLength(1);
    expect(comments[0].author_type).toBe('internal');
    expect(comments[0].user_id).toBe(internalUserId);
    expect(comments[0].contact_id ?? null).toBeNull();
  });

  it('Internal reply (Google): a forged Exchange internal-auth stamp stays quarantined on the thread-header path', async () => {
    const providerId = uuidv4();
    const mailbox = `helpdesk-g-stamp-${uuidv4().slice(0, 6)}@example.com`;
    const { defaultsId } = await setupInboundDefaults({ providerId, mailbox });
    cleanup.push(async () => {
      await tenantTable('gmail_processed_history').where({ provider_id: providerId }).delete();
      await tenantTable('google_email_provider_config').where({ email_provider_id: providerId }).delete();
      await tenantTable('email_providers').where({ id: providerId }).delete();
      await tenantTable('inbound_ticket_defaults').where({ id: defaultsId }).delete();
    });

    const internalEmail = `g-stamp-tech-${uuidv4().slice(0, 6)}@example.com`;
    const { ticketId, originalMessageId } = await seedIntraOrgThreadFixture({ internalEmail });

    const result = await processInboundEmailInApp({
      tenantId,
      providerId,
      emailData: {
        id: `reply-g-stamp-${uuidv4()}`,
        provider: 'google',
        providerId,
        tenant: tenantId,
        receivedAt: new Date().toISOString(),
        from: { email: internalEmail, name: 'Intra-Org Technician' },
        to: [{ email: mailbox, name: 'Helpdesk' }],
        subject: 'FW: Forwarded customer chain',
        inReplyTo: originalMessageId,
        references: [originalMessageId],
        body: { text: 'Header injected by an external sender.', html: undefined },
        attachments: [],
        headers: { 'X-MS-Exchange-Organization-AuthAs': 'Internal' },
      } as any,
    });

    expect(result.outcome).toBe('quarantined');
    expect(result.outcome === 'quarantined' ? result.reason : null).toBe('unauthorized_thread_header_sender');

    const comments = await tenantTable('comments').where({ ticket_id: ticketId });
    expect(comments).toHaveLength(0);
  });

  it('quarantine surfacing: unauthorized_thread_header_sender records a ticket-linked row, dedupes redelivery, and throttles notifications per window', async () => {
    const providerId = uuidv4();
    const mailbox = `helpdesk-quarantine-${uuidv4().slice(0, 6)}@example.com`;
    const { defaultsId } = await setupInboundDefaults({ providerId, mailbox });
    cleanup.push(async () => {
      await tenantTable('inbound_email_quarantine').where({ provider_id: providerId }).delete();
      await tenantTable('google_email_provider_config').where({ email_provider_id: providerId }).delete();
      await tenantTable('email_providers').where({ id: providerId }).delete();
      await tenantTable('inbound_ticket_defaults').where({ id: defaultsId }).delete();
    });

    const internalEmail = `quarantine-tech-${uuidv4().slice(0, 6)}@example.com`;
    const { ticketId, originalMessageId } = await seedIntraOrgThreadFixture({ internalEmail });
    const messageId = `<reply-quarantine-${uuidv4()}@mail>`;
    const longSubject = `Re: ${'very long subject '.repeat(30)}`;
    const deliver = () => processInboundEmailInApp({
      tenantId,
      providerId,
      emailData: {
        id: messageId,
        provider: 'google',
        providerId,
        tenant: tenantId,
        receivedAt: new Date().toISOString(),
        from: { email: internalEmail, name: 'Forged Sender' },
        to: [{ email: mailbox, name: 'Helpdesk' }],
        subject: longSubject,
        inReplyTo: originalMessageId,
        references: [originalMessageId],
        body: { text: 'Must never be stored.', html: undefined },
        attachments: [],
        headers: { 'X-MS-Exchange-Organization-AuthAs': 'Internal' },
      } as any,
    });

    const first = await deliver();
    expect(first.outcome).toBe('quarantined');
    expect(first.diagnostics?.threading.failureReason ?? 'quarantined').toBe('quarantined');

    const rows = await tenantTable('inbound_email_quarantine').where({ provider_id: providerId });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      reason: 'unauthorized_thread_header_sender',
      matched_by: 'thread_headers',
      ticket_id: ticketId,
      mailbox,
      sender: internalEmail,
      status: 'open',
    });
    expect(rows[0].ticket_number).toMatch(/^INTRAORG-/);
    expect(rows[0].subject.length).toBeLessThanOrEqual(200);
    expect(rows[0].message_id_hash).toMatch(/^[0-9a-f]{64}$/);
    // No body or header column exists at all.
    expect(Object.keys(rows[0])).not.toContain('body');
    expect(JSON.stringify(rows[0])).not.toContain('Must never be stored');

    // The reason column is unconstrained: a reason added to QUARANTINE_REASONS later persists with no migration.
    await expect(tenantTable('inbound_email_quarantine').insert({
      tenant: tenantId, id: uuidv4(), provider_id: providerId, mailbox, sender: internalEmail, subject: 's',
      received_at: db.fn.now(), reason: 'some_future_reason', matched_by: null, ticket_id: ticketId,
      message_id_hash: 'f'.repeat(64), status: 'open',
    })).resolves.toBeDefined();
    await tenantTable('inbound_email_quarantine').where({ message_id_hash: 'f'.repeat(64) }).delete();

    // Redelivery of the same Message-ID must not create a second row.
    const second = await deliver();
    expect(second.outcome).toBe('quarantined');
    expect(await tenantTable('inbound_email_quarantine').where({ provider_id: providerId })).toHaveLength(1);

    // Notification throttle: one claim per (tenant, mailbox, reason) per 15-minute window.
    const { claimQuarantineNotificationWindow } = await import('../../services/email/inboundQuarantineNotificationService');
    const claim = (id: string, reason = 'unauthorized_thread_header_sender') =>
      claimQuarantineNotificationWindow(db, { tenant: tenantId, quarantineId: id, providerId, reason: reason as any });
    expect(await claim(rows[0].id)).toBe(true);

    const siblingId = uuidv4();
    const insertSibling = (id: string, reason: string) => tenantTable('inbound_email_quarantine').insert({
      tenant: tenantId, id, provider_id: providerId, mailbox, sender: internalEmail, subject: 's',
      received_at: db.fn.now(), reason, matched_by: 'thread_headers', ticket_id: ticketId,
      message_id_hash: uuidv4().replace(/-/g, '').padEnd(64, '0'), status: 'open',
    });
    await insertSibling(siblingId, 'unauthorized_thread_header_sender');
    expect(await claim(siblingId)).toBe(false); // same reason inside the window
    const otherReasonId = uuidv4();
    await insertSibling(otherReasonId, 'co_managed_token_refused');
    expect(await claim(otherReasonId, 'co_managed_token_refused')).toBe(true); // different reason is its own window

    await tenantTable('inbound_email_quarantine')
      .where({ id: rows[0].id })
      .update({ notified_at: db.raw("now() - interval '16 minutes'") });
    expect(await claim(siblingId)).toBe(true); // window elapsed
  });

  it('Internal reply (Microsoft): a verified list rewrite alone does not grant an internal identity', async () => {
    const providerId = uuidv4();
    const mailbox = `helpdesk-rewrite-${uuidv4().slice(0, 6)}@example.com`;
    const { defaultsId } = await setupMicrosoftProvider({
      providerId,
      mailbox,
      subscriptionId: `sub-ms-${uuidv4()}`,
    });
    cleanup.push(async () => {
      await tenantTable('microsoft_email_provider_config').where({ email_provider_id: providerId }).delete();
      await tenantTable('email_providers').where({ id: providerId }).delete();
      await tenantTable('inbound_ticket_defaults').where({ id: defaultsId }).delete();
    });

    const internalEmail = `rewrite-tech-${uuidv4().slice(0, 6)}@example.com`;
    const { ticketId, originalMessageId } = await seedIntraOrgThreadFixture({ internalEmail });

    const result = await processInboundEmailInApp({
      tenantId,
      providerId,
      emailData: {
        id: `reply-rewrite-${uuidv4()}`,
        provider: 'microsoft',
        providerId,
        tenant: tenantId,
        receivedAt: new Date().toISOString(),
        from: { email: internalEmail, name: 'Intra-Org Technician' },
        to: [{ email: mailbox, name: 'Helpdesk' }],
        subject: 'FW: Forwarded customer chain',
        inReplyTo: originalMessageId,
        references: [originalMessageId],
        body: { text: 'Relayed through a verified list.', html: undefined },
        attachments: [],
        headers: { 'x-resolved-original-sender': internalEmail },
      } as any,
    });

    expect(result.outcome).toBe('quarantined');
    expect(result.outcome === 'quarantined' ? result.reason : null).toBe('unauthorized_thread_header_sender');

    const comments = await tenantTable('comments').where({ ticket_id: ticketId });
    expect(comments).toHaveLength(0);
  });

  it('Contact reply match: reply-token threading stores contact-authored comment when sender has no user', async () => {
    const providerId = uuidv4();
    const mailbox = `support-ms-contact-reply-${uuidv4().slice(0, 6)}@example.com`;
    const { defaultsId } = await setupMicrosoftProvider({
      providerId,
      mailbox,
      subscriptionId: `sub-ms-${uuidv4()}`,
    });

    cleanup.push(async () => {
      await tenantTable('microsoft_email_provider_config').where({ email_provider_id: providerId }).delete();
      await tenantTable('email_providers').where({ id: providerId }).delete();
      await tenantTable('inbound_ticket_defaults').where({ id: defaultsId }).delete();
    });

    const contactEmail = `ms-contact-reply-${uuidv4().slice(0, 6)}@example.com`;
    const contactId = uuidv4();
    await tenantTable('contacts').insert({
      tenant: tenantId,
      contact_name_id: contactId,
      full_name: 'Reply Contact',
      email: contactEmail,
      client_id: clientId,
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    });
    cleanup.push(async () => {
      await tenantTable('contacts').where({ contact_name_id: contactId }).delete();
    });

    const ticketId = uuidv4();
    await tenantTable('tickets').insert({
      tenant: tenantId,
      ticket_id: ticketId,
      ticket_number: `REPLY-CONTACT-${Math.floor(Math.random() * 1_000_000)}`,
      title: 'Contact reply threaded ticket',
      client_id: clientId,
      status_id: statusId,
      priority_id: priorityId,
      board_id: boardId,
      entered_by: enteredByUserId,
      entered_at: db.fn.now(),
      updated_at: db.fn.now(),
    });
    cleanup.push(async () => {
      await tenantTable('comments').where({ ticket_id: ticketId }).delete();
      await deleteTicketRows(ticketId);
    });

    const replyToken = `token-${uuidv4()}`;
    await tenantTable('email_reply_tokens').insert({
      tenant: tenantId,
      token: replyToken,
      ticket_id: ticketId,
      comment_id: null,
      project_id: null,
      created_at: db.fn.now(),
      expires_at: new Date(Date.now() + 60_000),
    });
    cleanup.push(async () => {
      await tenantTable('email_reply_tokens').where({ token: replyToken }).delete();
    });

    const result = await processInboundEmailInApp({
      tenantId,
      providerId,
      emailData: {
        id: `reply-email-${uuidv4()}`,
        provider: 'microsoft',
        providerId,
        tenant: tenantId,
        receivedAt: new Date().toISOString(),
        from: { email: contactEmail, name: 'Reply Contact' },
        to: [{ email: mailbox, name: 'Support' }],
        subject: 'Re: Contact reply threaded ticket',
        body: {
          text: `Customer contact reply\n\n[ALGA-REPLY-TOKEN ${replyToken}]\n\nOlder content`,
          html: undefined,
        },
        attachments: [],
        headers: {
          'authentication-results': `mx.example.com; dkim=pass header.d=${contactEmail.split('@')[1]}`,
        },
      } as any,
    });

    expect(result.outcome).toBe('replied');
    expect(result.outcome === 'replied' ? result.ticketId : null).toBe(ticketId);

    const comments = await tenantTable('comments').where({ ticket_id: ticketId });
    expect(comments).toHaveLength(1);
    expect(comments[0].author_type).toBe('client');
    expect(comments[0].contact_id).toBe(contactId);
    expect(comments[0].user_id ?? null).toBeNull();
  });

  it('Contact match: initial comment is associated with matched client user', async () => {
    const providerId = uuidv4();
    const mailbox = `support-contact-user-${uuidv4().slice(0, 6)}@example.com`;
    const { defaultsId } = await setupInboundDefaults({ providerId, mailbox });

    cleanup.push(async () => {
      await tenantTable('gmail_processed_history').where({ provider_id: providerId }).delete();
      await tenantTable('google_email_provider_config').where({ email_provider_id: providerId }).delete();
      await tenantTable('email_providers').where({ id: providerId }).delete();
      await tenantTable('inbound_ticket_defaults').where({ id: defaultsId }).delete();
    });

    const contactClientId = uuidv4();
    const contactEmail = `contact-user-${uuidv4().slice(0, 6)}@example.com`;
    await tenantTable('clients').insert({
      tenant: tenantId,
      client_id: contactClientId,
      client_name: `Contact User Client ${uuidv4().slice(0, 6)}`,
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    });
    cleanup.push(async () => {
      await tenantTable('clients').where({ client_id: contactClientId }).delete();
    });

    const contactId = uuidv4();
    await tenantTable('contacts').insert({
      tenant: tenantId,
      contact_name_id: contactId,
      full_name: 'Inbound Contact User',
      email: contactEmail,
      client_id: contactClientId,
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    });
    cleanup.push(async () => {
      await tenantTable('contacts').where({ contact_name_id: contactId }).delete();
    });

    const clientUserId = uuidv4();
    await tenantTable('users').insert({
      user_id: clientUserId,
      tenant: tenantId,
      username: `client-user-${clientUserId.slice(0, 8)}`,
      email: contactEmail,
      first_name: 'Inbound',
      last_name: 'Client',
      hashed_password: 'not-a-real-hash',
      user_type: 'client',
      is_inactive: false,
      contact_id: contactId,
      created_at: db.fn.now(),
    });
    cleanup.push(async () => {
      await tenantTable('users').where({ user_id: clientUserId }).delete();
    });

    const subject = `Contact matched user subject ${uuidv4().slice(0, 6)}`;
    const result = await processInboundEmailInApp({
      tenantId,
      providerId,
      emailData: {
        id: `new-email-${uuidv4()}`,
        provider: 'google',
        providerId,
        tenant: tenantId,
        receivedAt: new Date().toISOString(),
        from: { email: contactEmail, name: 'Inbound Contact User' },
        to: [{ email: mailbox, name: 'Support' }],
        subject,
        body: { text: 'Hello', html: undefined },
        attachments: [],
        headers: {
          'authentication-results': `mx.example.com; dkim=pass header.d=${contactEmail.split('@')[1]}`,
        },
      } as any,
    });

    expect(result.outcome).toBe('created');

    const ticket = await tenantTable('tickets')
      .where({ title: subject })
      .first<any>();
    expect(ticket).toBeDefined();
    expect(ticket.client_id).toBe(contactClientId);
    expect(ticket.contact_name_id).toBe(contactId);

    const comments = await tenantTable('comments').where({ ticket_id: ticket.ticket_id });
    expect(comments).toHaveLength(1);
    expect(comments[0].author_type).toBe('client');
    expect(comments[0].contact_id).toBe(contactId);
    expect(comments[0].user_id).toBe(clientUserId);

    cleanup.push(async () => {
      await tenantTable('comments').where({ ticket_id: ticket.ticket_id }).delete();
      await deleteTicketRows(ticket.ticket_id);
    });
  });

  it('Domain fallback: unique domain match sets ticket client_id (no default contact configured => contact is null)', async () => {
    const providerId = uuidv4();
    const mailbox = `support-domain-${uuidv4().slice(0, 6)}@example.com`;
    const { defaultsId } = await setupInboundDefaults({ providerId, mailbox });

    cleanup.push(async () => {
      await tenantTable('gmail_processed_history').where({ provider_id: providerId }).delete();
      await tenantTable('google_email_provider_config').where({ email_provider_id: providerId }).delete();
      await tenantTable('email_providers').where({ id: providerId }).delete();
      await tenantTable('inbound_ticket_defaults').where({ id: defaultsId }).delete();
    });

    const domainClientId = uuidv4();
    const domain = `acme-${uuidv4().slice(0, 6)}.com`;
    await tenantTable('clients').insert({
      tenant: tenantId,
      client_id: domainClientId,
      client_name: `Domain Client ${uuidv4().slice(0, 6)}`,
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    });
    cleanup.push(async () => {
      await tenantTable('clients').where({ client_id: domainClientId }).delete();
    });

    const domainMappingId = uuidv4();
    await tenantTable('client_inbound_email_domains').insert({
      tenant: tenantId,
      id: domainMappingId,
      client_id: domainClientId,
      domain,
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    });
    cleanup.push(async () => {
      await tenantTable('client_inbound_email_domains').where({ id: domainMappingId }).delete();
    });

    const result = await processInboundEmailInApp({
      tenantId,
      providerId,
      emailData: {
        id: `new-email-${uuidv4()}`,
        provider: 'google',
        providerId,
        tenant: tenantId,
        receivedAt: new Date().toISOString(),
        from: { email: `new.person@${domain}`, name: 'New Person' },
        to: [{ email: mailbox, name: 'Support' }],
        subject: 'Domain matched subject',
        body: { text: 'Hello', html: undefined },
        attachments: [],
      } as any,
    });

    expect(result.outcome).toBe('created');

    const ticket = await tenantTable('tickets')
      .where({ title: 'Domain matched subject' })
      .first<any>();
    expect(ticket).toBeDefined();
    expect(ticket.client_id).toBe(domainClientId);
    expect(ticket.contact_name_id ?? null).toBeNull();

    cleanup.push(async () => {
      await tenantTable('comments').where({ ticket_id: ticket.ticket_id }).delete();
      await deleteTicketRows(ticket.ticket_id);
    });
  });

  it('Routing destination: exact sender contact override uses contact override defaults board', async () => {
    const providerId = uuidv4();
    const mailbox = `support-contact-override-${uuidv4().slice(0, 6)}@example.com`;
    const { defaultsId: providerDefaultsId } = await setupInboundDefaults({ providerId, mailbox });

    cleanup.push(async () => {
      await tenantTable('gmail_processed_history').where({ provider_id: providerId }).delete();
      await tenantTable('google_email_provider_config').where({ email_provider_id: providerId }).delete();
      await tenantTable('email_providers').where({ id: providerId }).delete();
      await tenantTable('inbound_ticket_defaults').where({ id: providerDefaultsId }).delete();
    });

    const overrideBoardId = await createRoutingBoardVariant('contact-override-board');
    const contactOverrideDefaultsId = await createInboundRoutingDefaults({
      boardId: overrideBoardId,
      descriptionPrefix: 'contact-override',
    });
    cleanup.push(async () => {
      await tenantTable('inbound_ticket_defaults').where({ id: contactOverrideDefaultsId }).delete();
      await tenantTable('statuses').where({ board_id: overrideBoardId }).delete();
      await tenantTable('boards').where({ board_id: overrideBoardId }).delete();
    });

    const contactClientId = uuidv4();
    await tenantTable('clients').insert({
      tenant: tenantId,
      client_id: contactClientId,
      client_name: `Contact Override Client ${uuidv4().slice(0, 6)}`,
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    });
    cleanup.push(async () => {
      await tenantTable('clients').where({ client_id: contactClientId }).delete();
    });

    const contactId = uuidv4();
    const senderEmail = `override-${uuidv4().slice(0, 6)}@example.com`;
    await tenantTable('contacts').insert({
      tenant: tenantId,
      contact_name_id: contactId,
      full_name: 'Contact Override Sender',
      email: senderEmail,
      client_id: contactClientId,
      inbound_ticket_defaults_id: contactOverrideDefaultsId,
      is_inactive: false,
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    });
    cleanup.push(async () => {
      await tenantTable('contacts').where({ contact_name_id: contactId }).delete();
    });

    const subject = `Contact override routing ${uuidv4().slice(0, 6)}`;
    const result = await processInboundEmailInApp({
      tenantId,
      providerId,
      emailData: {
        id: `new-email-${uuidv4()}`,
        provider: 'google',
        providerId,
        tenant: tenantId,
        receivedAt: new Date().toISOString(),
        from: { email: senderEmail, name: 'Contact Override Sender' },
        to: [{ email: mailbox, name: 'Support' }],
        subject,
        body: { text: 'Hello', html: undefined },
        attachments: [],
        headers: {
          'authentication-results': `mx.example.com; dkim=pass header.d=${senderEmail.split('@')[1]}`,
        },
      } as any,
    });

    expect(result.outcome).toBe('created');

    const ticket = await tenantTable('tickets')
      .where({ title: subject })
      .first<any>();
    expect(ticket).toBeDefined();
    expect(ticket.board_id).toBe(overrideBoardId);
    expect(ticket.client_id).toBe(contactClientId);
    expect(ticket.contact_name_id).toBe(contactId);

    cleanup.push(async () => {
      await tenantTable('comments').where({ ticket_id: ticket.ticket_id }).delete();
      await deleteTicketRows(ticket.ticket_id);
    });
  });

  it("Routing destination: exact sender without contact override uses contact's client destination defaults", async () => {
    const providerId = uuidv4();
    const mailbox = `support-client-default-${uuidv4().slice(0, 6)}@example.com`;
    const { defaultsId: providerDefaultsId } = await setupInboundDefaults({ providerId, mailbox });

    cleanup.push(async () => {
      await tenantTable('gmail_processed_history').where({ provider_id: providerId }).delete();
      await tenantTable('google_email_provider_config').where({ email_provider_id: providerId }).delete();
      await tenantTable('email_providers').where({ id: providerId }).delete();
      await tenantTable('inbound_ticket_defaults').where({ id: providerDefaultsId }).delete();
    });

    const clientDefaultBoardId = await createRoutingBoardVariant('client-default-board');
    const clientDefaultDefaultsId = await createInboundRoutingDefaults({
      boardId: clientDefaultBoardId,
      descriptionPrefix: 'client-default',
    });
    cleanup.push(async () => {
      await tenantTable('inbound_ticket_defaults').where({ id: clientDefaultDefaultsId }).delete();
      await tenantTable('statuses').where({ board_id: clientDefaultBoardId }).delete();
      await tenantTable('boards').where({ board_id: clientDefaultBoardId }).delete();
    });

    const destinationClientId = uuidv4();
    await tenantTable('clients').insert({
      tenant: tenantId,
      client_id: destinationClientId,
      client_name: `Client Default Destination ${uuidv4().slice(0, 6)}`,
      inbound_ticket_defaults_id: clientDefaultDefaultsId,
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    });
    cleanup.push(async () => {
      await tenantTable('clients').where({ client_id: destinationClientId }).delete();
    });

    const contactId = uuidv4();
    const senderEmail = `client-default-${uuidv4().slice(0, 6)}@example.com`;
    await tenantTable('contacts').insert({
      tenant: tenantId,
      contact_name_id: contactId,
      full_name: 'Client Destination Sender',
      email: senderEmail,
      client_id: destinationClientId,
      is_inactive: false,
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    });
    cleanup.push(async () => {
      await tenantTable('contacts').where({ contact_name_id: contactId }).delete();
    });

    const subject = `Client destination routing ${uuidv4().slice(0, 6)}`;
    const result = await processInboundEmailInApp({
      tenantId,
      providerId,
      emailData: {
        id: `new-email-${uuidv4()}`,
        provider: 'google',
        providerId,
        tenant: tenantId,
        receivedAt: new Date().toISOString(),
        from: { email: senderEmail, name: 'Client Destination Sender' },
        to: [{ email: mailbox, name: 'Support' }],
        subject,
        body: { text: 'Hello', html: undefined },
        attachments: [],
        headers: {
          'authentication-results': `mx.example.com; dkim=pass header.d=${senderEmail.split('@')[1]}`,
        },
      } as any,
    });

    expect(result.outcome).toBe('created');

    const ticket = await tenantTable('tickets')
      .where({ title: subject })
      .first<any>();
    expect(ticket).toBeDefined();
    expect(ticket.board_id).toBe(clientDefaultBoardId);
    expect(ticket.client_id).toBe(destinationClientId);
    expect(ticket.contact_name_id).toBe(contactId);

    cleanup.push(async () => {
      await tenantTable('comments').where({ ticket_id: ticket.ticket_id }).delete();
      await deleteTicketRows(ticket.ticket_id);
    });
  });

  it('Routing destination: unknown sender + domain-matched client uses domain client destination defaults', async () => {
    const providerId = uuidv4();
    const mailbox = `support-domain-destination-${uuidv4().slice(0, 6)}@example.com`;
    const { defaultsId: providerDefaultsId } = await setupInboundDefaults({ providerId, mailbox });

    cleanup.push(async () => {
      await tenantTable('gmail_processed_history').where({ provider_id: providerId }).delete();
      await tenantTable('google_email_provider_config').where({ email_provider_id: providerId }).delete();
      await tenantTable('email_providers').where({ id: providerId }).delete();
      await tenantTable('inbound_ticket_defaults').where({ id: providerDefaultsId }).delete();
    });

    const domainDestinationBoardId = await createRoutingBoardVariant('domain-destination-board');
    const domainDestinationDefaultsId = await createInboundRoutingDefaults({
      boardId: domainDestinationBoardId,
      descriptionPrefix: 'domain-default',
    });
    cleanup.push(async () => {
      await tenantTable('inbound_ticket_defaults').where({ id: domainDestinationDefaultsId }).delete();
      await tenantTable('statuses').where({ board_id: domainDestinationBoardId }).delete();
      await tenantTable('boards').where({ board_id: domainDestinationBoardId }).delete();
    });

    const domainClientId = uuidv4();
    const domain = `routing-${uuidv4().slice(0, 6)}.com`;
    await tenantTable('clients').insert({
      tenant: tenantId,
      client_id: domainClientId,
      client_name: `Domain Destination Client ${uuidv4().slice(0, 6)}`,
      inbound_ticket_defaults_id: domainDestinationDefaultsId,
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    });
    cleanup.push(async () => {
      await tenantTable('clients').where({ client_id: domainClientId }).delete();
    });

    const domainMappingId = uuidv4();
    await tenantTable('client_inbound_email_domains').insert({
      tenant: tenantId,
      id: domainMappingId,
      client_id: domainClientId,
      domain,
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    });
    cleanup.push(async () => {
      await tenantTable('client_inbound_email_domains').where({ id: domainMappingId }).delete();
    });

    const subject = `Domain destination routing ${uuidv4().slice(0, 6)}`;
    const result = await processInboundEmailInApp({
      tenantId,
      providerId,
      emailData: {
        id: `new-email-${uuidv4()}`,
        provider: 'google',
        providerId,
        tenant: tenantId,
        receivedAt: new Date().toISOString(),
        from: { email: `new.person@${domain}`, name: 'New Person' },
        to: [{ email: mailbox, name: 'Support' }],
        subject,
        body: { text: 'Hello', html: undefined },
        attachments: [],
      } as any,
    });

    expect(result.outcome).toBe('created');

    const ticket = await tenantTable('tickets')
      .where({ title: subject })
      .first<any>();
    expect(ticket).toBeDefined();
    expect(ticket.board_id).toBe(domainDestinationBoardId);
    expect(ticket.client_id).toBe(domainClientId);

    cleanup.push(async () => {
      await tenantTable('comments').where({ ticket_id: ticket.ticket_id }).delete();
      await deleteTicketRows(ticket.ticket_id);
    });
  });

  it("Domain fallback: applies client's default contact when configured (client.properties.primary_contact_id)", async () => {
    const providerId = uuidv4();
    const mailbox = `support-domain-default-${uuidv4().slice(0, 6)}@example.com`;
    const { defaultsId } = await setupInboundDefaults({ providerId, mailbox });

    cleanup.push(async () => {
      await tenantTable('gmail_processed_history').where({ provider_id: providerId }).delete();
      await tenantTable('google_email_provider_config').where({ email_provider_id: providerId }).delete();
      await tenantTable('email_providers').where({ id: providerId }).delete();
      await tenantTable('inbound_ticket_defaults').where({ id: defaultsId }).delete();
    });

    const domainClientId = uuidv4();
    const domain = `acme-${uuidv4().slice(0, 6)}.com`;
    const defaultContactId = uuidv4();
    await tenantTable('clients').insert({
      tenant: tenantId,
      client_id: domainClientId,
      client_name: `Domain Default Client ${uuidv4().slice(0, 6)}`,
      properties: JSON.stringify({
        primary_contact_id: defaultContactId,
        primary_contact_name: 'Primary Contact',
      }),
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    });
    cleanup.push(async () => {
      await tenantTable('clients').where({ client_id: domainClientId }).delete();
    });

    const domainMappingId = uuidv4();
    await tenantTable('client_inbound_email_domains').insert({
      tenant: tenantId,
      id: domainMappingId,
      client_id: domainClientId,
      domain,
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    });
    cleanup.push(async () => {
      await tenantTable('client_inbound_email_domains').where({ id: domainMappingId }).delete();
    });

    await tenantTable('contacts').insert({
      tenant: tenantId,
      contact_name_id: defaultContactId,
      full_name: 'Primary Contact',
      email: `primary@${domain}`,
      client_id: domainClientId,
      is_inactive: false,
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    });
    cleanup.push(async () => {
      await tenantTable('contacts').where({ contact_name_id: defaultContactId }).delete();
    });

    const result = await processInboundEmailInApp({
      tenantId,
      providerId,
      emailData: {
        id: `new-email-${uuidv4()}`,
        provider: 'google',
        providerId,
        tenant: tenantId,
        receivedAt: new Date().toISOString(),
        from: { email: `someoneelse@${domain}`, name: 'Someone Else' },
        to: [{ email: mailbox, name: 'Support' }],
        subject: 'Domain matched default contact subject',
        body: { text: 'Hello', html: undefined },
        attachments: [],
      } as any,
    });

    expect(result.outcome).toBe('created');

    const ticket = await tenantTable('tickets')
      .where({ title: 'Domain matched default contact subject' })
      .first<any>();
    expect(ticket).toBeDefined();
    expect(ticket.client_id).toBe(domainClientId);
    expect(ticket.contact_name_id).toBe(defaultContactId);

    cleanup.push(async () => {
      await tenantTable('comments').where({ ticket_id: ticket.ticket_id }).delete();
      await deleteTicketRows(ticket.ticket_id);
    });
  });

  it('Domain fallback: does not match by domain unless the domain is explicitly configured', async () => {
    const providerId = uuidv4();
    const mailbox = `support-domain-ambig-${uuidv4().slice(0, 6)}@example.com`;
    const { defaultsId } = await setupInboundDefaults({ providerId, mailbox });

    cleanup.push(async () => {
      await tenantTable('gmail_processed_history').where({ provider_id: providerId }).delete();
      await tenantTable('google_email_provider_config').where({ email_provider_id: providerId }).delete();
      await tenantTable('email_providers').where({ id: providerId }).delete();
      await tenantTable('inbound_ticket_defaults').where({ id: defaultsId }).delete();
    });

    const domain = `shared-${uuidv4().slice(0, 6)}.com`;
    const domainClientId = uuidv4();

    await tenantTable('clients').insert(
      {
        tenant: tenantId,
        client_id: domainClientId,
        client_name: `Unconfigured Domain Client ${uuidv4().slice(0, 6)}`,
        created_at: db.fn.now(),
        updated_at: db.fn.now(),
      }
    );
    cleanup.push(async () => {
      await tenantTable('clients').where({ client_id: domainClientId }).delete();
    });

    // Seed a contact with the same domain to ensure the system does NOT infer domain ownership from contacts.
    const seedContactId = uuidv4();
    await tenantTable('contacts').insert({
      tenant: tenantId,
      contact_name_id: seedContactId,
      full_name: 'Seed Contact',
      email: `seed@${domain}`,
      client_id: domainClientId,
      is_inactive: false,
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    });
    cleanup.push(async () => {
      await tenantTable('contacts').where({ contact_name_id: seedContactId }).delete();
    });

    const result = await processInboundEmailInApp({
      tenantId,
      providerId,
      emailData: {
        id: `new-email-${uuidv4()}`,
        provider: 'google',
        providerId,
        tenant: tenantId,
        receivedAt: new Date().toISOString(),
        from: { email: `x@${domain}`, name: 'Ambiguous Sender' },
        to: [{ email: mailbox, name: 'Support' }],
        subject: 'Domain ambiguous subject',
        body: { text: 'Hello', html: undefined },
        attachments: [],
      } as any,
    });

    expect(result.outcome).toBe('created');

    const ticket = await tenantTable('tickets')
      .where({ title: 'Domain ambiguous subject' })
      .first<any>();
    expect(ticket).toBeDefined();
    expect(ticket.client_id).toBe(clientId);
    expect(ticket.contact_name_id ?? null).toBeNull();

    cleanup.push(async () => {
      await tenantTable('comments').where({ ticket_id: ticket.ticket_id }).delete();
      await deleteTicketRows(ticket.ticket_id);
    });
  });

  it('Domain fallback: when resolved client differs from defaults, ticket location_id is null', async () => {
    const providerId = uuidv4();
    const mailbox = `support-domain-location-${uuidv4().slice(0, 6)}@example.com`;
    const { defaultsId } = await setupInboundDefaults({ providerId, mailbox });

    cleanup.push(async () => {
      await tenantTable('gmail_processed_history').where({ provider_id: providerId }).delete();
      await tenantTable('google_email_provider_config').where({ email_provider_id: providerId }).delete();
      await tenantTable('email_providers').where({ id: providerId }).delete();
      await tenantTable('inbound_ticket_defaults').where({ id: defaultsId }).delete();
    });

    const defaultsLocationId = uuidv4();
    await tenantTable('client_locations').insert({
      tenant: tenantId,
      location_id: defaultsLocationId,
      client_id: clientId,
      location_name: 'Defaults Location',
      address_line1: '1 Main St',
      city: 'City',
      country_code: 'US',
      country_name: 'United States',
      // Non-default: the location is pinned via inbound_ticket_defaults.location_id,
      // and ux_client_locations_default_per_client allows only one default per client.
      is_default: false,
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    });
    cleanup.push(async () => {
      await tenantTable('client_locations').where({ location_id: defaultsLocationId }).delete();
    });

    await tenantTable('inbound_ticket_defaults')
      .where({ id: defaultsId })
      .update({ location_id: defaultsLocationId });

    const domainClientId = uuidv4();
    const domain = `acme-${uuidv4().slice(0, 6)}.com`;
    await tenantTable('clients').insert({
      tenant: tenantId,
      client_id: domainClientId,
      client_name: `Domain Location Client ${uuidv4().slice(0, 6)}`,
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    });
    cleanup.push(async () => {
      await tenantTable('clients').where({ client_id: domainClientId }).delete();
    });

    const domainMappingId = uuidv4();
    await tenantTable('client_inbound_email_domains').insert({
      tenant: tenantId,
      id: domainMappingId,
      client_id: domainClientId,
      domain,
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    });
    cleanup.push(async () => {
      await tenantTable('client_inbound_email_domains').where({ id: domainMappingId }).delete();
    });

    const result = await processInboundEmailInApp({
      tenantId,
      providerId,
      emailData: {
        id: `new-email-${uuidv4()}`,
        provider: 'google',
        providerId,
        tenant: tenantId,
        receivedAt: new Date().toISOString(),
        from: { email: `new.person@${domain}`, name: 'New Person' },
        to: [{ email: mailbox, name: 'Support' }],
        subject: 'Domain matched location subject',
        body: { text: 'Hello', html: undefined },
        attachments: [],
      } as any,
    });

    expect(result.outcome).toBe('created');

    const ticket = await tenantTable('tickets')
      .where({ title: 'Domain matched location subject' })
      .first<any>();
    expect(ticket).toBeDefined();
    expect(ticket.client_id).toBe(domainClientId);
    expect(ticket.location_id ?? null).toBeNull();

    cleanup.push(async () => {
      await tenantTable('comments').where({ ticket_id: ticket.ticket_id }).delete();
      await deleteTicketRows(ticket.ticket_id);
    });
  });

  it('Stale defaults location from another client is dropped instead of failing the email', async () => {
    const providerId = uuidv4();
    const mailbox = `support-stale-location-${uuidv4().slice(0, 6)}@example.com`;
    const { defaultsId } = await setupInboundDefaults({ providerId, mailbox });

    cleanup.push(async () => {
      await tenantTable('gmail_processed_history').where({ provider_id: providerId }).delete();
      await tenantTable('google_email_provider_config').where({ email_provider_id: providerId }).delete();
      await tenantTable('email_providers').where({ id: providerId }).delete();
      await tenantTable('inbound_ticket_defaults').where({ id: defaultsId }).delete();
    });

    // Mirrors the production state behind alga-2026-0002725: the defaults client
    // was switched to a catch-all client while location_id still pointed at the
    // previous client's location.
    const previousClientId = uuidv4();
    await tenantTable('clients').insert({
      tenant: tenantId,
      client_id: previousClientId,
      client_name: `Previous Defaults Client ${uuidv4().slice(0, 6)}`,
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    });
    cleanup.push(async () => {
      await tenantTable('clients').where({ client_id: previousClientId }).delete();
    });

    const staleLocationId = uuidv4();
    await tenantTable('client_locations').insert({
      tenant: tenantId,
      location_id: staleLocationId,
      client_id: previousClientId,
      location_name: 'Previous Client Office',
      address_line1: '1 Main St',
      city: 'City',
      country_code: 'US',
      country_name: 'United States',
      is_default: false,
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    });
    cleanup.push(async () => {
      await tenantTable('client_locations').where({ location_id: staleLocationId }).delete();
    });

    await tenantTable('inbound_ticket_defaults')
      .where({ id: defaultsId })
      .update({ location_id: staleLocationId });

    const result = await processInboundEmailInApp({
      tenantId,
      providerId,
      emailData: {
        id: `new-email-${uuidv4()}`,
        provider: 'google',
        providerId,
        tenant: tenantId,
        receivedAt: new Date().toISOString(),
        from: { email: `unknown-${uuidv4().slice(0, 6)}@example.com`, name: 'Unknown' },
        to: [{ email: mailbox, name: 'Support' }],
        subject: 'Stale location subject',
        body: { text: 'Hello', html: undefined },
        attachments: [],
      } as any,
    });

    expect(result.outcome).toBe('created');

    const ticket = await tenantTable('tickets')
      .where({ title: 'Stale location subject' })
      .first<any>();
    expect(ticket).toBeDefined();
    expect(ticket.client_id).toBe(clientId);
    expect(ticket.location_id ?? null).toBeNull();

    cleanup.push(async () => {
      await tenantTable('comments').where({ ticket_id: ticket.ticket_id }).delete();
      await deleteTicketRows(ticket.ticket_id);
    });
  });

  it('Unmatched sender: inbound email is treated as customer-authored and awaits internal response', async () => {
    const providerId = uuidv4();
    const mailbox = `support-unmatched-${uuidv4().slice(0, 6)}@example.com`;
    const { defaultsId } = await setupInboundDefaults({ providerId, mailbox });

    cleanup.push(async () => {
      await tenantTable('gmail_processed_history').where({ provider_id: providerId }).delete();
      await tenantTable('google_email_provider_config').where({ email_provider_id: providerId }).delete();
      await tenantTable('email_providers').where({ id: providerId }).delete();
      await tenantTable('inbound_ticket_defaults').where({ id: defaultsId }).delete();
    });

    const result = await processInboundEmailInApp({
      tenantId,
      providerId,
      emailData: {
        id: `new-email-${uuidv4()}`,
        provider: 'google',
        providerId,
        tenant: tenantId,
        receivedAt: new Date().toISOString(),
        from: { email: `unknown-${uuidv4().slice(0, 6)}@example.com`, name: 'Unknown' },
        to: [{ email: mailbox, name: 'Support' }],
        subject: 'Unmatched sender subject',
        body: { text: 'Hello', html: undefined },
        attachments: [],
      } as any,
    });

    expect(result.outcome).toBe('created');

    const ticket = await tenantTable('tickets')
      .where({ title: 'Unmatched sender subject' })
      .first<any>();
    expect(ticket).toBeDefined();
    expect(ticket.board_id).toBe(boardId);
    expect(ticket.client_id).toBe(clientId);
    expect(ticket.contact_name_id ?? null).toBeNull();
    expect(ticket.response_state).toBe('awaiting_internal');

    const comments = await tenantTable('comments').where({ ticket_id: ticket.ticket_id });
    expect(comments).toHaveLength(1);
    expect(comments[0].author_type).toBe('client');
    expect(comments[0].contact_id ?? null).toBeNull();
    expect(comments[0].user_id ?? null).toBeNull();

    cleanup.push(async () => {
      await tenantTable('comments').where({ ticket_id: ticket.ticket_id }).delete();
      await deleteTicketRows(ticket.ticket_id);
    });
  });

  it('persists an internal sender-auth failure through the audit_logs tenant trigger', async () => {
    const providerId = uuidv4();
    const mailbox = `support-auth-audit-${uuidv4().slice(0, 6)}@example.com`;
    const subscriptionId = `sub-auth-audit-${uuidv4()}`;
    const { defaultsId } = await setupMicrosoftProvider({ providerId, mailbox, subscriptionId });
    const internalUserId = uuidv4();
    const internalEmail = `internal-auth-audit-${uuidv4().slice(0, 6)}@example.com`;
    const messageId = `internal-auth-failure-${uuidv4()}@example.com`;
    const subject = `Internal sender auth audit ${uuidv4().slice(0, 6)}`;

    cleanup.push(async () => {
      await tenantTable('email_processed_messages').where({ provider_id: providerId }).delete();
      await tenantTable('microsoft_email_provider_config').where({ email_provider_id: providerId }).delete();
      await tenantTable('email_providers').where({ id: providerId }).delete();
      await tenantTable('inbound_ticket_defaults').where({ id: defaultsId }).delete();
    });
    cleanup.push(async () => {
      await tenantTable('users').where({ user_id: internalUserId }).delete();
    });

    await tenantTable('users').insert({
      user_id: internalUserId,
      tenant: tenantId,
      username: `internal-auth-audit-${internalUserId.slice(0, 8)}`,
      email: internalEmail,
      first_name: 'Internal',
      last_name: 'Audit',
      hashed_password: 'not-a-real-hash',
      user_type: 'internal',
      is_inactive: false,
      created_at: db.fn.now(),
    });

    // The real raw-MIME path must preserve the absent Authentication-Results
    // header so sender attribution fails closed before the audit trigger fires.
    microsoftDownloadMessageSourceMock = vi.fn().mockResolvedValue(
      buildMicrosoftMime({
        from: internalEmail,
        to: mailbox,
        subject,
        messageId,
        text: 'This message has no Authentication-Results header.',
      })
    );

    const { handleMicrosoftWebhookPost } = await import(
      '@alga-psa/integrations/webhooks/email/handlers/microsoftWebhookHandler'
    );
    const req = new NextRequest('http://localhost:3000/api/email/webhooks/microsoft', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        value: [{
          changeType: 'created',
          clientState: MS_WEBHOOK_CLIENT_STATE,
          resource: `/users/${uuidv4()}/messages/${messageId}`,
          resourceData: {
            '@odata.type': '#microsoft.graph.message',
            '@odata.id': 'ignored',
            id: messageId,
            subject,
          },
          subscriptionExpirationDateTime: new Date(Date.now() + 60_000).toISOString(),
          subscriptionId,
          tenantId: 'ignored',
        }],
      }),
    });
    const response = await handleMicrosoftWebhookPost(req);
    expect(response.status).toBe(200);
    await processEnqueuedUnifiedJobs();

    const ticket = await tenantTable('tickets').where({ title: subject }).first<any>();
    expect(ticket).toBeDefined();

    const audit = await tenantTable('audit_logs')
      .where({
        operation: 'inbound_email_internal_sender_auth_failed',
        record_id: providerId,
      })
      .first<any>();
    expect(audit).toMatchObject({
      tenant: tenantId,
      operation: 'inbound_email_internal_sender_auth_failed',
      table_name: 'email_providers',
      record_id: providerId,
    });
    expect(audit.details).toMatchObject({
      emailId: `<${messageId}>`,
      senderEmail: internalEmail,
      authResults: null,
    });

    cleanup.push(async () => {
      await tenantTable('audit_logs').where({ audit_id: audit.audit_id }).delete();
      await tenantTable('comments').where({ ticket_id: ticket.ticket_id }).delete();
      await deleteTicketRows(ticket.ticket_id);
    });
  });

  it('does not mark an authenticated, matched internal sender as unmatched', async () => {
    const providerId = uuidv4();
    const mailbox = `support-auth-match-${uuidv4().slice(0, 6)}@example.com`;
    const { defaultsId } = await setupInboundDefaults({ providerId, mailbox });
    const internalUserId = uuidv4();
    const internalEmail = `internal-auth-match-${uuidv4().slice(0, 6)}@example.com`;
    const emailId = `internal-auth-match-${uuidv4()}`;

    cleanup.push(async () => {
      await tenantTable('google_email_provider_config').where({ email_provider_id: providerId }).delete();
      await tenantTable('email_providers').where({ id: providerId }).delete();
      await tenantTable('inbound_ticket_defaults').where({ id: defaultsId }).delete();
    });
    cleanup.push(async () => {
      await tenantTable('users').where({ user_id: internalUserId }).delete();
    });

    await tenantTable('users').insert({
      user_id: internalUserId,
      tenant: tenantId,
      username: `internal-auth-match-${internalUserId.slice(0, 8)}`,
      email: internalEmail,
      first_name: 'Internal',
      last_name: 'Match',
      hashed_password: 'not-a-real-hash',
      user_type: 'internal',
      is_inactive: false,
      created_at: db.fn.now(),
    });

    const result = await processInboundEmailInApp({
      tenantId,
      providerId,
      emailData: {
        id: emailId,
        provider: 'google',
        providerId,
        tenant: tenantId,
        receivedAt: new Date().toISOString(),
        from: { email: internalEmail, name: 'Internal Match' },
        to: [{ email: mailbox, name: 'Support' }],
        subject: `Internal sender auth match ${uuidv4().slice(0, 6)}`,
        body: { text: 'This sender is authenticated and matched.', html: undefined },
        attachments: [],
        headers: {
          'authentication-results': `mx.example.com; dmarc=pass header.from=${internalEmail.split('@')[1]}`,
        },
      } as any,
    });

    expect(result.outcome).toBe('created');

    const ticket = await tenantTable('tickets')
      .whereRaw("email_metadata->>'messageId' = ?", [emailId])
      .first<any>();
    expect(ticket).toBeDefined();
    const comment = await tenantTable('comments').where({ ticket_id: ticket.ticket_id }).first<any>();
    expect(comment).toMatchObject({ author_type: 'internal', user_id: internalUserId });
    expect(comment.metadata).toMatchObject({ unmatchedSender: false });

    cleanup.push(async () => {
      await tenantTable('comments').where({ ticket_id: ticket.ticket_id }).delete();
      await deleteTicketRows(ticket.ticket_id);
    });
  });

  it('Contact match: sender email is normalized from display-name format', async () => {
    const providerId = uuidv4();
    const mailbox = `support-contact-normalize-${uuidv4().slice(0, 6)}@example.com`;
    const { defaultsId } = await setupInboundDefaults({ providerId, mailbox });

    cleanup.push(async () => {
      await tenantTable('gmail_processed_history').where({ provider_id: providerId }).delete();
      await tenantTable('google_email_provider_config').where({ email_provider_id: providerId }).delete();
      await tenantTable('email_providers').where({ id: providerId }).delete();
      await tenantTable('inbound_ticket_defaults').where({ id: defaultsId }).delete();
    });

    const contactClientId = uuidv4();
    const canonicalEmail = `contact-${uuidv4().slice(0, 6)}@example.com`;
    await tenantTable('clients').insert({
      tenant: tenantId,
      client_id: contactClientId,
      client_name: `Normalized Contact Client ${uuidv4().slice(0, 6)}`,
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    });
    cleanup.push(async () => {
      await tenantTable('clients').where({ client_id: contactClientId }).delete();
    });

    const contactId = uuidv4();
    await tenantTable('contacts').insert({
      tenant: tenantId,
      contact_name_id: contactId,
      full_name: 'Normalized Inbound Contact',
      email: canonicalEmail,
      client_id: contactClientId,
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    });
    cleanup.push(async () => {
      await tenantTable('contacts').where({ contact_name_id: contactId }).delete();
    });

    const displayFormattedSender = `  "Normalized Inbound Contact" <${canonicalEmail.toUpperCase()}>  `;
    const result = await processInboundEmailInApp({
      tenantId,
      providerId,
      emailData: {
        id: `new-email-${uuidv4()}`,
        provider: 'google',
        providerId,
        tenant: tenantId,
        receivedAt: new Date().toISOString(),
        from: { email: displayFormattedSender, name: 'Normalized Inbound Contact' },
        to: [{ email: mailbox, name: 'Support' }],
        subject: 'Contact normalized sender subject',
        body: { text: 'Hello', html: undefined },
        attachments: [],
        headers: {
          'authentication-results': `mx.example.com; dkim=pass header.d=${canonicalEmail.split('@')[1]}`,
        },
      } as any,
    });

    expect(result.outcome).toBe('created');

    const ticket = await tenantTable('tickets')
      .where({ title: 'Contact normalized sender subject' })
      .first<any>();
    expect(ticket).toBeDefined();
    expect(ticket.client_id).toBe(contactClientId);
    expect(ticket.contact_name_id).toBe(contactId);

    cleanup.push(async () => {
      await tenantTable('comments').where({ ticket_id: ticket.ticket_id }).delete();
      await deleteTicketRows(ticket.ticket_id);
    });
  });

  it('Missing defaults: inbound processing returns without creating ticket/comment', async () => {
    const providerId = uuidv4();
    const mailbox = `support-missing-defaults-${uuidv4().slice(0, 6)}@example.com`;

    await tenantTable('email_providers').insert({
      id: providerId,
      tenant: tenantId,
      provider_type: 'google',
      provider_name: 'Missing defaults provider',
      mailbox,
      is_active: true,
      status: 'connected',
        inbound_ticket_defaults_id: null,
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    });
    cleanup.push(async () => {
      await tenantTable('email_providers').where({ id: providerId }).delete();
    });

    const result = await processInboundEmailInApp({
      tenantId,
      providerId,
      emailData: {
        id: `new-email-${uuidv4()}`,
        provider: 'google',
        providerId,
        tenant: tenantId,
        receivedAt: new Date().toISOString(),
        from: { email: `unknown-${uuidv4().slice(0, 6)}@example.com`, name: 'Unknown' },
        to: [{ email: mailbox, name: 'Support' }],
        subject: 'Missing defaults subject',
        body: { text: 'Hello', html: undefined },
        attachments: [],
      } as any,
    });

    expect(result).toEqual({ outcome: 'skipped', reason: 'missing_defaults' });

    const tickets = await tenantTable('tickets').where({ title: 'Missing defaults subject' });
    expect(tickets).toHaveLength(0);
  });

  it('Attachments: attachment failure does not prevent ticket creation', async () => {
    storageUploadMock.mockImplementation(async (buffer: Buffer, storagePath: string) => {
      if (buffer.toString() === 'attachment') throw new Error('simulated upload failure');
      return { path: storagePath };
    });

    const providerId = uuidv4();
    const mailbox = `support-attach-${uuidv4().slice(0, 6)}@example.com`;
    const { defaultsId } = await setupInboundDefaults({ providerId, mailbox });

    cleanup.push(async () => {
      await tenantTable('gmail_processed_history').where({ provider_id: providerId }).delete();
      await tenantTable('google_email_provider_config').where({ email_provider_id: providerId }).delete();
      await tenantTable('email_providers').where({ id: providerId }).delete();
      await tenantTable('inbound_ticket_defaults').where({ id: defaultsId }).delete();
    });

    const result = await processInboundEmailInApp({
      tenantId,
      providerId,
      emailData: {
        id: `new-email-${uuidv4()}`,
        provider: 'google',
        providerId,
        tenant: tenantId,
        receivedAt: new Date().toISOString(),
        from: { email: `unknown-${uuidv4().slice(0, 6)}@example.com`, name: 'Unknown' },
        to: [{ email: mailbox, name: 'Support' }],
        subject: 'Attachment failure subject',
        body: { text: 'Hello', html: undefined },
        attachments: [{ id: 'att-1', name: 'file.txt', contentType: 'text/plain', size: 10, content: Buffer.from('attachment').toString('base64') }],
      } as any,
    });

    expect(result.outcome).toBe('created');

    const ticket = await tenantTable('tickets')
      .where({ title: 'Attachment failure subject' })
      .first<any>();
    expect(ticket).toBeDefined();

    const comments = await tenantTable('comments').where({ ticket_id: ticket.ticket_id });
    expect(comments).toHaveLength(2);
    expect(comments.filter(comment => !comment.is_internal)).toHaveLength(1);
    const trail = comments.find(comment => comment.is_internal);
    expect(trail).toMatchObject({ is_system_generated: true, user_id: null, contact_id: null });
    expect(trail.metadata.inboundAttachmentTrail.files).toEqual([expect.objectContaining({
      status: 'failed', reason: 'simulated upload failure',
    })]);

    cleanup.push(async () => {
      await tenantTable('comments').where({ ticket_id: ticket.ticket_id }).delete();
      await deleteTicketRows(ticket.ticket_id);
    });
  });

  it('Attachments: attachment failure does not prevent reply comment creation', async () => {
    storageUploadMock.mockImplementation(async (buffer: Buffer, storagePath: string) => {
      if (buffer.toString() === 'attachment') throw new Error('simulated upload failure');
      return { path: storagePath };
    });

    const providerId = uuidv4();
    const mailbox = `support-reply-attach-${uuidv4().slice(0, 6)}@example.com`;
    const { defaultsId } = await setupMicrosoftProvider({
      providerId,
      mailbox,
      subscriptionId: `sub-ms-${uuidv4()}`,
    });

    cleanup.push(async () => {
      await tenantTable('microsoft_email_provider_config').where({ email_provider_id: providerId }).delete();
      await tenantTable('email_providers').where({ id: providerId }).delete();
      await tenantTable('inbound_ticket_defaults').where({ id: defaultsId }).delete();
    });

    const ticketId = uuidv4();
    await tenantTable('tickets').insert({
      tenant: tenantId,
      ticket_id: ticketId,
      ticket_number: `REPLYATT-${Math.floor(Math.random() * 1_000_000)}`,
      title: 'Reply attach ticket',
      client_id: clientId,
      status_id: statusId,
      priority_id: priorityId,
      board_id: boardId,
      entered_by: enteredByUserId,
      entered_at: db.fn.now(),
      updated_at: db.fn.now(),
    });
    cleanup.push(async () => {
      await tenantTable('comments').where({ ticket_id: ticketId }).delete();
      await deleteTicketRows(ticketId);
    });

    const replyToken = `token-${uuidv4()}`;
    await tenantTable('email_reply_tokens').insert({
      tenant: tenantId,
      token: replyToken,
      ticket_id: ticketId,
      comment_id: null,
      project_id: null,
      created_at: db.fn.now(),
      expires_at: new Date(Date.now() + 60_000),
    });
    cleanup.push(async () => {
      await tenantTable('email_reply_tokens').where({ token: replyToken }).delete();
    });

    const result = await processInboundEmailInApp({
      tenantId,
      providerId,
      emailData: {
        id: `reply-email-${uuidv4()}`,
        provider: 'microsoft',
        providerId,
        tenant: tenantId,
        receivedAt: new Date().toISOString(),
        from: { email: 'sender@example.com', name: 'Sender' },
        to: [{ email: mailbox, name: 'Support' }],
        subject: 'Re: Reply attach ticket',
        body: {
          text: `Customer reply\n\n[ALGA-REPLY-TOKEN ${replyToken}]\n\nOlder content`,
          html: undefined,
        },
        attachments: [{ id: 'att-1', name: 'file.txt', contentType: 'text/plain', size: 10, content: Buffer.from('attachment').toString('base64') }],
      } as any,
    });

    expect(result.outcome).toBe('replied');

    const comments = await tenantTable('comments').where({ ticket_id: ticketId });
    expect(comments).toHaveLength(2);
    expect(comments.filter(comment => !comment.is_internal)).toHaveLength(1);
    const trail = comments.find(comment => comment.is_internal);
    expect(trail).toMatchObject({ is_system_generated: true, user_id: null, contact_id: null });
    expect(trail.metadata.inboundAttachmentTrail.files).toEqual([expect.objectContaining({
      status: 'failed', reason: 'simulated upload failure',
    })]);
  });

  it('Idempotency: replay same reply email does not create duplicate comments', async () => {
    const providerId = uuidv4();
    const mailbox = `support-idem-reply-${uuidv4().slice(0, 6)}@example.com`;
    const { defaultsId } = await setupMicrosoftProvider({
      providerId,
      mailbox,
      subscriptionId: `sub-ms-${uuidv4()}`,
    });

    cleanup.push(async () => {
      await tenantTable('microsoft_email_provider_config').where({ email_provider_id: providerId }).delete();
      await tenantTable('email_providers').where({ id: providerId }).delete();
      await tenantTable('inbound_ticket_defaults').where({ id: defaultsId }).delete();
    });

    const ticketId = uuidv4();
    await tenantTable('tickets').insert({
      tenant: tenantId,
      ticket_id: ticketId,
      ticket_number: `IDEMR-${Math.floor(Math.random() * 1_000_000)}`,
      title: 'Idem reply ticket',
      client_id: clientId,
      status_id: statusId,
      priority_id: priorityId,
      board_id: boardId,
      entered_by: enteredByUserId,
      entered_at: db.fn.now(),
      updated_at: db.fn.now(),
    });
    cleanup.push(async () => {
      await tenantTable('comments').where({ ticket_id: ticketId }).delete();
      await deleteTicketRows(ticketId);
    });

    const replyToken = `token-${uuidv4()}`;
    await tenantTable('email_reply_tokens').insert({
      tenant: tenantId,
      token: replyToken,
      ticket_id: ticketId,
      comment_id: null,
      project_id: null,
      created_at: db.fn.now(),
      expires_at: new Date(Date.now() + 60_000),
    });
    cleanup.push(async () => {
      await tenantTable('email_reply_tokens').where({ token: replyToken }).delete();
    });

    const emailId = `reply-email-${uuidv4()}`;
    const emailData = {
      id: emailId,
      provider: 'microsoft',
      providerId,
      tenant: tenantId,
      receivedAt: new Date().toISOString(),
      from: { email: 'sender@example.com', name: 'Sender' },
      to: [{ email: mailbox, name: 'Support' }],
      subject: 'Re: Idem reply ticket',
      body: {
        text: `Customer reply\n\n[ALGA-REPLY-TOKEN ${replyToken}]\n\nOlder content`,
        html: undefined,
      },
      attachments: [],
    } as any;

    const first = await processInboundEmailInApp({ tenantId, providerId, emailData });
    expect(first.outcome).toBe('replied');

    const second = await processInboundEmailInApp({ tenantId, providerId, emailData });
    expect(second.outcome).toBe('deduped');

    const comments = await tenantTable('comments').where({ ticket_id: ticketId });
    expect(comments).toHaveLength(1);
  });

  it('Idempotency: replay same new-email does not create duplicate tickets', async () => {
    const providerId = uuidv4();
    const mailbox = `support-idem-new-${uuidv4().slice(0, 6)}@example.com`;
    const { defaultsId } = await setupInboundDefaults({ providerId, mailbox });

    cleanup.push(async () => {
      await tenantTable('gmail_processed_history').where({ provider_id: providerId }).delete();
      await tenantTable('google_email_provider_config').where({ email_provider_id: providerId }).delete();
      await tenantTable('email_providers').where({ id: providerId }).delete();
      await tenantTable('inbound_ticket_defaults').where({ id: defaultsId }).delete();
    });

    const emailId = `new-email-${uuidv4()}`;
    const emailData = {
      id: emailId,
      provider: 'google',
      providerId,
      tenant: tenantId,
      receivedAt: new Date().toISOString(),
      from: { email: `unknown-${uuidv4().slice(0, 6)}@example.com`, name: 'Unknown' },
      to: [{ email: mailbox, name: 'Support' }],
      subject: 'Idem new subject',
      body: { text: 'Hello', html: undefined },
      attachments: [],
    } as any;

    const first = await processInboundEmailInApp({ tenantId, providerId, emailData });
    expect(first.outcome).toBe('created');

    const second = await processInboundEmailInApp({ tenantId, providerId, emailData });
    expect(second.outcome).toBe('deduped');

    const tickets = await tenantTable('tickets').where({ title: 'Idem new subject' });
    expect(tickets).toHaveLength(1);

    const comments = await tenantTable('comments').where({ ticket_id: tickets[0].ticket_id });
    expect(comments).toHaveLength(1);

    cleanup.push(async () => {
      await tenantTable('comments').where({ ticket_id: tickets[0].ticket_id }).delete();
      await deleteTicketRows(tickets[0].ticket_id);
    });
  });

  it('Idempotency: replay same routed contact-override email does not create duplicate routed tickets', async () => {
    const providerId = uuidv4();
    const mailbox = `support-idem-routed-${uuidv4().slice(0, 6)}@example.com`;
    const { defaultsId: providerDefaultsId } = await setupInboundDefaults({ providerId, mailbox });

    cleanup.push(async () => {
      await tenantTable('gmail_processed_history').where({ provider_id: providerId }).delete();
      await tenantTable('google_email_provider_config').where({ email_provider_id: providerId }).delete();
      await tenantTable('email_providers').where({ id: providerId }).delete();
      await tenantTable('inbound_ticket_defaults').where({ id: providerDefaultsId }).delete();
    });

    const overrideBoardId = await createRoutingBoardVariant('idem-routed-override-board');
    const contactOverrideDefaultsId = await createInboundRoutingDefaults({
      boardId: overrideBoardId,
      descriptionPrefix: 'idem-routed-contact-override',
    });
    cleanup.push(async () => {
      await tenantTable('inbound_ticket_defaults').where({ id: contactOverrideDefaultsId }).delete();
      await tenantTable('statuses').where({ board_id: overrideBoardId }).delete();
      await tenantTable('boards').where({ board_id: overrideBoardId }).delete();
    });

    const contactClientId = uuidv4();
    await tenantTable('clients').insert({
      tenant: tenantId,
      client_id: contactClientId,
      client_name: `Idempotency Routed Client ${uuidv4().slice(0, 6)}`,
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    });
    cleanup.push(async () => {
      await tenantTable('clients').where({ client_id: contactClientId }).delete();
    });

    const contactId = uuidv4();
    const senderEmail = `idem-routed-${uuidv4().slice(0, 6)}@example.com`;
    await tenantTable('contacts').insert({
      tenant: tenantId,
      contact_name_id: contactId,
      full_name: 'Idempotency Routed Sender',
      email: senderEmail,
      client_id: contactClientId,
      inbound_ticket_defaults_id: contactOverrideDefaultsId,
      is_inactive: false,
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    });
    cleanup.push(async () => {
      await tenantTable('contacts').where({ contact_name_id: contactId }).delete();
    });

    const subject = `Idem routed subject ${uuidv4().slice(0, 6)}`;
    const emailId = `new-email-${uuidv4()}`;
    const emailData = {
      id: emailId,
      provider: 'google',
      providerId,
      tenant: tenantId,
      receivedAt: new Date().toISOString(),
      from: { email: senderEmail, name: 'Idempotency Routed Sender' },
      to: [{ email: mailbox, name: 'Support' }],
      subject,
      body: { text: 'Hello', html: undefined },
      attachments: [],
      headers: {
        'authentication-results': `mx.example.com; dkim=pass header.d=${senderEmail.split('@')[1]}`,
      },
    } as any;

    const first = await processInboundEmailInApp({ tenantId, providerId, emailData });
    expect(first.outcome).toBe('created');

    const second = await processInboundEmailInApp({ tenantId, providerId, emailData });
    expect(second.outcome).toBe('deduped');

    const tickets = await tenantTable('tickets').where({ title: subject });
    expect(tickets).toHaveLength(1);
    expect(tickets[0].board_id).toBe(overrideBoardId);
    expect(tickets[0].client_id).toBe(contactClientId);
    expect(tickets[0].contact_name_id).toBe(contactId);

    const comments = await tenantTable('comments').where({ ticket_id: tickets[0].ticket_id });
    expect(comments).toHaveLength(1);

    cleanup.push(async () => {
      await tenantTable('comments').where({ ticket_id: tickets[0].ticket_id }).delete();
      await deleteTicketRows(tickets[0].ticket_id);
    });
  });
});
