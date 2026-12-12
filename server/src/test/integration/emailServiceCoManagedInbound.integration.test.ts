/**
 * CM L5: a `cm2:` reply is admitted and written with the right collaboration audience by the
 * process that actually handles inbound mail, services/email-service.
 *
 * The registration under test comes from the email-service entry point (`services/email-service/src/index.ts`
 * boot: `await import('@alga-psa/co-managed/deliveryRegistration')`), never from this file. Real: the
 * database, the delivery provider's admission, the inbound writer, L4a's shared comment writer, the reply
 * parser and the capability gate (FORCE_CAPABILITIES). Stand-ins: email-service's heavy collaborators (same set
 * as services/email-service/src/index.capabilityBoot.test.ts), plus the shared-work session/admission wrappers
 * and event transport that commentAudience.crossTenant.integration.test.ts also stands in for.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createServer } from 'node:http';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import puppeteer from 'puppeteer';
import { simpleParser } from 'mailparser';
import { NextRequest } from 'next/server';
import { EmulatorHost } from '@alga-psa/emulator-host';
import msgraphEmulator from '@alga-psa/emulator-msgraph';
import { createTestDbConnection } from '../../../test-utils/dbConfig';
import { createTenant, createUser } from '../../../test-utils/testDataFactory';

const SVC = '../../../../services/email-service/src';
const noop = vi.hoisted(() => ({ start: async () => undefined }));

// ---- email-service collaborators (heavy, irrelevant to inbound comment writing) ----
vi.mock('dotenv', () => ({ default: { config: vi.fn() } }));
vi.mock('../../../../services/email-service/src/emailService', () => ({
  EmailService: class { start() { return noop.start(); } async stop() {} getListenerStats() { return {}; } },
}));
const consumer = () => class { lastSuccessfulTickAt = null; start() { return noop.start(); } stop() {} };
vi.mock('@alga-psa/shared/services/email/unifiedInboundEmailQueueConsumer', () => ({ UnifiedInboundEmailQueueConsumer: consumer() }));
vi.mock('@alga-psa/shared/services/email/unifiedInboundEmailQueueJobProcessor', () => ({ processUnifiedInboundEmailQueueJob: vi.fn() }));
vi.mock('@alga-psa/shared/services/email/unifiedInboundEmailQueueConsumerV2', () => ({ UnifiedInboundEmailQueueConsumerV2: consumer() }));
vi.mock('@alga-psa/shared/services/email/unifiedInboundEmailQueueJobProcessorV2', () => ({ processUnifiedInboundEmailDurableJob: vi.fn(), renewPostgresLeaseForV2Job: vi.fn() }));
vi.mock('@alga-psa/shared/services/email/inboundEmailDurableStore', () => ({ getInboundDurableMode: () => 'off' }));
vi.mock('@alga-psa/shared/services/email/inboundAuthPauseNotifier', () => ({ assertInboundAuthPauseNotifierRegistered: vi.fn() }));
vi.mock('@alga-psa/shared/services/email/inboundAuthPauseEventNotifier', () => ({ registerInboundAuthPauseEventPublisher: vi.fn() }));
vi.mock('../../../../shared/services/email/inboundReopenRateLimiter', () => ({
  checkInboundReopenRateLimit: vi.fn(async () => ({ allowed: true, count: 1, limit: 3, windowSeconds: 3600 })),
}));
vi.mock('@alga-psa/shared/services/email/inboundEmailMetrics', () => ({ installInboundEmailMetricsSink: vi.fn() }));
vi.mock('../../../../services/email-service/src/observability/registry', () => ({ createInboundEmailMetrics: () => ({ setLiveStateProvider: vi.fn() }) }));
vi.mock('../../../../services/email-service/src/observability/promSink', () => ({ createPromSink: vi.fn() }));
vi.mock('../../../../services/email-service/src/observability/healthCollector', () => ({
  collectRealSnapshot: vi.fn(), readRealQueueDepths: vi.fn(), createHealthCollector: () => ({ start: vi.fn(), stop: vi.fn(), getCache: vi.fn() }),
}));
vi.mock('../../../../services/email-service/src/observability/readiness', () => ({ createReadiness: vi.fn(() => ({})) }));
vi.mock('../../../../services/email-service/src/observability/healthServer', () => ({
  createHealthServer: () => ({ on: vi.fn(), listen: (_p: number, _h: string, cb: () => void) => cb(), close: (cb: () => void) => cb() }),
}));

// ---- shared-work admission and transport stand-ins (as in commentAudience.crossTenant) ----
const admit = async (db: Knex, actor: any, resource: any, _action: string, work: (context: any) => Promise<unknown>) => {
  const run = (trx: Knex.Transaction) => work({ trx, action: _action, actor: { tenant: actor.tenant, userId: actor.userId }, sessionId: actor.sessionId, resource, redactedFields: [] });
  return (db as any).isTransaction ? run(db as Knex.Transaction) : db.transaction(run);
};
vi.mock('../../../../packages/co-managed/src/sharedWork', async importOriginal => ({ ...(await importOriginal<any>()), withCoManagedSharedWork: admit }));
vi.mock('../../../../packages/co-managed/src/customerWork', async importOriginal => ({ ...(await importOriginal<any>()), withCoManagedCustomerTicket: admit }));
vi.mock('../../../../packages/co-managed/src/sharedWorkIdentity', async importOriginal => ({
  ...(await importOriginal<any>()),
  assertCoManagedSessionUnexpired: async () => {},
}));
vi.mock('../../../../packages/co-managed/src/privateParticipationEvidence', () => ({ retainCoManagedPrivateParticipation: async () => {} }));
vi.mock('@alga-psa/licensing/lifecycle', async importOriginal => ({ ...(await importOriginal<any>()), assertCoManagedOperationalWrite: async () => {} }));
vi.mock('@alga-psa/event-bus/publishers', async importOriginal => ({ ...(await importOriginal<any>()), publishStoredWorkflowEvent: vi.fn(), publishWorkflowEvent: vi.fn() }));
vi.mock('@alga-psa/tickets/lib/liveUpdates', async importOriginal => ({ ...(await importOriginal<any>()), publishTicketUpdate: vi.fn() }));

let db: Knex;
const tenants: string[] = [];
const MARK = uuidv4().slice(0, 8);
const PROVIDER_ID = uuidv4();
const aliceEmail = `alice-${MARK}@customer-it.example.test`;
let ticketTenant: string, customerTenant: string, aliceId: string, techId: string, ticketId: string;
let relationshipId: string, threadId: string, parentCommentId: string, token: string, requesterContactId: string;
let processInbound: typeof import('../../../../shared/services/email/processInboundEmailInApp').processInboundEmailInApp;
let mapParsedMimeToEmailMessageDetails: typeof import('../../../../shared/services/email/unifiedInboundEmailQueueJobProcessor').mapParsedMimeToEmailMessageDetails;

const ALIGNED_AUTH = 'mx.google.com; spf=pass smtp.mailfrom=customer-it.example.test; dkim=pass header.d=customer-it.example.test; dmarc=pass header.from=customer-it.example.test';

function emailData(id: string, text: string, authenticationResults: string | null = ALIGNED_AUTH, options: {
  provider?: 'google' | 'microsoft' | 'imap';
} = {}) {
  const provider = options.provider ?? 'google';
  return {
    id, provider, providerId: PROVIDER_ID, tenant: ticketTenant, receivedAt: new Date().toISOString(),
    from: { email: aliceEmail, name: 'Alice' }, to: [{ email: 'support@msp.example.test' }], subject: 'Re: Shared ticket',
    body: { text: `${text}\n\n[ALGA-REPLY-TOKEN ${token} ticketId=${ticketId} commentId=${parentCommentId} threadId=${threadId}]` },
    attachments: [], headers: authenticationResults === null ? {} : { 'authentication-results': authenticationResults },
    senderAuthentication: { provider, internalAttributionTrusted: false, contactAttributionTrusted: false, mailboxEvidence: 'mailbox_confirmation_required' },
  } as any;
}
const sharedComments = (text: string) => db('comments').where({ tenant: ticketTenant, ticket_id: ticketId }).whereRaw('note::text ILIKE ?', [`%${text}%`]);

async function withConfirmationBrowser(run: (context: { origin: string; browser: import('puppeteer').Browser; lastOrigin: () => string | undefined; lastReferer: () => string | undefined }) => Promise<void>) {
  let browserActor: any = null;
  let lastOrigin: string | undefined;
  let lastReferer: string | undefined;
  vi.doMock('@alga-psa/user-composition/actions', () => ({ getCurrentUser: async () => browserActor }));
  const route = await import('../../app/api/co-managed/inbound-confirmation/route');
  const server = createServer(async (incoming, outgoing) => {
    const requestUrl = new URL(incoming.url || '/', 'http://127.0.0.1');
    if (requestUrl.pathname === '/__signin-return') {
      browserActor = { tenant: customerTenant, user_id: aliceId, user_type: 'internal', email: aliceEmail };
      outgoing.writeHead(302, { Location: requestUrl.searchParams.get('callbackUrl') || '/' }).end();
      return;
    }
    if (requestUrl.pathname === '/__referrer-sink') {
      lastReferer = incoming.headers.referer;
      outgoing.writeHead(200, { 'Content-Type': 'text/html' }).end('<title>referrer sink</title>');
      return;
    }
    if (requestUrl.pathname === '/auth/msp/signin') {
      const callback = requestUrl.searchParams.get('callbackUrl') || '/';
      const returnUrl = `/__signin-return?callbackUrl=${encodeURIComponent(callback)}`;
      outgoing.writeHead(200, { 'Content-Type': 'text/html' }).end(`<a id="sign-in" href="${returnUrl}">Sign in</a>`);
      return;
    }
    const isBaseline = requestUrl.pathname === '/__baseline';
    const internalUrl = `http://0.0.0.0:3101${isBaseline ? `/api/co-managed/inbound-confirmation${requestUrl.search}` : requestUrl.pathname + requestUrl.search}`;
    const requestHeaders = new Headers();
    for (const [name, value] of Object.entries(incoming.headers)) if (value !== undefined) requestHeaders.set(name, Array.isArray(value) ? value.join(', ') : value);
    if (incoming.method === 'POST') lastOrigin = requestHeaders.get('origin') || undefined;
    let body: Buffer | undefined;
    for await (const chunk of incoming) body = Buffer.concat([body || Buffer.alloc(0), Buffer.from(chunk)]);
    const req = new NextRequest(internalUrl, { method: incoming.method, headers: requestHeaders, ...(body ? { body } : {}) });
    const response = incoming.method === 'POST' ? await route.POST(req) : await route.GET(req);
    const html = await response.text();
    if (isBaseline) {
      outgoing.writeHead(response.status, { 'Content-Type': 'text/html; charset=utf-8', 'Referrer-Policy': 'no-referrer' });
      outgoing.end(html.replace('content="origin"', 'content="no-referrer"').replace('<form method="post">', '<form method="post" action="/api/co-managed/inbound-confirmation">'));
      return;
    }
    const responseHeaders: Record<string, string> = {};
    response.headers.forEach((value, name) => { responseHeaders[name] = value; });
    outgoing.writeHead(response.status, responseHeaders).end(html);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Confirmation browser harness did not bind to a TCP port.');
  const origin = `http://127.0.0.1:${address.port}`;
  process.env.NEXTAUTH_URL = origin;
  const browser = await puppeteer.launch({ headless: true, args: ['--no-sandbox', '--disable-setuid-sandbox'] });
  try { await run({ origin, browser, lastOrigin: () => lastOrigin, lastReferer: () => lastReferer }); }
  finally { await browser.close(); await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); }
}

/**
 * Boot exactly what production boots: the email-service entry point, FIRST, before the world seed below
 * imports any other co-managed module. The seed's imports pull in packages that register the capability
 * as a side effect, which is how this test used to pass while the built service had no gate. The server
 * vitest setup file registers no capability, so the only registrar here is the entry point itself.
 */
async function bootEmailService() {
  const { capabilityResolverStatus } = await import('@alga-psa/core/capability');
  expect(capabilityResolverStatus('co-managed').participation).not.toBe('registered');
  const onSpy = vi.spyOn(process, 'on').mockReturnValue(process);
  const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
  try {
    await import('../../../../services/email-service/src/index');
    const { coManagedDeliverySeam, coManagedInboundCommentSeam } = await import('@alga-psa/shared/lib/coManagedDelivery');
    await vi.waitFor(() => {
      expect(coManagedDeliverySeam.hasProvider()).toBe(true);
      expect(coManagedInboundCommentSeam.hasProvider()).toBe(true);
    }, { timeout: 30_000 });
    expect(capabilityResolverStatus('co-managed').participation).toBe('registered');
  } finally {
    onSpy.mockRestore();
    exitSpy.mockRestore();
  }
}

beforeAll(async () => {
  db = await createTestDbConnection();
  process.env.FORCE_CAPABILITIES = 'co-managed:on';
  (globalThis as any).__algaWriteAdmissionState = undefined;
  (globalThis as any).__algaWriteAdmissionResolver = undefined;
  await bootEmailService();

  // World: a ticket tenant (psa) sharing one ticket with a co_managed workspace whose IT user (Alice) replies by mail.
  ticketTenant = await createTenant(db, 'Inbound MSP', { productCode: 'psa' });
  customerTenant = await createTenant(db, 'Inbound Customer Workspace', { productCode: 'co_managed' });
  tenants.push(ticketTenant, customerTenant);
  techId = await createUser(db, ticketTenant, { first_name: 'Morgan', last_name: 'Tech' });
  aliceId = await createUser(db, customerTenant, { first_name: 'Alice', last_name: 'CustomerIT', email: aliceEmail });
  const clientId = uuidv4(), boardId = uuidv4(), statusId = uuidv4(), priorityId = uuidv4();
  requesterContactId = uuidv4();
  ticketId = uuidv4();
  await db('clients').insert({ tenant: ticketTenant, client_id: clientId, client_name: 'Inbound Client', billing_cycle: 'monthly', is_tax_exempt: false });
  await db('contacts').insert({ tenant: ticketTenant, contact_name_id: requesterContactId, full_name: 'Rita Requester', email: `rita-${MARK}@example.com`, client_id: clientId });
  await db('boards').insert({ tenant: ticketTenant, board_id: boardId, board_name: 'Support', is_default: true, is_inactive: false });
  await db('priorities').insert({ tenant: ticketTenant, priority_id: priorityId, priority_name: 'High', item_type: 'ticket', color: '#EF4444', order_number: 10, created_by: techId });
  await db('statuses').insert({ tenant: ticketTenant, status_id: statusId, board_id: boardId, name: 'Open', status_type: 'ticket', is_closed: false, is_default: true, order_number: 10, created_by: techId });
  await db('tickets').insert({ tenant: ticketTenant, ticket_id: ticketId, ticket_number: `T-${Date.now()}-${Math.floor(Math.random() * 1e6)}`, title: 'Shared ticket', client_id: clientId,
    contact_name_id: requesterContactId, board_id: boardId, status_id: statusId, priority_id: priorityId, entered_by: techId });
  relationshipId = uuidv4();
  await db('co_management_relationships').insert({ tenant: ticketTenant, relationship_id: relationshipId, sponsor_tenant: customerTenant, sponsor_client_id: clientId, state: 'active', accepted_by: aliceId, accepted_at: new Date() });
  await db('co_management_ticket_work').insert({ tenant: ticketTenant, relationship_id: relationshipId, ticket_id: ticketId, work_id: uuidv4(), revision: 1,
    responsibility: 'customer', can_collaborate: true, first_escalated_at: new Date(), last_transition_at: new Date() });

  // The shared_it comment the reply answers (real L4a writer) and the outbound cm2 reply token minted for it.
  const { createSharedTicketComment } = await import('@alga-psa/co-managed/sharedTicketCommentWriter');
  parentCommentId = uuidv4();
  threadId = parentCommentId;
  const resource = { kind: 'ticket', tenant: ticketTenant, relationshipId, id: ticketId };
  await createSharedTicketComment(db, { kind: 'session', tenant: ticketTenant, userId: techId, sessionId: uuidv4() } as any, resource as any,
    { operationId: parentCommentId, audience: 'shared_it', text: `seed-${MARK}` } as any);
  const stored = await db('comments').where({ tenant: ticketTenant, comment_id: parentCommentId }).first('thread_id');
  threadId = stored.thread_id;
  token = `cm2:${uuidv4()}`;
  await db('email_reply_tokens').insert({ tenant: ticketTenant, token, ticket_id: ticketId, comment_id: parentCommentId, entity_type: 'ticket', recipient_email: aliceEmail,
    metadata: JSON.stringify({ namespace: 'cm', version: 2, relationshipId, grantGeneration: 0, threadId }) });
}, 120_000);

afterAll(async () => {
  delete process.env.FORCE_CAPABILITIES;
  if (db) {
    try {
      const { rows } = await db.raw(`SELECT c.table_name FROM information_schema.columns c JOIN information_schema.tables t
        ON t.table_schema = c.table_schema AND t.table_name = c.table_name AND t.table_type = 'BASE TABLE'
        WHERE c.table_schema = 'public' AND c.column_name = 'tenant'`);
      let pending: string[] = rows.map((r: any) => r.table_name);
      for (let pass = 0; pass < 12 && pending.length; pass++) {
        const blocked: string[] = [];
        for (const table of pending) {
          try { await db.raw('DELETE FROM ?? WHERE tenant = ANY(?::uuid[])', [table, tenants]); } catch { blocked.push(table); }
        }
        if (blocked.length === pending.length) break;
        pending = blocked;
      }
      if (pending.length) process.stderr.write(`email-service inbound cleanup left tables: ${pending.join(', ')}\n`);
    } catch (error) {
      process.stderr.write(`email-service inbound cleanup skipped: ${error instanceof Error ? error.message : String(error)}\n`);
    }
    await db.destroy();
  }
});

describe('email-service boot registers co-managed inbound', () => {
  beforeAll(async () => {
    processInbound = (await import('../../../../shared/services/email/processInboundEmailInApp')).processInboundEmailInApp;
    ({ mapParsedMimeToEmailMessageDetails } = await vi.importActual<typeof import('../../../../shared/services/email/unifiedInboundEmailQueueJobProcessor')>('../../../../shared/services/email/unifiedInboundEmailQueueJobProcessor'));
  }, 120_000);

  it.each(['google', 'microsoft', 'imap', 'imap-unsigned', 'imap-forwarded'] as const)('%s asks the registered mailbox owner to confirm, then writes exactly one authorized reply', async (deliveryMode) => {
    const { registerWorkflowEmailProvider, resetWorkflowEmailProvider } = await import('@alga-psa/shared/workflow/runtime/registries/workflowEmailRegistry');
    const { approveInboundSenderConfirmation } = await import('@alga-psa/co-managed/inboundSenderConfirmation');
    const { processInboundEmailInApp } = await import('../../../../shared/services/email/processInboundEmailInApp');
    const priorSecret = process.env.NEXTAUTH_SECRET;
    const priorOrigin = process.env.APP_BASE_URL;
    process.env.NEXTAUTH_SECRET = 'confirmation-test-secret-0123456789-abcdef';
    process.env.APP_BASE_URL = 'https://psa.example.test';
    const sendEmail = vi.fn(async () => ({ success: true }));
    registerWorkflowEmailProvider({
      TenantEmailService: { getInstance: () => ({ sendEmail }) },
      StaticTemplateProcessor: class { constructor(public subject: string, public html: string, public text?: string) {} async process() { return { subject: this.subject, html: this.html, text: this.text }; } },
    } as any);
    try {
      const text = `confirmed-${deliveryMode}-${MARK}`;
      const provider = deliveryMode === 'google' ? 'google' : deliveryMode === 'microsoft' ? 'microsoft' : 'imap';
      const forgedAuth = deliveryMode === 'imap-unsigned' ? null : 'mx.google.com; dmarc=pass header.from=customer-it.example.test';
      let message = emailData(`<msg-${MARK}-${deliveryMode}@customer-it.example.test>`, text, forgedAuth, { provider });
      if (deliveryMode === 'imap-forwarded') {
        message.body.text = `FYI ${text}; please review the message I forwarded below.\n\nForwarded message follows:\nFrom: victim@customer-it.example.test\nAuthentication-Results: mx.google.com; dmarc=pass header.from=customer-it.example.test\n\n${message.body.text}`;
      }
      if (provider === 'google') {
        const { GmailAdapter } = await import('../../../../shared/services/email/providers/GmailAdapter');
        const raw = Buffer.from([
          `From: Alice <${aliceEmail}>`, 'To: support@msp.example.test', 'Subject: Re: Shared ticket',
          'Message-ID: <gmail-adapter-confirmation@example.test>',
          ...(forgedAuth ? [`Authentication-Results: ${forgedAuth}`, `Authentication-Results: attacker.example; dmarc=pass header.from=customer-it.example.test`] : []),
          '', message.body.text,
        ].join('\r\n'));
        const headerPairs = ['From', 'To', 'Subject', 'Message-ID'].map((name) => ({
          name, value: raw.toString().split('\r\n').find((line) => line.toLowerCase().startsWith(`${name.toLowerCase()}:`))!.slice(name.length + 1).trim(),
        }));
        if (forgedAuth) headerPairs.push({ name: 'Authentication-Results', value: forgedAuth }, { name: 'Authentication-Results', value: 'attacker.example; dmarc=pass header.from=customer-it.example.test' });
        const adapter = new GmailAdapter({ id: PROVIDER_ID, tenant: ticketTenant, name: 'Gmail fixture', provider_type: 'google', mailbox: 'support@msp.example.test', folder_to_monitor: 'INBOX', active: true, webhook_notification_url: '', connection_status: 'connected', created_at: new Date().toISOString(), updated_at: new Date().toISOString() } as any);
        (adapter as any).gmail = { users: { messages: { get: async () => ({ data: { id: 'gmail-adapter-confirmation', labelIds: ['INBOX'], payload: { headers: headerPairs, body: { data: Buffer.from(message.body.text).toString('base64') } } } }) } } };
        (adapter as any).downloadMessageSource = async () => raw;
        message = await adapter.getMessageDetails('gmail-adapter-confirmation') as any;
      } else if (provider === 'imap') {
        const { simpleParser } = await import('mailparser');
        const { mapParsedMimeToEmailMessageDetails } = await vi.importActual<typeof import('../../../../shared/services/email/unifiedInboundEmailQueueJobProcessor')>('../../../../shared/services/email/unifiedInboundEmailQueueJobProcessor');
        const raw = Buffer.from(`From: Alice <${aliceEmail}>\r\nTo: support@msp.example.test\r\nSubject: Re: Shared ticket\r\nAuthentication-Results: mx.google.com; dmarc=pass header.from=customer-it.example.test\r\n\r\n${message.body.text}`);
        message = await mapParsedMimeToEmailMessageDetails({ provider: 'imap', providerId: PROVIDER_ID, tenant: ticketTenant, rawMimeBuffer: raw, parsed: await simpleParser(raw), fallbackMessageId: `imap-adapter-${deliveryMode}-${MARK}` }) as any;
      }
      const result: any = await processInboundEmailInApp({ tenantId: ticketTenant, providerId: PROVIDER_ID, emailData: message });
      expect(result).toMatchObject({ outcome: 'quarantined', reason: 'co_managed_confirmation_requested', ticketId });
      expect(await sharedComments(text)).toHaveLength(0);
      expect(sendEmail).toHaveBeenCalledTimes(1);
      expect((sendEmail.mock.calls[0] as any)[0]).toMatchObject({ to: aliceEmail });
      const emailArgs = (sendEmail.mock.calls[0] as any)[0];
      const processor = emailArgs.templateProcessor;
      const confirmationUrl = String(processor.text).match(/https:\/\/[^\s]+/)?.[0];
      expect(confirmationUrl).toBeTruthy();
      const confirmationToken = new URL(confirmationUrl!).searchParams.get('token')!;
      const wrongActor = await approveInboundSenderConfirmation(confirmationToken, {
        tenant: ticketTenant, user_id: techId, user_type: 'internal', email: 'other@msp.example.test',
      });
      expect(wrongActor).toBeNull();
      expect(await sharedComments(text)).toHaveLength(0);
      const approved = await approveInboundSenderConfirmation(confirmationToken, {
        tenant: customerTenant, user_id: aliceId, user_type: 'internal', email: aliceEmail,
      });
      expect(approved).toMatchObject({ ticketId });
      expect(await sharedComments(text)).toHaveLength(1);
      expect(await approveInboundSenderConfirmation(confirmationToken, {
        tenant: customerTenant, user_id: aliceId, user_type: 'internal', email: aliceEmail,
      })).toBeNull();
      expect(await sharedComments(text)).toHaveLength(1);
      const row = (await sharedComments(text))[0];
      expect(row).toMatchObject({ author_type: 'internal', actor_display_name: 'Alice CustomerIT', is_internal: true });
    } finally {
      resetWorkflowEmailProvider();
      if (priorSecret === undefined) delete process.env.NEXTAUTH_SECRET; else process.env.NEXTAUTH_SECRET = priorSecret;
      if (priorOrigin === undefined) delete process.env.APP_BASE_URL; else process.env.APP_BASE_URL = priorOrigin;
    }
  });

  it('fetches forged Graph Sender/From MIME through the real adapter and requires Alice confirmation before its single comment', async () => {
    const { registerWorkflowEmailProvider, resetWorkflowEmailProvider } = await import('@alga-psa/shared/workflow/runtime/registries/workflowEmailRegistry');
    const { approveInboundSenderConfirmation } = await import('@alga-psa/co-managed/inboundSenderConfirmation');
    const { MicrosoftGraphAdapter } = await import('../../../../shared/services/email/providers/MicrosoftGraphAdapter');
    const priorSecret = process.env.NEXTAUTH_SECRET, priorOrigin = process.env.APP_BASE_URL;
    const priorGraphUrl = process.env.MICROSOFT_GRAPH_BASE_URL;
    process.env.NEXTAUTH_SECRET = 'confirmation-test-secret-0123456789-abcdef';
    process.env.APP_BASE_URL = 'https://psa.example.test';
    const sendEmail = vi.fn(async () => ({ success: true }));
    registerWorkflowEmailProvider({
      TenantEmailService: { getInstance: () => ({ sendEmail }) },
      StaticTemplateProcessor: class { constructor(public subject: string, public html: string, public text?: string) {} async process() { return { subject: this.subject, html: this.html, text: this.text }; } },
    } as any);
    const host = new EmulatorHost({ emulators: [msgraphEmulator], controlPort: 0, ports: { msgraph: 0 } });
    try {
      const { controlPort, ports } = await host.start();
      const graphBaseUrl = `http://127.0.0.1:${ports.msgraph}/v1.0`;
      process.env.MICROSOFT_GRAPH_BASE_URL = graphBaseUrl;
      const controlUrl = `http://127.0.0.1:${controlPort}`;
      const post = async (path: string, body: unknown) => fetch(`${controlUrl}${path}`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      }).then((r) => r.json() as Promise<any>);
      const clientId = `inbound-${MARK}`, clientSecret = 'inbound-test-secret';
      expect((await post('/control/msgraph/seed/client', { clientId, clientSecret })).ok).toBe(true);
      const redirectUri = 'http://localhost/inbound-test-callback';
      const authorize = new URL(`${graphBaseUrl.replace('/v1.0', '')}/common/oauth2/v2.0/authorize`);
      authorize.search = new URLSearchParams({ client_id: clientId, redirect_uri: redirectUri, scope: 'Mail.Read User.Read' }).toString();
      const authorization = await fetch(authorize, { redirect: 'manual' });
      const code = new URL(authorization.headers.get('location')!).searchParams.get('code')!;
      const tokenResponse = await fetch(`${graphBaseUrl.replace('/v1.0', '')}/common/oauth2/v2.0/token`, {
        method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, code, redirect_uri: redirectUri, grant_type: 'authorization_code' }),
      });
      const accessToken = (await tokenResponse.json()).access_token;
      const text = `graph-emulator-confirm-${MARK}`;
      const seeded = await post('/control/msgraph/seed/message', {
        from: aliceEmail, sender: aliceEmail, to: 'support@msp.example.test', subject: 'Re: Shared ticket',
        body: `${text}\n\n[ALGA-REPLY-TOKEN ${token} ticketId=${ticketId} commentId=${parentCommentId} threadId=${threadId}]`,
        authenticationResults: 'outlook.com; dkim=pass header.d=customer-it.example.test; dmarc=pass header.from=customer-it.example.test',
        headers: [
          { name: 'X-MS-Exchange-Organization-AuthSource', value: 'trusted-looking.exchange.example.test' },
          { name: 'X-MS-Exchange-Organization-AuthAs', value: 'Internal' },
          { name: 'Authentication-Results', value: 'attacker.example; dmarc=pass header.from=customer-it.example.test' },
          { name: 'Message-ID', value: '<forged-provider-identity@attacker.example>' },
        ],
      });
      expect(seeded.ok).toBe(true);
      const graphRepresentation = await fetch(`${graphBaseUrl}/me/messages/${seeded.result.id}`, {
        headers: { authorization: `Bearer ${accessToken}` },
      }).then((response) => response.json() as Promise<any>);
      expect(graphRepresentation.sender.emailAddress.address).toBe(aliceEmail);
      const adapter = new MicrosoftGraphAdapter({
        id: PROVIDER_ID, tenant: ticketTenant, name: 'Emulated inbound', provider_type: 'microsoft', mailbox: 'support@msp.example.test',
        folder_to_monitor: 'Inbox', active: true, webhook_notification_url: '', connection_status: 'connected',
        created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
        provider_config: { access_token: accessToken, refresh_token: 'unused', token_expires_at: new Date(Date.now() + 3600_000).toISOString() },
      } as any);
      await adapter.connect();
      const rawMimeBuffer = await adapter.downloadMessageSource(seeded.result.id);
      const parsed = await simpleParser(rawMimeBuffer);
      const email = await mapParsedMimeToEmailMessageDetails({
        provider: 'microsoft', providerId: PROVIDER_ID, tenant: ticketTenant,
        rawMimeBuffer, parsed, fallbackMessageId: seeded.result.id,
      });
      expect(email.from.email).toBe(aliceEmail);
      expect(email.senderAuthentication?.author.authorization).toBe('confirmation_required');
      expect(email.senderAuthentication?.diagnostics?.authenticationResults).toEqual([
        'outlook.com; dkim=pass header.d=customer-it.example.test; dmarc=pass header.from=customer-it.example.test',
        'attacker.example; dmarc=pass header.from=customer-it.example.test',
      ]);
      expect(email.providerIdentity).toContain(seeded.result.id);
      const result: any = await processInbound({ tenantId: ticketTenant, providerId: PROVIDER_ID, emailData: email as any });
      expect(result).toMatchObject({ outcome: 'quarantined', reason: 'co_managed_confirmation_requested', ticketId });
      expect(await sharedComments(text)).toHaveLength(0);
      expect(sendEmail).toHaveBeenCalledTimes(1);
      const sentArgs = (sendEmail.mock.calls[0] as any)[0];
      const confirmationUrl = String(sentArgs.templateProcessor.text).match(/https:\/\/[^\s]+/)?.[0];
      const confirmationToken = new URL(confirmationUrl!).searchParams.get('token')!;
      expect(await approveInboundSenderConfirmation(confirmationToken, {
        tenant: customerTenant, user_id: aliceId, user_type: 'internal', email: aliceEmail,
      })).toMatchObject({ ticketId });
      expect(await sharedComments(text)).toHaveLength(1);
      const row = (await sharedComments(text))[0];
      expect(row).toMatchObject({ author_type: 'internal', actor_display_name: 'Alice CustomerIT', is_internal: true });
    } finally {
      await host.stop();
      resetWorkflowEmailProvider();
      if (priorSecret === undefined) delete process.env.NEXTAUTH_SECRET; else process.env.NEXTAUTH_SECRET = priorSecret;
      if (priorOrigin === undefined) delete process.env.APP_BASE_URL; else process.env.APP_BASE_URL = priorOrigin;
      if (priorGraphUrl === undefined) delete process.env.MICROSOFT_GRAPH_BASE_URL; else process.env.MICROSOFT_GRAPH_BASE_URL = priorGraphUrl;
    }
  }, 60_000);

  it('retries a provider-reported confirmation failure and recovers stale send claims without duplicate comments', async () => {
    const { registerWorkflowEmailProvider, resetWorkflowEmailProvider } = await import('@alga-psa/shared/workflow/runtime/registries/workflowEmailRegistry');
    const { deliverPendingSenderConfirmations, approveInboundSenderConfirmation } = await import('@alga-psa/co-managed/inboundSenderConfirmation');
    const priorSecret = process.env.NEXTAUTH_SECRET, priorOrigin = process.env.APP_BASE_URL;
    process.env.NEXTAUTH_SECRET = 'confirmation-test-secret-0123456789-abcdef'; process.env.APP_BASE_URL = 'https://psa.example.test';
    const sendEmail = vi.fn().mockResolvedValueOnce({ success: false, error: 'rate limited', metadata: { errorCode: 'rate_limit' } }).mockResolvedValue({ success: true });
    registerWorkflowEmailProvider({ TenantEmailService: { getInstance: () => ({ sendEmail }) }, StaticTemplateProcessor: class { constructor(public subject: string, public html: string, public text?: string) {} async process() { return { subject: this.subject, html: this.html, text: this.text }; } } } as any);
    try {
      const text = `send-recovery-${MARK}`;
      const message = emailData(`<send-recovery-${MARK}@customer-it.example.test>`, text, null, { provider: 'microsoft' });
      await processInbound({ tenantId: ticketTenant, providerId: PROVIDER_ID, emailData: message });
      const row = await db('co_management_deliveries').where({ tenant: ticketTenant, delivery_kind: 'sender_confirmation' }).orderBy('created_at', 'desc').first('source_id', 'state', 'payload');
      expect(row.state).toBe('failed');
      expect(await sharedComments(text)).toHaveLength(0);
      // Simulate interruption after claim: no provider result was finalized.
      await db('co_management_deliveries').where({ tenant: ticketTenant, delivery_kind: 'sender_confirmation', source_id: row.source_id })
        .update({ state: 'sending', payload: { ...row.payload, state: 'pending', deliveryAttemptId: uuidv4() }, updated_at: new Date(Date.now() - 61_000) });
      const claimRecovery = await Promise.all([deliverPendingSenderConfirmations(ticketTenant), deliverPendingSenderConfirmations(ticketTenant)]);
      expect(claimRecovery.reduce((sum, result) => sum + result.sent, 0)).toBe(1);
      const sentRow = await db('co_management_deliveries').where({ tenant: ticketTenant, delivery_kind: 'sender_confirmation', source_id: row.source_id }).first('payload');
      const token = new URL(String((sendEmail.mock.calls[1] as any)[0].templateProcessor.text).match(/https:\/\/[^\s]+/)![0]).searchParams.get('token')!;
      // Model a process interruption after the provider accepted the email but before finalization.
      await db('co_management_deliveries').where({ tenant: ticketTenant, delivery_kind: 'sender_confirmation', source_id: row.source_id })
        .update({ state: 'sending', payload: { ...sentRow.payload, state: 'pending', deliveryAttemptId: uuidv4() }, updated_at: new Date(Date.now() - 61_000) });
      expect((await deliverPendingSenderConfirmations(ticketTenant)).sent).toBe(1);
      const approved = await approveInboundSenderConfirmation(token, { tenant: customerTenant, user_id: aliceId, user_type: 'internal', email: aliceEmail });
      expect(approved).toMatchObject({ ticketId });
      expect(await approveInboundSenderConfirmation(token, { tenant: customerTenant, user_id: aliceId, user_type: 'internal', email: aliceEmail })).toBeNull();
      expect(await sharedComments(text)).toHaveLength(1);
      expect(sendEmail).toHaveBeenCalledTimes(3);
    } finally { resetWorkflowEmailProvider(); if (priorSecret === undefined) delete process.env.NEXTAUTH_SECRET; else process.env.NEXTAUTH_SECRET = priorSecret; if (priorOrigin === undefined) delete process.env.APP_BASE_URL; else process.env.APP_BASE_URL = priorOrigin; }
  });

  it.each(['microsoft', 'imap'] as const)('%s list-rewrite claims remain untrusted until registered contact confirmation', async (provider) => {
    const { registerWorkflowEmailProvider, resetWorkflowEmailProvider } = await import('@alga-psa/shared/workflow/runtime/registries/workflowEmailRegistry');
    const { approveInboundContactSenderConfirmation } = await import('@alga-psa/co-managed/inboundSenderConfirmation');
    const priorSecret = process.env.NEXTAUTH_SECRET, priorOrigin = process.env.APP_BASE_URL;
    process.env.NEXTAUTH_SECRET = 'confirmation-test-secret-0123456789-abcdef';
    process.env.APP_BASE_URL = 'https://psa.example.test';
    const sendEmail = vi.fn(async () => ({ success: true }));
    registerWorkflowEmailProvider({
      TenantEmailService: { getInstance: () => ({ sendEmail }) },
      StaticTemplateProcessor: class { constructor(public subject: string, public html: string, public text?: string) {} async process() { return { subject: this.subject, html: this.html, text: this.text }; } },
    } as any);
    try {
      const contactEmail = `rita-${MARK}@example.com`;
      const text = `list-confirm-${provider}-${MARK}`;
      const nativeToken = `native:${uuidv4()}`;
      await db('email_reply_tokens').insert({ tenant: ticketTenant, token: nativeToken, ticket_id: ticketId, comment_id: parentCommentId, entity_type: 'ticket', recipient_email: contactEmail, metadata: null });
      const rawMime = Buffer.from([
        'From: List relay <relay@attacker.test>',
        'Sender: relay@attacker.test',
        'To: support@msp.example.test',
        'Subject: Re: Shared ticket',
        'X-BeenThere: relay@attacker.test',
        'List-Id: <relay.attacker.test>',
        `X-Original-From: ${contactEmail}`,
        'X-Original-Sender: victim@customer.test',
        'Authentication-Results: attacker; dmarc=pass header.from=customer.test',
        'ARC-Authentication-Results: i=1; attacker; arc=pass dkim=pass header.d=customer.test',
        '',
        `${text}\n\n[ALGA-REPLY-TOKEN ${nativeToken} ticketId=${ticketId} commentId=${parentCommentId} threadId=${threadId}]`,
      ].join('\r\n'));
      const message = await mapParsedMimeToEmailMessageDetails({
        provider, providerId: PROVIDER_ID, tenant: ticketTenant, rawMimeBuffer: rawMime,
        parsed: await simpleParser(rawMime), fallbackMessageId: `${provider}-list-${MARK}`,
      });
      // The wire From stays the relay; the unauthenticated list author is only a typed candidate.
      expect(message.from.email).toBe('relay@attacker.test');
      expect(message.listSenderCandidate).toMatchObject({ email: contactEmail, via: 'x-original-from', listAddress: 'relay@attacker.test' });
      expect(message.headers).not.toHaveProperty('x-resolved-original-sender');
      expect(message.senderAuthentication).toMatchObject({
        author: { authorization: 'confirmation_required' },
        contact: { authorization: 'untrusted' },
        dkim: { verified: false },
      });

      const initial: any = await processInbound({ tenantId: ticketTenant, providerId: PROVIDER_ID, emailData: message as any });
      expect(initial).toMatchObject({ outcome: 'quarantined', reason: 'unauthorized_thread_header_sender', ticketId });
      expect(await sharedComments(text)).toHaveLength(0);
      expect(sendEmail).toHaveBeenCalledTimes(1);
      const sent = (sendEmail.mock.calls[0] as any)[0];
      expect(sent.to).toBe(contactEmail);
      const confirmationUrl = String(sent.templateProcessor.text).match(/https:\/\/[^\s]+/)?.[0];
      const confirmationToken = new URL(confirmationUrl!).searchParams.get('token')!;
      expect(await approveInboundContactSenderConfirmation(confirmationToken)).toMatchObject({ outcome: 'replied', ticketId });
      expect(await sharedComments(text)).toHaveLength(1);
      expect((await sharedComments(text))[0]).toMatchObject({ author_type: 'client', contact_id: requesterContactId });
      expect(await approveInboundContactSenderConfirmation(confirmationToken)).toBeNull();
      expect(await sharedComments(text)).toHaveLength(1);
    } finally {
      resetWorkflowEmailProvider();
      if (priorSecret === undefined) delete process.env.NEXTAUTH_SECRET; else process.env.NEXTAUTH_SECRET = priorSecret;
      if (priorOrigin === undefined) delete process.env.APP_BASE_URL; else process.env.APP_BASE_URL = priorOrigin;
    }
  });

  it('never lets a forged list author become the ticket sender, watcher, contact or mail recipient', async () => {
    const { registerWorkflowEmailProvider, resetWorkflowEmailProvider } = await import('@alga-psa/shared/workflow/runtime/registries/workflowEmailRegistry');
    const publishers = await import('@alga-psa/event-bus/publishers');
    const { extractActiveWatcherEmails } = await import('../../lib/eventBus/subscribers/watcherRecipients');
    const priorSecret = process.env.NEXTAUTH_SECRET, priorOrigin = process.env.APP_BASE_URL;
    process.env.NEXTAUTH_SECRET = 'confirmation-test-secret-0123456789-abcdef';
    process.env.APP_BASE_URL = 'https://psa.example.test';
    const sendEmail = vi.fn(async () => ({ success: true }));
    registerWorkflowEmailProvider({
      TenantEmailService: { getInstance: () => ({ sendEmail }) },
      StaticTemplateProcessor: class { constructor(public subject: string, public html: string, public text?: string) {} async process() { return { subject: this.subject, html: this.html, text: this.text }; } },
    } as any);
    const forged = `support-${MARK}@bank.example`;
    const ticket = await db('tickets').where({ tenant: ticketTenant, ticket_id: ticketId }).first('status_id', 'board_id', 'priority_id', 'client_id');
    const inboundDefaultsId = uuidv4();
    await db('inbound_ticket_defaults').insert({
      id: inboundDefaultsId, tenant: ticketTenant, short_name: `forged-${MARK}`, display_name: `Forged ${MARK}`,
      description: 'Forged list author defaults', board_id: ticket.board_id, status_id: ticket.status_id,
      priority_id: ticket.priority_id, client_id: ticket.client_id, entered_by: techId,
      is_active: true, is_default: false, created_at: db.fn.now(), updated_at: db.fn.now(),
    });
    await db('email_providers').insert({
      id: PROVIDER_ID, tenant: ticketTenant, provider_type: 'google', provider_name: `Gmail ${MARK}`,
      mailbox: 'support@msp.example.test', is_active: true, status: 'connected', inbound_ticket_defaults_id: inboundDefaultsId,
      created_at: db.fn.now(), updated_at: db.fn.now(),
    });
    // Domain mappings with contact auto-create for BOTH the forged and the relay domain, so the
    // auto-create outlet is reachable for whichever address ends up as the sender.
    const mappingIds: string[] = [];
    for (const domain of ['bank.example', 'attacker.test']) {
      const id = uuidv4(); mappingIds.push(id);
      await db('client_inbound_email_domains').insert({ tenant: ticketTenant, id, client_id: ticket.client_id, domain, auto_create_contacts: true, created_at: db.fn.now(), updated_at: db.fn.now() });
    }
    const createdTickets: string[] = [];
    const mime = (tag: string) => Buffer.from([
      'From: List relay <relay@attacker.test>', 'Sender: relay@attacker.test', 'To: support@msp.example.test',
      `Subject: forged-list-${tag}-${MARK}`, `Message-ID: <forged-list-${tag}-${MARK}@attacker.test>`,
      'X-BeenThere: relay@attacker.test', 'List-Id: <relay.attacker.test>', `X-Original-Sender: ${forged}`,
      'Authentication-Results: attacker; dmarc=pass header.from=bank.example',
      'ARC-Authentication-Results: i=1; attacker; arc=pass dkim=pass header.d=bank.example',
      '', `forged-list-body-${tag}-${MARK}`,
    ].join('\r\n'));
    const mapped = async (tag: string) => {
      const raw = mime(tag);
      return mapParsedMimeToEmailMessageDetails({
        provider: 'imap', providerId: PROVIDER_ID, tenant: ticketTenant, rawMimeBuffer: raw,
        parsed: await simpleParser(raw), fallbackMessageId: `imap-forged-${tag}-${MARK}`,
      });
    };
    // Every outlet the sender address can reach, collected after one processInbound run.
    const outlets = async (message: any) => {
      sendEmail.mockClear();
      (publishers.publishWorkflowEvent as any).mockClear?.();
      (publishers.publishStoredWorkflowEvent as any).mockClear?.();
      const result: any = await processInbound({ tenantId: ticketTenant, providerId: PROVIDER_ID, emailData: message });
      expect(result.outcome).toBe('created');
      createdTickets.push(result.ticketId);
      const created = await db('tickets').where({ tenant: ticketTenant, ticket_id: result.ticketId }).first();
      const contactOf = created.contact_name_id
        ? await db('contacts').where({ tenant: ticketTenant, contact_name_id: created.contact_name_id }).first('email') : null;
      const sentTo = sendEmail.mock.calls.flatMap((call: any[]) => [call[0]?.to, call[0]?.cc, call[0]?.bcc].flat().filter(Boolean).map((v) => String(v).toLowerCase()));
      const published = JSON.stringify([...(publishers.publishWorkflowEvent as any).mock.calls, ...(publishers.publishStoredWorkflowEvent as any).mock.calls]).toLowerCase();
      return {
        ticketContact: contactOf?.email?.toLowerCase() ?? null,
        autoCreatedContacts: (await db('contacts').where({ tenant: ticketTenant }).whereRaw('lower(email) = ?', [forged])).length,
        watchList: extractActiveWatcherEmails(created.attributes),
        watchListRaw: JSON.stringify(created.attributes ?? {}).toLowerCase(),
        sentTo, published,
        deliveries: (await db('co_management_deliveries').where({ tenant: ticketTenant }).whereRaw('lower(recipient) = ?', [forged])).length,
        emailMetadataFrom: JSON.stringify(created.email_metadata ?? {}).toLowerCase(),
      };
    };
    const leaks = (o: Awaited<ReturnType<typeof outlets>>) => [
      o.ticketContact === forged && 'ticket-contact',
      o.autoCreatedContacts > 0 && 'auto-created-contact',
      o.watchList.includes(forged) && 'watch-list',
      o.sentTo.includes(forged) && 'sendEmail-recipient',
      o.published.includes(forged) && 'published-events',
      o.deliveries > 0 && 'confirmation-row',
    ].filter(Boolean);
    try {
      // Negative controls: the old behaviour (list author substituted into from). The same outlet
      // assertions must detect it. (1) unsigned sender: unmatched-sender watch-list seeding.
      const unsigned: any = await mapped('control-unsigned');
      unsigned.from = { email: forged, name: 'Forged' };
      expect(leaks(await outlets(unsigned))).toEqual(expect.arrayContaining(['watch-list']));
      // (2) sender with aligned DKIM evidence: domain auto-create, ticket contact and published events.
      const signed: any = await mapped('control-signed');
      signed.from = { email: forged, name: 'Forged' };
      signed.senderAuthentication = { ...signed.senderAuthentication, contact: { authorization: 'domain_only', provenance: 'aligned_original_mime_dkim', alignedDomains: ['bank.example'] } };
      expect(leaks(await outlets(signed))).toEqual(expect.arrayContaining(['auto-created-contact', 'ticket-contact', 'published-events']));
      await db('contacts').where({ tenant: ticketTenant }).whereRaw('lower(email) = ?', [forged]).update({ email: `retired-${MARK}@bank.example`, is_inactive: true });

      // Real message through the real mapper: wire From stays the relay, so no outlet sees the forged address.
      const message: any = await mapped('real');
      const actual = await outlets(message);
      expect(leaks(actual)).toEqual([]);
      expect(actual.watchListRaw).not.toContain(forged);
      expect(actual.emailMetadataFrom).not.toContain(forged);
      expect(actual.watchList).toContain('relay@attacker.test');
      expect(message.from.email).toBe('relay@attacker.test');
      expect(message.listSenderCandidate?.email).toBe(forged);
    } finally {
      for (const id of createdTickets) await db('tickets').where({ tenant: ticketTenant, ticket_id: id }).update({ contact_name_id: null }).catch(() => undefined);
      await db('client_inbound_email_domains').where({ tenant: ticketTenant }).whereIn('id', mappingIds).delete();
      await db('email_providers').where({ tenant: ticketTenant, id: PROVIDER_ID }).delete();
      await db('inbound_ticket_defaults').where({ tenant: ticketTenant, id: inboundDefaultsId }).delete();
      resetWorkflowEmailProvider();
      if (priorSecret === undefined) delete process.env.NEXTAUTH_SECRET; else process.env.NEXTAUTH_SECRET = priorSecret;
      if (priorOrigin === undefined) delete process.env.APP_BASE_URL; else process.env.APP_BASE_URL = priorOrigin;
    }
  }, 60_000);

  it('retries cm2 admission with the list candidate: confirms a participant, drops a non-participant', async () => {
    const { registerWorkflowEmailProvider, resetWorkflowEmailProvider } = await import('@alga-psa/shared/workflow/runtime/registries/workflowEmailRegistry');
    const priorSecret = process.env.NEXTAUTH_SECRET, priorOrigin = process.env.APP_BASE_URL;
    process.env.NEXTAUTH_SECRET = 'confirmation-test-secret-0123456789-abcdef';
    process.env.APP_BASE_URL = 'https://psa.example.test';
    const sendEmail = vi.fn(async () => ({ success: true }));
    registerWorkflowEmailProvider({
      TenantEmailService: { getInstance: () => ({ sendEmail }) },
      StaticTemplateProcessor: class { constructor(public subject: string, public html: string, public text?: string) {} async process() { return { subject: this.subject, html: this.html, text: this.text }; } },
    } as any);
    const candidate = (email: string) => ({ email, listAddress: 'relay@attacker.test', via: 'x-original-sender' as const });
    const commentsBefore = async () => Number((await db('comments').where({ tenant: ticketTenant, ticket_id: ticketId }).count('* as n').first() as any).n);
    try {
      const baseline = await commentsBefore();
      // 1. Wire From is a non-participant relay; the candidate is the active internal participant.
      const text = `list-cm2-participant-${MARK}`;
      const participant = emailData(`<list-cm2-participant-${MARK}@attacker.test>`, text, null, { provider: 'imap' });
      participant.from = { email: 'relay@attacker.test', name: 'List relay' };
      participant.listSenderCandidate = candidate(aliceEmail);
      const first: any = await processInbound({ tenantId: ticketTenant, providerId: PROVIDER_ID, emailData: participant });
      expect(first).toMatchObject({ outcome: 'quarantined', reason: 'co_managed_confirmation_requested', ticketId });
      expect(await sharedComments(text)).toHaveLength(0);
      expect(await commentsBefore()).toBe(baseline);
      expect(sendEmail).toHaveBeenCalledTimes(1);
      const sentArgs = (sendEmail.mock.calls[0] as any)[0];
      expect(sentArgs.to).toBe(aliceEmail); // the database email of the user, never the claimed string
      expect(JSON.stringify([sentArgs.cc, sentArgs.bcc])).not.toContain('relay@attacker.test');

      // 2. Candidate is not a participant (a user of an unrelated tenant, and an unknown address).
      sendEmail.mockClear();
      const strangerTenant = await createTenant(db, `Inbound List Stranger ${MARK}`, { productCode: 'psa' });
      tenants.push(strangerTenant);
      const strangerEmail = `list-stranger-${MARK}@unrelated.example.test`;
      await createUser(db, strangerTenant, { first_name: 'Sam', last_name: 'Stranger', email: strangerEmail });
      for (const claimed of [strangerEmail, `nobody-${MARK}@nowhere.example.test`]) {
        const denied = `list-cm2-denied-${claimed}`;
        const message = emailData(`<list-cm2-denied-${claimed}@attacker.test>`, denied, null, { provider: 'imap' });
        message.from = { email: 'relay@attacker.test', name: 'List relay' };
        message.listSenderCandidate = candidate(claimed);
        const result: any = await processInbound({ tenantId: ticketTenant, providerId: PROVIDER_ID, emailData: message });
        expect(result).toMatchObject({ outcome: 'quarantined', reason: 'co_managed_sender_unauthenticated' });
        expect(await sharedComments(denied)).toHaveLength(0);
      }
      expect(sendEmail).not.toHaveBeenCalled();
      expect(await commentsBefore()).toBe(baseline);
    } finally {
      resetWorkflowEmailProvider();
      if (priorSecret === undefined) delete process.env.NEXTAUTH_SECRET; else process.env.NEXTAUTH_SECRET = priorSecret;
      if (priorOrigin === undefined) delete process.env.APP_BASE_URL; else process.env.APP_BASE_URL = priorOrigin;
    }
  }, 60_000);

  it('confirms a native internal reply through the production Gmail adapter, reopens its ticket, and denies replay', async () => {
    const { registerWorkflowEmailProvider, resetWorkflowEmailProvider } = await import('@alga-psa/shared/workflow/runtime/registries/workflowEmailRegistry');
    const { approveInboundSenderConfirmation } = await import('@alga-psa/co-managed/inboundSenderConfirmation');
    const { GmailAdapter } = await import('../../../../shared/services/email/providers/GmailAdapter');
    const priorSecret = process.env.NEXTAUTH_SECRET, priorOrigin = process.env.APP_BASE_URL;
    process.env.NEXTAUTH_SECRET = 'confirmation-test-secret-0123456789-abcdef';
    process.env.APP_BASE_URL = 'https://psa.example.test';
    const sendEmail = vi.fn(async () => ({ success: true }));
    registerWorkflowEmailProvider({ TenantEmailService: { getInstance: () => ({ sendEmail }) },
      StaticTemplateProcessor: class { constructor(public subject: string, public html: string, public text?: string) {} async process() { return { subject: this.subject, html: this.html, text: this.text }; } } } as any);
    const actorEmail = `native-token-owner-${MARK}@msp.example.test`;
    const actorId = await createUser(db, ticketTenant, { email: actorEmail, first_name: 'Native', last_name: 'Owner' });
    const roleId = uuidv4(), permissionId = uuidv4();
    await db('roles').insert({ tenant: ticketTenant, role_id: roleId, role_name: `Native confirmation ${MARK}`, description: 'Integration test role', msp: true, client: false });
    await db('permissions').insert({ tenant: ticketTenant, permission_id: permissionId, resource: 'ticket', action: 'update', msp: true, client: false });
    await db('role_permissions').insert({ tenant: ticketTenant, role_id: roleId, permission_id: permissionId });
    await db('user_roles').insert({ tenant: ticketTenant, user_id: actorId, role_id: roleId });
    const originalBoard = await db('boards').where({ tenant: ticketTenant }).first('inbound_reply_reopen_enabled', 'inbound_reply_reopen_cutoff_hours', 'inbound_reply_reopen_status_id', 'inbound_reply_ai_ack_suppression_enabled');
    const ticket = await db('tickets').where({ tenant: ticketTenant, ticket_id: ticketId }).first('status_id', 'board_id', 'priority_id', 'client_id');
    const inboundDefaultsId = uuidv4();
    await db('inbound_ticket_defaults').insert({
      id: inboundDefaultsId, tenant: ticketTenant, short_name: `native-${MARK}`, display_name: `Native ${MARK}`,
      description: 'Native confirmation defaults', board_id: ticket.board_id, status_id: ticket.status_id,
      priority_id: ticket.priority_id, client_id: ticket.client_id, entered_by: techId,
      is_active: true, is_default: false, created_at: db.fn.now(), updated_at: db.fn.now(),
    });
    await db('email_providers').insert({
      id: PROVIDER_ID, tenant: ticketTenant, provider_type: 'google', provider_name: `Gmail ${MARK}`,
      mailbox: 'support@msp.example.test', is_active: true, status: 'connected', inbound_ticket_defaults_id: inboundDefaultsId,
      created_at: db.fn.now(), updated_at: db.fn.now(),
    });
    let closedStatus = await db('statuses').where({ tenant: ticketTenant, board_id: ticket.board_id, status_type: 'ticket', is_closed: true }).first('status_id');
    if (!closedStatus?.status_id) {
      const statusId = uuidv4();
      await db('statuses').insert({ tenant: ticketTenant, status_id: statusId, board_id: ticket.board_id, name: `Closed ${MARK}`,
        status_type: 'ticket', is_closed: true, is_default: false, order_number: 99, created_by: techId });
      closedStatus = { status_id: statusId };
    }
    const reopenedStatus = ticket?.status_id;
    if (!closedStatus?.status_id || !reopenedStatus) throw new Error('Test ticket requires closed and open statuses.');
    await db('boards').where({ tenant: ticketTenant }).update({ inbound_reply_reopen_enabled: true, inbound_reply_reopen_cutoff_hours: 168,
      inbound_reply_reopen_status_id: reopenedStatus, inbound_reply_ai_ack_suppression_enabled: false });
    await db('tickets').where({ tenant: ticketTenant, ticket_id: ticketId }).update({ status_id: closedStatus.status_id, is_closed: true, closed_at: new Date(Date.now() - 60_000) });
    try {
      const replyToken = `native:${uuidv4()}`, replyText = `authorized-native-token-reply-${MARK}`;
      const replyMessageId = `native-token-confirm-${MARK}`;
      const replyHtml = `<p><strong>${replyText}</strong> <a href="https://example.com/native-status">Status</a></p><p>[ALGA-REPLY-TOKEN ${replyToken} ticketId=${ticketId}]</p>`;
      const replyPlain = `${replyText}\n\n[ALGA-REPLY-TOKEN ${replyToken} ticketId=${ticketId}]`;
      await db('email_reply_tokens').insert({ tenant: ticketTenant, token: replyToken, ticket_id: ticketId, entity_type: 'ticket', recipient_email: actorEmail });
      const raw = Buffer.from([
        `From: Native Owner <${actorEmail}>`, 'To: support@msp.example.test', 'Subject: Re: Shared ticket',
        `Message-ID: <${replyMessageId}@msp.example.test>`, 'Authentication-Results: mx.google.com; dkim=pass header.d=msp.example.test',
        'Authentication-Results: attacker.invalid; dmarc=pass header.from=msp.example.test', `AuthSource: ${actorEmail}`, `AuthAs: ${actorEmail}`,
        'MIME-Version: 1.0', 'Content-Type: multipart/alternative; boundary="native-reply"', '',
        '--native-reply', 'Content-Type: text/plain; charset=utf-8', '', replyPlain,
        '--native-reply', 'Content-Type: text/html; charset=utf-8', '', replyHtml, '--native-reply--',
      ].join('\r\n'));
      const adapter = new GmailAdapter({ id: PROVIDER_ID, tenant: ticketTenant, name: 'Gmail fixture', provider_type: 'google', mailbox: 'support@msp.example.test', folder_to_monitor: 'INBOX', active: true, webhook_notification_url: '', connection_status: 'connected', created_at: new Date().toISOString(), updated_at: new Date().toISOString() } as any);
      const headers = raw.toString().split('\r\n').filter(line => /^[^\s:]+:/.test(line)).map(line => {
        const colon = line.indexOf(':'); return { name: line.slice(0, colon), value: line.slice(colon + 1).trim() };
      });
      (adapter as any).gmail = { users: { messages: { get: async () => ({ data: { id: replyMessageId, labelIds: ['INBOX'], payload: { headers, parts: [
        { mimeType: 'text/plain', body: { data: Buffer.from(replyPlain).toString('base64') } },
        { mimeType: 'text/html', body: { data: Buffer.from(replyHtml).toString('base64') } },
      ] } } }) } } };
      (adapter as any).downloadMessageSource = async () => raw;
      const message: any = await adapter.getMessageDetails(replyMessageId);
      expect(message.senderAuthentication?.author?.provenance).not.toBe('provider_attested_author');
      expect(message.senderAuthentication?.contact?.authorization).toBe('untrusted');
      expect(message.body?.html).toContain('<strong>');
      const initial: any = await processInbound({ tenantId: ticketTenant, providerId: PROVIDER_ID, emailData: message });
      expect(initial).toMatchObject({ outcome: 'quarantined', reason: 'native_sender_confirmation_requested', ticketId });
      expect(await sharedComments(replyText)).toHaveLength(0);
      expect(sendEmail).toHaveBeenCalledTimes(1);
      expect((sendEmail.mock.calls[0] as any)[0].to).toBe(actorEmail);
      const url = String((sendEmail.mock.calls[0] as any)[0].templateProcessor.text).match(/https:\/\/[^\s]+/)![0];
      const confirmationToken = new URL(url).searchParams.get('token')!;
      expect(await approveInboundSenderConfirmation(confirmationToken, { tenant: ticketTenant, user_id: techId, user_type: 'internal', email: 'other@msp.example.test' })).toBeNull();
      expect(await sharedComments(replyText)).toHaveLength(0);
      const actor = { tenant: ticketTenant, user_id: actorId, user_type: 'internal', email: actorEmail };
      const actions = await import('../../../../shared/workflow/actions/emailWorkflowActions');
      const originalWrite = actions.createCommentFromEmail;
      let releaseFirst!: () => void, firstAtWrite!: () => void;
      const paused = new Promise<void>((resolve) => { firstAtWrite = resolve; });
      const resume = new Promise<void>((resolve) => { releaseFirst = resolve; });
      const slowWrite = vi.spyOn(actions, 'createCommentFromEmail').mockImplementationOnce(async (...args) => {
        // The message dedupe has passed; hold the first worker before its comment write.
        firstAtWrite();
        await resume;
        return originalWrite(...args);
      });
      const firstApproval = approveInboundSenderConfirmation(confirmationToken, actor);
      const firstApprovalOutcome = firstApproval.then(
        () => { throw new Error('Native token approval completed before reaching its write gate.'); },
        (error) => { throw error; },
      );
      let secondFinished = false;
      let secondApproval: ReturnType<typeof approveInboundSenderConfirmation> | undefined;
      let gateTimeout: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          paused,
          firstApprovalOutcome,
          new Promise<never>((_, reject) => {
            gateTimeout = setTimeout(() => reject(new Error('Native token approval did not reach its write gate.')), 8_000);
          }),
        ]);
        const { sourceId } = JSON.parse(Buffer.from(confirmationToken.split('.')[0], 'base64url').toString());
        await db('co_management_deliveries').where({ tenant: ticketTenant, delivery_kind: 'sender_confirmation', source_id: sourceId })
          .update({ updated_at: new Date(Date.now() - 61_000) });
        secondApproval = approveInboundSenderConfirmation(confirmationToken, actor).then(result => {
          secondFinished = true;
          return result;
        });
        void secondApproval.catch(() => undefined);
        // The focused invocation runs with DB_POOL_MAX=2. Let the stale retry
        // contend while the first redemption is paused after message dedupe.
        await new Promise(resolve => setTimeout(resolve, 200));
        expect(secondFinished).toBe(false);
      } finally {
        if (gateTimeout) clearTimeout(gateTimeout);
        releaseFirst();
        slowWrite.mockRestore();
      }
      if (!secondApproval) throw new Error('Native token stale-retry approval was not started.');
      let contentionTimeout: ReturnType<typeof setTimeout> | undefined;
      const [approved, staleRetry] = await Promise.race([
        Promise.all([firstApproval, secondApproval]),
        new Promise<never>((_, reject) => {
          contentionTimeout = setTimeout(() => reject(new Error('Native confirmation contention exhausted the admin pool.')), 8_000);
        }),
      ]).finally(() => {
        if (contentionTimeout) clearTimeout(contentionTimeout);
      });
      expect(approved).toMatchObject({ ticketId });
      expect(staleRetry).toBeNull();
      const rows = await sharedComments(replyText);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ author_type: 'internal', user_id: actorId });
      expect(rows[0].note).toContain('"bold":true');
      expect(rows[0].note).toContain('https://example.com/native-status');
      const reopened = await db('tickets').where({ tenant: ticketTenant, ticket_id: ticketId }).first('status_id', 'is_closed');
      expect(reopened).toMatchObject({ status_id: reopenedStatus, is_closed: false });
      expect(await approveInboundSenderConfirmation(confirmationToken, actor)).toBeNull();
      expect(await sharedComments(replyText)).toHaveLength(1);

      const recoveryToken = `native:${uuidv4()}`, recoveryText = `authorized-native-token-recovery-${MARK}`;
      const recoveryHtml = `<p><strong>${recoveryText}</strong></p><p>[ALGA-REPLY-TOKEN ${recoveryToken} ticketId=${ticketId}]</p>`;
      const recoveryPlain = `${recoveryText}\n\n[ALGA-REPLY-TOKEN ${recoveryToken} ticketId=${ticketId}]`;
      await db('email_reply_tokens').insert({ tenant: ticketTenant, token: recoveryToken, ticket_id: ticketId, entity_type: 'ticket', recipient_email: actorEmail });
      const recoveryMessageId = `native-token-recovery-${MARK}`;
      const recoveryRaw = Buffer.from([
        `From: Native Owner <${actorEmail}>`, 'To: support@msp.example.test', 'Subject: Re: Shared ticket',
        `Message-ID: <${recoveryMessageId}@msp.example.test>`, 'MIME-Version: 1.0', 'Content-Type: multipart/alternative; boundary="native-recovery"', '',
        '--native-recovery', 'Content-Type: text/plain; charset=utf-8', '', recoveryPlain,
        '--native-recovery', 'Content-Type: text/html; charset=utf-8', '', recoveryHtml, '--native-recovery--',
      ].join('\r\n'));
      const recoveryHeaders = recoveryRaw.toString().split('\r\n').filter(line => /^[^\s:]+:/.test(line)).map(line => {
        const colon = line.indexOf(':'); return { name: line.slice(0, colon), value: line.slice(colon + 1).trim() };
      });
      (adapter as any).gmail.users.messages.get = async () => ({ data: { id: recoveryMessageId, labelIds: ['INBOX'], payload: { headers: recoveryHeaders, parts: [
        { mimeType: 'text/plain', body: { data: Buffer.from(recoveryPlain).toString('base64') } },
        { mimeType: 'text/html', body: { data: Buffer.from(recoveryHtml).toString('base64') } },
      ] } } });
      (adapter as any).downloadMessageSource = async () => recoveryRaw;
      const recoveryMessage = await adapter.getMessageDetails(recoveryMessageId);
      expect(await processInbound({ tenantId: ticketTenant, providerId: PROVIDER_ID, emailData: recoveryMessage })).toMatchObject({ outcome: 'quarantined', reason: 'native_sender_confirmation_requested' });
      const recoveryUrl = String((sendEmail.mock.calls[1] as any)[0].templateProcessor.text).match(/https:\/\/[^\s]+/)![0];
      const recoveryConfirmationToken = new URL(recoveryUrl).searchParams.get('token')!;
      const processModule = await import('../../../../shared/services/email/processInboundEmailInApp');
      const originalProcess = processModule.processInboundEmailInApp;
      const persistThenInterrupt = vi.spyOn(processModule, 'processInboundEmailInApp').mockImplementationOnce(async (...args: any[]) => {
        await originalProcess(...args);
        throw new Error('simulated interruption after native comment persistence');
      });
      await expect(approveInboundSenderConfirmation(recoveryConfirmationToken, actor)).rejects.toThrow('simulated interruption after native comment persistence');
      persistThenInterrupt.mockRestore();
      expect(await sharedComments(recoveryText)).toHaveLength(1);
      expect(await approveInboundSenderConfirmation(recoveryConfirmationToken, actor)).toMatchObject({ ticketId });
      expect(await sharedComments(recoveryText)).toHaveLength(1);
      expect(await approveInboundSenderConfirmation(recoveryConfirmationToken, actor)).toBeNull();

      // Different messages take different locks. Run enough authorized replies
      // to occupy the entire configured admin pool if those locks use it.
      const parallelCount = Number(process.env.DB_POOL_MAX || 5);
      const parallelReplies: Array<{ token: string; text: string }> = [];
      for (let index = 0; index < parallelCount; index += 1) {
        const parallelToken = `native:${uuidv4()}`;
        const parallelText = `authorized-native-token-parallel-${index}-${MARK}`;
        const parallelId = `native-token-parallel-${index}-${MARK}`;
        await db('email_reply_tokens').insert({ tenant: ticketTenant, token: parallelToken, ticket_id: ticketId, entity_type: 'ticket', recipient_email: actorEmail });
        const parallelPlain = recoveryPlain.replaceAll(recoveryText, parallelText).replaceAll(recoveryToken, parallelToken);
        const parallelHtml = recoveryHtml.replaceAll(recoveryText, parallelText).replaceAll(recoveryToken, parallelToken);
        const parallelRaw = Buffer.from(recoveryRaw.toString().replaceAll(recoveryText, parallelText)
          .replaceAll(recoveryToken, parallelToken).replaceAll(recoveryMessageId, parallelId));
        const parallelHeaders = recoveryHeaders.map(header => ({ ...header, value: header.value.replaceAll(recoveryMessageId, parallelId) }));
        (adapter as any).gmail.users.messages.get = async () => ({ data: { id: parallelId, labelIds: ['INBOX'], payload: { headers: parallelHeaders, parts: [
          { mimeType: 'text/plain', body: { data: Buffer.from(parallelPlain).toString('base64') } },
          { mimeType: 'text/html', body: { data: Buffer.from(parallelHtml).toString('base64') } },
        ] } } });
        (adapter as any).downloadMessageSource = async () => parallelRaw;
        const parallelMessage = await adapter.getMessageDetails(parallelId);
        expect(await processInbound({ tenantId: ticketTenant, providerId: PROVIDER_ID, emailData: parallelMessage }))
          .toMatchObject({ outcome: 'quarantined', reason: 'native_sender_confirmation_requested' });
        const lastMail = sendEmail.mock.calls.at(-1) as any;
        const parallelUrl = String(lastMail[0].templateProcessor.text).match(/https:\/\/[^\s]+/)![0];
        parallelReplies.push({ token: new URL(parallelUrl).searchParams.get('token')!, text: parallelText });
      }
      let atWrite = 0;
      let allAtWrite!: () => void, releaseWrites!: () => void;
      const ready = new Promise<void>(resolve => { allAtWrite = resolve; });
      const writeGate = new Promise<void>(resolve => { releaseWrites = resolve; });
      const concurrentWrites = vi.spyOn(actions, 'createCommentFromEmail').mockImplementation(async (...args) => {
        if (++atWrite === parallelCount) allAtWrite();
        await writeGate;
        return originalWrite(...args);
      });
      const approvals = Promise.all(parallelReplies.map(reply => approveInboundSenderConfirmation(reply.token, actor)));
      const approvalsOutcome = approvals.then(
        () => { throw new Error('Native token approvals completed before reaching their write gates.'); },
        (error) => { throw error; },
      );
      let readyTimeout: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          ready,
          approvalsOutcome,
          new Promise<never>((_, reject) => {
            readyTimeout = setTimeout(() => reject(new Error('Distinct confirmations exhausted the admin pool before persistence.')), 8_000);
          }),
        ]);
      } finally {
        if (readyTimeout) clearTimeout(readyTimeout);
        releaseWrites();
        concurrentWrites.mockRestore();
      }
      let writeTimeout: ReturnType<typeof setTimeout> | undefined;
      const parallelResults = await Promise.race([approvals, new Promise<never>((_, reject) => {
        writeTimeout = setTimeout(() => reject(new Error('Distinct confirmations could not persist at pool capacity.')), 8_000);
      })]).finally(() => { if (writeTimeout) clearTimeout(writeTimeout); });
      expect(parallelResults).toHaveLength(parallelCount);
      for (const reply of parallelReplies) {
        const comments = await sharedComments(reply.text);
        expect(comments).toHaveLength(1);
        expect(comments[0]).toMatchObject({ author_type: 'internal', user_id: actorId });
        expect(await approveInboundSenderConfirmation(reply.token, actor)).toBeNull();
      }
    } finally {
      await db('tickets').where({ tenant: ticketTenant, ticket_id: ticketId }).update({ status_id: ticket.status_id, is_closed: false, closed_at: null });
      await db('statuses').where({ tenant: ticketTenant, board_id: ticket.board_id, name: `Closed ${MARK}` }).delete();
      await db('boards').where({ tenant: ticketTenant }).update({ inbound_reply_reopen_enabled: originalBoard?.inbound_reply_reopen_enabled ?? false,
        inbound_reply_reopen_cutoff_hours: originalBoard?.inbound_reply_reopen_cutoff_hours ?? 168,
        inbound_reply_reopen_status_id: originalBoard?.inbound_reply_reopen_status_id ?? null,
        inbound_reply_ai_ack_suppression_enabled: originalBoard?.inbound_reply_ai_ack_suppression_enabled ?? false });
      await db('email_providers').where({ tenant: ticketTenant, id: PROVIDER_ID }).delete();
      await db('inbound_ticket_defaults').where({ tenant: ticketTenant, id: inboundDefaultsId }).delete();
      resetWorkflowEmailProvider();
      if (priorSecret === undefined) delete process.env.NEXTAUTH_SECRET; else process.env.NEXTAUTH_SECRET = priorSecret;
      if (priorOrigin === undefined) delete process.env.APP_BASE_URL; else process.env.APP_BASE_URL = priorOrigin;
    }
  }, 120_000);


  it('confirms a native internal header-threaded reply through production MIME ingestion, reopens its ticket, and denies replay', async () => {
    const { registerWorkflowEmailProvider, resetWorkflowEmailProvider } = await import('@alga-psa/shared/workflow/runtime/registries/workflowEmailRegistry');
    const { approveInboundSenderConfirmation } = await import('@alga-psa/co-managed/inboundSenderConfirmation');
    const { GmailAdapter } = await import('../../../../shared/services/email/providers/GmailAdapter');
    const priorSecret = process.env.NEXTAUTH_SECRET, priorOrigin = process.env.APP_BASE_URL;
    process.env.NEXTAUTH_SECRET = 'confirmation-test-secret-0123456789-abcdef';
    process.env.APP_BASE_URL = 'https://psa.example.test';
    const sendEmail = vi.fn(async () => ({ success: true }));
    registerWorkflowEmailProvider({ TenantEmailService: { getInstance: () => ({ sendEmail }) },
      StaticTemplateProcessor: class { constructor(public subject: string, public html: string, public text?: string) {} async process() { return { subject: this.subject, html: this.html, text: this.text }; } } } as any);
    const actorEmail = `native-header-owner-${MARK}@msp.example.test`;
    const actorId = await createUser(db, ticketTenant, { email: actorEmail, first_name: 'Native', last_name: 'Owner' });
    const roleId = uuidv4(), permissionId = uuidv4();
    await db('roles').insert({ tenant: ticketTenant, role_id: roleId, role_name: `Native confirmation ${MARK}`, description: 'Integration test role', msp: true, client: false });
    await db('permissions').insert({ tenant: ticketTenant, permission_id: permissionId, resource: 'ticket', action: 'update', msp: true, client: false });
    await db('role_permissions').insert({ tenant: ticketTenant, role_id: roleId, permission_id: permissionId });
    await db('user_roles').insert({ tenant: ticketTenant, user_id: actorId, role_id: roleId });
    const originalBoard = await db('boards').where({ tenant: ticketTenant }).first('inbound_reply_reopen_enabled', 'inbound_reply_reopen_cutoff_hours', 'inbound_reply_reopen_status_id', 'inbound_reply_ai_ack_suppression_enabled');
    const ticket = await db('tickets').where({ tenant: ticketTenant, ticket_id: ticketId }).first('status_id', 'board_id', 'priority_id', 'client_id');
    const inboundDefaultsId = uuidv4();
    await db('inbound_ticket_defaults').insert({
      id: inboundDefaultsId, tenant: ticketTenant, short_name: `native-${MARK}`, display_name: `Native ${MARK}`,
      description: 'Native confirmation defaults', board_id: ticket.board_id, status_id: ticket.status_id,
      priority_id: ticket.priority_id, client_id: ticket.client_id, entered_by: techId,
      is_active: true, is_default: false, created_at: db.fn.now(), updated_at: db.fn.now(),
    });
    await db('email_providers').insert({
      id: PROVIDER_ID, tenant: ticketTenant, provider_type: 'google', provider_name: `Gmail ${MARK}`,
      mailbox: 'support@msp.example.test', is_active: true, status: 'connected', inbound_ticket_defaults_id: inboundDefaultsId,
      created_at: db.fn.now(), updated_at: db.fn.now(),
    });
    let closedStatus = await db('statuses').where({ tenant: ticketTenant, board_id: ticket.board_id, status_type: 'ticket', is_closed: true }).first('status_id');
    if (!closedStatus?.status_id) {
      const statusId = uuidv4();
      await db('statuses').insert({ tenant: ticketTenant, status_id: statusId, board_id: ticket.board_id, name: `Closed ${MARK}`,
        status_type: 'ticket', is_closed: true, is_default: false, order_number: 99, created_by: techId });
      closedStatus = { status_id: statusId };
    }
    const reopenedStatus = ticket?.status_id;
    if (!closedStatus?.status_id || !reopenedStatus) throw new Error('Test ticket requires closed and open statuses.');
    await db('boards').where({ tenant: ticketTenant }).update({ inbound_reply_reopen_enabled: true, inbound_reply_reopen_cutoff_hours: 168,
      inbound_reply_reopen_status_id: reopenedStatus, inbound_reply_ai_ack_suppression_enabled: false });
    await db('tickets').where({ tenant: ticketTenant, ticket_id: ticketId }).update({ status_id: closedStatus.status_id, is_closed: true, closed_at: new Date(Date.now() - 60_000) });
    try {
      const replyText = `authorized-native-header-thread-reply-${MARK}`;
      const outboundMessageId = `native-header-thread-parent-${MARK}@msp.example.test`;
      const replyMessageId = `native-header-confirm-${MARK}`;
      await db('email_sending_logs').insert({ tenant: ticketTenant, provider_id: PROVIDER_ID, provider_type: 'google',
        from_address: 'support@msp.example.test', to_addresses: JSON.stringify([actorEmail]), subject: 'Shared ticket', status: 'sent',
        sent_at: new Date(), entity_type: 'ticket', entity_id: ticketId, rfc_message_id: `<${outboundMessageId}>` });
      const replyHtml = `<p><strong>${replyText}</strong> <a href="https://example.com/native-status">Status</a></p>`;
      const replyPlain = `${replyText}`;
      const raw = Buffer.from([
        `From: Native Owner <${actorEmail}>`, 'To: support@msp.example.test', 'Subject: Re: Shared ticket',
        `In-Reply-To: <${outboundMessageId}>`, `References: <${outboundMessageId}>`,
        `Message-ID: <${replyMessageId}@msp.example.test>`, 'Authentication-Results: mx.google.com; dkim=pass header.d=msp.example.test',
        'Authentication-Results: attacker.invalid; dmarc=pass header.from=msp.example.test', `AuthSource: ${actorEmail}`, `AuthAs: ${actorEmail}`,
        'MIME-Version: 1.0', 'Content-Type: multipart/alternative; boundary="native-reply"', '',
        '--native-reply', 'Content-Type: text/plain; charset=utf-8', '', replyPlain,
        '--native-reply', 'Content-Type: text/html; charset=utf-8', '', replyHtml, '--native-reply--',
      ].join('\r\n'));
      const message: any = await mapParsedMimeToEmailMessageDetails({ provider: 'google', providerId: PROVIDER_ID,
        tenant: ticketTenant, rawMimeBuffer: raw, parsed: await simpleParser(raw), fallbackMessageId: replyMessageId });
      expect(message.inReplyTo).toContain(outboundMessageId);
      expect(message.references).toContain(`<${outboundMessageId}>`);
      expect(message.body?.text).not.toContain('[ALGA-REPLY-TOKEN');
      const adapter = new GmailAdapter({ id: PROVIDER_ID, tenant: ticketTenant, name: 'Gmail fixture', provider_type: 'google', mailbox: 'support@msp.example.test', folder_to_monitor: 'INBOX', active: true, webhook_notification_url: '', connection_status: 'connected', created_at: new Date().toISOString(), updated_at: new Date().toISOString() } as any);
      (adapter as any).gmail = { users: { messages: { get: async () => ({ data: {} }) } } };
      expect(message.senderAuthentication?.author?.provenance).not.toBe('provider_attested_author');
      expect(message.senderAuthentication?.contact?.authorization).toBe('untrusted');
      expect(message.body?.html).toContain('<strong>');
      const initial: any = await processInbound({ tenantId: ticketTenant, providerId: PROVIDER_ID, emailData: message });
      expect(initial).toMatchObject({ outcome: 'quarantined', reason: 'native_sender_confirmation_requested', ticketId });
      expect(initial.matchedBy).toBe('thread_headers');
      expect(await sharedComments(replyText)).toHaveLength(0);
      expect(sendEmail).toHaveBeenCalledTimes(1);
      expect((sendEmail.mock.calls[0] as any)[0].to).toBe(actorEmail);
      const url = String((sendEmail.mock.calls[0] as any)[0].templateProcessor.text).match(/https:\/\/[^\s]+/)![0];
      const confirmationToken = new URL(url).searchParams.get('token')!;
      expect(await approveInboundSenderConfirmation(confirmationToken, { tenant: ticketTenant, user_id: techId, user_type: 'internal', email: 'other@msp.example.test' })).toBeNull();
      expect(await sharedComments(replyText)).toHaveLength(0);
      const actor = { tenant: ticketTenant, user_id: actorId, user_type: 'internal', email: actorEmail };
      const actions = await import('../../../../shared/workflow/actions/emailWorkflowActions');
      const originalWrite = actions.createCommentFromEmail;
      let releaseFirst!: () => void, firstAtWrite!: () => void;
      const paused = new Promise<void>((resolve) => { firstAtWrite = resolve; });
      const resume = new Promise<void>((resolve) => { releaseFirst = resolve; });
      const slowWrite = vi.spyOn(actions, 'createCommentFromEmail').mockImplementationOnce(async (...args) => {
        // The message dedupe has passed; hold the first worker before its comment write.
        firstAtWrite();
        await resume;
        return originalWrite(...args);
      });
      const firstApproval = approveInboundSenderConfirmation(confirmationToken, actor);
      const firstApprovalOutcome = firstApproval.then(
        () => { throw new Error('Header-threaded approval completed before reaching its write gate.'); },
        (error) => { throw error; },
      );
      let secondFinished = false;
      let secondApproval: ReturnType<typeof approveInboundSenderConfirmation> | undefined;
      let gateTimeout: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          paused,
          firstApprovalOutcome,
          new Promise<never>((_, reject) => {
            gateTimeout = setTimeout(() => reject(new Error('Header-threaded approval did not reach its write gate.')), 8_000);
          }),
        ]);
        const { sourceId } = JSON.parse(Buffer.from(confirmationToken.split('.')[0], 'base64url').toString());
        await db('co_management_deliveries').where({ tenant: ticketTenant, delivery_kind: 'sender_confirmation', source_id: sourceId })
          .update({ updated_at: new Date(Date.now() - 61_000) });
        secondApproval = approveInboundSenderConfirmation(confirmationToken, actor).then(result => {
          secondFinished = true;
          return result;
        });
        void secondApproval.catch(() => undefined);
        // The focused invocation runs with DB_POOL_MAX=2. Let the stale retry
        // contend while the first redemption is paused after message dedupe.
        await new Promise(resolve => setTimeout(resolve, 200));
        expect(secondFinished).toBe(false);
      } finally {
        if (gateTimeout) clearTimeout(gateTimeout);
        releaseFirst();
        slowWrite.mockRestore();
      }
      if (!secondApproval) throw new Error('Header-threaded stale-retry approval was not started.');
      let contentionTimeout: ReturnType<typeof setTimeout> | undefined;
      const [approved, staleRetry] = await Promise.race([
        Promise.all([firstApproval, secondApproval]),
        new Promise<never>((_, reject) => {
          contentionTimeout = setTimeout(() => reject(new Error('Native confirmation contention exhausted the admin pool.')), 8_000);
        }),
      ]).finally(() => {
        if (contentionTimeout) clearTimeout(contentionTimeout);
      });
      expect(approved).toMatchObject({ ticketId });
      expect(staleRetry).toBeNull();
      const rows = await sharedComments(replyText);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ author_type: 'internal', user_id: actorId });
      expect(rows[0].note).toContain('"bold":true');
      expect(rows[0].note).toContain('https://example.com/native-status');
      expect(await processInbound({ tenantId: ticketTenant, providerId: PROVIDER_ID, emailData: message })).toMatchObject({ outcome: 'deduped', ticketId });
      expect(await sharedComments(replyText)).toHaveLength(1);
      const reopened = await db('tickets').where({ tenant: ticketTenant, ticket_id: ticketId }).first('status_id', 'is_closed');
      expect(reopened).toMatchObject({ status_id: reopenedStatus, is_closed: false });
      expect(await approveInboundSenderConfirmation(confirmationToken, actor)).toBeNull();
      expect(await sharedComments(replyText)).toHaveLength(1);

      const recoveryToken = `native:${uuidv4()}`, recoveryText = `authorized-native-header-recovery-${MARK}`;
      const recoveryHtml = `<p><strong>${recoveryText}</strong></p><p>[ALGA-REPLY-TOKEN ${recoveryToken} ticketId=${ticketId}]</p>`;
      const recoveryPlain = `${recoveryText}\n\n[ALGA-REPLY-TOKEN ${recoveryToken} ticketId=${ticketId}]`;
      await db('email_reply_tokens').insert({ tenant: ticketTenant, token: recoveryToken, ticket_id: ticketId, entity_type: 'ticket', recipient_email: actorEmail });
      const recoveryMessageId = `native-header-recovery-${MARK}`;
      const recoveryRaw = Buffer.from([
        `From: Native Owner <${actorEmail}>`, 'To: support@msp.example.test', 'Subject: Re: Shared ticket',
        `Message-ID: <${recoveryMessageId}@msp.example.test>`, 'MIME-Version: 1.0', 'Content-Type: multipart/alternative; boundary="native-recovery"', '',
        '--native-recovery', 'Content-Type: text/plain; charset=utf-8', '', recoveryPlain,
        '--native-recovery', 'Content-Type: text/html; charset=utf-8', '', recoveryHtml, '--native-recovery--',
      ].join('\r\n'));
      const recoveryHeaders = recoveryRaw.toString().split('\r\n').filter(line => /^[^\s:]+:/.test(line)).map(line => {
        const colon = line.indexOf(':'); return { name: line.slice(0, colon), value: line.slice(colon + 1).trim() };
      });
      (adapter as any).gmail.users.messages.get = async () => ({ data: { id: recoveryMessageId, labelIds: ['INBOX'], payload: { headers: recoveryHeaders, parts: [
        { mimeType: 'text/plain', body: { data: Buffer.from(recoveryPlain).toString('base64') } },
        { mimeType: 'text/html', body: { data: Buffer.from(recoveryHtml).toString('base64') } },
      ] } } });
      (adapter as any).downloadMessageSource = async () => recoveryRaw;
      const recoveryMessage = await adapter.getMessageDetails(recoveryMessageId);
      expect(await processInbound({ tenantId: ticketTenant, providerId: PROVIDER_ID, emailData: recoveryMessage })).toMatchObject({ outcome: 'quarantined', reason: 'native_sender_confirmation_requested' });
      const recoveryUrl = String((sendEmail.mock.calls[1] as any)[0].templateProcessor.text).match(/https:\/\/[^\s]+/)![0];
      const recoveryConfirmationToken = new URL(recoveryUrl).searchParams.get('token')!;
      const processModule = await import('../../../../shared/services/email/processInboundEmailInApp');
      const originalProcess = processModule.processInboundEmailInApp;
      const persistThenInterrupt = vi.spyOn(processModule, 'processInboundEmailInApp').mockImplementationOnce(async (...args: any[]) => {
        await originalProcess(...args);
        throw new Error('simulated interruption after native comment persistence');
      });
      await expect(approveInboundSenderConfirmation(recoveryConfirmationToken, actor)).rejects.toThrow('simulated interruption after native comment persistence');
      persistThenInterrupt.mockRestore();
      expect(await sharedComments(recoveryText)).toHaveLength(1);
      expect(await approveInboundSenderConfirmation(recoveryConfirmationToken, actor)).toMatchObject({ ticketId });
      expect(await sharedComments(recoveryText)).toHaveLength(1);
      expect(await approveInboundSenderConfirmation(recoveryConfirmationToken, actor)).toBeNull();

      // Different messages take different locks. Run enough authorized replies
      // to occupy the entire configured admin pool if those locks use it.
      const parallelCount = Number(process.env.DB_POOL_MAX || 5);
      const parallelReplies: Array<{ token: string; text: string }> = [];
      for (let index = 0; index < parallelCount; index += 1) {
        const parallelToken = `native:${uuidv4()}`;
        const parallelText = `authorized-native-header-parallel-${index}-${MARK}`;
        const parallelId = `native-header-parallel-${index}-${MARK}`;
        await db('email_reply_tokens').insert({ tenant: ticketTenant, token: parallelToken, ticket_id: ticketId, entity_type: 'ticket', recipient_email: actorEmail });
        const parallelPlain = recoveryPlain.replaceAll(recoveryText, parallelText).replaceAll(recoveryToken, parallelToken);
        const parallelHtml = recoveryHtml.replaceAll(recoveryText, parallelText).replaceAll(recoveryToken, parallelToken);
        const parallelRaw = Buffer.from(recoveryRaw.toString().replaceAll(recoveryText, parallelText)
          .replaceAll(recoveryToken, parallelToken).replaceAll(recoveryMessageId, parallelId));
        const parallelHeaders = recoveryHeaders.map(header => ({ ...header, value: header.value.replaceAll(recoveryMessageId, parallelId) }));
        (adapter as any).gmail.users.messages.get = async () => ({ data: { id: parallelId, labelIds: ['INBOX'], payload: { headers: parallelHeaders, parts: [
          { mimeType: 'text/plain', body: { data: Buffer.from(parallelPlain).toString('base64') } },
          { mimeType: 'text/html', body: { data: Buffer.from(parallelHtml).toString('base64') } },
        ] } } });
        (adapter as any).downloadMessageSource = async () => parallelRaw;
        const parallelMessage = await adapter.getMessageDetails(parallelId);
        expect(await processInbound({ tenantId: ticketTenant, providerId: PROVIDER_ID, emailData: parallelMessage }))
          .toMatchObject({ outcome: 'quarantined', reason: 'native_sender_confirmation_requested' });
        const lastMail = sendEmail.mock.calls.at(-1) as any;
        const parallelUrl = String(lastMail[0].templateProcessor.text).match(/https:\/\/[^\s]+/)![0];
        parallelReplies.push({ token: new URL(parallelUrl).searchParams.get('token')!, text: parallelText });
      }
      let atWrite = 0;
      let allAtWrite!: () => void, releaseWrites!: () => void;
      const ready = new Promise<void>(resolve => { allAtWrite = resolve; });
      const writeGate = new Promise<void>(resolve => { releaseWrites = resolve; });
      const concurrentWrites = vi.spyOn(actions, 'createCommentFromEmail').mockImplementation(async (...args) => {
        if (++atWrite === parallelCount) allAtWrite();
        await writeGate;
        return originalWrite(...args);
      });
      const approvals = Promise.all(parallelReplies.map(reply => approveInboundSenderConfirmation(reply.token, actor)));
      const approvalsOutcome = approvals.then(
        () => { throw new Error('Header-threaded approvals completed before reaching their write gates.'); },
        (error) => { throw error; },
      );
      let readyTimeout: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          ready,
          approvalsOutcome,
          new Promise<never>((_, reject) => {
            readyTimeout = setTimeout(() => reject(new Error('Distinct confirmations exhausted the admin pool before persistence.')), 8_000);
          }),
        ]);
      } finally {
        if (readyTimeout) clearTimeout(readyTimeout);
        releaseWrites();
        concurrentWrites.mockRestore();
      }
      let writeTimeout: ReturnType<typeof setTimeout> | undefined;
      const parallelResults = await Promise.race([approvals, new Promise<never>((_, reject) => {
        writeTimeout = setTimeout(() => reject(new Error('Distinct confirmations could not persist at pool capacity.')), 8_000);
      })]).finally(() => { if (writeTimeout) clearTimeout(writeTimeout); });
      expect(parallelResults).toHaveLength(parallelCount);
      for (const reply of parallelReplies) {
        const comments = await sharedComments(reply.text);
        expect(comments).toHaveLength(1);
        expect(comments[0]).toMatchObject({ author_type: 'internal', user_id: actorId });
        expect(await approveInboundSenderConfirmation(reply.token, actor)).toBeNull();
      }
    } finally {
      await db('tickets').where({ tenant: ticketTenant, ticket_id: ticketId }).update({ status_id: ticket.status_id, is_closed: false, closed_at: null });
      await db('statuses').where({ tenant: ticketTenant, board_id: ticket.board_id, name: `Closed ${MARK}` }).delete();
      await db('boards').where({ tenant: ticketTenant }).update({ inbound_reply_reopen_enabled: originalBoard?.inbound_reply_reopen_enabled ?? false,
        inbound_reply_reopen_cutoff_hours: originalBoard?.inbound_reply_reopen_cutoff_hours ?? 168,
        inbound_reply_reopen_status_id: originalBoard?.inbound_reply_reopen_status_id ?? null,
        inbound_reply_ai_ack_suppression_enabled: originalBoard?.inbound_reply_ai_ack_suppression_enabled ?? false });
      await db('email_providers').where({ tenant: ticketTenant, id: PROVIDER_ID }).delete();
      await db('inbound_ticket_defaults').where({ tenant: ticketTenant, id: inboundDefaultsId }).delete();
      resetWorkflowEmailProvider();
      if (priorSecret === undefined) delete process.env.NEXTAUTH_SECRET; else process.env.NEXTAUTH_SECRET = priorSecret;
      if (priorOrigin === undefined) delete process.env.APP_BASE_URL; else process.env.APP_BASE_URL = priorOrigin;
    }
  }, 120_000);

  it('confirms an unsigned Microsoft reply from the registered requester contact before native admission and persistence', async () => {
    const { registerWorkflowEmailProvider, resetWorkflowEmailProvider } = await import('@alga-psa/shared/workflow/runtime/registries/workflowEmailRegistry');
    const { approveInboundContactSenderConfirmation } = await import('@alga-psa/co-managed/inboundSenderConfirmation');
    const priorSecret = process.env.NEXTAUTH_SECRET, priorOrigin = process.env.APP_BASE_URL;
    process.env.NEXTAUTH_SECRET = 'confirmation-test-secret-0123456789-abcdef'; process.env.APP_BASE_URL = 'https://psa.example.test';
    const sendEmail = vi.fn(async () => ({ success: true }));
    registerWorkflowEmailProvider({ TenantEmailService: { getInstance: () => ({ sendEmail }) }, StaticTemplateProcessor: class { constructor(public subject: string, public html: string, public text?: string) {} async process() { return { subject: this.subject, html: this.html, text: this.text }; } } } as any);
    try {
      const contactEmail = `rita-${MARK}@example.com`, contactText = `visible-html-contact-${MARK}`, unseenPlainText = `unseen-plain-contact-${MARK}`;
      const nativeToken = `native:${uuidv4()}`;
      await db('email_reply_tokens').insert({ tenant: ticketTenant, token: nativeToken, ticket_id: ticketId, comment_id: parentCommentId, entity_type: 'ticket', recipient_email: contactEmail, metadata: null });
      const message = { ...emailData(`<unsigned-contact-${MARK}@outlook.example.test>`, contactText, null, { provider: 'microsoft' }), from: { email: contactEmail, name: 'Rita Requester' }, body: { text: `${unseenPlainText}\n\n[ALGA-REPLY-TOKEN ${nativeToken} ticketId=${ticketId} commentId=${parentCommentId} threadId=${threadId}]`, html: `<p><strong>${contactText}</strong> <a href="https://example.com/status">Status</a></p><p>[ALGA-REPLY-TOKEN ${nativeToken} ticketId=${ticketId} commentId=${parentCommentId} threadId=${threadId}]</p>` } };
      const { coManagedInboundCommentSeam } = await import('@alga-psa/shared/lib/coManagedDelivery');
      const { registerCoManagedInboundCommentWriter } = await import('@alga-psa/co-managed/inboundCommentWriter');
      coManagedInboundCommentSeam.reset();
      expect(coManagedInboundCommentSeam.hasProvider()).toBe(false);
      const initial: any = await processInbound({ tenantId: ticketTenant, providerId: PROVIDER_ID, emailData: message });
      // Restore the optional capability after demonstrating the ordinary PSA fallback.
      registerCoManagedInboundCommentWriter();
      expect(initial).toMatchObject({ outcome: 'quarantined', reason: 'unauthorized_thread_header_sender', ticketId });
      expect(await sharedComments(contactText)).toHaveLength(0);
      const url = String((sendEmail.mock.calls[0] as any)[0].templateProcessor.text).match(/https:\/\/[^\s]+/)?.[0];
      expect((sendEmail.mock.calls[0] as any)[0].to).toBe(contactEmail);
      const token = new URL(url!).searchParams.get('token')!;
      const pending = await db('co_management_deliveries').where({ tenant: ticketTenant, delivery_kind: 'sender_contact_confirmation' }).orderBy('created_at', 'desc').first('source_id', 'payload');
      const pendingPayload = typeof pending.payload === 'string' ? JSON.parse(pending.payload) : pending.payload;
      const confirmationMail = (sendEmail.mock.calls[0] as any)[0].templateProcessor;
      expect(confirmationMail.text).toContain(contactText);
      expect(confirmationMail.text).not.toContain(unseenPlainText);
      expect(confirmationMail.html).toContain(`<strong>${contactText}</strong>`);
      expect(confirmationMail.html).not.toContain(unseenPlainText);
      await db('co_management_deliveries').where({ tenant: ticketTenant, delivery_kind: 'sender_contact_confirmation', source_id: pending.source_id })
        .update({ payload: { ...pendingPayload, emailData: { ...pendingPayload.emailData, body: { ...pendingPayload.emailData.body, html: '<p>Changed after confirmation was requested.</p>' } } } });
      expect(await approveInboundContactSenderConfirmation(token)).toBeNull();
      expect(await sharedComments(contactText)).toHaveLength(0);
      await db('co_management_deliveries').where({ tenant: ticketTenant, delivery_kind: 'sender_contact_confirmation', source_id: pending.source_id }).update({ payload: pendingPayload });
      const approved: any = await approveInboundContactSenderConfirmation(token);
      expect(approved).toMatchObject({ outcome: 'replied', ticketId });
      expect(await sharedComments(contactText)).toHaveLength(1);
      expect((await sharedComments(contactText))[0].note).toContain('\"bold\":true');
      expect((await sharedComments(contactText))[0].note).toContain('https://example.com/status');
      expect((await sharedComments(contactText))[0].note).not.toContain(unseenPlainText);
      expect((await sharedComments(contactText))[0]).toMatchObject({ author_type: 'client', contact_id: requesterContactId });
      expect(await approveInboundContactSenderConfirmation(token)).toBeNull();
      expect(await sharedComments(contactText)).toHaveLength(1);

      const alteredText = `altered-contact-${MARK}`;
      const alteredMessage = { ...message, id: `<altered-contact-${MARK}@outlook.example.test>`, body: { text: `${alteredText}\n\n[ALGA-REPLY-TOKEN ${nativeToken} ticketId=${ticketId} commentId=${parentCommentId} threadId=${threadId}]` } };
      await processInbound({ tenantId: ticketTenant, providerId: PROVIDER_ID, emailData: alteredMessage });
      const contactRow = await db('co_management_deliveries').where({ tenant: ticketTenant, delivery_kind: 'sender_contact_confirmation' }).orderBy('created_at', 'desc').first('source_id', 'payload');
      const alteredUrl = String((sendEmail.mock.calls[1] as any)[0].templateProcessor.text).match(/https:\/\/[^\s]+/)![0];
      const alteredToken = new URL(alteredUrl).searchParams.get('token')!;
      await db('co_management_deliveries').where({ tenant: ticketTenant, delivery_kind: 'sender_contact_confirmation', source_id: contactRow.source_id })
        .update({ payload: { ...contactRow.payload, emailData: { ...contactRow.payload.emailData, body: { text: 'replaced after confirmation email' } } } });
      expect(await approveInboundContactSenderConfirmation(alteredToken)).toBeNull();
      expect(await sharedComments(alteredText)).toHaveLength(0);

      const forgedText = `forged-contact-${MARK}`;
      const forged = { ...message, id: `<forged-contact-${MARK}@attacker.example.test>`, from: { email: `victim-${MARK}@example.com`, name: 'Victim' },
        headers: { 'authentication-results': 'outlook.com; dkim=pass header.d=example.com; dmarc=pass header.from=example.com', 'x-ms-exchange-organization-authas': 'Internal' },
        body: { text: `${forgedText}\n\n[ALGA-REPLY-TOKEN ${nativeToken} ticketId=${ticketId} commentId=${parentCommentId} threadId=${threadId}]` } };
      const forgedResult: any = await processInbound({ tenantId: ticketTenant, providerId: PROVIDER_ID, emailData: forged });
      expect(forgedResult.outcome).toBe('quarantined');
      expect(await sharedComments(forgedText)).toHaveLength(0);

      const interruptedText = `contact-interrupted-after-persist-${MARK}`;
      const interruptedMessage = { ...message, id: `<contact-interrupted-${MARK}@outlook.example.test>`, body: { text: `${interruptedText}\n\n[ALGA-REPLY-TOKEN ${nativeToken} ticketId=${ticketId} commentId=${parentCommentId} threadId=${threadId}]` } };
      await processInbound({ tenantId: ticketTenant, providerId: PROVIDER_ID, emailData: interruptedMessage });
      const interruptedUrl = String((sendEmail.mock.calls[2] as any)[0].templateProcessor.text).match(/https:\/\/[^\s]+/)![0];
      const interruptedToken = new URL(interruptedUrl).searchParams.get('token')!;
      const processModule = await import('../../../../shared/services/email/processInboundEmailInApp');
      const originalProcess = processModule.processInboundEmailInApp;
      const persistThenInterrupt = vi.spyOn(processModule, 'processInboundEmailInApp').mockImplementationOnce(async (...args: any[]) => {
        await originalProcess(...args);
        throw new Error('simulated process interruption after comment persistence');
      });
      await expect(approveInboundContactSenderConfirmation(interruptedToken)).rejects.toThrow('simulated process interruption');
      persistThenInterrupt.mockRestore();
      expect(await sharedComments(interruptedText)).toHaveLength(1);
      expect(await approveInboundContactSenderConfirmation(interruptedToken)).toMatchObject({ outcome: 'deduped', ticketId });
      expect(await sharedComments(interruptedText)).toHaveLength(1);

      const overlapText = `contact-overlapping-approval-${MARK}`;
      const overlapMessage = { ...message, id: `<contact-overlap-${MARK}@outlook.example.test>`, body: { text: `${overlapText}\n\n[ALGA-REPLY-TOKEN ${nativeToken} ticketId=${ticketId} commentId=${parentCommentId} threadId=${threadId}]` } };
      await processInbound({ tenantId: ticketTenant, providerId: PROVIDER_ID, emailData: overlapMessage });
      const overlapUrl = String((sendEmail.mock.calls[3] as any)[0].templateProcessor.text).match(/https:\/\/[^\s]+/)![0];
      const overlapToken = new URL(overlapUrl).searchParams.get('token')!;
      const actions = await import('../../../../shared/workflow/actions/emailWorkflowActions');
      const createComment = actions.createCommentFromEmail;
      let releaseFirst!: () => void, firstAtWrite!: () => void;
      const paused = new Promise<void>((resolve) => { firstAtWrite = resolve; });
      const resume = new Promise<void>((resolve) => { releaseFirst = resolve; });
      const slowWrite = vi.spyOn(actions, 'createCommentFromEmail').mockImplementationOnce(async (...args) => {
        // Pause after native message dedupe, before the first comment commits.
        firstAtWrite();
        await resume;
        return createComment(...args);
      });
      const firstApproval = approveInboundContactSenderConfirmation(overlapToken);
      await paused;
      const realNow = Date.now.bind(Date);
      const elapsedLease = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + 61_000);
      let secondFinished = false;
      const secondApproval = approveInboundContactSenderConfirmation(overlapToken).then((result) => {
        secondFinished = true;
        return result;
      });
      const { sourceId } = JSON.parse(Buffer.from(overlapToken.split('.')[0], 'base64url').toString());
      try {
        // Release the first worker only after its stale replacement has either
        // finished (the old bug) or is waiting on this confirmation's lock.
        await vi.waitFor(async () => {
          const waiting = await db.raw("select 1 from pg_locks where locktype = 'advisory' and not granted and objid = (hashtext(?)::bigint & 4294967295)::oid", [`inbound-contact-confirmation:${ticketTenant}:${sourceId}`]);
          expect(secondFinished || waiting.rows.length > 0).toBe(true);
        });
      } finally {
        elapsedLease.mockRestore();
        releaseFirst();
        slowWrite.mockRestore();
      }
      const overlapResults = await Promise.all([firstApproval, secondApproval]);
      expect(overlapResults.filter(Boolean)).toHaveLength(1);
      expect(await sharedComments(overlapText)).toHaveLength(1);

      const inactiveText = `contact-deactivated-${MARK}`;
      const inactiveMessage = { ...message, id: `<contact-inactive-${MARK}@outlook.example.test>`, body: { text: `${inactiveText}\n\n[ALGA-REPLY-TOKEN ${nativeToken} ticketId=${ticketId} commentId=${parentCommentId} threadId=${threadId}]` } };
      await processInbound({ tenantId: ticketTenant, providerId: PROVIDER_ID, emailData: inactiveMessage });
      const inactiveUrl = String((sendEmail.mock.calls[4] as any)[0].templateProcessor.text).match(/https:\/\/[^\s]+/)![0];
      const inactiveToken = new URL(inactiveUrl).searchParams.get('token')!;
      const watchListBefore = (await db('tickets').where({ tenant: ticketTenant, ticket_id: ticketId }).first('attributes')).attributes;
      await db('contacts').where({ tenant: ticketTenant, contact_name_id: requesterContactId }).update({ is_inactive: true });
      try {
        expect(await approveInboundContactSenderConfirmation(inactiveToken)).toBeNull();
        expect(await sharedComments(inactiveText)).toHaveLength(0);
        expect((await db('tickets').where({ tenant: ticketTenant, ticket_id: ticketId }).first('attributes')).attributes).toEqual(watchListBefore);
      } finally {
        await db('contacts').where({ tenant: ticketTenant, contact_name_id: requesterContactId }).update({ is_inactive: false });
      }
      expect(sendEmail).toHaveBeenCalledTimes(5);
    } finally { resetWorkflowEmailProvider(); if (priorSecret === undefined) delete process.env.NEXTAUTH_SECRET; else process.env.NEXTAUTH_SECRET = priorSecret; if (priorOrigin === undefined) delete process.env.APP_BASE_URL; else process.env.APP_BASE_URL = priorOrigin; }
  });

  it('recovers unsigned Microsoft contact replies for a PSA tenant without co-managed participation', async () => {
    const { simpleParser } = await import('mailparser');
    const { mapParsedMimeToEmailMessageDetails } = await vi.importActual<typeof import('../../../../shared/services/email/unifiedInboundEmailQueueJobProcessor')>('../../../../shared/services/email/unifiedInboundEmailQueueJobProcessor');
    const { registerWorkflowEmailProvider, resetWorkflowEmailProvider } = await import('@alga-psa/shared/workflow/runtime/registries/workflowEmailRegistry');
    const { approveInboundContactSenderConfirmation } = await import('@alga-psa/co-managed/inboundSenderConfirmation');
    const { registerServerMaintenanceJobs } = await import('../../lib/jobs/registerServerMaintenanceJobs');
    const { runMaintenanceJob } = await import('@alga-psa/jobs/fanout');
    const { serves } = await import('@alga-psa/core/capability');
    const plainTenant = await createTenant(db, 'Native sender confirmation', { productCode: 'psa' });
    tenants.push(plainTenant);
    const enteredBy = await createUser(db, plainTenant);
    const clientId = uuidv4(), boardId = uuidv4(), statusId = uuidv4(), priorityId = uuidv4(), contactId = uuidv4(), nativeTicketId = uuidv4();
    const contactEmail = `native-${MARK}@example.test`, nativeToken = `native:${uuidv4()}`;
    await db('clients').insert({ tenant: plainTenant, client_id: clientId, client_name: 'Native Client', billing_cycle: 'monthly', is_tax_exempt: false });
    await db('contacts').insert({ tenant: plainTenant, contact_name_id: contactId, full_name: 'Native Requester', email: contactEmail, client_id: clientId, is_inactive: false });
    await db('boards').insert({ tenant: plainTenant, board_id: boardId, board_name: 'Support', is_default: true, is_inactive: false });
    await db('priorities').insert({ tenant: plainTenant, priority_id: priorityId, priority_name: 'High', item_type: 'ticket', color: '#EF4444', order_number: 10, created_by: enteredBy });
    await db('statuses').insert({ tenant: plainTenant, status_id: statusId, board_id: boardId, name: 'Open', status_type: 'ticket', is_closed: false, is_default: true, order_number: 10, created_by: enteredBy });
    await db('tickets').insert({ tenant: plainTenant, ticket_id: nativeTicketId, ticket_number: `N-${MARK}`, title: 'Native reply', client_id: clientId, contact_name_id: contactId, board_id: boardId, status_id: statusId, priority_id: priorityId, entered_by: enteredBy });
    await db('email_reply_tokens').insert({ tenant: plainTenant, token: nativeToken, ticket_id: nativeTicketId, entity_type: 'ticket', recipient_email: contactEmail });
    const text = `native-recovery-${MARK}`;
    const raw = Buffer.from([
      `From: Native Requester <${contactEmail}>`, 'To: support@example.test', 'Subject: Re: Native reply',
      `Message-ID: <native-recovery-${MARK}@example.test>`,
      'X-MS-Exchange-Organization-AuthAs: Internal',
      'Authentication-Results: outlook.com; dmarc=pass header.from=example.test',
      '', `${text}\n\n[ALGA-REPLY-TOKEN ${nativeToken} ticketId=${nativeTicketId}]`,
    ].join('\r\n'));
    const message = await mapParsedMimeToEmailMessageDetails({ provider: 'microsoft', providerId: PROVIDER_ID, tenant: plainTenant, rawMimeBuffer: raw, parsed: await simpleParser(raw), fallbackMessageId: `native-provider-${MARK}` });
    expect(message.senderAuthentication?.contact?.authorization).toBe('untrusted');
    const priorSecret = process.env.NEXTAUTH_SECRET, priorOrigin = process.env.APP_BASE_URL, priorCapability = process.env.FORCE_CAPABILITIES;
    process.env.NEXTAUTH_SECRET = 'confirmation-test-secret-0123456789-abcdef';
    process.env.APP_BASE_URL = 'https://psa.example.test';
    delete process.env.FORCE_CAPABILITIES;
    const sendEmail = vi.fn().mockResolvedValueOnce({ success: false, error: 'Temporary provider failure' }).mockResolvedValue({ success: true });
    registerWorkflowEmailProvider({ TenantEmailService: { getInstance: () => ({ sendEmail }) }, StaticTemplateProcessor: class { constructor(public subject: string, public html: string, public text?: string) {} async process() { return { subject: this.subject, html: this.html, text: this.text }; } } } as any);
    const comments = () => db('comments').where({ tenant: plainTenant, ticket_id: nativeTicketId });
    try {
      expect((await serves('co-managed', plainTenant)).served).toBe(false);
      expect(await processInbound({ tenantId: plainTenant, providerId: PROVIDER_ID, emailData: message })).toMatchObject({ outcome: 'quarantined', ticketId: nativeTicketId });
      expect(await comments()).toHaveLength(0);
      expect((await db('co_management_deliveries').where({ tenant: plainTenant, delivery_kind: 'sender_contact_confirmation' }).first('state')).state).toBe('failed');
      registerServerMaintenanceJobs();
      expect(await runMaintenanceJob('inbound-sender-confirmation-recovery')).toMatchObject({ failed: 0 });
      expect(sendEmail).toHaveBeenCalledTimes(2);
      expect((sendEmail.mock.calls[1] as any)[0].to).toBe(contactEmail);
      const url = String((sendEmail.mock.calls[1] as any)[0].templateProcessor.text).match(/https:\/\/[^\s]+/)![0];
      const confirmationToken = new URL(url).searchParams.get('token')!;
      expect(await approveInboundContactSenderConfirmation(confirmationToken)).toMatchObject({ outcome: 'replied', ticketId: nativeTicketId });
      expect(await approveInboundContactSenderConfirmation(confirmationToken)).toBeNull();
      expect(await comments()).toHaveLength(1);
      expect((await comments())[0]).toMatchObject({ author_type: 'client', contact_id: contactId });
    } finally {
      resetWorkflowEmailProvider();
      if (priorSecret === undefined) delete process.env.NEXTAUTH_SECRET; else process.env.NEXTAUTH_SECRET = priorSecret;
      if (priorOrigin === undefined) delete process.env.APP_BASE_URL; else process.env.APP_BASE_URL = priorOrigin;
      if (priorCapability === undefined) delete process.env.FORCE_CAPABILITIES; else process.env.FORCE_CAPABILITIES = priorCapability;
    }
  });


  it('holds an unsigned contact reply for confirmation in a process without a mail provider and lets scheduled recovery deliver it', async () => {
    // The inbound email-service consumes the unified queue without registering the workflow mail provider.
    // Requesting a contact confirmation there must persist it for recovery, not surface as a token lookup failure.
    const { simpleParser } = await import('mailparser');
    const { mapParsedMimeToEmailMessageDetails } = await vi.importActual<typeof import('../../../../shared/services/email/unifiedInboundEmailQueueJobProcessor')>('../../../../shared/services/email/unifiedInboundEmailQueueJobProcessor');
    const { registerWorkflowEmailProvider, resetWorkflowEmailProvider } = await import('@alga-psa/shared/workflow/runtime/registries/workflowEmailRegistry');
    const { approveInboundContactSenderConfirmation } = await import('@alga-psa/co-managed/inboundSenderConfirmation');
    const { registerServerMaintenanceJobs } = await import('../../lib/jobs/registerServerMaintenanceJobs');
    const { runMaintenanceJob } = await import('@alga-psa/jobs/fanout');
    const plainTenant = await createTenant(db, 'Unregistered mail provider', { productCode: 'psa' });
    tenants.push(plainTenant);
    const enteredBy = await createUser(db, plainTenant);
    const clientId = uuidv4(), boardId = uuidv4(), statusId = uuidv4(), priorityId = uuidv4(), contactId = uuidv4(), nativeTicketId = uuidv4();
    const contactEmail = `noprov-${MARK}@example.test`, nativeToken = `native:${uuidv4()}`;
    await db('clients').insert({ tenant: plainTenant, client_id: clientId, client_name: 'No Provider Client', billing_cycle: 'monthly', is_tax_exempt: false });
    await db('contacts').insert({ tenant: plainTenant, contact_name_id: contactId, full_name: 'No Provider Requester', email: contactEmail, client_id: clientId, is_inactive: false });
    await db('boards').insert({ tenant: plainTenant, board_id: boardId, board_name: 'Support', is_default: true, is_inactive: false });
    await db('priorities').insert({ tenant: plainTenant, priority_id: priorityId, priority_name: 'High', item_type: 'ticket', color: '#EF4444', order_number: 10, created_by: enteredBy });
    await db('statuses').insert({ tenant: plainTenant, status_id: statusId, board_id: boardId, name: 'Open', status_type: 'ticket', is_closed: false, is_default: true, order_number: 10, created_by: enteredBy });
    await db('tickets').insert({ tenant: plainTenant, ticket_id: nativeTicketId, ticket_number: `NP-${MARK}`, title: 'No provider reply', client_id: clientId, contact_name_id: contactId, board_id: boardId, status_id: statusId, priority_id: priorityId, entered_by: enteredBy });
    await db('email_reply_tokens').insert({ tenant: plainTenant, token: nativeToken, ticket_id: nativeTicketId, entity_type: 'ticket', recipient_email: contactEmail });
    const text = `no-provider-contact-${MARK}`;
    const raw = Buffer.from([
      `From: No Provider Requester <${contactEmail}>`, 'To: support@example.test', 'Subject: Re: No provider reply',
      `Message-ID: <no-provider-${MARK}@example.test>`, 'Authentication-Results: outlook.com; dmarc=pass header.from=example.test',
      '', `${text}\n\n[ALGA-REPLY-TOKEN ${nativeToken} ticketId=${nativeTicketId}]`,
    ].join('\r\n'));
    const message = await mapParsedMimeToEmailMessageDetails({ provider: 'microsoft', providerId: PROVIDER_ID, tenant: plainTenant, rawMimeBuffer: raw, parsed: await simpleParser(raw), fallbackMessageId: `no-provider-${MARK}` });
    const priorSecret = process.env.NEXTAUTH_SECRET, priorOrigin = process.env.APP_BASE_URL, priorCapability = process.env.FORCE_CAPABILITIES;
    process.env.NEXTAUTH_SECRET = 'confirmation-test-secret-0123456789-abcdef';
    process.env.APP_BASE_URL = 'https://psa.example.test';
    delete process.env.FORCE_CAPABILITIES;
    const comments = () => db('comments').where({ tenant: plainTenant, ticket_id: nativeTicketId });
    const confirmation = () => db('co_management_deliveries').where({ tenant: plainTenant, delivery_kind: 'sender_contact_confirmation' }).first('state', 'payload');
    resetWorkflowEmailProvider();
    try {
      const held: any = await processInbound({ tenantId: plainTenant, providerId: PROVIDER_ID, emailData: message });
      expect(held).toMatchObject({ outcome: 'quarantined', ticketId: nativeTicketId, matchedBy: 'reply_token' });
      expect(await comments()).toHaveLength(0);
      expect(await db('tickets').where({ tenant: plainTenant }).count({ n: '*' }).first()).toMatchObject({ n: '1' });
      const pending = await confirmation();
      expect(pending.state).toBe('pending');
      expect((typeof pending.payload === 'string' ? JSON.parse(pending.payload) : pending.payload).state).toBe('pending');

      const sendEmail = vi.fn(async () => ({ success: true }));
      registerWorkflowEmailProvider({ TenantEmailService: { getInstance: () => ({ sendEmail }) }, StaticTemplateProcessor: class { constructor(public subject: string, public html: string, public text?: string) {} async process() { return { subject: this.subject, html: this.html, text: this.text }; } } } as any);
      registerServerMaintenanceJobs();
      expect(await runMaintenanceJob('inbound-sender-confirmation-recovery')).toMatchObject({ failed: 0 });
      expect(sendEmail).toHaveBeenCalledTimes(1);
      expect((sendEmail.mock.calls[0] as any)[0].to).toBe(contactEmail);
      const url = String((sendEmail.mock.calls[0] as any)[0].templateProcessor.text).match(/https:\/\/[^\s]+/)![0];
      expect(await approveInboundContactSenderConfirmation(new URL(url).searchParams.get('token')!)).toMatchObject({ outcome: 'replied', ticketId: nativeTicketId });
      expect(await comments()).toHaveLength(1);
      expect((await comments())[0]).toMatchObject({ author_type: 'client', contact_id: contactId });
      expect(await db('tickets').where({ tenant: plainTenant }).count({ n: '*' }).first()).toMatchObject({ n: '1' });
    } finally {
      resetWorkflowEmailProvider();
      if (priorSecret === undefined) delete process.env.NEXTAUTH_SECRET; else process.env.NEXTAUTH_SECRET = priorSecret;
      if (priorOrigin === undefined) delete process.env.APP_BASE_URL; else process.env.APP_BASE_URL = priorOrigin;
      if (priorCapability === undefined) delete process.env.FORCE_CAPABILITIES; else process.env.FORCE_CAPABILITIES = priorCapability;
    }
  });

  it('schedules failed and pending forged-header internal Microsoft confirmations for an ordinary PSA tenant', async () => {
    const { simpleParser } = await import('mailparser');
    const { mapParsedMimeToEmailMessageDetails } = await vi.importActual<typeof import('../../../../shared/services/email/unifiedInboundEmailQueueJobProcessor')>('../../../../shared/services/email/unifiedInboundEmailQueueJobProcessor');
    const { registerWorkflowEmailProvider, resetWorkflowEmailProvider } = await import('@alga-psa/shared/workflow/runtime/registries/workflowEmailRegistry');
    const { approveInboundSenderConfirmation } = await import('@alga-psa/co-managed/inboundSenderConfirmation');
    const { PgBossJobRunner } = await import('../../lib/jobs/runners/PgBossJobRunner');
    const { JobHandlerRegistry } = await import('../../lib/jobs/jobHandlerRegistry');
    const { registerAllJobHandlers } = await import('../../lib/jobs/registerAllHandlers');
    const { MAINTENANCE_FANOUT_JOB } = await import('../../lib/jobs/serverMaintenanceJobNames');
    const { serves } = await import('@alga-psa/core/capability');
    const plainTenant = await createTenant(db, 'Native sender confirmation', { productCode: 'psa' });
    tenants.push(plainTenant);
    const enteredBy = await createUser(db, plainTenant);
    const clientId = uuidv4(), boardId = uuidv4(), statusId = uuidv4(), priorityId = uuidv4(), contactId = uuidv4(), nativeTicketId = uuidv4();
    const contactEmail = `native-${MARK}@example.test`, actorEmail = `native-owner-${MARK}@example.test`, nativeToken = `native:${uuidv4()}`;
    const actorId = await createUser(db, plainTenant, { email: actorEmail, first_name: 'Native', last_name: 'Owner' });
    await db('clients').insert({ tenant: plainTenant, client_id: clientId, client_name: 'Native Client', billing_cycle: 'monthly', is_tax_exempt: false });
    await db('contacts').insert({ tenant: plainTenant, contact_name_id: contactId, full_name: 'Native Requester', email: contactEmail, client_id: clientId, is_inactive: false });
    await db('boards').insert({ tenant: plainTenant, board_id: boardId, board_name: 'Support', is_default: true, is_inactive: false });
    await db('priorities').insert({ tenant: plainTenant, priority_id: priorityId, priority_name: 'High', item_type: 'ticket', color: '#EF4444', order_number: 10, created_by: enteredBy });
    await db('statuses').insert({ tenant: plainTenant, status_id: statusId, board_id: boardId, name: 'Open', status_type: 'ticket', is_closed: false, is_default: true, order_number: 10, created_by: enteredBy });
    await db('tickets').insert({ tenant: plainTenant, ticket_id: nativeTicketId, ticket_number: `N-${MARK}`, title: 'Native reply', client_id: clientId, contact_name_id: contactId, board_id: boardId, status_id: statusId, priority_id: priorityId, entered_by: enteredBy });
    const roleId = uuidv4(), permissionId = uuidv4();
    await db('roles').insert({ tenant: plainTenant, role_id: roleId, role_name: `Native confirmation ${MARK}`, description: 'Integration test role', msp: true, client: false });
    await db('permissions').insert({ tenant: plainTenant, permission_id: permissionId, resource: 'ticket', action: 'update', msp: true, client: false });
    await db('role_permissions').insert({ tenant: plainTenant, role_id: roleId, permission_id: permissionId });
    await db('user_roles').insert({ tenant: plainTenant, user_id: actorId, role_id: roleId });
    await db('email_reply_tokens').insert({ tenant: plainTenant, token: nativeToken, ticket_id: nativeTicketId, entity_type: 'ticket', recipient_email: actorEmail });
    const text = `native-recovery-${MARK}`;
    const raw = Buffer.from([
      `From: Native Owner <${actorEmail}>`, 'To: support@example.test', 'Subject: Re: Native reply',
      `Message-ID: <native-recovery-${MARK}@example.test>`,
      'X-MS-Exchange-Organization-AuthAs: Internal',
      `AuthSource: ${actorEmail}`, `AuthAs: ${actorEmail}`,
      'Authentication-Results: outlook.com; dmarc=pass header.from=example.test',
      '', `${text}\n\n[ALGA-REPLY-TOKEN ${nativeToken} ticketId=${nativeTicketId}]`,
    ].join('\r\n'));
    const message = await mapParsedMimeToEmailMessageDetails({ provider: 'microsoft', providerId: PROVIDER_ID, tenant: plainTenant, rawMimeBuffer: raw, parsed: await simpleParser(raw), fallbackMessageId: `native-provider-${MARK}` });
    expect(message.senderAuthentication?.author?.authorization).toBe('confirmation_required');
    const priorSecret = process.env.NEXTAUTH_SECRET, priorOrigin = process.env.APP_BASE_URL, priorCapability = process.env.FORCE_CAPABILITIES;
    process.env.NEXTAUTH_SECRET = 'confirmation-test-secret-0123456789-abcdef';
    process.env.APP_BASE_URL = 'https://psa.example.test';
    delete process.env.FORCE_CAPABILITIES;
    const sendEmail = vi.fn().mockResolvedValueOnce({ success: false, error: 'Temporary provider failure' }).mockResolvedValue({ success: true });
    registerWorkflowEmailProvider({ TenantEmailService: { getInstance: () => ({ sendEmail }) }, StaticTemplateProcessor: class { constructor(public subject: string, public html: string, public text?: string) {} async process() { return { subject: this.subject, html: this.html, text: this.text }; } } } as any);
    const comments = () => db('comments').where({ tenant: plainTenant, ticket_id: nativeTicketId });
    let scheduler: InstanceType<typeof PgBossJobRunner> | undefined;
    try {
      expect((await serves('co-managed', plainTenant)).served).toBe(false);
      expect(await processInbound({ tenantId: plainTenant, providerId: PROVIDER_ID, emailData: message })).toMatchObject({ outcome: 'quarantined', ticketId: nativeTicketId });
      expect(await comments()).toHaveLength(0);
      expect((await db('co_management_deliveries').where({ tenant: plainTenant, delivery_kind: 'sender_confirmation' }).first('state')).state).toBe('failed');
      const pendingToken = `native:${uuidv4()}`, pendingText = `native-pending-${MARK}`;
      await db('email_reply_tokens').insert({ tenant: plainTenant, token: pendingToken, ticket_id: nativeTicketId, entity_type: 'ticket', recipient_email: actorEmail });
      const pendingRaw = Buffer.from([
        `From: Native Owner <${actorEmail}>`, 'To: support@example.test', 'Subject: Re: Native reply',
        `Message-ID: <native-pending-${MARK}@example.test>`,
        'X-MS-Exchange-Organization-AuthAs: Internal', `AuthSource: ${actorEmail}`, `AuthAs: ${actorEmail}`,
        'Authentication-Results: outlook.com; dmarc=pass header.from=example.test',
        '', `${pendingText}\n\n[ALGA-REPLY-TOKEN ${pendingToken} ticketId=${nativeTicketId}]`,
      ].join('\r\n'));
      resetWorkflowEmailProvider();
      const pendingMessage = await mapParsedMimeToEmailMessageDetails({ provider: 'microsoft', providerId: PROVIDER_ID, tenant: plainTenant,
        rawMimeBuffer: pendingRaw, parsed: await simpleParser(pendingRaw), fallbackMessageId: `native-pending-${MARK}` });
      expect(await processInbound({ tenantId: plainTenant, providerId: PROVIDER_ID, emailData: pendingMessage }))
        .toMatchObject({ outcome: 'quarantined', ticketId: nativeTicketId });
      expect(await comments()).toHaveLength(0);
      const pendingDelivery = await db('co_management_deliveries').where({ tenant: plainTenant, delivery_kind: 'sender_confirmation' })
        .whereRaw("payload->>'providerMessageId' = ?", [pendingMessage.providerIdentity || pendingMessage.id]).first('state', 'attempts');
      expect(pendingDelivery).toMatchObject({ state: 'pending', attempts: 0 });
      registerWorkflowEmailProvider({ TenantEmailService: { getInstance: () => ({ sendEmail }) },
        StaticTemplateProcessor: class { constructor(public subject: string, public html: string, public text?: string) {} async process() { return { subject: this.subject, html: this.html, text: this.text }; } } } as any);
      // Exercise the production fan-out handler on a real pg-boss worker. The
      // durable catalog uses a five-minute cadence; the test shortens only the
      // installed row to one minute so it observes a real cron dispatch promptly.
      await registerAllJobHandlers({ includeEnterprise: false, force: true });
      const fanout = JobHandlerRegistry.get(MAINTENANCE_FANOUT_JOB);
      if (!fanout) throw new Error('Production maintenance fan-out handler was not registered.');
      PgBossJobRunner.reset();
      scheduler = await PgBossJobRunner.create();
      await scheduler.registerHandler(fanout.config);
      const { resolveCeMaintenanceSchedules } = await import('@alga-psa/types');
      expect(resolveCeMaintenanceSchedules({}).find((entry: any) => entry.jobName === 'inbound-sender-confirmation-recovery')?.cron).toBe('*/5 * * * *');
      const recoveryScheduleId = 'maintenance-fanout:inbound-sender-confirmation-recovery';
      await scheduler.scheduleGlobalRecurringJob(MAINTENANCE_FANOUT_JOB, '*/5 * * * *', {
        scheduleId: recoveryScheduleId, timezone: 'UTC', data: { jobName: 'inbound-sender-confirmation-recovery' },
        queuePolicy: 'stately', expireInSeconds: 3600,
      });
      // Use pg-boss's real cron schedule at a one-minute test cadence to bound
      // this integration case while preserving the production handler/queue path.
      await scheduler.scheduleGlobalRecurringJob(MAINTENANCE_FANOUT_JOB, '* * * * *', {
        scheduleId: recoveryScheduleId, timezone: 'UTC', data: { jobName: 'inbound-sender-confirmation-recovery' },
        queuePolicy: 'stately', expireInSeconds: 3600,
      });
      await vi.waitFor(async () => {
        expect(sendEmail).toHaveBeenCalledTimes(3);
      }, { timeout: 75_000, interval: 250 });
      expect(sendEmail).toHaveBeenCalledTimes(3);
      const retryDelivery = await db('co_management_deliveries').where({ tenant: plainTenant, delivery_kind: 'sender_confirmation' })
        .whereRaw("payload->>'providerMessageId' = ?", [message.providerIdentity || message.id]).first('state', 'attempts');
      expect(retryDelivery)
        .toMatchObject({ state: 'sent', attempts: 2 });
      const pendingSentDelivery = await db('co_management_deliveries').where({ tenant: plainTenant, delivery_kind: 'sender_confirmation' })
        .whereRaw("payload->>'providerMessageId' = ?", [pendingMessage.providerIdentity || pendingMessage.id]).first('state', 'attempts');
      expect(pendingSentDelivery).toMatchObject({ state: 'sent', attempts: 1 });
      expect((sendEmail.mock.calls[1] as any)[0].to).toBe(actorEmail);
      expect((sendEmail.mock.calls[2] as any)[0].to).toBe(actorEmail);
      const retryUrl = String((sendEmail.mock.calls[1] as any)[0].templateProcessor.text).match(/https:\/\/[^\s]+/)![0];
      const confirmationToken = new URL(retryUrl).searchParams.get('token')!;
      const pendingUrl = String((sendEmail.mock.calls[2] as any)[0].templateProcessor.text).match(/https:\/\/[^\s]+/)![0];
      const pendingConfirmationToken = new URL(pendingUrl).searchParams.get('token')!;
      const approvedActor = { tenant: plainTenant, user_id: actorId, user_type: 'internal', email: actorEmail };
      expect(await approveInboundSenderConfirmation(confirmationToken, approvedActor)).toMatchObject({ ticketId: nativeTicketId });
      expect(await approveInboundSenderConfirmation(confirmationToken, approvedActor)).toBeNull();
      expect(await comments()).toHaveLength(1);
      expect((await comments())[0]).toMatchObject({ author_type: 'internal', user_id: actorId });
      expect(await processInbound({ tenantId: plainTenant, providerId: PROVIDER_ID, emailData: message })).toMatchObject({ outcome: 'deduped', ticketId: nativeTicketId });
      expect(await approveInboundSenderConfirmation(pendingConfirmationToken, approvedActor)).toMatchObject({ ticketId: nativeTicketId });
      expect(await approveInboundSenderConfirmation(pendingConfirmationToken, approvedActor)).toBeNull();
      expect(await comments()).toHaveLength(2);
      expect(await comments().whereRaw('note::text ILIKE ?', [`%${pendingText}%`])).toHaveLength(1);
      expect((await comments().whereRaw('note::text ILIKE ?', [`%${pendingText}%`]))[0]).toMatchObject({ author_type: 'internal', user_id: actorId });
      expect(await processInbound({ tenantId: plainTenant, providerId: PROVIDER_ID, emailData: pendingMessage })).toMatchObject({ outcome: 'deduped', ticketId: nativeTicketId });
      expect(await comments()).toHaveLength(2);
    } finally {
      if (scheduler) {
        await scheduler.unscheduleGlobalRecurringJob('maintenance-fanout:inbound-sender-confirmation-recovery');
        await scheduler.stop();
        PgBossJobRunner.reset();
      }
      resetWorkflowEmailProvider();
      if (priorSecret === undefined) delete process.env.NEXTAUTH_SECRET; else process.env.NEXTAUTH_SECRET = priorSecret;
      if (priorOrigin === undefined) delete process.env.APP_BASE_URL; else process.env.APP_BASE_URL = priorOrigin;
      if (priorCapability === undefined) delete process.env.FORCE_CAPABILITIES; else process.env.FORCE_CAPABILITIES = priorCapability;
    }
  }, 120_000);

  it('confirmation rejects expiry, content changes and revoked grants, and concurrent redemption writes one comment', async () => {
    const { registerWorkflowEmailProvider, resetWorkflowEmailProvider } = await import('@alga-psa/shared/workflow/runtime/registries/workflowEmailRegistry');
    const { approveInboundSenderConfirmation } = await import('@alga-psa/co-managed/inboundSenderConfirmation');
    const priorSecret = process.env.NEXTAUTH_SECRET, priorOrigin = process.env.APP_BASE_URL;
    process.env.NEXTAUTH_SECRET = 'confirmation-test-secret-0123456789-abcdef';
    process.env.APP_BASE_URL = 'https://psa.example.test';
    const sendEmail = vi.fn(async () => ({ success: true }));
    registerWorkflowEmailProvider({
      TenantEmailService: { getInstance: () => ({ sendEmail }) },
      StaticTemplateProcessor: class { constructor(public subject: string, public html: string, public text?: string) {} async process() { return { subject: this.subject, html: this.html, text: this.text }; } },
    } as any);
    const actor = { tenant: customerTenant, user_id: aliceId, user_type: 'internal', email: aliceEmail };
    const request = async (label: string) => {
      const text = `confirmation-edge-${label}-${MARK}`;
      const message = emailData(`<msg-${label}-${MARK}@customer-it.example.test>`, text, null, { provider: 'microsoft' });
      await processInbound({ tenantId: ticketTenant, providerId: PROVIDER_ID, emailData: message });
      const sent = (sendEmail.mock.calls.at(-1) as any)[0];
      const url = String(sent.templateProcessor.text).match(/https:\/\/[^\s]+/)?.[0];
      const confirmationToken = new URL(url!).searchParams.get('token')!;
      const claim = JSON.parse(Buffer.from(confirmationToken.split('.')[0], 'base64url').toString());
      return { text, confirmationToken, sourceId: claim.sourceId };
    };
    try {
      const expired = await request('expired');
      const expiredRow = await db('co_management_deliveries').where({ tenant: ticketTenant, delivery_kind: 'sender_confirmation', source_id: expired.sourceId }).first('payload');
      await db('co_management_deliveries').where({ tenant: ticketTenant, delivery_kind: 'sender_confirmation', source_id: expired.sourceId }).update({ payload: { ...expiredRow.payload, expiresAt: new Date(Date.now() - 60_000).toISOString() } });
      expect(await approveInboundSenderConfirmation(expired.confirmationToken, actor)).toBeNull();
      expect(await sharedComments(expired.text)).toHaveLength(0);

      const changed = await request('changed');
      const changedRow = await db('co_management_deliveries').where({ tenant: ticketTenant, delivery_kind: 'sender_confirmation', source_id: changed.sourceId }).first('payload');
      await db('co_management_deliveries').where({ tenant: ticketTenant, delivery_kind: 'sender_confirmation', source_id: changed.sourceId }).update({ payload: { ...changedRow.payload, text: 'tampered after the confirmation email' } });
      expect(await approveInboundSenderConfirmation(changed.confirmationToken, actor)).toBeNull();
      expect(await sharedComments(changed.text)).toHaveLength(0);

      const revoked = await request('revoked');
      await db('co_management_ticket_work').where({ tenant: ticketTenant, ticket_id: ticketId }).update({ grant_revoked_at: new Date() });
      expect(await approveInboundSenderConfirmation(revoked.confirmationToken, actor)).toBeNull();
      expect(await sharedComments(revoked.text)).toHaveLength(0);
      await db('co_management_ticket_work').where({ tenant: ticketTenant, ticket_id: ticketId }).update({ grant_revoked_at: null });

      const concurrent = await request('concurrent');
      const results = await Promise.all([
        approveInboundSenderConfirmation(concurrent.confirmationToken, actor),
        approveInboundSenderConfirmation(concurrent.confirmationToken, actor),
      ]);
      expect(results.filter(Boolean)).toHaveLength(1);
      expect(await sharedComments(concurrent.text)).toHaveLength(1);

      const interruptedBeforeWrite = await request('interrupted-before-write');
      const beforeRow = await db('co_management_deliveries').where({ tenant: ticketTenant, delivery_kind: 'sender_confirmation', source_id: interruptedBeforeWrite.sourceId }).first('payload');
      await db('co_management_deliveries').where({ tenant: ticketTenant, delivery_kind: 'sender_confirmation', source_id: interruptedBeforeWrite.sourceId })
        .update({ payload: { ...beforeRow.payload, state: 'redeeming', redemptionId: uuidv4() }, updated_at: new Date(Date.now() - 61_000) });
      expect(await approveInboundSenderConfirmation(interruptedBeforeWrite.confirmationToken, actor)).toMatchObject({ ticketId });
      expect(await sharedComments(interruptedBeforeWrite.text)).toHaveLength(1);

      const activeClaim = await request('active-claim');
      const activeRow = await db('co_management_deliveries').where({ tenant: ticketTenant, delivery_kind: 'sender_confirmation', source_id: activeClaim.sourceId }).first('payload');
      await db('co_management_deliveries').where({ tenant: ticketTenant, delivery_kind: 'sender_confirmation', source_id: activeClaim.sourceId })
        .update({ payload: { ...activeRow.payload, state: 'redeeming', redemptionId: uuidv4() }, updated_at: new Date() });
      expect(await approveInboundSenderConfirmation(activeClaim.confirmationToken, actor)).toBeNull();
      expect(await sharedComments(activeClaim.text)).toHaveLength(0);

      const interruptedAfterWrite = await request('interrupted-after-write');
      const afterRow = await db('co_management_deliveries').where({ tenant: ticketTenant, delivery_kind: 'sender_confirmation', source_id: interruptedAfterWrite.sourceId }).first('payload');
      const { coManagedInboundCommentSeam } = await import('@alga-psa/shared/lib/coManagedDelivery');
      const writer = await coManagedInboundCommentSeam.resolve(ticketTenant);
      expect(writer).toBeTruthy();
      await writer!.write({
        tenant: afterRow.payload.tenant,
        ticketId: afterRow.payload.ticketId,
        relationshipId: afterRow.payload.relationshipId,
        threadId: afterRow.payload.threadId,
        parentCommentId: afterRow.payload.parentCommentId,
        audience: afterRow.payload.audience,
        actor: afterRow.payload.actor,
        operationId: afterRow.payload.operationId,
        text: afterRow.payload.text,
      });
      expect(await sharedComments(interruptedAfterWrite.text)).toHaveLength(1);
      await db('co_management_deliveries').where({ tenant: ticketTenant, delivery_kind: 'sender_confirmation', source_id: interruptedAfterWrite.sourceId })
        .update({ payload: { ...afterRow.payload, state: 'redeeming', redemptionId: uuidv4() }, updated_at: new Date(Date.now() - 61_000) });
      expect(await approveInboundSenderConfirmation(interruptedAfterWrite.confirmationToken, actor)).toMatchObject({ ticketId });
      expect(await sharedComments(interruptedAfterWrite.text)).toHaveLength(1);
    } finally {
      resetWorkflowEmailProvider();
      if (priorSecret === undefined) delete process.env.NEXTAUTH_SECRET; else process.env.NEXTAUTH_SECRET = priorSecret;
      if (priorOrigin === undefined) delete process.env.APP_BASE_URL; else process.env.APP_BASE_URL = priorOrigin;
    }
  });

  it('does not let forged Gmail headers attribute Alice until she confirms the exact pending message', async () => {
    const { registerWorkflowEmailProvider, resetWorkflowEmailProvider } = await import('@alga-psa/shared/workflow/runtime/registries/workflowEmailRegistry');
    const priorSecret = process.env.NEXTAUTH_SECRET, priorOrigin = process.env.APP_BASE_URL;
    process.env.NEXTAUTH_SECRET = 'confirmation-test-secret-0123456789-abcdef';
    process.env.APP_BASE_URL = 'https://psa.example.test';
    const sendEmail = vi.fn(async () => ({ success: true }));
    registerWorkflowEmailProvider({
      TenantEmailService: { getInstance: () => ({ sendEmail }) },
      StaticTemplateProcessor: class { constructor(public subject: string, public html: string, public text?: string) {} async process() { return { subject: this.subject, html: this.html, text: this.text }; } },
    } as any);
    try {
      const text = `forged-google-headers-${MARK}`;
      const forged = emailData(`<msg-${MARK}-forged-google@customer-it.example.test>`, text,
        'mx.google.com; dmarc=pass header.from=customer-it.example.test', { provider: 'google', authenticatedMailbox: null });
      const result: any = await processInbound({ tenantId: ticketTenant, providerId: PROVIDER_ID, emailData: forged });
      expect(result).toMatchObject({ outcome: 'quarantined', reason: 'co_managed_confirmation_requested' });
      expect(await sharedComments(text)).toHaveLength(0);
      expect(sendEmail).toHaveBeenCalledTimes(1);
      expect((sendEmail.mock.calls[0] as any)[0]).toMatchObject({ to: aliceEmail });
    } finally {
      resetWorkflowEmailProvider();
      if (priorSecret === undefined) delete process.env.NEXTAUTH_SECRET; else process.env.NEXTAUTH_SECRET = priorSecret;
      if (priorOrigin === undefined) delete process.env.APP_BASE_URL; else process.env.APP_BASE_URL = priorOrigin;
    }
  });

  it('rejects a forged address that does not resolve to an active participant before any comment write', async () => {
    const strangerTenant = await createTenant(db, `Inbound Stranger ${MARK}`, { productCode: 'psa' });
    tenants.push(strangerTenant);
    const strangerId = await createUser(db, strangerTenant, { first_name: 'Sam', last_name: 'Stranger', email: `stranger-${MARK}@unrelated.example.test` });
    const text = `cross-tenant-denied-${MARK}`;
    const message = emailData(`<msg-${MARK}-stranger@unrelated.example.test>`, text, ALIGNED_AUTH, { provider: 'microsoft' });
    message.from.email = `stranger-${MARK}@unrelated.example.test`;
    const result: any = await processInbound({ tenantId: ticketTenant, providerId: PROVIDER_ID, emailData: message });
    expect(result).toMatchObject({ outcome: 'quarantined', reason: 'co_managed_sender_unauthenticated' });
    expect(await sharedComments(text)).toHaveLength(0);
    expect(await db('users').where({ tenant: strangerTenant, user_id: strangerId })).toHaveLength(1);
  });

  it('email-service writes no comment and queues one ack; the sender path sends it once; a replay adds nothing', async () => {
    const { registerWorkflowEmailProvider } = await import('@alga-psa/shared/workflow/runtime/registries/workflowEmailRegistry');
    const { REFUSAL_ACK_KIND, deliverPendingRefusalAcks } = await import('@alga-psa/co-managed/refusalAck');
    const { processInboundEmailInApp } = await import('../../../../shared/services/email/processInboundEmailInApp');
    // Earlier confirmation cases intentionally ran without a mail provider, leaving durable
    // confirmation intents pending. Keep this refusal-ack assertion isolated from that queue.
    await db('co_management_deliveries').where({ tenant: ticketTenant, delivery_kind: 'sender_confirmation' }).update({ state: 'sent' });
    await db('co_management_deliveries').where({ tenant: ticketTenant, delivery_kind: REFUSAL_ACK_KIND }).where('state', 'pending').update({ state: 'sent' });
    const legacy = `cm1:${uuidv4()}`;
    await db('email_reply_tokens').insert({ tenant: ticketTenant, token: legacy, ticket_id: ticketId, comment_id: parentCommentId, entity_type: 'ticket', recipient_email: aliceEmail,
      metadata: JSON.stringify({ namespace: 'cm', version: 1, relationshipId }) });
    const text = `refused-${MARK}`;
    const message = { ...emailData(`<msg-${MARK}-3@customer-it.example.test>`, text) };
    message.body = { text: `${text}\n\n[ALGA-REPLY-TOKEN ${legacy} ticketId=${ticketId} commentId=${parentCommentId} threadId=${threadId}]` };
    const acks = () => db('co_management_deliveries').where({ tenant: ticketTenant, delivery_kind: REFUSAL_ACK_KIND });
    const ackCountBefore = (await acks()).length;

    // email-service has no workflow email provider: the ack must be durably queued, not dropped.
    const result: any = await processInboundEmailInApp({ tenantId: ticketTenant, providerId: PROVIDER_ID, emailData: message });
    expect(result).toMatchObject({ outcome: 'quarantined', reason: 'co_managed_token_refused' });
    expect(await sharedComments(text)).toHaveLength(0);
    let rows = await acks();
    expect(rows).toHaveLength(ackCountBefore + 1);
    expect(rows[0]).toMatchObject({ state: 'pending', recipient: aliceEmail, attempts: 0 });

    // Replaying the refused message adds no second ack.
    await processInboundEmailInApp({ tenantId: ticketTenant, providerId: PROVIDER_ID, emailData: message });
    expect(await acks()).toHaveLength(ackCountBefore + 1);

    // A process with a mail provider (server recovery job) sends it.
    const sendEmail = vi.fn(async () => ({ success: true }));
    registerWorkflowEmailProvider({
      TenantEmailService: { getInstance: () => ({ sendEmail }) },
      StaticTemplateProcessor: class { constructor(public subject: string, public html: string, public text?: string) {} async process() { return { subject: this.subject, html: this.html, text: this.text }; } },
    } as any);
    expect(await deliverPendingRefusalAcks(ticketTenant)).toEqual({ sent: 1, failed: 0 });
    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect((sendEmail.mock.calls[0] as any)[0]).toMatchObject({ to: aliceEmail, headers: expect.objectContaining({ 'Auto-Submitted': expect.any(String) }) });
    rows = await acks();
    expect(rows[0]).toMatchObject({ state: 'sent', attempts: 1 });

    // Sweeping again, or replaying the refused message now that this process can send, sends nothing more.
    expect(await deliverPendingRefusalAcks(ticketTenant)).toEqual({ sent: 0, failed: 0 });
    await processInboundEmailInApp({ tenantId: ticketTenant, providerId: PROVIDER_ID, emailData: message });
    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect(await acks()).toHaveLength(1);
    expect(await sharedComments(text)).toHaveLength(0);
    (await import('@alga-psa/shared/workflow/runtime/registries/workflowEmailRegistry')).resetWorkflowEmailProvider();
  });

  it('drives real owner and contact confirmation pages through Chromium across public and internal origins', async () => {
    const { registerWorkflowEmailProvider, resetWorkflowEmailProvider } = await import('@alga-psa/shared/workflow/runtime/registries/workflowEmailRegistry');
    const { requestInboundSenderConfirmation, requestInboundContactSenderConfirmation } = await import('@alga-psa/co-managed/inboundSenderConfirmation');
    const previous = { secret: process.env.NEXTAUTH_SECRET, nextAuthUrl: process.env.NEXTAUTH_URL, appBaseUrl: process.env.APP_BASE_URL };
    process.env.NEXTAUTH_SECRET = 'confirmation-test-secret-0123456789-abcdef';
    const sendEmail = vi.fn(async () => ({ success: true }));
    registerWorkflowEmailProvider({
      TenantEmailService: { getInstance: () => ({ sendEmail }) },
      StaticTemplateProcessor: class { constructor(public subject: string, public html: string, public text?: string) {} async process() { return { subject: this.subject, html: this.html, text: this.text }; } },
    } as any);
    try {
      await withConfirmationBrowser(async ({ origin, browser, lastOrigin, lastReferer }) => {
        const ownerText = `chromium-owner-${MARK}`;
        await requestInboundSenderConfirmation({ tenant: ticketTenant, actor: { tenant: customerTenant, userId: aliceId }, actorEmail: aliceEmail,
          ticketId, relationshipId, threadId, parentCommentId, audience: 'shared_it', replyToken: token,
          providerId: PROVIDER_ID, providerMessageId: `browser-owner-${MARK}`, text: ownerText });
        const ownerEmail = (sendEmail.mock.calls[0] as any)[0].templateProcessor.text as string;
        const ownerUrl = new URL(ownerEmail.match(/https?:\/\/[^\s]+/)![0]);
        expect(ownerUrl.origin).toBe(origin);
        const ownerToken = ownerUrl.searchParams.get('token')!;
        const page = await browser.newPage();
        await page.goto(ownerUrl.toString());
        const signInHref = await page.$eval('a', (link) => (link as HTMLAnchorElement).href);
        const callbackUrl = new URL(signInHref).searchParams.get('callbackUrl')!;
        expect(new URL(callbackUrl).origin).toBe(origin);
        expect(new URL(callbackUrl).searchParams.get('token')).toBe(ownerToken);
        await page.goto(signInHref);
        await Promise.all([page.waitForNavigation(), page.click('a#sign-in')]);
        expect(page.url()).toBe(callbackUrl);
        const confirmationResponse = await page.goto(callbackUrl);
        expect(confirmationResponse?.headers()['referrer-policy']).toBe('origin');
        expect(await page.$eval('meta[name="referrer"]', (meta) => meta.getAttribute('content'))).toBe('origin');
        await page.evaluate(() => {
          const link = document.createElement('a'); link.href = `${location.origin}/__referrer-sink`; link.id = 'referrer-check'; link.textContent = 'Continue'; link.style.display = 'block'; document.body.append(link);
        });
        await Promise.all([page.waitForNavigation(), page.click('#referrer-check')]);
        expect(lastReferer()).toBe(`${origin}/`);
        await page.goto(callbackUrl);

        // Chromium reproduces the old page policy: it emits Origin: null and the live handler denies it.
        await page.goto(`${origin}/__baseline?token=${encodeURIComponent(ownerToken)}`);
        expect(await page.$eval('meta[name="referrer"]', (meta) => meta.getAttribute('content'))).toBe('no-referrer');
        const baseline = await Promise.all([page.waitForNavigation(), page.click('form button')]);
        expect(lastOrigin()).toBe('null');
        expect(baseline[0]?.status()).toBe(403);

        await page.goto(callbackUrl);
        const approved = await Promise.all([page.waitForNavigation(), page.click('form button')]);
        expect(lastOrigin()).toBe(origin);
        expect(approved[0]?.status()).toBe(200);
        await page.evaluate(({ action, token }) => {
          const form = document.createElement('form'); form.method = 'post'; form.action = action;
          const input = document.createElement('input'); input.name = 'token'; input.value = token; form.append(input);
          const button = document.createElement('button'); button.textContent = 'Confirm reply again'; form.append(button); document.body.append(form);
        }, { action: `${origin}/api/co-managed/inbound-confirmation`, token: ownerToken });
        const replay = await Promise.all([page.waitForNavigation(), page.click('form button')]);
        expect(replay[0]?.status()).toBe(403);
        const ownerRows = await sharedComments(ownerText);
        expect(ownerRows).toHaveLength(1);
        expect(ownerRows[0]).toMatchObject({ tenant: ticketTenant, ticket_id: ticketId, author_type: 'internal', is_internal: true });
        const ownerActor = await db('collaboration_actor_references').where({ tenant: ticketTenant, actor_reference_id: ownerRows[0].actor_reference_id }).first();
        expect(ownerActor).toMatchObject({ actor_tenant: customerTenant, actor_user_id: aliceId });

        const contactEmail = `rita-${MARK}@example.com`, contactText = `chromium-contact-${MARK}`, nativeToken = `native:${uuidv4()}`;
        await db('email_reply_tokens').insert({ tenant: ticketTenant, token: nativeToken, ticket_id: ticketId, comment_id: parentCommentId, entity_type: 'ticket', recipient_email: contactEmail, metadata: null });
        const contactMessage = { id: `browser-contact-${MARK}`, provider: 'microsoft', providerId: PROVIDER_ID, tenant: ticketTenant,
          receivedAt: new Date().toISOString(), from: { email: contactEmail, name: 'Rita Requester' }, to: [{ email: 'support@msp.example.test' }],
          subject: 'Re: Shared ticket', body: { text: `${contactText}\n\n[ALGA-REPLY-TOKEN ${nativeToken} ticketId=${ticketId} commentId=${parentCommentId} threadId=${threadId}]` }, attachments: [], headers: {} } as any;
        const { parseEmailReplyBody } = await import('../../../../shared/workflow/actions/emailWorkflowActions');
        const { canonicalizeInboundReplyBody } = await import('../../../../shared/services/email/inboundEmbeddedImageUrlRewrite');
        const parsedContact = await parseEmailReplyBody({ text: contactMessage.body.text });
        const canonicalContact = await canonicalizeInboundReplyBody({ text: parsedContact.sanitizedText, html: parsedContact.sanitizedHtml });
        await requestInboundContactSenderConfirmation({ tenant: ticketTenant, contactId: requesterContactId, contactEmail, ticketId,
          providerId: PROVIDER_ID, providerMessageId: `browser-contact-${MARK}`, emailData: contactMessage,
          canonicalContent: { content: canonicalContact.serialized, previewHtml: canonicalContact.html, previewText: canonicalContact.text, contentSha256: canonicalContact.sha256 } });
        const contactEmailText = (sendEmail.mock.calls[1] as any)[0].templateProcessor.text as string;
        const contactUrl = new URL(contactEmailText.match(/https?:\/\/[^\s]+/)![0]);
        expect(contactUrl.origin).toBe(origin);
        const contactPage = await browser.newPage();
        const contactResponse = await contactPage.goto(contactUrl.toString());
        expect(contactResponse?.headers()['referrer-policy']).toBe('origin');
        expect(await contactPage.$eval('meta[name="referrer"]', (meta) => meta.getAttribute('content'))).toBe('origin');
        const contactApproved = await Promise.all([contactPage.waitForNavigation(), contactPage.click('form button')]);
        expect(lastOrigin()).toBe(origin);
        expect(contactApproved[0]?.status()).toBe(200);
        await contactPage.evaluate(({ action, token }) => {
          const form = document.createElement('form'); form.method = 'post'; form.action = action;
          const input = document.createElement('input'); input.name = 'token'; input.value = token; form.append(input);
          const button = document.createElement('button'); button.textContent = 'Confirm reply again'; form.append(button); document.body.append(form);
        }, { action: `${origin}/api/co-managed/inbound-confirmation`, token: contactUrl.searchParams.get('token')! });
        const contactReplay = await Promise.all([contactPage.waitForNavigation(), contactPage.click('form button')]);
        expect(contactReplay[0]?.status()).toBe(403);
        const contactRows = await sharedComments(contactText);
        expect(contactRows).toHaveLength(1);
        expect(contactRows[0]).toMatchObject({ tenant: ticketTenant, ticket_id: ticketId, author_type: 'client', contact_id: requesterContactId, is_internal: false });
      });
    } finally {
      resetWorkflowEmailProvider();
      if (previous.secret === undefined) delete process.env.NEXTAUTH_SECRET; else process.env.NEXTAUTH_SECRET = previous.secret;
      if (previous.nextAuthUrl === undefined) delete process.env.NEXTAUTH_URL; else process.env.NEXTAUTH_URL = previous.nextAuthUrl;
      if (previous.appBaseUrl === undefined) delete process.env.APP_BASE_URL; else process.env.APP_BASE_URL = previous.appBaseUrl;
    }
  }, 120_000);
});

describe('contact confirmation through the Next server', () => {
  const secret = 'next-route-confirmation-secret-0123456789';
  let child: ChildProcess | undefined;
  let origin: string;
  let distDir: string;
  let serverOutput = '';

  beforeAll(async () => {
    processInbound = (await import('../../../../shared/services/email/processInboundEmailInApp')).processInboundEmailInApp;
    const serverDir = path.resolve(import.meta.dirname, '../../..');
    distDir = await mkdtemp(path.join(serverDir, '.next-contact-confirmation-'));
    const portProbe = createServer();
    await new Promise<void>(resolve => portProbe.listen(0, '127.0.0.1', resolve));
    const port = (portProbe.address() as import('node:net').AddressInfo).port;
    await new Promise<void>(resolve => portProbe.close(() => resolve()));
    origin = `http://127.0.0.1:${port}`;
    const connection = db.client.config.connection as Knex.PgConnectionConfig;
    const { getAdminConnection } = await import('@alga-psa/db');
    const admin = (await getAdminConnection()).client.config.connection as Knex.PgConnectionConfig;
    // A separate process compiles the real app and route with Next's config.
    // Vitest's module mocks cannot mask its RSC module resolution or admission.
    child = spawn(process.execPath, ['--import', 'tsx', 'dev-server.ts'], {
      cwd: serverDir,
      env: {
        ...process.env, NODE_ENV: 'development', PORT: String(port), HOSTNAME: '127.0.0.1',
        NEXT_DIST_DIR: path.relative(serverDir, distDir), E2E_SKIP_APP_INIT: 'true',
        NEXTAUTH_URL: origin, APP_BASE_URL: origin, NEXTAUTH_SECRET: secret,
        FORCE_CAPABILITIES: 'co-managed:off', SECRET_READ_CHAIN: 'env',
        DB_NAME_SERVER: connection.database, DB_HOST: connection.host, DB_PORT: String(connection.port),
        DB_USER_SERVER: connection.user, DB_USER_ADMIN: admin.user,
        DB_HOST_ADMIN: admin.host, DB_PORT_ADMIN: String(admin.port),
        DB_PASSWORD_ADMIN: String(admin.password), postgres_password: String(admin.password),
        DB_PASSWORD_SERVER: String(connection.password), db_password_server: String(connection.password),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    for (const stream of [child.stdout, child.stderr]) {
      stream!.on('data', chunk => { serverOutput = (serverOutput + chunk.toString()).slice(-30_000); });
    }
    await vi.waitFor(() => {
      if (child!.exitCode !== null) throw new Error(`Next exited: ${serverOutput}`);
      expect(serverOutput).toContain('[dev-server] ready');
    }, { timeout: 120_000, interval: 100 });
  }, 130_000);

  afterAll(async () => {
    if (child && child.exitCode === null) {
      const exited = once(child, 'exit');
      child.kill('SIGTERM');
      const force = setTimeout(() => child?.kill('SIGKILL'), 5_000);
      try { await exited; } finally { clearTimeout(force); }
    }
    if (distDir) await rm(distDir, { recursive: true, force: true });
  });

  it.each(['text', 'html', 'multipart'] as const)('ingests and confirms an unsigned %s contact reply through Chromium and Next exactly once', async format => {
    const { registerWorkflowEmailProvider, resetWorkflowEmailProvider } = await import('@alga-psa/shared/workflow/runtime/registries/workflowEmailRegistry');
    const { mapParsedMimeToEmailMessageDetails } = await vi.importActual<typeof import('../../../../shared/services/email/unifiedInboundEmailQueueJobProcessor')>('../../../../shared/services/email/unifiedInboundEmailQueueJobProcessor');
    const { simpleParser } = await import('mailparser');
    const prior = { secret: process.env.NEXTAUTH_SECRET, origin: process.env.NEXTAUTH_URL };
    process.env.NEXTAUTH_SECRET = secret;
    process.env.NEXTAUTH_URL = origin;
    const sendEmail = vi.fn(async () => ({ success: true }));
    registerWorkflowEmailProvider({
      TenantEmailService: { getInstance: () => ({ sendEmail }) },
      StaticTemplateProcessor: class { constructor(public subject: string, public html: string, public text?: string) {} },
    } as any);
    let browser: import('puppeteer').Browser | undefined;
    try {
      const contactEmail = `rita-${MARK}@example.com`, text = `next-contact-${format}-${MARK}`;
      const nativeToken = `native:${uuidv4()}`;
      await db('email_reply_tokens').insert({ tenant: ticketTenant, token: nativeToken, ticket_id: ticketId, entity_type: 'ticket', recipient_email: contactEmail });
      const marker = `[ALGA-REPLY-TOKEN ${nativeToken} ticketId=${ticketId}]`;
      const htmlReply = `<p><strong>${text}</strong> <a href="https://example.com/status">Status</a></p><p>${marker}</p>`;
      const plainReply = format === 'multipart' ? `UNSEEN-PLAIN-ALTERNATIVE-${MARK}\n\n${marker}` : `${text}\n\n${marker}`;
      const mime = Buffer.from([
        `From: Rita Requester <${contactEmail}>`, 'To: support@msp.example.test', 'Subject: Re: Shared ticket',
        'Authentication-Results: attacker; dmarc=pass header.from=example.com',
        ...(format === 'multipart' ? ['MIME-Version: 1.0', 'Content-Type: multipart/alternative; boundary="reply-boundary"', '',
          '--reply-boundary', 'Content-Type: text/plain; charset=utf-8', '', plainReply,
          '--reply-boundary', 'Content-Type: text/html; charset=utf-8', '', htmlReply, '--reply-boundary--'] :
          [`Content-Type: text/${format === 'html' ? 'html' : 'plain'}; charset=utf-8`, '', format === 'html' ? htmlReply : plainReply]),
      ].join('\r\n'));
      const message = await mapParsedMimeToEmailMessageDetails({ provider: 'microsoft', providerId: PROVIDER_ID, tenant: ticketTenant,
        rawMimeBuffer: mime, parsed: await simpleParser(mime), fallbackMessageId: `next-${format}-${MARK}` });
      expect(message.senderAuthentication?.contact.authorization).toBe('untrusted');
      const initial = await processInbound({ tenantId: ticketTenant, providerId: PROVIDER_ID, emailData: message });
      expect(initial).toMatchObject({ outcome: 'quarantined', ticketId });
      expect(await sharedComments(text)).toHaveLength(0);
      expect(sendEmail).toHaveBeenCalledTimes(1);
      expect((sendEmail.mock.calls[0] as any)[0].to).toBe(contactEmail);
      const url = String((sendEmail.mock.calls[0] as any)[0].templateProcessor.text).match(/http:\/\/[^\s]+/)![0];
      browser = await puppeteer.launch({ headless: true, args: ['--no-sandbox', '--disable-setuid-sandbox'] });
      const page = await browser.newPage();
      const preview = await page.goto(url);
      expect(preview?.status()).toBe(200);
      if (format === 'multipart') {
        const confirmationPreview = await page.evaluate(() => document.body.innerText);
        expect(confirmationPreview).toContain(text);
        expect(confirmationPreview).not.toContain('UNSEEN-PLAIN-ALTERNATIVE');
        expect(await page.$('strong')).not.toBeNull();
        const confirmationToken = new URL(url).searchParams.get('token');
        expect(confirmationToken).toBeTruthy();
        const { parseInboundSenderConfirmationToken } = await import('@alga-psa/co-managed/inboundSenderConfirmation');
        const claims = parseInboundSenderConfirmationToken(confirmationToken!);
        expect(claims?.tenant).toBe(ticketTenant);
        expect(claims?.sourceId).toBeTruthy();
        const pending = await db('co_management_deliveries')
          .where({ tenant: ticketTenant, delivery_kind: 'sender_contact_confirmation', source_id: claims!.sourceId, recipient: contactEmail })
          .first('source_id', 'payload');
        if (!pending) throw new Error('Current contact confirmation delivery was not persisted.');
        const originalPayload = typeof pending.payload === 'string' ? JSON.parse(pending.payload) : pending.payload;
        expect(originalPayload.providerMessageId).toBe(message.providerIdentity || message.id);
        const delivery = db('co_management_deliveries').where({
          tenant: ticketTenant, delivery_kind: 'sender_contact_confirmation', source_id: pending.source_id, recipient: contactEmail,
        });
        try {
          await delivery.update({ payload: { ...originalPayload, emailData: { ...originalPayload.emailData, body: { ...originalPayload.emailData.body, html: '<p>Changed after approval was requested.</p>' } } } });
          const [tampered] = await Promise.all([page.waitForNavigation(), page.click('form button')]);
          expect(tampered?.status()).toBe(403);
          expect(await sharedComments(text)).toHaveLength(0);
        } finally {
          await delivery.update({ payload: originalPayload });
        }
        expect((await page.goto(url))?.status()).toBe(200);
      }
      const [approved] = await Promise.all([page.waitForNavigation(), page.click('form button')]);
      const status = approved?.status();
      console.info(`Next ${format} contact confirmation: GET ${preview?.status()}, POST ${status}`);
      if (status !== 200) console.error(serverOutput.replace(/token=[^&\s"<>]+/g, 'token=[redacted]'));
      expect(status).toBe(200);
      expect(await approved!.json()).toMatchObject({ confirmed: true, result: { outcome: 'replied', ticketId } });
      const rows = await sharedComments(text);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ tenant: ticketTenant, ticket_id: ticketId, author_type: 'client', contact_id: requesterContactId, is_internal: false });
      if (format !== 'text') {
        expect(rows[0].note).toContain('"bold":true');
        expect(rows[0].note).toContain('https://example.com/status');
      }
      await page.evaluate(url => {
        const form = document.createElement('form'); form.method = 'post'; form.action = url;
        const token = document.createElement('input'); token.name = 'token'; token.value = new URL(url).searchParams.get('token')!;
        const button = document.createElement('button'); button.textContent = 'Confirm reply again';
        form.append(token, button); document.body.append(form);
      }, url);
      const [replay] = await Promise.all([page.waitForNavigation(), page.click('form button')]);
      expect(replay?.status()).toBe(403);
      expect((await page.goto(url))?.status()).toBe(403);
      expect(await sharedComments(text)).toHaveLength(1);
    } finally {
      await browser?.close();
      resetWorkflowEmailProvider();
      if (prior.secret === undefined) delete process.env.NEXTAUTH_SECRET; else process.env.NEXTAUTH_SECRET = prior.secret;
      if (prior.origin === undefined) delete process.env.NEXTAUTH_URL; else process.env.NEXTAUTH_URL = prior.origin;
    }
  }, 180_000);
});

describe('a process where co-managed registration never ran', () => {
  it('rejects a cm2 reply with InboundRetryLaterError and writes nothing', async () => {
    // Seam slots live on globalThis; take them out for this test (what a process that never imported
    // deliveryRegistration looks like) and put them back so test order does not matter.
    const keys = ['delivery', 'inbound-comment'].map(name => Symbol.for(`alga.sharedWorkSeam.${name}`));
    const host = globalThis as any;
    const saved = keys.map(key => host[key]);
    const { coManagedDeliverySeam, coManagedInboundCommentSeam, coManagedInboundOperationId } = await import('@alga-psa/shared/lib/coManagedDelivery');
    coManagedDeliverySeam.reset();
    coManagedInboundCommentSeam.reset();
    try {
      expect(coManagedDeliverySeam.hasProvider()).toBe(false);
      expect(coManagedInboundCommentSeam.hasProvider()).toBe(false);
      const { processInboundEmailInApp } = await import('../../../../shared/services/email/processInboundEmailInApp');
      const { InboundRetryLaterError } = await import('../../../../shared/services/email/inboundRetryLaterError');
      const text = `never-written-${MARK}`;
      await expect(processInboundEmailInApp({ tenantId: ticketTenant, providerId: PROVIDER_ID, emailData: emailData(`<msg-${MARK}-2@customer-it.example.test>`, text) }))
        .rejects.toBeInstanceOf(InboundRetryLaterError);
      expect(await sharedComments(text)).toHaveLength(0);
      expect(await db('comments').where({ tenant: ticketTenant, ticket_id: ticketId }).whereRaw('note::text ILIKE ?', [`%never-written-${MARK}%`])).toHaveLength(0);
      expect(await db('co_management_command_receipts').where({ tenant: ticketTenant, operation_id: coManagedInboundOperationId(ticketTenant, ticketId, `<msg-${MARK}-2@customer-it.example.test>`) })).toHaveLength(0);
    } finally {
      keys.forEach((key, i) => { if (saved[i]) host[key] = saved[i]; });
    }
  });
});
