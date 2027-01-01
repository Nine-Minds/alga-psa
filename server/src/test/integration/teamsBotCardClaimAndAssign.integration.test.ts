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
  handleTeamsBotActivity,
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
 * T016 (F031, F034 — Slice S16):
 * End-to-end DB integration test for inline Claim & Acknowledge and Assign picker
 * submits on Teams proactive ticket cards in channel (channel_bot-only and full)
 * and personal DM scopes against real PostgreSQL with mocked Bot Framework HTTP.
 */
const T016_TEST_DB = 'test_database_teams_bot_claim_assign';
const SERVICE_URL = 'https://smba.trafficmanager.net/amer/';
const BOT_TENANT_ID = 'bot-tenant-t016';
const TOKEN_URL = `https://login.microsoftonline.com/${BOT_TENANT_ID}/oauth2/v2.0/token`;
const ENTRA_TENANT_ID = '33333333-3333-4333-8333-333333333333';
const CHANNEL_CONVERSATION_ID = '19:triage-t016@thread.tacv2;messageid=1733610000000';
const PERSONAL_CONVERSATION_ID = 'a:personal-dm-t016';

interface RecordedConnectorCall {
  method: string;
  url: string;
  body: Record<string, unknown>;
}

describe('T016: Teams bot card Claim & Acknowledge and Assign picker with in-place refresh (integration)', () => {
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
  let priorityHigh: string;

  let techAliceId: string;
  let techBenId: string;
  let techReadOnlyId: string;
  let techRestrictedBoardId: string;
  let techInactiveId: string;
  let clientPortalUserId: string;

  const aadAlice = 'aad-alice-t016';
  const aadBen = 'aad-ben-t016';
  const aadReadOnly = 'aad-readonly-t016';
  const aadRestricted = 'aad-restricted-t016';
  const aadClientPortal = 'aad-client-t016';
  const aadUnlinked = 'aad-unlinked-t016';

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
      app_id: 'teams-app-t016',
      bot_id: 'teams-bot-t016',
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
      title: 'Branch office firewall unreachable',
      client_id: clientA,
      contact_name_id: contactA,
      board_id: boardA,
      status_id: statusNewA,
      priority_id: priorityHigh,
      ticket_origin: 'inbound_email',
      source: 'email',
      attributes: JSON.stringify({
        description: 'Branch users cannot reach internal apps over VPN.',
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
    process.env.TEAMS_BOT_APP_ID = 'teams-bot-app-t016';
    process.env.TEAMS_BOT_APP_TENANT_ID = BOT_TENANT_ID;
    process.env.TEAMS_BOT_APP_PASSWORD = 'teams-bot-secret-t016';

    migrationsDir = buildMergedEeMigrationsDir();
    db = await createTestDbConnection({
      databaseName: T016_TEST_DB,
      migrationsDir,
    });
    process.env.DB_NAME_SERVER = T016_TEST_DB;
    await destroyTenantConnection();
    await destroyAdminConnection();

    tenant = await createTenant(db, `TeamsBotClaimAssign ${uuidv4().slice(0, 6)}`);
    scoped = tenantDb(db, tenant);

    profileId = uuidv4();
    await scoped.table('microsoft_profiles').insert({
      tenant,
      profile_id: profileId,
      display_name: 'T016 Microsoft App',
      display_name_normalized: 't016 microsoft app',
      client_id: 'teams-bot-app-t016',
      tenant_id: ENTRA_TENANT_ID,
      client_secret_ref: `microsoft_profile_${profileId}_client_secret`,
      capabilities: JSON.stringify(['teams']),
      is_default: true,
      is_archived: false,
    });

    clientA = await createClient(db, tenant, 'Northwind Traders');
    contactA = uuidv4();
    await scoped.table('contacts').insert({
      tenant,
      contact_name_id: contactA,
      full_name: 'Jordan Customer',
      email: 'jordan@northwind.example',
      client_id: clientA,
    });

    const techRole = await createRoleWithPermissions(db, tenant, 'Teams Tech Role', [
      ['ticket', 'read'],
      ['ticket', 'update'],
    ]);
    const readOnlyRole = await createRoleWithPermissions(db, tenant, 'Teams Read Only Role', [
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
    techInactiveId = await createUser(db, tenant, {
      email: 'ian@msp.example',
      first_name: 'Ian',
      last_name: 'Inactive',
      user_type: 'internal',
      is_inactive: true,
    });
    clientPortalUserId = await createUser(db, tenant, {
      email: 'jordan@northwind.example',
      first_name: 'Jordan',
      last_name: 'Customer',
      user_type: 'client',
      contact_id: contactA,
    });

    for (const userId of [techAliceId, techBenId, techRestrictedBoardId, techInactiveId, clientPortalUserId]) {
      await assignRole(db, tenant, userId, techRole);
    }
    await assignRole(db, tenant, techReadOnlyId, readOnlyRole);

    // Link Entra AAD object IDs in user_auth_accounts via the real EE OAuth link store.
    const links: Array<{ userId: string; aadId: string; email: string }> = [
      { userId: techAliceId, aadId: aadAlice, email: 'alice@msp.example' },
      { userId: techBenId, aadId: aadBen, email: 'ben@msp.example' },
      { userId: techReadOnlyId, aadId: aadReadOnly, email: 'rachel@msp.example' },
      { userId: techRestrictedBoardId, aadId: aadRestricted, email: 'riley@msp.example' },
      { userId: clientPortalUserId, aadId: aadClientPortal, email: 'jordan@northwind.example' },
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
      bundle_key: `t016-board-b-only-${bundleId.slice(0, 8)}`,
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
        return new Response(JSON.stringify({ id: 'updated-activity-id' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      throw new Error(`Unexpected outbound fetch in T016: ${method} ${url}`);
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

  it('1. Claim & Acknowledge works in channel_bot-only channel scope (desktop boolean & mobile string) and personal DM scope, updating DB, audit, and card in place', async () => {
    // Channel-only tenant (channel_bot enabled, personal_bot NOT enabled)
    await seedIntegration({
      enabled_capabilities: ['channel_bot'],
      allowed_actions: ['assign_ticket', 'change_status', 'add_note', 'reply_to_contact'],
    });
    const { ticketId, ticketNumber } = await createTicketRow({ assigned_to: null });

    const channelSubmitReq = buildBotRequest(
      {
        type: 'message',
        id: 'submit-claim-ch-1',
        replyToId: 'proactive-card-ch-1',
        serviceUrl: SERVICE_URL,
        from: { aadObjectId: aadAlice, name: 'Alice Anderson' },
        conversation: { id: CHANNEL_CONVERSATION_ID, conversationType: 'channel' },
        channelData: { tenant: { id: ENTRA_TENANT_ID } },
        value: {
          command: 'bot_card_action',
          actionId: 'assign_ticket',
          ticketId,
          onlyIfUnassigned: 'true',
          claimSelf: 'true',
          idempotencyKey: 't016-claim-ch-1:claim',
        },
      },
      aadAlice
    );

    const httpRes = await handleTeamsBotActivityRequest(channelSubmitReq);
    expect(httpRes.status).toBe(200);

    const ticketRow = await scoped.table('tickets').where({ ticket_id: ticketId }).first('assigned_to', 'updated_by');
    expect(ticketRow).toMatchObject({
      assigned_to: techAliceId,
      updated_by: techAliceId,
    });

    const audits = await scoped
      .table('teams_audit_events')
      .where({ action_id: 'assign_ticket', target_id: ticketId });
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      actor_user_id: techAliceId,
      surface: 'bot',
      result_status: 'success',
      error_code: null,
    });

    // Must call updateBotActivity (PUT) in place and NOT sendBotActivity (POST)
    const putCalls = getUpdateCalls();
    expect(putCalls).toHaveLength(1);
    expect(getReplyCalls()).toHaveLength(0);
    expect(putCalls[0].url).toContain('/activities/proactive-card-ch-1');

    const attachment = (putCalls[0].body.attachments as Array<Record<string, unknown>>)?.[0];
    expect(attachment?.contentType).toBe(TEAMS_ADAPTIVE_CARD_CONTENT_TYPE);
    const card = attachment?.content as Record<string, unknown>;
    expect(card.version).toBe('1.5');
    const cardJson = JSON.stringify(card);
    expect(cardJson).toContain(`${ticketNumber} — Branch office firewall unreachable`);
    expect(cardJson).toContain('Assigned & acknowledged by Alice Anderson');
    expect(cardJson).toContain('Claimed & acknowledged by Alice Anderson');
    expect(cardJson).not.toContain('Claim & Acknowledge');
    expect(cardJson).not.toContain('t016-claim-ch-1:claim');
    expect(cardJson).toContain(`https://psa.example.test/msp/tickets/${ticketId}`);

    const bodyBlocks = card.body as Array<Record<string, unknown>>;
    const banner = bodyBlocks.find((b) => b.type === 'Container');
    expect(banner?.style).toBe('good');
    const factSet = bodyBlocks.find((b) => b.type === 'FactSet') as {
      facts: Array<{ title: string; value: string }>;
    };
    expect(factSet.facts).toContainEqual({ title: 'Assignee', value: 'Alice Anderson' });

    const actions = card.actions as Array<Record<string, unknown>>;
    const assignShowCard = actions.find((a) => a.type === 'Action.ShowCard' && a.title === 'Assign');
    expect(assignShowCard).toBeDefined();
    expect(actions.some((a) => a.title === 'Claim & Acknowledge')).toBe(false);

    // Personal DM scope with boolean flags
    await seedIntegration({
      enabled_capabilities: ['personal_bot'],
      allowed_actions: ['assign_ticket', 'change_status'],
    });
    connectorCalls = [];
    const dmTicket = await createTicketRow({ assigned_to: null });

    const dmReq = buildBotRequest(
      {
        type: 'invoke',
        id: 'submit-claim-dm-1',
        replyToId: 'proactive-card-dm-1',
        serviceUrl: SERVICE_URL,
        from: { aadObjectId: aadBen, name: 'Ben Baker' },
        conversation: { id: PERSONAL_CONVERSATION_ID, conversationType: 'personal' },
        channelData: { tenant: { id: ENTRA_TENANT_ID } },
        value: {
          command: 'bot_card_action',
          actionId: 'assign_ticket',
          ticketId: dmTicket.ticketId,
          onlyIfUnassigned: true,
          claimSelf: true,
          idempotencyKey: 't016-claim-dm-1:claim',
        },
      },
      aadBen
    );

    const dmRes = await handleTeamsBotActivityRequest(dmReq);
    expect(dmRes.status).toBe(200);
    const dmRow = await scoped.table('tickets').where({ ticket_id: dmTicket.ticketId }).first('assigned_to');
    expect(dmRow?.assigned_to).toBe(techBenId);
    expect(getUpdateCalls()).toHaveLength(1);
    expect(getUpdateCalls()[0].url).toContain('/activities/proactive-card-dm-1');
    expect(JSON.stringify(getUpdateCalls()[0].body)).toContain('Assigned & acknowledged by Ben Baker');
  });

  it('2. Assign picker assigns/reassigns under clicking user identity, refreshes card in place, and rejects blank/invalid/inactive/client assignees safely', async () => {
    const { ticketId } = await createTicketRow({ assigned_to: null });

    // Initial assign via picker in channel scope: Alice assigns ticket to Ben
    const assignReq = buildBotRequest(
      {
        type: 'message',
        id: 'submit-assign-1',
        replyToId: 'proactive-card-assign-1',
        serviceUrl: SERVICE_URL,
        from: { aadObjectId: aadAlice },
        conversation: { id: CHANNEL_CONVERSATION_ID, conversationType: 'channel' },
        channelData: { tenant: { id: ENTRA_TENANT_ID } },
        value: {
          command: 'bot_card_action',
          actionId: 'assign_ticket',
          ticketId,
          assigneeId: techBenId,
          idempotencyKey: 't016-assign-1:assign',
        },
      },
      aadAlice
    );

    expect((await handleTeamsBotActivityRequest(assignReq)).status).toBe(200);
    let ticketRow = await scoped.table('tickets').where({ ticket_id: ticketId }).first('assigned_to', 'updated_by');
    expect(ticketRow).toMatchObject({ assigned_to: techBenId, updated_by: techAliceId });

    const auditsAfterAssign = await scoped
      .table('teams_audit_events')
      .where({ action_id: 'assign_ticket', target_id: ticketId });
    expect(auditsAfterAssign).toHaveLength(1);
    expect(auditsAfterAssign[0]).toMatchObject({
      actor_user_id: techAliceId,
      result_status: 'success',
    });

    expect(getUpdateCalls()).toHaveLength(1);
    const assignCardBody = getUpdateCalls()[0].body;
    const assignCardJson = JSON.stringify(assignCardBody);
    expect(assignCardJson).toContain('Assigned & acknowledged by Ben Baker');
    expect(assignCardJson).toContain('Assigned to Ben Baker by Alice Anderson');

    // Extract the fresh idempotencyKey from the refreshed card's Assign ShowCard
    const refreshedAttachment = (assignCardBody.attachments as Array<Record<string, unknown>>)?.[0];
    const refreshedActions = ((refreshedAttachment?.content as Record<string, unknown>)?.actions ?? []) as Array<
      Record<string, unknown>
    >;
    const refreshedAssignShowCard = refreshedActions.find(
      (a) => a.type === 'Action.ShowCard' && a.title === 'Assign'
    ) as { card?: { actions?: Array<{ data?: Record<string, unknown> }> } } | undefined;
    const freshAssignIdempotencyKey = refreshedAssignShowCard?.card?.actions?.[0]?.data?.idempotencyKey;
    expect(typeof freshAssignIdempotencyKey).toBe('string');
    expect(freshAssignIdempotencyKey).not.toBe('t016-assign-1:assign');

    // Reassign via picker in personal DM scope using the fresh idempotencyKey from the refreshed card
    connectorCalls = [];
    const reassignReq = buildBotRequest(
      {
        type: 'message',
        id: 'submit-reassign-2',
        replyToId: 'proactive-card-assign-2',
        serviceUrl: SERVICE_URL,
        from: { aadObjectId: aadBen },
        conversation: { id: PERSONAL_CONVERSATION_ID, conversationType: 'personal' },
        channelData: { tenant: { id: ENTRA_TENANT_ID } },
        value: {
          command: 'bot_card_action',
          actionId: 'assign_ticket',
          ticketId,
          assigneeId: techAliceId,
          idempotencyKey: freshAssignIdempotencyKey as string,
        },
      },
      aadBen
    );

    expect((await handleTeamsBotActivityRequest(reassignReq)).status).toBe(200);
    ticketRow = await scoped.table('tickets').where({ ticket_id: ticketId }).first('assigned_to', 'updated_by');
    expect(ticketRow).toMatchObject({ assigned_to: techAliceId, updated_by: techBenId });
    expect(getUpdateCalls()).toHaveLength(1);
    expect(JSON.stringify(getUpdateCalls()[0].body)).toContain('Assigned to Alice Anderson by Ben Baker');

    // Reject blank, non-UUID, inactive, and client-portal assigneeIds without mutating or updating card
    const badAssignees = ['   ', 'not-a-uuid', techInactiveId, clientPortalUserId, uuidv4()];
    for (const [idx, badAssigneeId] of badAssignees.entries()) {
      connectorCalls = [];
      const badReq = buildBotRequest(
        {
          type: 'message',
          id: `submit-bad-assign-${idx}`,
          replyToId: 'proactive-card-assign-bad',
          serviceUrl: SERVICE_URL,
          from: { aadObjectId: aadAlice },
          conversation: { id: CHANNEL_CONVERSATION_ID, conversationType: 'channel' },
          channelData: { tenant: { id: ENTRA_TENANT_ID } },
          value: {
            command: 'bot_card_action',
            actionId: 'assign_ticket',
            ticketId,
            assigneeId: badAssigneeId,
            idempotencyKey: `t016-bad-assign-${idx}:assign`,
          },
        },
        aadAlice
      );
      expect((await handleTeamsBotActivityRequest(badReq)).status).toBe(200);
      expect(getUpdateCalls()).toHaveLength(0);
      expect(getReplyCalls()).toHaveLength(1);
      ticketRow = await scoped.table('tickets').where({ ticket_id: ticketId }).first('assigned_to');
      expect(ticketRow?.assigned_to).toBe(techAliceId);
    }

    // Retrying with a valid technician on the SAME unrefreshed card idempotencyKey after a failed validation succeeds
    connectorCalls = [];
    const retryAfterInvalidReq = buildBotRequest(
      {
        type: 'message',
        id: 'submit-retry-after-invalid',
        replyToId: 'proactive-card-assign-bad',
        serviceUrl: SERVICE_URL,
        from: { aadObjectId: aadAlice },
        conversation: { id: CHANNEL_CONVERSATION_ID, conversationType: 'channel' },
        channelData: { tenant: { id: ENTRA_TENANT_ID } },
        value: {
          command: 'bot_card_action',
          actionId: 'assign_ticket',
          ticketId,
          assigneeId: techBenId,
          idempotencyKey: 't016-bad-assign-2:assign',
        },
      },
      aadAlice
    );
    expect((await handleTeamsBotActivityRequest(retryAfterInvalidReq)).status).toBe(200);
    expect(getUpdateCalls()).toHaveLength(1);
    ticketRow = await scoped.table('tickets').where({ ticket_id: ticketId }).first('assigned_to');
    expect(ticketRow?.assigned_to).toBe(techBenId);
  });

  it('3. Concurrent double-claim returns a non-destructive conflict reply naming the first technician (no raw UUIDs), records already_assigned audit, and never calls updateBotActivity', async () => {
    const { ticketId, ticketNumber } = await createTicketRow({ assigned_to: null });

    // First technician claims successfully
    const firstReq = buildBotRequest(
      {
        type: 'message',
        id: 'claim-first',
        replyToId: 'card-conflict-1',
        serviceUrl: SERVICE_URL,
        from: { aadObjectId: aadAlice },
        conversation: { id: CHANNEL_CONVERSATION_ID, conversationType: 'channel' },
        channelData: { tenant: { id: ENTRA_TENANT_ID } },
        value: {
          command: 'bot_card_action',
          actionId: 'assign_ticket',
          ticketId,
          onlyIfUnassigned: true,
          claimSelf: true,
          idempotencyKey: 't016-double-claim-1:claim',
        },
      },
      aadAlice
    );
    expect((await handleTeamsBotActivityRequest(firstReq)).status).toBe(200);
    expect(getUpdateCalls()).toHaveLength(1);

    // Second technician clicks Claim & Acknowledge on stale card
    connectorCalls = [];
    const secondReq = buildBotRequest(
      {
        type: 'message',
        id: 'claim-second',
        replyToId: 'card-conflict-1',
        serviceUrl: SERVICE_URL,
        from: { aadObjectId: aadBen },
        conversation: { id: CHANNEL_CONVERSATION_ID, conversationType: 'channel' },
        channelData: { tenant: { id: ENTRA_TENANT_ID } },
        value: {
          command: 'bot_card_action',
          actionId: 'assign_ticket',
          ticketId,
          onlyIfUnassigned: true,
          claimSelf: true,
          idempotencyKey: 't016-double-claim-1:claim',
        },
      },
      aadBen
    );
    expect((await handleTeamsBotActivityRequest(secondReq)).status).toBe(200);

    // Ticket remains assigned to Alice
    const ticketRow = await scoped.table('tickets').where({ ticket_id: ticketId }).first('assigned_to');
    expect(ticketRow?.assigned_to).toBe(techAliceId);

    // Failure audit row recorded with error_code = 'already_assigned'
    const audits = await scoped
      .table('teams_audit_events')
      .where({ action_id: 'assign_ticket', target_id: ticketId })
      .orderBy('created_at', 'asc');
    expect(audits).toHaveLength(2);
    expect(audits[1]).toMatchObject({
      actor_user_id: techBenId,
      result_status: 'failure',
      error_code: 'already_assigned',
    });

    // updateBotActivity NOT called; thread reply sent with conflict message naming Alice and no raw UUIDs in visible text/card
    expect(getUpdateCalls()).toHaveLength(0);
    expect(getReplyCalls()).toHaveLength(1);
    const replyBody = getReplyCalls()[0].body;
    const visibleReplyJson = JSON.stringify({
      text: replyBody.text,
      attachments: replyBody.attachments,
    });
    expect(visibleReplyJson).toContain('Ticket already claimed');
    expect(visibleReplyJson).toContain(`Ticket ${ticketNumber} is already assigned to Alice Anderson.`);
    expect(visibleReplyJson).not.toContain(techAliceId);
    expect(visibleReplyJson).not.toContain(techBenId);
  });

  it('4. Unlinked users (channel & personal, even with guest_ticket_submission enabled) receive sign-in card with no mutation and no updateBotActivity', async () => {
    await seedIntegration({
      enabled_capabilities: ['personal_bot', 'channel_bot', 'guest_ticket_submission'],
      allowed_actions: ['assign_ticket'],
    });
    const { ticketId } = await createTicketRow({ assigned_to: null });

    for (const scope of ['channel', 'personal'] as const) {
      connectorCalls = [];
      const activity: TeamsBotActivity = {
        type: 'message',
        id: `unlinked-${scope}`,
        replyToId: `card-unlinked-${scope}`,
        serviceUrl: SERVICE_URL,
        from: { aadObjectId: aadUnlinked },
        conversation: {
          id: scope === 'channel' ? CHANNEL_CONVERSATION_ID : PERSONAL_CONVERSATION_ID,
          conversationType: scope,
        },
        channelData: { tenant: { id: ENTRA_TENANT_ID } },
        value: {
          command: 'bot_card_action',
          actionId: 'assign_ticket',
          ticketId,
          onlyIfUnassigned: true,
          claimSelf: true,
          idempotencyKey: `t016-unlinked-${scope}:claim`,
        },
      };

      const directResp = await handleTeamsBotActivity(activity, {
        tenantIdHint: tenant,
        verifiedIdentity: {
          microsoftUserId: aadUnlinked,
          microsoftTenantId: ENTRA_TENANT_ID,
          serviceUrl: SERVICE_URL,
          allowedPsaTenants: null,
          payload: {},
        },
      });
      expect(directResp.metadata?.commandId).toBe('sign_in');
      expect(directResp.replaceActivityId).toBeUndefined();

      const httpResp = await handleTeamsBotActivityRequest(buildBotRequest(activity, aadUnlinked));
      expect(httpResp.status).toBe(200);
      expect(getUpdateCalls()).toHaveLength(0);
      expect(getReplyCalls()).toHaveLength(1);
      expect(JSON.stringify(getReplyCalls()[0].body)).toContain('Teams sign-in required');

      const row = await scoped.table('tickets').where({ ticket_id: ticketId }).first('assigned_to');
      expect(row?.assigned_to).toBeNull();
    }

    // Linked client-portal user in personal scope with guest_ticket_submission enabled must also be blocked
    connectorCalls = [];
    const clientActivity: TeamsBotActivity = {
      type: 'message',
      id: 'client-portal-submit',
      replyToId: 'card-client-portal',
      serviceUrl: SERVICE_URL,
      from: { aadObjectId: aadClientPortal },
      conversation: { id: PERSONAL_CONVERSATION_ID, conversationType: 'personal' },
      channelData: { tenant: { id: ENTRA_TENANT_ID } },
      value: {
        command: 'bot_card_action',
        actionId: 'assign_ticket',
        ticketId,
        onlyIfUnassigned: true,
        claimSelf: true,
        idempotencyKey: 't016-client-portal:claim',
      },
    };
    expect((await handleTeamsBotActivityRequest(buildBotRequest(clientActivity, aadClientPortal))).status).toBe(200);
    expect(getUpdateCalls()).toHaveLength(0);
    expect(getReplyCalls()).toHaveLength(1);
    const row = await scoped.table('tickets').where({ ticket_id: ticketId }).first('assigned_to');
    expect(row?.assigned_to).toBeNull();
  });

  it('5. Unauthorized users (missing RBAC, board record access denied, assign_ticket disabled, or channel_bot disabled) are blocked with no mutation and no updateBotActivity', async () => {
    const { ticketId } = await createTicketRow({ assigned_to: null });

    // 5a. Missing ticket:update RBAC
    const noRbacReq = buildBotRequest(
      {
        type: 'message',
        id: 'no-rbac-1',
        replyToId: 'card-auth-1',
        serviceUrl: SERVICE_URL,
        from: { aadObjectId: aadReadOnly },
        conversation: { id: CHANNEL_CONVERSATION_ID, conversationType: 'channel' },
        channelData: { tenant: { id: ENTRA_TENANT_ID } },
        value: {
          command: 'bot_card_action',
          actionId: 'assign_ticket',
          ticketId,
          onlyIfUnassigned: true,
          claimSelf: true,
          idempotencyKey: 't016-no-rbac:claim',
        },
      },
      aadReadOnly
    );
    expect((await handleTeamsBotActivityRequest(noRbacReq)).status).toBe(200);
    expect(getUpdateCalls()).toHaveLength(0);
    expect(getReplyCalls()).toHaveLength(1);
    expect((await scoped.table('tickets').where({ ticket_id: ticketId }).first('assigned_to'))?.assigned_to).toBeNull();

    // 5b. Denied by authorizeTicketRecordAccess (user narrowed to boardB)
    connectorCalls = [];
    const restrictedReq = buildBotRequest(
      {
        type: 'message',
        id: 'restricted-board-1',
        replyToId: 'card-auth-2',
        serviceUrl: SERVICE_URL,
        from: { aadObjectId: aadRestricted },
        conversation: { id: CHANNEL_CONVERSATION_ID, conversationType: 'channel' },
        channelData: { tenant: { id: ENTRA_TENANT_ID } },
        value: {
          command: 'bot_card_action',
          actionId: 'assign_ticket',
          ticketId,
          onlyIfUnassigned: true,
          claimSelf: true,
          idempotencyKey: 't016-restricted:claim',
        },
      },
      aadRestricted
    );
    expect((await handleTeamsBotActivityRequest(restrictedReq)).status).toBe(200);
    expect(getUpdateCalls()).toHaveLength(0);
    expect(getReplyCalls()).toHaveLength(1);
    expect(JSON.stringify(getReplyCalls()[0].body)).toContain('do not have permission');
    expect((await scoped.table('tickets').where({ ticket_id: ticketId }).first('assigned_to'))?.assigned_to).toBeNull();

    // 5c. assign_ticket disabled in allowed_actions
    await seedIntegration({
      enabled_capabilities: ['personal_bot', 'channel_bot'],
      allowed_actions: ['change_status', 'add_note'],
    });
    connectorCalls = [];
    const disabledActionReq = buildBotRequest(
      {
        type: 'message',
        id: 'disabled-action-1',
        replyToId: 'card-auth-3',
        serviceUrl: SERVICE_URL,
        from: { aadObjectId: aadAlice },
        conversation: { id: CHANNEL_CONVERSATION_ID, conversationType: 'channel' },
        channelData: { tenant: { id: ENTRA_TENANT_ID } },
        value: {
          command: 'bot_card_action',
          actionId: 'assign_ticket',
          ticketId,
          onlyIfUnassigned: true,
          claimSelf: true,
          idempotencyKey: 't016-disabled-action:claim',
        },
      },
      aadAlice
    );
    expect((await handleTeamsBotActivityRequest(disabledActionReq)).status).toBe(200);
    expect(getUpdateCalls()).toHaveLength(0);
    expect(getReplyCalls()).toHaveLength(1);
    expect(JSON.stringify(getReplyCalls()[0].body)).toContain('disabled for the tenant');
    expect((await scoped.table('tickets').where({ ticket_id: ticketId }).first('assigned_to'))?.assigned_to).toBeNull();

    // 5d. channel_bot disabled for channel scope
    await seedIntegration({
      enabled_capabilities: ['personal_bot'],
      allowed_actions: ['assign_ticket'],
    });
    connectorCalls = [];
    const disabledChannelReq = buildBotRequest(
      {
        type: 'message',
        id: 'disabled-channel-1',
        replyToId: 'card-auth-4',
        serviceUrl: SERVICE_URL,
        from: { aadObjectId: aadAlice },
        conversation: { id: CHANNEL_CONVERSATION_ID, conversationType: 'channel' },
        channelData: { tenant: { id: ENTRA_TENANT_ID } },
        value: {
          command: 'bot_card_action',
          actionId: 'assign_ticket',
          ticketId,
          onlyIfUnassigned: true,
          claimSelf: true,
          idempotencyKey: 't016-disabled-channel:claim',
        },
      },
      aadAlice
    );
    expect((await handleTeamsBotActivityRequest(disabledChannelReq)).status).toBe(200);
    expect(getUpdateCalls()).toHaveLength(0);
    expect(getReplyCalls()).toHaveLength(1);
    expect(JSON.stringify(getReplyCalls()[0].body)).toContain('Channels not enabled');
    expect((await scoped.table('tickets').where({ ticket_id: ticketId }).first('assigned_to'))?.assigned_to).toBeNull();
  });

  it('6. Legacy "Assign to me" card submit preserves existing behavior and in-place summary update', async () => {
    const { ticketId, ticketNumber } = await createTicketRow({ assigned_to: null });

    const legacyReq = buildBotRequest(
      {
        type: 'message',
        id: 'legacy-submit-1',
        replyToId: 'legacy-card-1',
        serviceUrl: SERVICE_URL,
        from: { aadObjectId: aadAlice },
        conversation: { id: PERSONAL_CONVERSATION_ID, conversationType: 'personal' },
        channelData: { tenant: { id: ENTRA_TENANT_ID } },
        value: {
          command: 'bot_card_action',
          actionId: 'assign_ticket',
          ticketId: ticketNumber,
          idempotencyKey: 'legacy-card-idem-1',
        },
      },
      aadAlice
    );

    expect((await handleTeamsBotActivityRequest(legacyReq)).status).toBe(200);
    const ticketRow = await scoped.table('tickets').where({ ticket_id: ticketId }).first('assigned_to');
    expect(ticketRow?.assigned_to).toBe(techAliceId);
    expect(getUpdateCalls()).toHaveLength(1);
    expect(getUpdateCalls()[0].url).toContain('/activities/legacy-card-1');
    expect(String(getUpdateCalls()[0].body.text)).toContain('was assigned to Alice Anderson');
  });

  it('7. Falls back cleanly to a thread reply when updateBotActivity fails while preserving the DB mutation', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const { ticketId } = await createTicketRow({ assigned_to: null });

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

        throw new Error(`Unexpected outbound fetch in T016 fallback test: ${method} ${url}`);
      });

      const req = buildBotRequest(
        {
          type: 'message',
          id: 'claim-fallback-1',
          replyToId: 'deleted-card-1',
          serviceUrl: SERVICE_URL,
          from: { aadObjectId: aadAlice },
          conversation: { id: CHANNEL_CONVERSATION_ID, conversationType: 'channel' },
          channelData: { tenant: { id: ENTRA_TENANT_ID } },
          value: {
            command: 'bot_card_action',
            actionId: 'assign_ticket',
            ticketId,
            onlyIfUnassigned: true,
            claimSelf: true,
            idempotencyKey: 't016-fallback:claim',
          },
        },
        aadAlice
      );

      expect((await handleTeamsBotActivityRequest(req)).status).toBe(200);
      const ticketRow = await scoped.table('tickets').where({ ticket_id: ticketId }).first('assigned_to');
      expect(ticketRow?.assigned_to).toBe(techAliceId);
      expect(getUpdateCalls()).toHaveLength(1);
      expect(getReplyCalls()).toHaveLength(1);
      expect(JSON.stringify(getReplyCalls()[0].body)).toContain('Assigned & acknowledged by Alice Anderson');
    } finally {
      warnSpy.mockRestore();
    }
  });
});
