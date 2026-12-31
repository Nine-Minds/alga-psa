/**
 * T007 — DB integration test for Teams bot channel reference capture on
 * conversationUpdate and installationUpdate (F014, Slice S7).
 *
 * Runs real handleTeamsBotActivity + resolveTeamsTenantContext +
 * teamsConversationReferences + isTrustedServiceUrl against a real
 * PostgreSQL database with CE + Teams EE migrations applied.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import os from 'node:os';
import path from 'node:path';
import { mkdir, mkdtemp, readdir, rm, symlink } from 'node:fs/promises';
import { v4 as uuidv4 } from 'uuid';
import { tenantDb } from '@alga-psa/db';
import { createTestDbConnection } from '../../../test-utils/dbConfig';

let eeDb: Knex;

vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return {
    ...actual,
    createTenantKnex: async (tenantId?: string) => ({
      knex: eeDb,
      tenant: tenantId || '',
    }),
    getAdminConnection: async () => eeDb,
    getTenantIdBySlug: async () => null,
  };
});

import {
  handleTeamsBotActivity,
  type TeamsBotActivity,
} from '@alga-psa/ee-microsoft-teams/lib/teams/bot/teamsBotHandler';
import {
  findTeamsConversationReferenceByConversationId,
  getTeamsConversationContext,
  listTeamsChannelConversationReferences,
  saveTeamsConversationContext,
  TEAMS_CHANNEL_BOT_USER_ID,
  upsertTeamsChannelConversationReference,
} from '@alga-psa/ee-microsoft-teams/lib/teams/bot/teamsConversationReferences';

const repoRoot = path.resolve(__dirname, '../../../..');
const ceMigrationsDir = path.join(repoRoot, 'server', 'migrations');
const eeMigrationsDir = path.join(repoRoot, 'ee', 'server', 'migrations');
const teamsEeMigrationFiles = [
  '20260307153000_create_teams_integrations.cjs',
  '20260307193000_add_teams_package_metadata.cjs',
  '20260423131000_add_default_meeting_organizer_to_teams_integrations.cjs',
  '20260524090000_create_teams_notification_deliveries.cjs',
  '20260524090100_create_teams_audit_events.cjs',
  '20260524090200_create_teams_conversation_references.cjs',
  '20260601120200_add_online_meeting_capture_settings_to_teams_integrations.cjs',
  '20260601123000_add_teams_meeting_artifact_subscription_columns.cjs',
  '20260707090100_add_teams_meeting_invites_and_bot_settings.cjs',
  '20260827090000_replace_teams_addon_delivery_error_code.cjs',
];

async function createMergedEeMigrationsDir(): Promise<{ rootDir: string; migrationsDir: string }> {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'teams-channel-install-migrations-'));
  const migrationsDir = path.join(rootDir, 'migrations');
  const nodeModulesDir = path.join(rootDir, 'node_modules');

  await mkdir(migrationsDir, { recursive: true });
  for (const migrationFile of await readdir(ceMigrationsDir)) {
    await symlink(
      path.join(ceMigrationsDir, migrationFile),
      path.join(migrationsDir, migrationFile),
      'file'
    );
  }
  for (const migrationFile of teamsEeMigrationFiles) {
    await symlink(
      path.join(eeMigrationsDir, migrationFile),
      path.join(migrationsDir, migrationFile),
      'file'
    );
  }
  await symlink(path.join(repoRoot, 'node_modules'), nodeModulesDir, 'dir');

  return { rootDir, migrationsDir };
}

async function seedTeamsTenant(
  db: Knex,
  params: {
    tenantId: string;
    entraTenantId: string;
    label: string;
    enabledCapabilities?: string[];
  }
): Promise<void> {
  const profileId = uuidv4();
  const now = new Date();

  await tenantDb(db, params.tenantId)
    .unscoped('tenants', 'T007 integration test seeds isolated tenants')
    .insert({
      tenant: params.tenantId,
      client_name: params.label,
      email: `${params.label.toLowerCase().replace(/\s+/g, '-')}@example.test`,
      created_at: now,
      updated_at: now,
    });

  await tenantDb(db, params.tenantId).table('microsoft_profiles').insert({
    tenant: params.tenantId,
    profile_id: profileId,
    display_name: `${params.label} Microsoft App`,
    display_name_normalized: `${params.label.toLowerCase()} microsoft app`,
    client_id: `client-${params.tenantId.slice(0, 8)}`,
    tenant_id: params.entraTenantId,
    client_secret_ref: `microsoft_profile_${profileId}_client_secret`,
    capabilities: JSON.stringify(['teams']),
    is_default: true,
    is_archived: false,
    archived_at: null,
    created_by: null,
    updated_by: null,
    created_at: now,
    updated_at: now,
  });

  await tenantDb(db, params.tenantId).table('teams_integrations').insert({
    tenant: params.tenantId,
    selected_profile_id: profileId,
    install_status: 'active',
    enabled_capabilities: JSON.stringify(params.enabledCapabilities ?? []),
    notification_categories: JSON.stringify([]),
    allowed_actions: JSON.stringify([]),
    app_id: `app-${params.tenantId.slice(0, 8)}`,
    bot_id: `bot-${params.tenantId.slice(0, 8)}`,
    created_at: now,
    updated_at: now,
  });
}

describe('Teams bot channel install reference capture (T007, DB integration)', () => {
  let mergedMigrationsRootDir: string | null = null;
  let tenantA: string;
  let tenantB: string;
  const entraTenantA = '11111111-1111-4111-8111-111111111111';
  const entraTenantB = '22222222-2222-4222-8222-222222222222';

  beforeAll(async () => {
    let migrationsDir = process.env.TEST_MIGRATIONS_DIR;
    if (!migrationsDir) {
      const merged = await createMergedEeMigrationsDir();
      mergedMigrationsRootDir = merged.rootDir;
      migrationsDir = merged.migrationsDir;
    }

    eeDb = await createTestDbConnection({
      databaseName: 'test_database_teams_channel_install',
      migrationsDir,
      runSeeds: false,
    });

    tenantA = uuidv4();
    tenantB = uuidv4();

    // Seed tenantA with empty enabled_capabilities to prove channel install capture
    // works for any active Teams integration without requiring personal_bot or channel_bot.
    await seedTeamsTenant(eeDb, {
      tenantId: tenantA,
      entraTenantId: entraTenantA,
      label: 'Teams Install Tenant A',
      enabledCapabilities: [],
    });
    await seedTeamsTenant(eeDb, {
      tenantId: tenantB,
      entraTenantId: entraTenantB,
      label: 'Teams Install Tenant B',
      enabledCapabilities: ['channel_bot'],
    });
  }, 180_000);

  beforeEach(async () => {
    await tenantDb(eeDb, tenantA).table('teams_conversation_references').delete();
    await tenantDb(eeDb, tenantB).table('teams_conversation_references').delete();
  });

  afterAll(async () => {
    if (eeDb) {
      for (const tenantId of [tenantA, tenantB]) {
        if (!tenantId) continue;
        await tenantDb(eeDb, tenantId).table('teams_conversation_references').delete().catch(() => undefined);
        await tenantDb(eeDb, tenantId).table('teams_integrations').delete().catch(() => undefined);
        await tenantDb(eeDb, tenantId).table('microsoft_profiles').delete().catch(() => undefined);
        await tenantDb(eeDb, tenantId)
          .unscoped('tenants', 'T007 integration test cleans up seeded tenants')
          .where('tenant', tenantId)
          .delete()
          .catch(() => undefined);
      }
      await eeDb.destroy().catch(() => undefined);
    }

    if (mergedMigrationsRootDir) {
      await rm(mergedMigrationsRootDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }, 30_000);

  it('T007: conversationUpdate when bot is added to a team/channel persists trusted channel reference and metadata in Postgres', async () => {
    const channelId = '19:customer-triage@thread.tacv2';
    const teamId = '19:service-desk-team@thread.tacv2';
    const teamAadGroupId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

    const activity: TeamsBotActivity = {
      type: 'conversationUpdate',
      serviceUrl: 'https://smba.trafficmanager.net/amer/',
      channelId: 'msteams',
      recipient: { id: '28:alga-bot-id', name: 'AlgaPSA' },
      membersAdded: [{ id: '28:alga-bot-id', name: 'AlgaPSA' }],
      conversation: {
        id: `${channelId};messageid=1733610000000`,
        conversationType: 'channel',
      },
      channelData: {
        tenant: { id: entraTenantA },
        team: { id: teamId, aadGroupId: teamAadGroupId, name: 'Service Desk' },
        channel: { id: channelId, name: 'Customer Triage' },
        eventType: 'teamMemberAdded',
      },
    };

    const response = await handleTeamsBotActivity(activity);
    expect(response.metadata?.commandId).toBe('channel_install');
    expect(response.metadata?.suppressOutboundReply).toBe(true);
    expect(response.metadata?.tenantId).toBe(tenantA);

    const rawRows = await tenantDb(eeDb, tenantA)
      .table('teams_conversation_references')
      .select('*');
    expect(rawRows).toHaveLength(1);
    expect(rawRows[0]).toMatchObject({
      tenant: tenantA,
      microsoft_user_id: TEAMS_CHANNEL_BOT_USER_ID,
      conversation_id: channelId,
      conversation_type: 'channel',
      service_url: 'https://smba.trafficmanager.net/amer/',
      tenant_id_aad: entraTenantA,
      channel_id_bot_framework: 'msteams',
      context_expires_at: null,
    });

    const record = await findTeamsConversationReferenceByConversationId({
      tenantId: tenantA,
      conversationId: channelId,
    });
    expect(record).toMatchObject({
      tenant: tenantA,
      microsoftUserId: TEAMS_CHANNEL_BOT_USER_ID,
      conversationId: channelId,
      conversationType: 'channel',
      serviceUrl: 'https://smba.trafficmanager.net/amer/',
      teamId,
      teamAadGroupId,
      teamName: 'Service Desk',
      channelId,
      channelName: 'Customer Triage',
      channelMetadata: {
        teamId,
        teamAadGroupId,
        teamName: 'Service Desk',
        channelId,
        channelName: 'Customer Triage',
      },
    });

    // Channel metadata alone must not look like an ordinal list context.
    await expect(
      getTeamsConversationContext({ tenantId: tenantA, conversationId: channelId })
    ).resolves.toBeNull();
  });

  it('T007: installationUpdate (add / add-upgrade) persists and idempotently updates channel reference without duplicates, and preserves ordinal context', async () => {
    const channelId = '19:escalations@thread.tacv2';
    const teamId = '19:service-desk-team@thread.tacv2';

    const addResponse = await handleTeamsBotActivity({
      type: 'installationUpdate',
      action: 'add',
      serviceUrl: 'https://smba.trafficmanager.net/amer/',
      from: { aadObjectId: 'admin-1-unlinked' },
      recipient: { id: '28:alga-bot-id', name: 'AlgaPSA' },
      conversation: { id: channelId, conversationType: 'channel' },
      channelData: {
        tenant: { id: entraTenantA },
        team: { id: teamId, aadGroupId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', name: 'Service Desk' },
        channel: { id: channelId, name: 'Escalations' },
      },
    });
    expect(addResponse.metadata?.commandId).toBe('channel_install');

    const initialRow = await findTeamsConversationReferenceByConversationId({
      tenantId: tenantA,
      conversationId: channelId,
    });
    expect(initialRow).not.toBeNull();

    // Save an ordinal context on the channel row to verify upgrade preserves it.
    await saveTeamsConversationContext({
      tenantId: tenantA,
      conversationId: channelId,
      items: [{ entityType: 'ticket', id: 'ticket-42', displayId: 'ALGA-42' }],
    });

    // Wait briefly so last_activity_at advances noticeably.
    await new Promise((resolve) => setTimeout(resolve, 15));

    const upgradeResponse = await handleTeamsBotActivity({
      type: 'installationUpdate',
      action: 'add-upgrade',
      serviceUrl: 'https://europe.botframework.com/',
      from: { aadObjectId: 'admin-2-different' },
      recipient: { id: '28:alga-bot-id', name: 'AlgaPSA' },
      conversation: { id: channelId, conversationType: 'channel' },
      channelData: {
        tenant: { id: entraTenantA },
        team: { id: teamId },
        channel: { id: channelId, name: 'Urgent Escalations' },
      },
    });
    expect(upgradeResponse.metadata?.commandId).toBe('channel_install');

    const rawRows = await tenantDb(eeDb, tenantA)
      .table('teams_conversation_references')
      .select('*');
    expect(rawRows).toHaveLength(1);

    const updated = await findTeamsConversationReferenceByConversationId({
      tenantId: tenantA,
      conversationId: channelId,
    });
    expect(updated).toMatchObject({
      conversationId: channelId,
      serviceUrl: 'https://europe.botframework.com/',
      teamId,
      teamAadGroupId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      teamName: 'Service Desk',
      channelId,
      channelName: 'Urgent Escalations',
    });
    expect(Date.parse(updated!.lastActivityAt!)).toBeGreaterThan(Date.parse(initialRow!.lastActivityAt!));

    // Ordinal list items saved earlier must remain intact after upgrade upsert.
    await expect(
      getTeamsConversationContext({ tenantId: tenantA, conversationId: channelId })
    ).resolves.toMatchObject({
      items: [{ entityType: 'ticket', id: 'ticket-42', displayId: 'ALGA-42' }],
    });
  });

  it('T007: installationUpdate remove and member-removal conversationUpdate do not upsert channel references', async () => {
    const channelId = '19:removed-channel@thread.tacv2';

    const removeInstall = await handleTeamsBotActivity({
      type: 'installationUpdate',
      action: 'remove',
      serviceUrl: 'https://smba.trafficmanager.net/amer/',
      conversation: { id: channelId, conversationType: 'channel' },
      channelData: {
        tenant: { id: entraTenantA },
        team: { id: '19:team-1@thread.tacv2', name: 'Service Desk' },
      },
    });
    expect(removeInstall.metadata?.commandId).toBe('channel_lifecycle_ignored');

    const removeMember = await handleTeamsBotActivity({
      type: 'conversationUpdate',
      serviceUrl: 'https://smba.trafficmanager.net/amer/',
      recipient: { id: '28:alga-bot-id' },
      membersRemoved: [{ id: '29:some-user' }],
      conversation: { id: channelId, conversationType: 'channel' },
      channelData: {
        tenant: { id: entraTenantA },
        team: { id: '19:team-1@thread.tacv2', name: 'Service Desk' },
        eventType: 'teamMemberRemoved',
      },
    });
    expect(removeMember.metadata?.commandId).toBe('channel_lifecycle_ignored');

    const rows = await tenantDb(eeDb, tenantA)
      .table('teams_conversation_references')
      .select('*');
    expect(rows).toHaveLength(0);
  });

  it('T007: untrusted serviceUrl values are rejected with zero rows written', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      for (const untrustedUrl of [
        'https://attacker.example.com',
        'http://smba.trafficmanager.net/amer/',
      ]) {
        const res = await handleTeamsBotActivity({
          type: 'installationUpdate',
          action: 'add',
          serviceUrl: untrustedUrl,
          conversation: { id: '19:untrusted@thread.tacv2', conversationType: 'channel' },
          channelData: {
            tenant: { id: entraTenantA },
            team: { id: '19:team-1@thread.tacv2', name: 'Service Desk' },
            channel: { id: '19:untrusted@thread.tacv2', name: 'General' },
          },
        });
        expect(res.metadata?.commandId).toBe('channel_install_rejected');
      }

      const rows = await tenantDb(eeDb, tenantA)
        .table('teams_conversation_references')
        .select('*');
      expect(rows).toHaveLength(0);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('T007: tenant isolation prevents a second tenant from reading or overwriting the first tenant channel references', async () => {
    const sharedChannelId = '19:shared-channel-id@thread.tacv2';

    await handleTeamsBotActivity({
      type: 'installationUpdate',
      action: 'add',
      serviceUrl: 'https://smba.trafficmanager.net/amer/',
      conversation: { id: sharedChannelId, conversationType: 'channel' },
      channelData: {
        tenant: { id: entraTenantA },
        team: { id: '19:team-a@thread.tacv2', name: 'Tenant A Team' },
        channel: { id: sharedChannelId, name: 'Tenant A Triage' },
      },
    });

    // Tenant B cannot see Tenant A's channel reference.
    await expect(
      findTeamsConversationReferenceByConversationId({
        tenantId: tenantB,
        conversationId: sharedChannelId,
      })
    ).resolves.toBeNull();
    await expect(
      listTeamsChannelConversationReferences({ tenantId: tenantB })
    ).resolves.toEqual([]);

    // Tenant B installing into the same channel id creates its own isolated row
    // without overwriting Tenant A's row.
    await handleTeamsBotActivity({
      type: 'installationUpdate',
      action: 'add',
      serviceUrl: 'https://smba.trafficmanager.net/emea/',
      conversation: { id: sharedChannelId, conversationType: 'channel' },
      channelData: {
        tenant: { id: entraTenantB },
        team: { id: '19:team-b@thread.tacv2', name: 'Tenant B Team' },
        channel: { id: sharedChannelId, name: 'Tenant B Triage' },
      },
    });

    const tenantAChannels = await listTeamsChannelConversationReferences({ tenantId: tenantA });
    const tenantBChannels = await listTeamsChannelConversationReferences({ tenantId: tenantB });

    expect(tenantAChannels).toHaveLength(1);
    expect(tenantAChannels[0]).toMatchObject({
      tenant: tenantA,
      serviceUrl: 'https://smba.trafficmanager.net/amer/',
      teamName: 'Tenant A Team',
      channelName: 'Tenant A Triage',
    });

    expect(tenantBChannels).toHaveLength(1);
    expect(tenantBChannels[0]).toMatchObject({
      tenant: tenantB,
      serviceUrl: 'https://smba.trafficmanager.net/emea/',
      teamName: 'Tenant B Team',
      channelName: 'Tenant B Triage',
    });
  });

  it('T007: concurrent upsertTeamsChannelConversationReference and saveTeamsConversationContext preserve both channelMetadata and ordinal list context without lost updates', async () => {
    const channelId = '19:concurrent-channel@thread.tacv2';
    const teamId = '19:concurrent-team@thread.tacv2';
    const teamAadGroupId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

    // Seed initial channel row so both writers contend on the same Postgres row.
    await expect(
      upsertTeamsChannelConversationReference({
        tenantId: tenantA,
        activity: {
          serviceUrl: 'https://smba.trafficmanager.net/amer/',
          channelId: 'msteams',
          conversation: { id: channelId, conversationType: 'channel' },
          channelData: {
            tenant: { id: entraTenantA },
            team: { id: teamId, aadGroupId: teamAadGroupId, name: 'Service Desk' },
            channel: { id: channelId, name: 'Initial Triage' },
          },
        },
      })
    ).resolves.toBe(true);

    // Interleave concurrent channel metadata updates (omitting teamAadGroupId/teamName)
    // and ordinal list saves across multiple waves against real Postgres.
    for (let round = 1; round <= 10; round++) {
      const [metaOk, ctxOk] = await Promise.all([
        upsertTeamsChannelConversationReference({
          tenantId: tenantA,
          activity: {
            serviceUrl: 'https://smba.trafficmanager.net/emea/',
            channelId: 'msteams',
            conversation: { id: channelId, conversationType: 'channel' },
            channelData: {
              tenant: { id: entraTenantA },
              team: { id: teamId },
              channel: { id: channelId, name: `Triage Wave ${round}` },
            },
          },
        }),
        saveTeamsConversationContext({
          tenantId: tenantA,
          conversationId: channelId,
          items: [{ entityType: 'ticket', id: `ticket-${round}`, displayId: `ALGA-${round}` }],
        }),
      ]);
      expect(metaOk).toBe(true);
      expect(ctxOk).toBe(true);
    }

    const finalRef = await findTeamsConversationReferenceByConversationId({
      tenantId: tenantA,
      conversationId: channelId,
    });
    expect(finalRef).toMatchObject({
      tenant: tenantA,
      microsoftUserId: TEAMS_CHANNEL_BOT_USER_ID,
      conversationId: channelId,
      teamId,
      teamAadGroupId,
      teamName: 'Service Desk',
      channelId,
      channelName: 'Triage Wave 10',
    });

    const finalContext = await getTeamsConversationContext({
      tenantId: tenantA,
      conversationId: channelId,
    });
    expect(finalContext).toMatchObject({
      items: [{ entityType: 'ticket', id: 'ticket-10', displayId: 'ALGA-10' }],
    });
  });
});
