/** @vitest-environment node */
import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { createTestDbConnection } from '../../../../test-utils/dbConfig';
import { createClient, createTenant, createUser } from '../../../../test-utils/testDataFactory';

const fixture = vi.hoisted(() => ({
  trx: null as Knex.Transaction | null,
  ticket: '',
  exchange: false,
  token: undefined as string | undefined,
  metadata: undefined as unknown,
  writeComment: vi.fn(),
  artifacts: vi.fn(),
  watchers: vi.fn(),
  newTicket: vi.fn(),
}));
vi.mock('@alga-psa/db', async original => ({
  ...(await original<typeof import('@alga-psa/db')>()),
  withAdminTransaction: async (callback: (trx: Knex.Transaction) => unknown) => callback(fixture.trx!),
}));
vi.mock('@alga-psa/core/capability', async original => ({
  ...(await original<typeof import('@alga-psa/core/capability')>()),
  serves: async (key: string) => ({
    served: key === 'co-managed' && Boolean(fixture.metadata),
    reasons: { served: 'not-participating' },
  }),
}));
type EmailActions = typeof import('@alga-psa/shared/workflow/actions/emailWorkflowActions');
vi.mock('@alga-psa/shared/workflow/actions/emailWorkflowActions', async importOriginal => {
  const original = await importOriginal<EmailActions>();
  return {
    ...original,
    parseEmailReplyBody: async (...args: Parameters<EmailActions['parseEmailReplyBody']>) => fixture.exchange
      ? original.parseEmailReplyBody(...args)
      : { sanitizedText: 'A fixture reply', tokens: fixture.token ? { conversationToken: fixture.token } : {} },
    findEmailProviderMailboxAddress: async () => 'mailbox@example.test',
    findTicketByReplyToken: async () => fixture.token ? { ticketId: fixture.ticket, metadata: fixture.metadata } : null,
    findTicketByEmailThread: (...args: Parameters<EmailActions['findTicketByEmailThread']>) => fixture.exchange
      ? original.findTicketByEmailThread(...args)
      : Promise.resolve({ ticketId: fixture.ticket, matchedBy: 'in_reply_to' }),
    createCommentFromEmail: (...args: Parameters<EmailActions['createCommentFromEmail']>) => fixture.exchange
      ? original.createCommentFromEmail(...args)
      : fixture.writeComment(...args),
    createTicketFromEmail: fixture.newTicket,
    upsertTicketWatchListRecipients: fixture.watchers,
  };
});
vi.mock('@alga-psa/event-bus/publishers', async importOriginal => ({
  ...await importOriginal<typeof import('@alga-psa/event-bus/publishers')>(),
  publishWorkflowEvent: vi.fn(),
  publishBuiltWorkflowPayload: vi.fn(),
}));
vi.mock('@alga-psa/shared/services/email/processInboundEmailArtifacts', async original => ({
  ...(await original<typeof import('@alga-psa/shared/services/email/processInboundEmailArtifacts')>()),
  processInboundEmailArtifactsBestEffort: fixture.artifacts,
  canArchiveOriginalEmail: async () => false,
}));

import { MicrosoftGraphAdapter } from '@alga-psa/shared/services/email/providers/MicrosoftGraphAdapter';
import { processInboundEmailInApp } from '@alga-psa/shared/services/email/processInboundEmailInApp';
import { coManagedDeliverySeam, coManagedInboundCommentSeam, mintCm2Token } from '@alga-psa/shared/lib/coManagedDelivery';
import { buildSenderAuthEvidence } from '@alga-psa/shared/lib/email/senderAuthVerification';
import { createCoManagedDeliveryProvider } from '../../../../../packages/co-managed/src/deliveryProvider';
import { setTicketWatchListOnAttributes } from '@alga-psa/shared/lib/tickets/watchList';

let db: Knex;
let trx: Knex.Transaction;
let tenant: string;
let client: string;
let board: string;
let user: string;
let provider: string;
let role: string;
const tech = 'technician@example.test';

beforeAll(async () => { db = await createTestDbConnection({ recreate: false }); }, 600_000);
afterAll(async () => { await db?.destroy(); });
beforeEach(async () => {
  vi.clearAllMocks();
  fixture.trx = trx = await db.transaction();
  fixture.exchange = false;
  fixture.token = undefined;
  fixture.metadata = undefined;
  tenant = await createTenant(trx, 'Reply admission fixture', { productCode: 'psa' });
  client = await createClient(trx, tenant, 'Reply client');
  user = await createUser(trx, tenant, { user_type: 'internal', email: tech, is_inactive: false });
  board = randomUUID();
  const status = randomUUID();
  const priority = randomUUID();
  fixture.ticket = randomUUID();
  provider = randomUUID();
  role = randomUUID();
  await trx('boards').insert({ tenant, board_id: board, board_name: 'Reply fixture' });
  await trx('statuses').insert({ tenant, status_id: status, board_id: board, name: 'Open', status_type: 'ticket', item_type: 'ticket', order_number: 1, is_closed: false });
  await trx('priorities').insert({ tenant, priority_id: priority, priority_name: 'Normal', order_number: 1 });
  await trx('tickets').insert({
    tenant, ticket_id: fixture.ticket, client_id: client, board_id: board, status_id: status,
    priority_id: priority, ticket_number: 'T-fixture', title: 'Reply fixture', is_closed: false, entered_by: user,
  });
  await trx('roles').insert({ tenant, role_id: role, role_name: 'Reply tech', msp: true, client: false });
  await trx('user_roles').insert({ tenant, user_id: user, role_id: role });
  fixture.writeComment.mockImplementation(async (data) => {
    const commentId = randomUUID();
    const threadId = randomUUID();
    await trx('comment_threads').insert({
      tenant, thread_id: threadId, root_comment_id: commentId, ticket_id: data.ticket_id,
    });
    await trx('comments').insert({
      tenant, comment_id: commentId, ticket_id: data.ticket_id, user_id: data.author_id,
      contact_id: data.contact_id, thread_id: threadId, note: data.content, is_internal: false,
      is_resolution: false,
    });
    return commentId;
  });
  fixture.watchers.mockResolvedValue({ updated: false, watchList: [] });
  fixture.artifacts.mockResolvedValue(undefined);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  coManagedDeliverySeam.reset();
  coManagedInboundCommentSeam.reset();
  await trx?.rollback();
});

async function grant(action: string) {
  const permission = randomUUID();
  await trx('permissions').insert({ tenant, permission_id: permission, resource: 'ticket', action, msp: true, client: false });
  await trx('role_permissions').insert({ tenant, role_id: role, permission_id: permission });
}

function inbound(email: string, trusted: boolean) {
  const evidence = trusted ? buildSenderAuthEvidence({
    provider: 'google', fromEmail: email, trustedAuthservIds: ['mx.google.com'],
    authenticationResults: ['mx.google.com; spf=pass smtp.mailfrom=example.test; dkim=pass header.d=example.test; dmarc=pass header.from=example.test'],
  }) : undefined;
  return processInboundEmailInApp({
    tenantId: tenant, providerId: provider,
    emailData: {
      id: `<${randomUUID()}@example.test>`, tenant, providerId: provider, provider: 'google',
      from: { email }, to: [{ email: 'mailbox@example.test' }], subject: 'Re: Fixture',
      receivedAt: new Date().toISOString(), body: { text: 'A fixture reply' }, attachments: [],
      inReplyTo: '<previous@example.test>', senderAuth: evidence,
      headers: { 'authentication-results': 'mx.google.com; dkim=pass header.d=example.test' },
    },
  });
}

const persisted = () => trx('comments').where({ tenant, ticket_id: fixture.ticket });

it('T019 refuses an internal sender without both live permissions or with an inactive identity, for either match', async () => {
  await grant('read');
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    for (const token of [undefined, 'native-fixture']) {
      fixture.token = token;
      const blocked = await inbound(tech, true);
      expect(blocked).toMatchObject({ outcome: 'quarantined', matchedBy: token ? 'reply_token' : 'thread_headers' });
    }
    expect(await persisted()).toEqual([]);
    await grant('update');
    await trx('users').where({ tenant, user_id: user }).update({ is_inactive: true });
    expect(await inbound(tech, true)).toMatchObject({ outcome: 'quarantined' });
    expect(await persisted()).toEqual([]);
    expect(warn.mock.calls.some(call => String(call[0]).startsWith('SECURITY_EVENT'))).toBe(true);
    await trx('users').where({ tenant, user_id: user }).update({ is_inactive: false });
    for (const token of [undefined, 'native-fixture']) {
      fixture.token = token;
      expect(await inbound(tech, true)).toMatchObject({ outcome: 'replied', matchedBy: token ? 'reply_token' : 'thread_headers' });
    }
    expect(await persisted()).toHaveLength(2);
  } finally {
    warn.mockRestore();
  }
});

it.each(['watcher', 'one-off', 'contact'] as const)('T018/T033 refuses unauthenticated %s and admits trusted attribution', async kind => {
  const email = `${kind}@example.test`;
  let contactId: string | undefined;
  if (kind === 'watcher') {
    await trx('tickets').where({ tenant, ticket_id: fixture.ticket }).update({
      attributes: setTicketWatchListOnAttributes({}, [{ email, active: true }]),
    });
  } else if (kind === 'contact') {
    contactId = randomUUID();
    await trx('contacts').insert({ tenant, contact_name_id: contactId, client_id: client, email, full_name: 'Sender', is_inactive: false });
  } else {
    const commentId = await fixture.writeComment({ ticket_id: fixture.ticket, content: 'Copied' });
    await trx('comments').where({ tenant, comment_id: commentId }).update({
      metadata: { email_recipients: { cc: [{ email }], bcc: [] } },
    });
    fixture.writeComment.mockClear();
  }
  const before = await persisted();
  expect(await inbound(email, false)).toMatchObject({ outcome: 'quarantined', matchedBy: 'thread_headers' });
  expect(await persisted()).toEqual(before);
  expect(fixture.artifacts).not.toHaveBeenCalled();
  expect(fixture.watchers).not.toHaveBeenCalled();
  expect(fixture.newTicket).not.toHaveBeenCalled();
  expect(await inbound(email, true)).toMatchObject({ outcome: 'replied', matchedBy: 'thread_headers' });
  expect(await persisted()).toHaveLength(before.length + 1);
  if (contactId) expect(fixture.writeComment.mock.calls[0][0]).toMatchObject({ contact_id: contactId });
});

it('T027 adds live co-managed authority to the tenant permission decision', async () => {
  await grant('read');
  await grant('update');
  await trx('tenants').where({ tenant }).update({ product_code: 'co_managed' });
  const sponsor = await createTenant(trx, 'Reply sponsor', { productCode: 'psa' });
  const sponsorClient = await createClient(trx, sponsor, 'Sponsor fixture');
  const sponsorBoard = randomUUID();
  const relationship = randomUUID();
  await trx('boards').insert({ tenant: sponsor, board_id: sponsorBoard, board_name: 'Escalations' });
  await trx('co_management_relationships').insert({
    tenant, relationship_id: relationship, sponsor_tenant: sponsor, sponsor_client_id: sponsorClient,
    state: 'active', visibility_mode: 'board_scope', escalation_board_id: sponsorBoard,
    accepted_by: user, accepted_at: new Date(),
  });
  await trx('co_management_ticket_work').insert({
    tenant, relationship_id: relationship, ticket_id: fixture.ticket, work_id: randomUUID(),
    revision: 1, responsibility: 'customer', first_escalated_at: new Date(), last_transition_at: new Date(),
  });
  const requesterToken = mintCm2Token(randomUUID());
  fixture.metadata = { namespace: 'cm', version: 2, relationshipId: relationship, grantGeneration: 0, threadId: null };
  await trx('email_reply_tokens').insert({
    tenant, token: requesterToken, ticket_id: fixture.ticket, expires_at: new Date(Date.now() + 60_000),
    metadata: fixture.metadata,
  });
  coManagedDeliverySeam.register(createCoManagedDeliveryProvider);
  const email = 'requester@example.test';
  await trx('contacts').insert({
    tenant, client_id: client, contact_name_id: randomUUID(), email, full_name: 'Requester', is_inactive: false,
  });
  fixture.token = requesterToken;
  expect(await inbound(email, false)).toMatchObject({ outcome: 'quarantined', reason: 'co_managed_sender_unauthenticated' });
  expect(await persisted()).toEqual([]);
  expect(fixture.artifacts).not.toHaveBeenCalled();
  expect(fixture.watchers).not.toHaveBeenCalled();

  const thread = randomUUID();
  const token = mintCm2Token(randomUUID());
  await trx('comment_threads').insert({
    tenant, thread_id: thread, ticket_id: fixture.ticket, root_comment_id: randomUUID(),
    is_internal: true, collaboration_audience: 'shared_it',
  });
  fixture.metadata = { ...fixture.metadata as object, threadId: thread };
  await trx('email_reply_tokens').insert({
    tenant, token, ticket_id: fixture.ticket, expires_at: new Date(Date.now() + 60_000), metadata: fixture.metadata,
  });
  coManagedInboundCommentSeam.register(() => ({
    acknowledgeRefusal: async () => {},
    write: async (input) => ({
      commentId: await fixture.writeComment({ ticket_id: input.ticketId, author_id: input.actor.userId, content: input.text }),
    }),
  }));

  for (const suspended of [true, false]) {
    await trx('tenants').where({ tenant: sponsor }).update({ suspended_at: suspended ? new Date() : null });
    for (const match of [undefined, token]) {
      fixture.token = match;
      expect(await inbound(tech, true)).toMatchObject({
        outcome: suspended ? 'quarantined' : 'replied',
        matchedBy: match ? 'reply_token' : 'thread_headers',
      });
    }
    expect(await persisted()).toHaveLength(suspended ? 0 : 2);
  }
});

it.each([
  { name: 'mailbox submission', mechanism: 'mailbox', trustedInbox: true, admitted: true },
  { name: 'SMTP authenticated submission', mechanism: 'smtp-auth', trustedInbox: true, admitted: true },
  { name: 'connector-promoted submission', mechanism: 'connector', trustedInbox: true, admitted: false },
  { name: 'submission to an unconfigured inbox', mechanism: 'mailbox', trustedInbox: false, admitted: false },
])('Exchange fixture through Graph and ticket admission: $name', async ({ mechanism, trustedInbox, admitted }) => {
  fixture.exchange = true;
  vi.stubEnv('INBOUND_MICROSOFT_TRUSTED_RECEIVER_PROVIDER_IDS', trustedInbox ? provider : '');
  await grant('read');
  await grant('update');

  const ticketQuery = () => trx('tickets').where({ tenant, ticket_id: fixture.ticket });
  await ticketQuery().update({ email_metadata: { messageId: '<original@example.test>' } });
  const ticketBefore = await ticketQuery().first();
  const mailbox = 'mailbox@example.test';
  const adapter = new MicrosoftGraphAdapter({
    id: provider, tenant, name: 'Exchange fixture', provider_type: 'microsoft', mailbox, active: true,
    folder_to_monitor: 'Inbox', connection_status: 'connected',
    webhook_notification_url: 'https://example.test/api/email/webhooks/microsoft',
  });
  // This response models the verified receiver contract using synthetic
  // assertions. Native Exchange header production needs separate evidence.
  const get = vi.fn().mockResolvedValue({
    data: {
      id: 'graph-message-fixture',
      receivedDateTime: new Date().toISOString(),
      subject: 'Re: Fixture',
      body: { contentType: 'text', content: 'An Exchange fixture reply' },
      from: { emailAddress: { address: tech } },
      toRecipients: [{ emailAddress: { address: mailbox } }],
      internetMessageHeaders: [
        { name: 'Authentication-Results', value: `mx.microsoft.com; auth=pass smtp.auth=${tech} policy.auth-mechanism=${mechanism}` },
        { name: 'X-MS-Exchange-Organization-AuthAs', value: 'Internal' },
        { name: 'In-Reply-To', value: '<original@example.test>' },
        { name: 'Message-ID', value: '<exchange-reply@example.test>' },
      ],
    },
  });
  Object.assign(adapter, { httpClient: { get } });
  const emailData = await adapter.getMessageDetails('graph-message-fixture');
  expect(get).toHaveBeenCalledWith(`/users/${encodeURIComponent(mailbox)}/messages/graph-message-fixture`, expect.anything());
  expect(emailData.senderAuth).toMatchObject({ source: trustedInbox ? 'graph-receiver' : 'none' });
  if (admitted) expect(emailData.senderAuth?.microsoftPrincipal).toEqual({ email: tech, mechanism });
  else expect(emailData.senderAuth?.microsoftPrincipal).toBeUndefined();

  const result = await processInboundEmailInApp({ tenantId: tenant, providerId: provider, emailData });
  const quarantine = () => trx('inbound_email_quarantine').where({ tenant, provider_id: provider });
  if (admitted) {
    expect(result).toMatchObject({ outcome: 'replied', ticketId: fixture.ticket, matchedBy: 'thread_headers' });
    expect(await persisted().select('ticket_id', 'user_id', 'author_type', 'note')).toEqual([
      { ticket_id: fixture.ticket, user_id: user, author_type: 'internal', note: expect.stringContaining('An Exchange fixture reply') },
    ]);
    expect(await quarantine()).toEqual([]);
  } else {
    expect(result).toMatchObject({ outcome: 'quarantined', ticketId: fixture.ticket, matchedBy: 'thread_headers' });
    expect(await quarantine().first()).toMatchObject({ ticket_id: fixture.ticket, sender: tech, reason: result.reason });
    expect(await persisted()).toEqual([]);
    expect(await ticketQuery().first()).toEqual(ticketBefore);
    expect(fixture.watchers).not.toHaveBeenCalled();
    expect(fixture.artifacts).not.toHaveBeenCalled();
    expect(fixture.newTicket).not.toHaveBeenCalled();
  }
});
