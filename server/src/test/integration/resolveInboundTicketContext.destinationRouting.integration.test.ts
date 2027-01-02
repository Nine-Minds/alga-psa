import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { tenantDb } from '@alga-psa/db';
import { createTestDbConnection } from '../../../test-utils/dbConfig';
import { describeWithDb } from '../../../test-utils/requireDb';
import { processInboundEmailInApp } from '@alga-psa/shared/services/email/processInboundEmailInApp';
import { stampSenderAuth } from '@alga-psa/shared/lib/email/__tests__/senderAuthFixtures';

vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishWorkflowEvent: vi.fn(),
  publishEvent: vi.fn(async () => undefined),
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
  publishStoredWorkflowEvent: vi.fn(async () => undefined),
  publishBuiltWorkflowPayload: vi.fn(async () => undefined),
  publishNonCatalogEventByName: vi.fn(async () => undefined),
  publishUnregisteredEventType: vi.fn(async () => undefined),
}));

const describeDb = await describeWithDb();

let db: Knex;
let tenantId: string;
let boardId: string;
let statusId: string;
let priorityId: string;
let enteredByUserId: string;
let fallbackClientId: string;
let actionRegistry: any;

function tenantTable(table: string) {
  return tenantDb(db, tenantId).table(table);
}

vi.mock('@alga-psa/db/admin', () => ({
  getAdminConnection: vi.fn(async () => {
    if (!db) throw new Error('Test DB not initialized');
    return db;
  }),
  destroyAdminConnection: vi.fn(async () => {}),
}));

async function createRoutingBoardVariant(namePrefix: string): Promise<string> {
  const sourceBoard = await tenantTable('boards')
    .where({ tenant: tenantId, board_id: boardId })
    .first<any>();
  if (!sourceBoard) {
    throw new Error('Expected source board for routing variant');
  }

  const newBoardId = uuidv4();
  const { board_id: _sourceBoardId, ...sourceRest } = sourceBoard;

  await tenantTable('boards').insert({
    ...sourceRest,
    board_id: newBoardId,
    board_name: `${namePrefix}-${newBoardId.slice(0, 6)}`,
  });

  // Ticket statuses are board-scoped; clone the source status onto the
  // variant board so ticket creation passes status/board validation.
  const sourceStatus = await tenantTable('statuses')
    .where({ tenant: tenantId, status_id: statusId })
    .first<any>();
  if (!sourceStatus) {
    throw new Error('Expected source status for routing variant');
  }
  const { status_id: _sourceStatusId, ...sourceStatusRest } = sourceStatus;
  await tenantTable('statuses').insert({
    ...sourceStatusRest,
    status_id: uuidv4(),
    board_id: newBoardId,
  });

  return newBoardId;
}

async function createInboundDefaults(params: {
  boardId: string;
  descriptionPrefix: string;
  clientId?: string | null;
}): Promise<string> {
  // Statuses belong to a board; the defaults' status must match its board.
  const boardStatus = await tenantTable('statuses')
    .where({ tenant: tenantId, board_id: params.boardId, status_type: 'ticket' })
    .first<{ status_id: string }>('status_id');
  if (!boardStatus?.status_id) {
    throw new Error('Expected ticket status for defaults board');
  }

  const defaultsId = uuidv4();
  await tenantTable('inbound_ticket_defaults').insert({
    id: defaultsId,
    tenant: tenantId,
    short_name: `${params.descriptionPrefix}-${defaultsId.slice(0, 6)}`,
    display_name: `${params.descriptionPrefix}-${defaultsId.slice(0, 6)}`,
    description: `${params.descriptionPrefix} defaults`,
    board_id: params.boardId,
    status_id: boardStatus.status_id,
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

async function createProviderWithDefaults(params: { mailboxPrefix: string }) {
  const providerId = uuidv4();
  const mailbox = `${params.mailboxPrefix}-${uuidv4().slice(0, 6)}@example.com`;
  const providerDefaultsId = await createInboundDefaults({
    boardId,
    descriptionPrefix: `provider-${params.mailboxPrefix}`,
    clientId: fallbackClientId,
  });

  await tenantTable('email_providers').insert({
    id: providerId,
    tenant: tenantId,
    provider_type: 'google',
    provider_name: `Provider ${params.mailboxPrefix}`,
    mailbox,
    is_active: true,
    status: 'connected',
    inbound_ticket_defaults_id: providerDefaultsId,
    created_at: db.fn.now(),
    updated_at: db.fn.now(),
  });

  return { providerId, mailbox, providerDefaultsId };
}

function getActionContext() {
  return {
    runId: 'test-run',
    stepPath: '0',
    tenantId,
    idempotencyKey: 'test',
    attempt: 1,
    nowIso: () => new Date().toISOString(),
    env: {},
  } as any;
}

describeDb('resolve_inbound_ticket_context destination routing (integration)', () => {
  const cleanup: Array<() => Promise<void>> = [];

  beforeAll(async () => {
    db = await createTestDbConnection();

    const tenant = await tenantDb(db, '__test_discovery__')
      .unscoped('tenants', 'test discovery of seeded tenant for inbound context destination routing')
      .first<{ tenant: string }>('tenant');
    if (!tenant?.tenant) throw new Error('Expected seeded tenant');
    tenantId = tenant.tenant;

    const client = await tenantTable('clients').where({ tenant: tenantId }).first<{ client_id: string }>('client_id');
    if (!client?.client_id) throw new Error('Expected seeded client');
    fallbackClientId = client.client_id;

    const board = await tenantTable('boards').where({ tenant: tenantId }).first<{ board_id: string }>('board_id');
    if (!board?.board_id) throw new Error('Expected seeded board');
    boardId = board.board_id;

    const status = await tenantTable('statuses')
      .where({ tenant: tenantId, status_type: 'ticket', board_id: boardId })
      .first<{ status_id: string }>('status_id');
    if (!status?.status_id) throw new Error('Expected seeded ticket status');
    statusId = status.status_id;

    const priority = await tenantTable('priorities').where({ tenant: tenantId }).first<{ priority_id: string }>('priority_id');
    if (!priority?.priority_id) throw new Error('Expected seeded priority');
    priorityId = priority.priority_id;

    const user = await tenantTable('users').where({ tenant: tenantId }).first<{ user_id: string }>('user_id');
    if (!user?.user_id) throw new Error('Expected seeded user');
    enteredByUserId = user.user_id;

    const { getActionRegistryV2 } = await import('@alga-psa/workflows/runtime');
    const { registerEmailWorkflowActionsV2 } = await import(
      '@alga-psa/workflows/runtime/actions/registerEmailWorkflowActions'
    );
    actionRegistry = getActionRegistryV2();
    if (!actionRegistry.get('resolve_inbound_ticket_context', 1)) {
      registerEmailWorkflowActionsV2();
    }
  }, 180_000);

  afterEach(async () => {
    while (cleanup.length) {
      const fn = cleanup.pop();
      if (fn) await fn();
    }
  });

  afterAll(async () => {
    if (db) await db.destroy();
  });

  it('returns contact override destination outcome for exact sender', async () => {
    const action = actionRegistry.get('resolve_inbound_ticket_context', 1);
    if (!action) throw new Error('Expected resolve_inbound_ticket_context@1');

    const { providerId, providerDefaultsId } = await createProviderWithDefaults({ mailboxPrefix: 'ctx-contact-override' });
    cleanup.push(async () => {
      await tenantTable('email_providers').where({ tenant: tenantId, id: providerId }).delete();
      await tenantTable('inbound_ticket_defaults').where({ tenant: tenantId, id: providerDefaultsId }).delete();
    });

    const overrideBoardId = await createRoutingBoardVariant('ctx-contact-override-board');
    const overrideDefaultsId = await createInboundDefaults({
      boardId: overrideBoardId,
      descriptionPrefix: 'ctx-contact-override',
    });
    cleanup.push(async () => {
      await tenantTable('inbound_ticket_defaults').where({ tenant: tenantId, id: overrideDefaultsId }).delete();
      await tenantTable('statuses').where({ tenant: tenantId, board_id: overrideBoardId }).delete();
      await tenantTable('boards').where({ tenant: tenantId, board_id: overrideBoardId }).delete();
    });

    const contactClientId = uuidv4();
    const contactId = uuidv4();
    const senderEmail = `ctx-contact-override-${uuidv4().slice(0, 6)}@example.com`;
    await tenantTable('clients').insert({
      tenant: tenantId,
      client_id: contactClientId,
      client_name: `Context Contact Override Client ${uuidv4().slice(0, 6)}`,
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    });
    await tenantTable('contacts').insert({
      tenant: tenantId,
      contact_name_id: contactId,
      full_name: 'Context Contact Override',
      email: senderEmail,
      client_id: contactClientId,
      inbound_ticket_defaults_id: overrideDefaultsId,
      is_inactive: false,
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    });
    cleanup.push(async () => {
      await tenantTable('contacts').where({ tenant: tenantId, contact_name_id: contactId }).delete();
      await tenantTable('clients').where({ tenant: tenantId, client_id: contactClientId }).delete();
    });

    const output = await action.handler(
      { tenantId, providerId, senderEmail },
      getActionContext()
    );

    expect(output.ticketDefaults).toBeTruthy();
    expect(output.ticketDefaults.board_id).toBe(overrideBoardId);
    expect(output.targetClientId).toBe(contactClientId);
    expect(output.targetContactId).toBe(contactId);
  });

  it("returns client's destination outcome when exact sender has no contact override", async () => {
    const action = actionRegistry.get('resolve_inbound_ticket_context', 1);
    if (!action) throw new Error('Expected resolve_inbound_ticket_context@1');

    const { providerId, providerDefaultsId } = await createProviderWithDefaults({ mailboxPrefix: 'ctx-client-default' });
    cleanup.push(async () => {
      await tenantTable('email_providers').where({ tenant: tenantId, id: providerId }).delete();
      await tenantTable('inbound_ticket_defaults').where({ tenant: tenantId, id: providerDefaultsId }).delete();
    });

    const clientDefaultBoardId = await createRoutingBoardVariant('ctx-client-default-board');
    const clientDefaultDefaultsId = await createInboundDefaults({
      boardId: clientDefaultBoardId,
      descriptionPrefix: 'ctx-client-default',
    });
    cleanup.push(async () => {
      await tenantTable('inbound_ticket_defaults').where({ tenant: tenantId, id: clientDefaultDefaultsId }).delete();
      await tenantTable('statuses').where({ tenant: tenantId, board_id: clientDefaultBoardId }).delete();
      await tenantTable('boards').where({ tenant: tenantId, board_id: clientDefaultBoardId }).delete();
    });

    const destinationClientId = uuidv4();
    const contactId = uuidv4();
    const senderEmail = `ctx-client-default-${uuidv4().slice(0, 6)}@example.com`;
    await tenantTable('clients').insert({
      tenant: tenantId,
      client_id: destinationClientId,
      client_name: `Context Client Default ${uuidv4().slice(0, 6)}`,
      inbound_ticket_defaults_id: clientDefaultDefaultsId,
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    });
    await tenantTable('contacts').insert({
      tenant: tenantId,
      contact_name_id: contactId,
      full_name: 'Context Client Default Contact',
      email: senderEmail,
      client_id: destinationClientId,
      is_inactive: false,
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    });
    cleanup.push(async () => {
      await tenantTable('contacts').where({ tenant: tenantId, contact_name_id: contactId }).delete();
      await tenantTable('clients').where({ tenant: tenantId, client_id: destinationClientId }).delete();
    });

    const output = await action.handler(
      { tenantId, providerId, senderEmail },
      getActionContext()
    );

    expect(output.ticketDefaults).toBeTruthy();
    expect(output.ticketDefaults.board_id).toBe(clientDefaultBoardId);
    expect(output.targetClientId).toBe(destinationClientId);
    expect(output.targetContactId).toBe(contactId);
  });

  it('returns domain-matched client destination outcome when sender is unknown contact', async () => {
    const action = actionRegistry.get('resolve_inbound_ticket_context', 1);
    if (!action) throw new Error('Expected resolve_inbound_ticket_context@1');

    const { providerId, providerDefaultsId } = await createProviderWithDefaults({ mailboxPrefix: 'ctx-domain-default' });
    cleanup.push(async () => {
      await tenantTable('email_providers').where({ tenant: tenantId, id: providerId }).delete();
      await tenantTable('inbound_ticket_defaults').where({ tenant: tenantId, id: providerDefaultsId }).delete();
    });

    const domainDefaultBoardId = await createRoutingBoardVariant('ctx-domain-default-board');
    const domainDefaultDefaultsId = await createInboundDefaults({
      boardId: domainDefaultBoardId,
      descriptionPrefix: 'ctx-domain-default',
    });
    cleanup.push(async () => {
      await tenantTable('inbound_ticket_defaults').where({ tenant: tenantId, id: domainDefaultDefaultsId }).delete();
      await tenantTable('statuses').where({ tenant: tenantId, board_id: domainDefaultBoardId }).delete();
      await tenantTable('boards').where({ tenant: tenantId, board_id: domainDefaultBoardId }).delete();
    });

    const domainClientId = uuidv4();
    const domain = `ctx-routing-${uuidv4().slice(0, 6)}.com`;
    await tenantTable('clients').insert({
      tenant: tenantId,
      client_id: domainClientId,
      client_name: `Context Domain Default Client ${uuidv4().slice(0, 6)}`,
      inbound_ticket_defaults_id: domainDefaultDefaultsId,
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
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
      await tenantTable('client_inbound_email_domains').where({ tenant: tenantId, id: domainMappingId }).delete();
      await tenantTable('clients').where({ tenant: tenantId, client_id: domainClientId }).delete();
    });

    const output = await action.handler(
      { tenantId, providerId, senderEmail: `unknown@${domain}` },
      getActionContext()
    );

    expect(output.ticketDefaults).toBeTruthy();
    expect(output.ticketDefaults.board_id).toBe(domainDefaultBoardId);
    expect(output.targetClientId).toBe(domainClientId);
    expect(output.targetContactId ?? null).toBeNull();
  });

  it('matches in-app destination selection for the same sender/provider input', async () => {
    const action = actionRegistry.get('resolve_inbound_ticket_context', 1);
    if (!action) throw new Error('Expected resolve_inbound_ticket_context@1');

    const { providerId, mailbox, providerDefaultsId } = await createProviderWithDefaults({ mailboxPrefix: 'ctx-parity' });
    cleanup.push(async () => {
      await tenantTable('email_providers').where({ tenant: tenantId, id: providerId }).delete();
      await tenantTable('inbound_ticket_defaults').where({ tenant: tenantId, id: providerDefaultsId }).delete();
    });

    const parityBoardId = await createRoutingBoardVariant('ctx-parity-board');
    const parityDefaultsId = await createInboundDefaults({
      boardId: parityBoardId,
      descriptionPrefix: 'ctx-parity',
    });
    cleanup.push(async () => {
      await tenantTable('inbound_ticket_defaults').where({ tenant: tenantId, id: parityDefaultsId }).delete();
      await tenantTable('statuses').where({ tenant: tenantId, board_id: parityBoardId }).delete();
      await tenantTable('boards').where({ tenant: tenantId, board_id: parityBoardId }).delete();
    });

    const parityClientId = uuidv4();
    const senderEmail = `ctx-parity-${uuidv4().slice(0, 6)}@example.com`;
    await tenantTable('clients').insert({
      tenant: tenantId,
      client_id: parityClientId,
      client_name: `Context Parity Client ${uuidv4().slice(0, 6)}`,
      inbound_ticket_defaults_id: parityDefaultsId,
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    });
    const contactId = uuidv4();
    await tenantTable('contacts').insert({
      tenant: tenantId,
      contact_name_id: contactId,
      full_name: 'Context Parity Contact',
      email: senderEmail,
      client_id: parityClientId,
      is_inactive: false,
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    });
    cleanup.push(async () => {
      await tenantTable('contacts').where({ tenant: tenantId, contact_name_id: contactId }).delete();
      await tenantTable('clients').where({ tenant: tenantId, client_id: parityClientId }).delete();
    });

    const contextOutput = await action.handler(
      { tenantId, providerId, senderEmail },
      getActionContext()
    );

    const subject = `Context parity subject ${uuidv4().slice(0, 6)}`;
    const inAppResult = await processInboundEmailInApp({
      tenantId,
      providerId,
      emailData: stampSenderAuth({
        id: `new-email-${uuidv4()}`,
        provider: 'google',
        providerId,
        tenant: tenantId,
        receivedAt: new Date().toISOString(),
        from: { email: senderEmail, name: 'Context Parity Contact' },
        to: [{ email: mailbox, name: 'Support' }],
        subject,
        body: { text: 'Hello', html: undefined },
        attachments: [],
        // Exact-contact attribution requires an aligned SPF/DKIM pass; real
        // provider-fetched mail carries Authentication-Results. Align DKIM to
        // the sender's From domain so this contact matches (parity with the
        // resolveInboundTicketContext action, which routes by sender).
        headers: {
          'Authentication-Results': `mx.google.com; dkim=pass header.d=${senderEmail.split('@')[1]}; spf=pass smtp.mailfrom=${senderEmail}`,
        },
      } as any),
    });

    expect(inAppResult.outcome).toBe('created');

    const ticket = await tenantTable('tickets')
      .where({ tenant: tenantId, title: subject })
      .first<any>();
    expect(ticket).toBeDefined();
    expect(contextOutput.ticketDefaults.board_id).toBe(ticket.board_id);
    expect(contextOutput.targetClientId).toBe(ticket.client_id);
    expect(contextOutput.targetContactId ?? null).toBe(ticket.contact_name_id ?? null);

    cleanup.push(async () => {
      const ticketChildTables = [
        'email_reply_tokens',
        'ticket_audit_logs',
        'sla_audit_log',
        'sla_notifications_sent',
        'ticket_auto_close_state',
        'comment_threads',
        'comments',
      ];
      for (const table of ticketChildTables) {
        await tenantTable(table).where({ tenant: tenantId, ticket_id: ticket.ticket_id }).delete();
      }
      await tenantTable('tickets').where({ tenant: tenantId, ticket_id: ticket.ticket_id }).delete();
    });
  });
});
