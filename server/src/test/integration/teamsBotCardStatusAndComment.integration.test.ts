import { rm } from 'node:fs/promises';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import {
  destroyAdminConnection,
  destroyTenantConnection,
  tenantDb,
} from '@alga-psa/db';
import {
  findOAuthAccountLink,
  upsertOAuthAccountLink,
} from '../../../../ee/server/src/lib/auth/oauthAccountLinks';

const { verifyTeamsBotRequestMock } = vi.hoisted(() => ({
  verifyTeamsBotRequestMock: vi.fn(),
}));

vi.mock('@alga-psa/auth', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    getSSORegistry: () => ({
      findOAuthAccountLink: (
        provider: 'google' | 'microsoft' | 'keycloak',
        providerAccountId: string,
        tenant?: string
      ) => findOAuthAccountLink(provider, providerAccountId, tenant),
      upsertOAuthAccountLink: (input: Parameters<typeof upsertOAuthAccountLink>[0]) =>
        upsertOAuthAccountLink(input),
    }),
  };
});

vi.mock('@alga-psa/ee-microsoft-teams/lib/teams/bot/teamsBotJwtVerifier', () => ({
  verifyTeamsBotRequest: (...args: unknown[]) => verifyTeamsBotRequestMock(...args),
  resetTeamsBotJwksCacheForTests: vi.fn(),
}));

import {
  handleTeamsBotActivityRequest,
  type TeamsBotActivity,
} from '@alga-psa/ee-microsoft-teams/lib/teams/bot/teamsBotHandler';
import { resetTeamsActionIdempotencyCache } from '@alga-psa/ee-microsoft-teams/lib/teams/actions/teamsActionRegistry';
import { resetTeamsBotTokenCacheForTests } from '@alga-psa/ee-microsoft-teams/lib/teams/bot/teamsBotConnector';
import { resetTeamsBotCredentialsCacheForTests } from '@alga-psa/ee-microsoft-teams/lib/teams/bot/teamsBotCredentials';
import { TEAMS_ADAPTIVE_CARD_CONTENT_TYPE } from '@alga-psa/ee-microsoft-teams/lib/teams/bot/teamsAdaptiveCards';

import { createTestDbConnection } from '../../../test-utils/dbConfig';
import { buildMergedEeMigrationsDir } from '../../../test-utils/eeMigrations';
import { createClient, createTenant, createUser } from '../../../test-utils/testDataFactory';

/**
 * T017 (F032, F033 — Slice S17):
 * End-to-end DB integration test for inline Change Status and inline Add Note /
 * Reply to Customer submits on Teams proactive ticket cards in channel
 * (channel_bot-only and full) and personal DM scopes against real PostgreSQL
 * with mocked Bot Framework HTTP.
 */
const T017_TEST_DB = 'test_database_teams_bot_status_comment';
const SERVICE_URL = 'https://smba.trafficmanager.net/amer/';
const BOT_TENANT_ID = 'bot-tenant-t017';
const TOKEN_URL = `https://login.microsoftonline.com/${BOT_TENANT_ID}/oauth2/v2.0/token`;
const ENTRA_TENANT_ID = '44444444-4444-4444-8444-444444444444';
const CHANNEL_CONVERSATION_ID = '19:triage-t017@thread.tacv2;messageid=1733620000000';
const PERSONAL_CONVERSATION_ID = 'a:personal-dm-t017';

interface RecordedConnectorCall {
  method: string;
  url: string;
  body: Record<string, unknown>;
}

describe('T017: Teams bot card Change Status and Add Note / Reply to Customer (integration)', () => {
  let db: Knex;
  let migrationsDir: string;
  let previousEdition: string | undefined;
  let previousDbNameServer: string | undefined;
  let previousBotAppId: string | undefined;
  let previousBotTenantId: string | undefined;
  let previousBotPassword: string | undefined;

  let tenant: string;
  let scoped: ReturnType<typeof tenantDb>;
  let profileId: string;

  let clientA: string;
  let contactA: string;
  let boardA: string;
  let boardB: string;
  let statusNewA: string;
  let statusInProgressA: string;
  let statusClosedA: string;
  let statusOpenB: string;
  let priorityHigh: string;

  let techAliceId: string;
  let techBenId: string;
  let techReadOnlyId: string;
  let techRestrictedBoardId: string;
  let clientPortalUserId: string;

  const aadAlice = 'aad-alice-t017';
  const aadBen = 'aad-ben-t017';
  const aadReadOnly = 'aad-readonly-t017';
  const aadRestricted = 'aad-restricted-t017';
  const aadClientPortal = 'aad-client-t017';
  const aadUnlinked = 'aad-unlinked-t017';

  let connectorCalls: RecordedConnectorCall[] = [];
  let fetchMock: ReturnType<typeof vi.fn>;

  async function createRoleWithPermissions(
    conn: Knex,
    tenantId: string,
    roleName: string,
    permPairs: Array<[string, string]>
  ): Promise<string> {
    const t = tenantDb(conn, tenantId);
    const roleId = uuidv4();
    await t.table('roles').insert({
      tenant: tenantId,
      role_id: roleId,
      role_name: roleName,
      description: `Test role ${roleName}`,
    });

    for (const [resource, action] of permPairs) {
      let perm = (await t
        .table('permissions')
        .where({ resource, action })
        .first('permission_id')) as { permission_id?: string } | undefined;

      if (!perm?.permission_id) {
        const permissionId = uuidv4();
        await t.table('permissions').insert({
          tenant: tenantId,
          permission_id: permissionId,
          resource,
          action,
          description: `${resource}:${action}`,
        });
        perm = { permission_id: permissionId };
      }

      await t.table('role_permissions').insert({
        tenant: tenantId,
        role_id: roleId,
        permission_id: perm.permission_id,
      });
    }

    return roleId;
  }

  async function assignRole(conn: Knex, tenantId: string, userId: string, roleId: string): Promise<void> {
    await tenantDb(conn, tenantId).table('user_roles').insert({
      tenant: tenantId,
      user_id: userId,
      role_id: roleId,
    });
  }

  async function seedIntegration(overrides: Partial<{
    install_status: string;
    enabled_capabilities: string[];
    allowed_actions: string[];
    package_metadata: Record<string, unknown>;
  }> = {}): Promise<void> {
    await scoped.table('teams_integrations').delete();
    await scoped.table('teams_integrations').insert({
      tenant,
      selected_profile_id: profileId,
      install_status: overrides.install_status ?? 'active',
      enabled_capabilities: JSON.stringify(
        overrides.enabled_capabilities ?? ['personal_bot', 'channel_bot']
      ),
      notification_categories: JSON.stringify(['assignment', 'new_ticket', 'customer_reply']),
      allowed_actions: JSON.stringify(
        overrides.allowed_actions ?? ['assign_ticket', 'change_status', 'add_note', 'reply_to_contact']
      ),
      app_id: 'teams-app-t017',
      bot_id: 'teams-bot-t017',
      package_metadata: JSON.stringify(
        overrides.package_metadata ?? { baseUrl: 'https://psa.example.test' }
      ),
    });
  }

  async function createTicketRow(extra: Record<string, unknown> = {}): Promise<{
    ticketId: string;
    ticketNumber: string;
  }> {
    const ticketId = uuidv4();
    const ticketNumber = `T-${uuidv4().slice(0, 6).toUpperCase()}`;
    await scoped.table('tickets').insert({
      tenant,
      ticket_id: ticketId,
      ticket_number: ticketNumber,
      title: 'Office switch port flapping',
      client_id: clientA,
      contact_name_id: contactA,
      board_id: boardA,
      status_id: statusNewA,
      priority_id: priorityHigh,
      assigned_to: techAliceId,
      ticket_origin: 'inbound_email',
      source: 'email',
      attributes: JSON.stringify({
        description: 'Users on floor 2 report intermittent network drops.',
      }),
      entered_by: techAliceId,
      entered_at: new Date(),
      updated_at: new Date(),
      ...extra,
    });
    return { ticketId, ticketNumber };
  }

  function buildBotRequest(activity: TeamsBotActivity, oid: string | null): Request {
    verifyTeamsBotRequestMock.mockResolvedValue({
      status: 'verified',
      payload: {
        ...(oid ? { oid } : {}),
        tid: ENTRA_TENANT_ID,
        serviceurl: SERVICE_URL,
      },
      allowedPsaTenants: null,
    });

    return new Request(`https://psa.example.test/api/teams/bot/messages?tenantId=${tenant}`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-bot-jwt',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(activity),
    });
  }

  function getUpdateCalls(): RecordedConnectorCall[] {
    return connectorCalls.filter((call) => call.method === 'PUT');
  }

  function getReplyCalls(): RecordedConnectorCall[] {
    return connectorCalls.filter((call) => call.method === 'POST');
  }

  beforeAll(async () => {
    previousEdition = process.env.EDITION;
    previousDbNameServer = process.env.DB_NAME_SERVER;
    previousBotAppId = process.env.TEAMS_BOT_APP_ID;
    previousBotTenantId = process.env.TEAMS_BOT_APP_TENANT_ID;
    previousBotPassword = process.env.TEAMS_BOT_APP_PASSWORD;

    process.env.EDITION = 'enterprise';
    process.env.TEAMS_BOT_APP_ID = 'teams-bot-app-t017';
    process.env.TEAMS_BOT_APP_TENANT_ID = BOT_TENANT_ID;
    process.env.TEAMS_BOT_APP_PASSWORD = 'teams-bot-secret-t017';

    migrationsDir = buildMergedEeMigrationsDir();
    db = await createTestDbConnection({
      databaseName: T017_TEST_DB,
      migrationsDir,
    });
    process.env.DB_NAME_SERVER = T017_TEST_DB;
    await destroyTenantConnection();
    await destroyAdminConnection();

    tenant = await createTenant(db, `TeamsBotStatusComment ${uuidv4().slice(0, 6)}`);
    scoped = tenantDb(db, tenant);

    profileId = uuidv4();
    await scoped.table('microsoft_profiles').insert({
      tenant,
      profile_id: profileId,
      display_name: 'T017 Microsoft App',
      display_name_normalized: 't017 microsoft app',
      client_id: 'teams-bot-app-t017',
      tenant_id: ENTRA_TENANT_ID,
      client_secret_ref: `microsoft_profile_${profileId}_client_secret`,
      capabilities: JSON.stringify(['teams']),
      is_default: true,
      is_archived: false,
    });

    clientA = await createClient(db, tenant, 'Fabrikam Industries');
    contactA = uuidv4();
    await scoped.table('contacts').insert({
      tenant,
      contact_name_id: contactA,
      full_name: 'Morgan Customer',
      email: 'morgan@fabrikam.example',
      client_id: clientA,
    });

    const techRole = await createRoleWithPermissions(db, tenant, 'T017 Tech Role', [
      ['ticket', 'read'],
      ['ticket', 'update'],
    ]);
    const readOnlyRole = await createRoleWithPermissions(db, tenant, 'T017 Read Only Role', [
      ['ticket', 'read'],
    ]);

    techAliceId = await createUser(db, tenant, {
      email: 'alice@msp.example',
      first_name: 'Alice',
      last_name: 'Anderson',
      user_type: 'internal',
    });
    techBenId = await createUser(db, tenant, {
      email: 'ben@msp.example',
      first_name: 'Ben',
      last_name: 'Baker',
      user_type: 'internal',
    });
    techReadOnlyId = await createUser(db, tenant, {
      email: 'rachel@msp.example',
      first_name: 'Rachel',
      last_name: 'ReadOnly',
      user_type: 'internal',
    });
    techRestrictedBoardId = await createUser(db, tenant, {
      email: 'riley@msp.example',
      first_name: 'Riley',
      last_name: 'Restricted',
      user_type: 'internal',
    });
    clientPortalUserId = await createUser(db, tenant, {
      email: 'morgan@fabrikam.example',
      first_name: 'Morgan',
      last_name: 'Customer',
      user_type: 'client',
      contact_id: contactA,
    });

    for (const userId of [techAliceId, techBenId, techRestrictedBoardId, clientPortalUserId]) {
      await assignRole(db, tenant, userId, techRole);
    }
    await assignRole(db, tenant, techReadOnlyId, readOnlyRole);

    const links: Array<{ userId: string; aadId: string; email: string }> = [
      { userId: techAliceId, aadId: aadAlice, email: 'alice@msp.example' },
      { userId: techBenId, aadId: aadBen, email: 'ben@msp.example' },
      { userId: techReadOnlyId, aadId: aadReadOnly, email: 'rachel@msp.example' },
      { userId: techRestrictedBoardId, aadId: aadRestricted, email: 'riley@msp.example' },
      { userId: clientPortalUserId, aadId: aadClientPortal, email: 'morgan@fabrikam.example' },
    ];
    for (const link of links) {
      await upsertOAuthAccountLink({
        tenant,
        userId: link.userId,
        provider: 'microsoft',
        providerAccountId: link.aadId,
        providerEmail: link.email,
      });
    }

    boardA = uuidv4();
    boardB = uuidv4();
    await scoped.table('boards').insert([
      { tenant, board_id: boardA, board_name: 'Service Desk', is_default: true },
      { tenant, board_id: boardB, board_name: 'Escalations', is_default: false },
    ]);

    statusNewA = uuidv4();
    statusInProgressA = uuidv4();
    statusClosedA = uuidv4();
    statusOpenB = uuidv4();
    await scoped.table('statuses').insert([
      {
        tenant,
        status_id: statusNewA,
        board_id: boardA,
        name: 'New',
        status_type: 'ticket',
        item_type: 'ticket',
        order_number: 1,
        is_default: true,
        is_closed: false,
      },
      {
        tenant,
        status_id: statusInProgressA,
        board_id: boardA,
        name: 'In Progress',
        status_type: 'ticket',
        item_type: 'ticket',
        order_number: 2,
        is_default: false,
        is_closed: false,
      },
      {
        tenant,
        status_id: statusClosedA,
        board_id: boardA,
        name: 'Closed',
        status_type: 'ticket',
        item_type: 'ticket',
        order_number: 3,
        is_default: false,
        is_closed: true,
      },
      {
        tenant,
        status_id: statusOpenB,
        board_id: boardB,
        name: 'Escalation Open',
        status_type: 'ticket',
        item_type: 'ticket',
        order_number: 1,
        is_default: true,
        is_closed: false,
      },
    ]);

    priorityHigh = uuidv4();
    await scoped.table('priorities').insert({
      tenant,
      priority_id: priorityHigh,
      priority_name: 'High',
      item_type: 'ticket',
      order_number: 1,
      color: '#ef4444',
      created_by: techAliceId,
    });

    // Narrow techRestrictedBoardId to boardB only so authorizeTicketRecordAccess denies boardA tickets.
    const bundleId = uuidv4();
    const revisionId = uuidv4();
    await scoped.table('authorization_bundles').insert({
      tenant,
      bundle_id: bundleId,
      bundle_key: `t017-board-b-only-${bundleId.slice(0, 8)}`,
      name: 'Board B only',
      is_system: false,
      status: 'active',
    });
    await scoped.table('authorization_bundle_revisions').insert({
      tenant,
      revision_id: revisionId,
      bundle_id: bundleId,
      revision_number: 1,
      lifecycle_state: 'published',
    });
    await scoped.table('authorization_bundles').where({ bundle_id: bundleId }).update({
      published_revision_id: revisionId,
    });
    await scoped.table('authorization_bundle_rules').insert([
      {
        tenant,
        bundle_id: bundleId,
        revision_id: revisionId,
        resource_type: 'ticket',
        action: 'read',
        template_key: 'selected_boards',
        effect: 'narrow',
        config: JSON.stringify({ selectedBoardIds: [boardB] }),
        position: 0,
      },
      {
        tenant,
        bundle_id: bundleId,
        revision_id: revisionId,
        resource_type: 'ticket',
        action: 'update',
        template_key: 'selected_boards',
        effect: 'narrow',
        config: JSON.stringify({ selectedBoardIds: [boardB] }),
        position: 1,
      },
    ]);
    await scoped.table('authorization_bundle_assignments').insert({
      tenant,
      bundle_id: bundleId,
      target_type: 'user',
      target_id: techRestrictedBoardId,
      status: 'active',
    });
  }, 180_000);

  beforeEach(async () => {
    vi.clearAllMocks();
    connectorCalls = [];
    resetTeamsActionIdempotencyCache();
    resetTeamsBotTokenCacheForTests();
    resetTeamsBotCredentialsCacheForTests();

    await seedIntegration();
    await scoped.table('board_close_rules').delete();
    await scoped.table('comments').delete();
    await scoped.table('comment_threads').delete();
    await scoped.table('teams_audit_events').delete();
    await scoped.table('teams_conversation_references').delete();

    fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method || 'GET').toUpperCase();

      if (url === TOKEN_URL && method === 'POST') {
        return new Response(
          JSON.stringify({ access_token: 'mock-bot-token', expires_in: 3600, token_type: 'Bearer' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      if (url.startsWith(`${SERVICE_URL.replace(/\/+$/, '')}/v3/conversations/`)) {
        const parsedBody =
          typeof init?.body === 'string' && init.body.length > 0
            ? (JSON.parse(init.body) as Record<string, unknown>)
            : {};
        connectorCalls.push({ method, url, body: parsedBody });
        return new Response(JSON.stringify({ id: 'bot-activity-id' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      throw new Error(`Unexpected outbound fetch in T017: ${method} ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  afterAll(async () => {
    await destroyTenantConnection();
    await destroyAdminConnection();
    if (db) {
      await db.destroy();
    }
    if (migrationsDir) {
      await rm(migrationsDir, { recursive: true, force: true });
    }
    if (previousEdition === undefined) delete process.env.EDITION;
    else process.env.EDITION = previousEdition;
    if (previousDbNameServer === undefined) delete process.env.DB_NAME_SERVER;
    else process.env.DB_NAME_SERVER = previousDbNameServer;
    if (previousBotAppId === undefined) delete process.env.TEAMS_BOT_APP_ID;
    else process.env.TEAMS_BOT_APP_ID = previousBotAppId;
    if (previousBotTenantId === undefined) delete process.env.TEAMS_BOT_APP_TENANT_ID;
    else process.env.TEAMS_BOT_APP_TENANT_ID = previousBotTenantId;
    if (previousBotPassword === undefined) delete process.env.TEAMS_BOT_APP_PASSWORD;
    else process.env.TEAMS_BOT_APP_PASSWORD = previousBotPassword;
  }, 60_000);

  it('1. Inline Change Status updates DB and audit, and refreshes the originating card in place across channel_bot-only and personal DM scopes', async () => {
    // Channel-only tenant (channel_bot enabled, personal_bot disabled)
    await seedIntegration({
      enabled_capabilities: ['channel_bot'],
      allowed_actions: ['assign_ticket', 'change_status', 'add_note', 'reply_to_contact'],
    });
    const { ticketId, ticketNumber } = await createTicketRow({ status_id: statusNewA });

    const channelReq = buildBotRequest(
      {
        type: 'message',
        id: 'submit-status-ch-1',
        replyToId: 'proactive-card-status-ch-1',
        serviceUrl: SERVICE_URL,
        from: { aadObjectId: aadAlice, name: 'Alice Anderson' },
        conversation: { id: CHANNEL_CONVERSATION_ID, conversationType: 'channel' },
        channelData: { tenant: { id: ENTRA_TENANT_ID } },
        value: {
          command: 'bot_card_action',
          actionId: 'change_status',
          ticketId,
          statusId: statusInProgressA,
          idempotencyKey: 't017-status-ch-1:change_status',
        },
      },
      aadAlice
    );

    expect((await handleTeamsBotActivityRequest(channelReq)).status).toBe(200);

    const updatedTicket = await scoped
      .table('tickets')
      .where({ ticket_id: ticketId })
      .first('status_id', 'is_closed', 'updated_by');
    expect(updatedTicket).toMatchObject({
      status_id: statusInProgressA,
      is_closed: false,
      updated_by: techAliceId,
    });

    const audits = await scoped
      .table('teams_audit_events')
      .where({ action_id: 'change_status', target_id: ticketId });
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      actor_user_id: techAliceId,
      surface: 'bot',
      result_status: 'success',
      error_code: null,
    });

    expect(getUpdateCalls()).toHaveLength(1);
    expect(getReplyCalls()).toHaveLength(0);
    expect(getUpdateCalls()[0].url).toContain('/activities/proactive-card-status-ch-1');

    const attachment = (getUpdateCalls()[0].body.attachments as Array<Record<string, unknown>>)?.[0];
    expect(attachment?.contentType).toBe(TEAMS_ADAPTIVE_CARD_CONTENT_TYPE);
    const card = attachment?.content as Record<string, unknown>;
    expect(card.version).toBe('1.5');
    const cardJson = JSON.stringify(card);
    expect(cardJson).toContain(`${ticketNumber} — Office switch port flapping`);
    expect(cardJson).toContain('Status updated to In Progress by Alice Anderson');
    expect(cardJson).not.toContain('t017-status-ch-1:change_status');

    const bodyBlocks = card.body as Array<Record<string, unknown>>;
    const factSet = bodyBlocks.find((b) => b.type === 'FactSet') as {
      facts: Array<{ title: string; value: string }>;
    };
    expect(factSet.facts).toContainEqual({ title: 'Status', value: 'In Progress' });

    // Personal DM scope (personal_bot only)
    await seedIntegration({
      enabled_capabilities: ['personal_bot'],
      allowed_actions: ['change_status'],
    });
    connectorCalls = [];

    const dmReq = buildBotRequest(
      {
        type: 'invoke',
        id: 'submit-status-dm-1',
        replyToId: 'proactive-card-status-dm-1',
        serviceUrl: SERVICE_URL,
        from: { aadObjectId: aadBen, name: 'Ben Baker' },
        conversation: { id: PERSONAL_CONVERSATION_ID, conversationType: 'personal' },
        channelData: { tenant: { id: ENTRA_TENANT_ID } },
        value: {
          command: 'bot_card_action',
          actionId: 'change_status',
          ticketId,
          statusId: statusClosedA,
          idempotencyKey: 't017-status-dm-1:change_status',
        },
      },
      aadBen
    );

    expect((await handleTeamsBotActivityRequest(dmReq)).status).toBe(200);
    const closedTicket = await scoped
      .table('tickets')
      .where({ ticket_id: ticketId })
      .first('status_id', 'is_closed', 'closed_by');
    expect(closedTicket).toMatchObject({
      status_id: statusClosedA,
      is_closed: true,
      closed_by: techBenId,
    });
    expect(getUpdateCalls()).toHaveLength(1);
    expect(getReplyCalls()).toHaveLength(0);
    expect(JSON.stringify(getUpdateCalls()[0].body)).toContain('Status updated to Closed by Ben Baker');
  });

  it('2. Inline Change Status rejects unmet close rules, cross-board status, disabled allowed_actions, missing RBAC, restricted board access, and blank statusId without mutating or overwriting the card', async () => {
    const { ticketId } = await createTicketRow({ status_id: statusNewA });

    // 2a. Unmet ticket close rule (require_resolution_comment)
    await scoped.table('board_close_rules').insert({
      tenant,
      board_id: boardA,
      require_resolution_comment: true,
      require_time_entry: false,
      require_checklist_complete: false,
      require_no_open_children: false,
      required_fields: JSON.stringify([]),
      is_enabled: true,
    });

    const closeBlockedReq = buildBotRequest(
      {
        type: 'message',
        id: 'submit-close-blocked',
        replyToId: 'card-status-close-rule',
        serviceUrl: SERVICE_URL,
        from: { aadObjectId: aadAlice },
        conversation: { id: CHANNEL_CONVERSATION_ID, conversationType: 'channel' },
        channelData: { tenant: { id: ENTRA_TENANT_ID } },
        value: {
          command: 'bot_card_action',
          actionId: 'change_status',
          ticketId,
          statusId: statusClosedA,
          idempotencyKey: 't017-close-blocked:change_status',
        },
      },
      aadAlice
    );
    expect((await handleTeamsBotActivityRequest(closeBlockedReq)).status).toBe(200);
    expect(getUpdateCalls()).toHaveLength(0);
    expect(getReplyCalls()).toHaveLength(1);
    expect(String(getReplyCalls()[0].body.text)).toMatch(/resolution comment/i);
    expect(String(getReplyCalls()[0].body.text)).not.toBe('Validation failed');
    expect((await scoped.table('tickets').where({ ticket_id: ticketId }).first('status_id'))?.status_id).toBe(
      statusNewA
    );

    // 2b. Cross-board statusId
    connectorCalls = [];
    const crossBoardReq = buildBotRequest(
      {
        type: 'message',
        id: 'submit-cross-board',
        replyToId: 'card-status-cross-board',
        serviceUrl: SERVICE_URL,
        from: { aadObjectId: aadAlice },
        conversation: { id: CHANNEL_CONVERSATION_ID, conversationType: 'channel' },
        channelData: { tenant: { id: ENTRA_TENANT_ID } },
        value: {
          command: 'bot_card_action',
          actionId: 'change_status',
          ticketId,
          statusId: statusOpenB,
          idempotencyKey: 't017-cross-board:change_status',
        },
      },
      aadAlice
    );
    expect((await handleTeamsBotActivityRequest(crossBoardReq)).status).toBe(200);
    expect(getUpdateCalls()).toHaveLength(0);
    expect(getReplyCalls()).toHaveLength(1);
    expect(String(getReplyCalls()[0].body.text)).toMatch(/does not belong to this ticket board/i);
    expect(String(getReplyCalls()[0].body.text)).not.toBe('Validation failed');
    expect((await scoped.table('tickets').where({ ticket_id: ticketId }).first('status_id'))?.status_id).toBe(
      statusNewA
    );

    // 2c. Blank statusId
    connectorCalls = [];
    const blankStatusReq = buildBotRequest(
      {
        type: 'message',
        id: 'submit-blank-status',
        replyToId: 'card-status-blank',
        serviceUrl: SERVICE_URL,
        from: { aadObjectId: aadAlice },
        conversation: { id: CHANNEL_CONVERSATION_ID, conversationType: 'channel' },
        channelData: { tenant: { id: ENTRA_TENANT_ID } },
        value: {
          command: 'bot_card_action',
          actionId: 'change_status',
          ticketId,
          statusId: '   ',
          idempotencyKey: 't017-blank-status:change_status',
        },
      },
      aadAlice
    );
    expect((await handleTeamsBotActivityRequest(blankStatusReq)).status).toBe(200);
    expect(getUpdateCalls()).toHaveLength(0);
    expect(getReplyCalls()).toHaveLength(1);
    expect(String(getReplyCalls()[0].body.text)).toContain('Select a status');

    // 2d. Missing ticket:update RBAC
    connectorCalls = [];
    const noRbacReq = buildBotRequest(
      {
        type: 'message',
        id: 'submit-status-no-rbac',
        replyToId: 'card-status-no-rbac',
        serviceUrl: SERVICE_URL,
        from: { aadObjectId: aadReadOnly },
        conversation: { id: CHANNEL_CONVERSATION_ID, conversationType: 'channel' },
        channelData: { tenant: { id: ENTRA_TENANT_ID } },
        value: {
          command: 'bot_card_action',
          actionId: 'change_status',
          ticketId,
          statusId: statusInProgressA,
          idempotencyKey: 't017-no-rbac:change_status',
        },
      },
      aadReadOnly
    );
    expect((await handleTeamsBotActivityRequest(noRbacReq)).status).toBe(200);
    expect(getUpdateCalls()).toHaveLength(0);
    expect(getReplyCalls()).toHaveLength(1);
    expect((await scoped.table('tickets').where({ ticket_id: ticketId }).first('status_id'))?.status_id).toBe(
      statusNewA
    );

    // 2e. Restricted board record access
    connectorCalls = [];
    const restrictedReq = buildBotRequest(
      {
        type: 'message',
        id: 'submit-status-restricted',
        replyToId: 'card-status-restricted',
        serviceUrl: SERVICE_URL,
        from: { aadObjectId: aadRestricted },
        conversation: { id: CHANNEL_CONVERSATION_ID, conversationType: 'channel' },
        channelData: { tenant: { id: ENTRA_TENANT_ID } },
        value: {
          command: 'bot_card_action',
          actionId: 'change_status',
          ticketId,
          statusId: statusInProgressA,
          idempotencyKey: 't017-restricted:change_status',
        },
      },
      aadRestricted
    );
    expect((await handleTeamsBotActivityRequest(restrictedReq)).status).toBe(200);
    expect(getUpdateCalls()).toHaveLength(0);
    expect(getReplyCalls()).toHaveLength(1);
    expect(JSON.stringify(getReplyCalls()[0].body)).toContain('do not have permission');
    expect((await scoped.table('tickets').where({ ticket_id: ticketId }).first('status_id'))?.status_id).toBe(
      statusNewA
    );

    // 2f. Disabled change_status allowed_action
    await seedIntegration({
      enabled_capabilities: ['personal_bot', 'channel_bot'],
      allowed_actions: ['assign_ticket', 'add_note'],
    });
    connectorCalls = [];
    const disabledReq = buildBotRequest(
      {
        type: 'message',
        id: 'submit-status-disabled',
        replyToId: 'card-status-disabled',
        serviceUrl: SERVICE_URL,
        from: { aadObjectId: aadAlice },
        conversation: { id: CHANNEL_CONVERSATION_ID, conversationType: 'channel' },
        channelData: { tenant: { id: ENTRA_TENANT_ID } },
        value: {
          command: 'bot_card_action',
          actionId: 'change_status',
          ticketId,
          statusId: statusInProgressA,
          idempotencyKey: 't017-disabled:change_status',
        },
      },
      aadAlice
    );
    expect((await handleTeamsBotActivityRequest(disabledReq)).status).toBe(200);
    expect(getUpdateCalls()).toHaveLength(0);
    expect(getReplyCalls()).toHaveLength(1);
    expect(JSON.stringify(getReplyCalls()[0].body)).toContain('disabled for the tenant');
    expect((await scoped.table('tickets').where({ ticket_id: ticketId }).first('status_id'))?.status_id).toBe(
      statusNewA
    );
  });

  it('3. Inline Add Note and Reply to Customer create comments + threads, record distinct audit events, refresh card via PUT, and send thread confirmation via POST in channel_bot-only and personal DM scopes', async () => {
    // Channel_bot-only tenant
    await seedIntegration({
      enabled_capabilities: ['channel_bot'],
      allowed_actions: ['assign_ticket', 'change_status', 'add_note', 'reply_to_contact'],
    });
    const { ticketId, ticketNumber } = await createTicketRow();

    // 3a. Internal note from channel card
    const noteReq = buildBotRequest(
      {
        type: 'message',
        id: 'submit-note-ch-1',
        replyToId: 'proactive-card-comment-ch-1',
        serviceUrl: SERVICE_URL,
        from: { aadObjectId: aadAlice, name: 'Alice Anderson' },
        conversation: { id: CHANNEL_CONVERSATION_ID, conversationType: 'channel' },
        channelData: { tenant: { id: ENTRA_TENANT_ID } },
        value: {
          command: 'bot_card_action',
          actionId: 'add_note',
          ticketId,
          commentText: 'Checked switch port Gi1/0/14 — replacing patch cable.',
          commentVisibility: 'internal',
          idempotencyKey: 't017-note-ch-1:comment',
        },
      },
      aadAlice
    );

    expect((await handleTeamsBotActivityRequest(noteReq)).status).toBe(200);

    let commentRows = await scoped
      .table('comments')
      .where({ ticket_id: ticketId })
      .orderBy('created_at', 'asc');
    expect(commentRows).toHaveLength(1);
    expect(commentRows[0]).toMatchObject({
      ticket_id: ticketId,
      note: 'Checked switch port Gi1/0/14 — replacing patch cable.',
      is_internal: true,
      user_id: techAliceId,
    });
    const threadRow = await scoped
      .table('comment_threads')
      .where({ thread_id: commentRows[0].thread_id })
      .first();
    expect(threadRow).toMatchObject({
      ticket_id: ticketId,
      root_comment_id: commentRows[0].comment_id,
      is_internal: true,
    });

    let audits = await scoped
      .table('teams_audit_events')
      .where({ target_id: ticketId })
      .orderBy('created_at', 'asc');
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      action_id: 'add_note',
      actor_user_id: techAliceId,
      surface: 'bot',
      result_status: 'success',
    });

    // Must call PUT first (in-place card refresh), then POST (concise thread confirmation)
    expect(connectorCalls.map((c) => c.method)).toEqual(['PUT', 'POST']);
    expect(getUpdateCalls()[0].url).toContain('/activities/proactive-card-comment-ch-1');
    const refreshedCardJson = JSON.stringify(getUpdateCalls()[0].body);
    expect(refreshedCardJson).toContain(
      'Internal note added by Alice Anderson: Checked switch port Gi1/0/14 — replacing patch cable.'
    );
    expect(refreshedCardJson).not.toContain('t017-note-ch-1:comment');
    expect(getUpdateCalls()[0].body.followUpActivity).toBeUndefined();

    expect(String(getReplyCalls()[0].body.text)).toContain(
      `Internal note added to ticket ${ticketNumber} by Alice Anderson.`
    );

    // 3b. Public customer reply submitted via actionId: 'add_note' + commentVisibility: 'public' in channel_bot-only scope
    connectorCalls = [];
    const publicReplyReq = buildBotRequest(
      {
        type: 'message',
        id: 'submit-reply-ch-2',
        replyToId: 'proactive-card-comment-ch-1',
        serviceUrl: SERVICE_URL,
        from: { aadObjectId: aadBen, name: 'Ben Baker' },
        conversation: { id: CHANNEL_CONVERSATION_ID, conversationType: 'channel' },
        channelData: { tenant: { id: ENTRA_TENANT_ID } },
        value: {
          command: 'bot_card_action',
          actionId: 'add_note',
          ticketId,
          commentText: 'We replaced the faulty patch cable; please confirm connectivity.',
          commentVisibility: 'public',
          idempotencyKey: 't017-reply-ch-2:comment',
        },
      },
      aadBen
    );

    expect((await handleTeamsBotActivityRequest(publicReplyReq)).status).toBe(200);

    commentRows = await scoped
      .table('comments')
      .where({ ticket_id: ticketId })
      .orderBy('created_at', 'asc');
    expect(commentRows).toHaveLength(2);
    expect(commentRows[1]).toMatchObject({
      ticket_id: ticketId,
      note: 'We replaced the faulty patch cable; please confirm connectivity.',
      is_internal: false,
      user_id: techBenId,
    });

    audits = await scoped
      .table('teams_audit_events')
      .where({ target_id: ticketId })
      .orderBy('created_at', 'asc');
    expect(audits).toHaveLength(2);
    expect(audits[1]).toMatchObject({
      action_id: 'reply_to_contact',
      actor_user_id: techBenId,
      surface: 'bot',
      result_status: 'success',
    });

    expect(connectorCalls.map((c) => c.method)).toEqual(['PUT', 'POST']);
    expect(JSON.stringify(getUpdateCalls()[0].body)).toContain(
      'Customer reply sent by Ben Baker: We replaced the faulty patch cable; please confirm connectivity.'
    );
    expect(String(getReplyCalls()[0].body.text)).toContain(
      `Customer reply sent on ticket ${ticketNumber} by Ben Baker.`
    );

    // 3c. Explicit actionId: 'reply_to_contact' in personal DM scope
    await seedIntegration({
      enabled_capabilities: ['personal_bot'],
      allowed_actions: ['reply_to_contact'],
    });
    connectorCalls = [];

    const dmReplyReq = buildBotRequest(
      {
        type: 'invoke',
        id: 'submit-reply-dm-3',
        replyToId: 'proactive-card-comment-dm-1',
        serviceUrl: SERVICE_URL,
        from: { aadObjectId: aadAlice, name: 'Alice Anderson' },
        conversation: { id: PERSONAL_CONVERSATION_ID, conversationType: 'personal' },
        channelData: { tenant: { id: ENTRA_TENANT_ID } },
        value: {
          command: 'bot_card_action',
          actionId: 'reply_to_contact',
          ticketId,
          commentText: 'Closing loop after confirming zero packet loss.',
          commentVisibility: 'public',
          idempotencyKey: 't017-reply-dm-3:comment',
        },
      },
      aadAlice
    );

    expect((await handleTeamsBotActivityRequest(dmReplyReq)).status).toBe(200);
    commentRows = await scoped
      .table('comments')
      .where({ ticket_id: ticketId })
      .orderBy('created_at', 'asc');
    expect(commentRows).toHaveLength(3);
    expect(commentRows[2]).toMatchObject({
      note: 'Closing loop after confirming zero packet loss.',
      is_internal: false,
      user_id: techAliceId,
    });
    expect(connectorCalls.map((c) => c.method)).toEqual(['PUT', 'POST']);
    expect(getUpdateCalls()[0].url).toContain('/activities/proactive-card-comment-dm-1');
    expect(String(getReplyCalls()[0].body.text)).toContain(
      `Customer reply sent on ticket ${ticketNumber} by Alice Anderson.`
    );
  });

  it('4. Enforces reply_to_contact allowed_action, RBAC, ticket record authz, input validation, and unlinked/client-portal blocks on inline comments', async () => {
    const { ticketId } = await createTicketRow();

    // 4a. add_note allowed, reply_to_contact DISABLED -> public reply rejected cleanly, internal note allowed
    await seedIntegration({
      enabled_capabilities: ['personal_bot', 'channel_bot', 'guest_ticket_submission'],
      allowed_actions: ['add_note'],
    });

    const blockedPublicReq = buildBotRequest(
      {
        type: 'message',
        id: 'submit-public-disabled',
        replyToId: 'card-comment-auth-1',
        serviceUrl: SERVICE_URL,
        from: { aadObjectId: aadAlice },
        conversation: { id: CHANNEL_CONVERSATION_ID, conversationType: 'channel' },
        channelData: { tenant: { id: ENTRA_TENANT_ID } },
        value: {
          command: 'bot_card_action',
          actionId: 'add_note',
          ticketId,
          commentText: 'Should be blocked because reply_to_contact is disabled.',
          commentVisibility: 'public',
          idempotencyKey: 't017-public-disabled:comment',
        },
      },
      aadAlice
    );
    expect((await handleTeamsBotActivityRequest(blockedPublicReq)).status).toBe(200);
    expect(getUpdateCalls()).toHaveLength(0);
    expect(getReplyCalls()).toHaveLength(1);
    expect(JSON.stringify(getReplyCalls()[0].body)).toContain('disabled for the tenant');
    expect(await scoped.table('comments').where({ ticket_id: ticketId })).toHaveLength(0);

    // Re-enable both actions for remaining auth/validation checks
    await seedIntegration({
      enabled_capabilities: ['personal_bot', 'channel_bot', 'guest_ticket_submission'],
      allowed_actions: ['add_note', 'reply_to_contact'],
    });

    // 4b. Missing ticket:update RBAC
    connectorCalls = [];
    const noRbacNoteReq = buildBotRequest(
      {
        type: 'message',
        id: 'submit-note-no-rbac',
        replyToId: 'card-comment-auth-2',
        serviceUrl: SERVICE_URL,
        from: { aadObjectId: aadReadOnly },
        conversation: { id: CHANNEL_CONVERSATION_ID, conversationType: 'channel' },
        channelData: { tenant: { id: ENTRA_TENANT_ID } },
        value: {
          command: 'bot_card_action',
          actionId: 'add_note',
          ticketId,
          commentText: 'Read-only user attempting note.',
          commentVisibility: 'internal',
          idempotencyKey: 't017-note-no-rbac:comment',
        },
      },
      aadReadOnly
    );
    expect((await handleTeamsBotActivityRequest(noRbacNoteReq)).status).toBe(200);
    expect(getUpdateCalls()).toHaveLength(0);
    expect(getReplyCalls()).toHaveLength(1);
    expect(await scoped.table('comments').where({ ticket_id: ticketId })).toHaveLength(0);

    // 4c. Restricted board record access (enforced via authorizeTicketRecordAccess in addTeamsTicketComment)
    connectorCalls = [];
    const restrictedNoteReq = buildBotRequest(
      {
        type: 'message',
        id: 'submit-note-restricted',
        replyToId: 'card-comment-auth-3',
        serviceUrl: SERVICE_URL,
        from: { aadObjectId: aadRestricted },
        conversation: { id: CHANNEL_CONVERSATION_ID, conversationType: 'channel' },
        channelData: { tenant: { id: ENTRA_TENANT_ID } },
        value: {
          command: 'bot_card_action',
          actionId: 'add_note',
          ticketId,
          commentText: 'Restricted user attempting note on boardA.',
          commentVisibility: 'internal',
          idempotencyKey: 't017-note-restricted:comment',
        },
      },
      aadRestricted
    );
    expect((await handleTeamsBotActivityRequest(restrictedNoteReq)).status).toBe(200);
    expect(getUpdateCalls()).toHaveLength(0);
    expect(getReplyCalls()).toHaveLength(1);
    expect(JSON.stringify(getReplyCalls()[0].body)).toContain('do not have permission');
    expect(await scoped.table('comments').where({ ticket_id: ticketId })).toHaveLength(0);

    // 4d. Empty commentText
    connectorCalls = [];
    const emptyTextReq = buildBotRequest(
      {
        type: 'message',
        id: 'submit-note-empty',
        replyToId: 'card-comment-empty',
        serviceUrl: SERVICE_URL,
        from: { aadObjectId: aadAlice },
        conversation: { id: CHANNEL_CONVERSATION_ID, conversationType: 'channel' },
        channelData: { tenant: { id: ENTRA_TENANT_ID } },
        value: {
          command: 'bot_card_action',
          actionId: 'add_note',
          ticketId,
          commentText: '   ',
          commentVisibility: 'internal',
          idempotencyKey: 't017-note-empty:comment',
        },
      },
      aadAlice
    );
    expect((await handleTeamsBotActivityRequest(emptyTextReq)).status).toBe(200);
    expect(getUpdateCalls()).toHaveLength(0);
    expect(getReplyCalls()).toHaveLength(1);
    expect(String(getReplyCalls()[0].body.text)).toContain('Enter a message');
    expect(await scoped.table('comments').where({ ticket_id: ticketId })).toHaveLength(0);

    // 4e. Unlinked user and linked client-portal user are blocked (even with guest_ticket_submission enabled)
    for (const [label, aadId, scope] of [
      ['unlinked', aadUnlinked, 'channel'],
      ['client-portal', aadClientPortal, 'personal'],
    ] as const) {
      connectorCalls = [];
      const req = buildBotRequest(
        {
          type: 'message',
          id: `submit-comment-${label}`,
          replyToId: `card-comment-${label}`,
          serviceUrl: SERVICE_URL,
          from: { aadObjectId: aadId },
          conversation: {
            id: scope === 'channel' ? CHANNEL_CONVERSATION_ID : PERSONAL_CONVERSATION_ID,
            conversationType: scope,
          },
          channelData: { tenant: { id: ENTRA_TENANT_ID } },
          value: {
            command: 'bot_card_action',
            actionId: 'add_note',
            ticketId,
            commentText: 'Unauthorized caller comment.',
            commentVisibility: 'internal',
            idempotencyKey: `t017-${label}:comment`,
          },
        },
        aadId
      );
      expect((await handleTeamsBotActivityRequest(req)).status).toBe(200);
      expect(getUpdateCalls()).toHaveLength(0);
      expect(getReplyCalls()).toHaveLength(1);
      expect(JSON.stringify(getReplyCalls()[0].body)).toContain('Teams sign-in required');
      expect(await scoped.table('comments').where({ ticket_id: ticketId })).toHaveLength(0);
    }
  });

  it('5. Falls back to a single thread reply without duplicate confirmation when updateBotActivity fails on inline comment submit', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const { ticketId } = await createTicketRow();

      fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const method = (init?.method || 'GET').toUpperCase();

        if (url === TOKEN_URL && method === 'POST') {
          return new Response(
            JSON.stringify({ access_token: 'mock-bot-token', expires_in: 3600, token_type: 'Bearer' }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }

        if (url.startsWith(`${SERVICE_URL.replace(/\/+$/, '')}/v3/conversations/`)) {
          const parsedBody =
            typeof init?.body === 'string' && init.body.length > 0
              ? (JSON.parse(init.body) as Record<string, unknown>)
              : {};
          connectorCalls.push({ method, url, body: parsedBody });
          if (method === 'PUT') {
            return new Response(JSON.stringify({ error: { message: 'Activity not found' } }), {
              status: 404,
              headers: { 'Content-Type': 'application/json' },
            });
          }
          return new Response(JSON.stringify({ id: 'fallback-reply-id' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }

        throw new Error(`Unexpected outbound fetch in T017 fallback test: ${method} ${url}`);
      });

      const req = buildBotRequest(
        {
          type: 'message',
          id: 'submit-comment-fallback',
          replyToId: 'deleted-card-comment-1',
          serviceUrl: SERVICE_URL,
          from: { aadObjectId: aadAlice },
          conversation: { id: CHANNEL_CONVERSATION_ID, conversationType: 'channel' },
          channelData: { tenant: { id: ENTRA_TENANT_ID } },
          value: {
            command: 'bot_card_action',
            actionId: 'add_note',
            ticketId,
            commentText: 'Fallback test note.',
            commentVisibility: 'internal',
            idempotencyKey: 't017-comment-fallback:comment',
          },
        },
        aadAlice
      );

      expect((await handleTeamsBotActivityRequest(req)).status).toBe(200);
      const commentRows = await scoped.table('comments').where({ ticket_id: ticketId });
      expect(commentRows).toHaveLength(1);
      expect(commentRows[0].note).toBe('Fallback test note.');
      expect(getUpdateCalls()).toHaveLength(1);
      // Fallback reply sent ONCE — followUpActivity must NOT duplicate it
      expect(getReplyCalls()).toHaveLength(1);
      expect(JSON.stringify(getReplyCalls()[0].body)).toContain(
        'Internal note added by Alice Anderson: Fallback test note.'
      );
    } finally {
      warnSpy.mockRestore();
    }
  });
});
