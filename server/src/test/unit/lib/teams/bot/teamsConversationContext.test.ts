import { beforeEach, describe, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => {
  const state = {
    rows: [] as Array<Record<string, unknown>>,
  };

  function makeBuilder(tenant: string) {
    let rows = state.rows.filter((row) => row.tenant === tenant);

    const builder: any = {
      where: (criteria: Record<string, unknown>) => {
        rows = rows.filter((row) => Object.entries(criteria).every(([key, value]) => row[key] === value));
        return builder;
      },
      orderBy: () => builder,
      first: (columns?: string[]) => {
        const row = rows[0];
        if (!row) return Promise.resolve(undefined);
        if (!columns) return Promise.resolve(row);
        return Promise.resolve(Object.fromEntries(columns.map((column) => [column, row[column]])));
      },
      select: (columns?: string[]) => {
        if (!columns) return Promise.resolve([...rows]);
        return Promise.resolve(
          rows.map((row) => Object.fromEntries(columns.map((column) => [column, row[column]])))
        );
      },
      insert: (row: Record<string, unknown>) => ({
        onConflict: () => ({
          merge: (update: Record<string, unknown>) => {
            const existing = state.rows.find(
              (candidate) =>
                candidate.tenant === row.tenant &&
                candidate.microsoft_user_id === row.microsoft_user_id &&
                candidate.conversation_id === row.conversation_id
            );
            if (existing) {
              const resolvedUpdate = { ...update };
              const rawContext = resolvedUpdate.context as
                | { __raw?: boolean; sql?: string; bindings?: unknown[] }
                | undefined;
              if (rawContext && rawContext.__raw && rawContext.sql?.includes("'{channelMetadata}'")) {
                const existingObj =
                  typeof existing.context === 'string'
                    ? JSON.parse(existing.context)
                    : existing.context && typeof existing.context === 'object'
                      ? { ...(existing.context as Record<string, unknown>) }
                      : {};
                const existingMeta =
                  existingObj.channelMetadata && typeof existingObj.channelMetadata === 'object'
                    ? { ...(existingObj.channelMetadata as Record<string, unknown>) }
                    : {
                        teamId: null,
                        teamAadGroupId: null,
                        teamName: null,
                        channelId: null,
                        channelName: null,
                      };
                const incomingMeta = JSON.parse(String(rawContext.bindings?.[0] ?? '{}')) as Record<
                  string,
                  unknown
                >;
                for (const [k, v] of Object.entries(incomingMeta)) {
                  if (v !== null && v !== undefined) {
                    existingMeta[k] = v;
                  }
                }
                resolvedUpdate.context = JSON.stringify({
                  ...existingObj,
                  channelMetadata: existingMeta,
                });
              }
              Object.assign(existing, resolvedUpdate);
            } else {
              state.rows.push(row);
            }
            return Promise.resolve(undefined);
          },
        }),
      }),
      update: (patch: Record<string, unknown>) => {
        for (const row of rows) {
          const resolvedPatch = { ...patch };
          const rawContext = resolvedPatch.context as
            | { __raw?: boolean; sql?: string; bindings?: unknown[] }
            | undefined;
          if (rawContext && rawContext.__raw && rawContext.sql?.includes("COALESCE(context, '{}'::jsonb) ||")) {
            const existingObj =
              typeof row.context === 'string'
                ? JSON.parse(row.context)
                : row.context && typeof row.context === 'object'
                  ? { ...(row.context as Record<string, unknown>) }
                  : {};
            const incomingObj = JSON.parse(String(rawContext.bindings?.[0] ?? '{}')) as Record<
              string,
              unknown
            >;
            resolvedPatch.context = JSON.stringify({
              ...existingObj,
              ...incomingObj,
            });
          }
          Object.assign(row, resolvedPatch);
        }
        return Promise.resolve(rows.length);
      },
    };
    return builder;
  }

  return {
    state,
    makeBuilder,
    warnMock: vi.fn(),
    createTenantKnexMock: vi.fn(async (tenant: string) => ({
      knex: {
        raw: (sql: string, bindings: unknown[] = []) => ({ __raw: true, sql, bindings }),
      },
      tenant,
    })),
  };
});

vi.mock('@alga-psa/db', () => ({
  createTenantKnex: hoisted.createTenantKnexMock,
  tenantDb: (_conn: unknown, tenant: string) => ({
    table: () => hoisted.makeBuilder(tenant),
  }),
}));

vi.mock('@alga-psa/core/logger', () => ({
  default: {
    warn: hoisted.warnMock,
  },
}));

import {
  findTeamsConversationReferenceByConversationId,
  getTeamsConversationContext,
  saveTeamsConversationContext,
  upsertTeamsChannelConversationReference,
} from '@alga-psa/ee-microsoft-teams/lib/teams/bot/teamsConversationReferences';

function seedReferenceRow(tenant: string, conversationId: string): Record<string, unknown> {
  const row: Record<string, unknown> = {
    tenant,
    microsoft_user_id: `aad-${tenant}`,
    conversation_id: conversationId,
    conversation_type: 'personal',
    service_url: 'https://smba.trafficmanager.net/amer/',
    last_activity_at: new Date().toISOString(),
    context: null,
    context_expires_at: null,
  };
  hoisted.state.rows.push(row);
  return row;
}

describe('Teams conversation context (last-listed entities, T065)', () => {
  beforeEach(() => {
    hoisted.state.rows.length = 0;
    hoisted.warnMock.mockClear();
  });

  it('persists the ordered entity list with a 30-minute expiry, tenant-scoped', async () => {
    const tenant1Row = seedReferenceRow('tenant-1', 'conversation-1');
    const tenant2Row = seedReferenceRow('tenant-2', 'conversation-1');

    const before = Date.now();
    const saved = await saveTeamsConversationContext({
      tenantId: 'tenant-1',
      conversationId: 'conversation-1',
      items: [
        { entityType: 'ticket', id: 'ticket-1', displayId: 'ALGA-1' },
        { entityType: 'ticket', id: 'ticket-2' },
      ],
    });

    expect(saved).toBe(true);
    const storedContext = JSON.parse(String(tenant1Row.context));
    expect(storedContext.items).toEqual([
      { entityType: 'ticket', id: 'ticket-1', displayId: 'ALGA-1' },
      { entityType: 'ticket', id: 'ticket-2' },
    ]);
    const expiresAt = Date.parse(String(tenant1Row.context_expires_at));
    expect(expiresAt).toBeGreaterThanOrEqual(before + 29 * 60_000);
    expect(expiresAt).toBeLessThanOrEqual(Date.now() + 31 * 60_000);

    // Same conversation id in another tenant is untouched (Citus tenant scoping).
    expect(tenant2Row.context).toBeNull();
    expect(tenant2Row.context_expires_at).toBeNull();
  });

  it('reads back unexpired context and isolates conversations and tenants', async () => {
    const row = seedReferenceRow('tenant-1', 'conversation-1');
    row.context = JSON.stringify({
      items: [{ entityType: 'approval', id: 'approval-1' }],
      listedAt: new Date().toISOString(),
    });
    row.context_expires_at = new Date(Date.now() + 10 * 60_000).toISOString();

    await expect(
      getTeamsConversationContext({ tenantId: 'tenant-1', conversationId: 'conversation-1' })
    ).resolves.toMatchObject({
      items: [{ entityType: 'approval', id: 'approval-1' }],
    });

    await expect(
      getTeamsConversationContext({ tenantId: 'tenant-1', conversationId: 'conversation-other' })
    ).resolves.toBeNull();

    await expect(
      getTeamsConversationContext({ tenantId: 'tenant-2', conversationId: 'conversation-1' })
    ).resolves.toBeNull();
  });

  it('treats expired or missing context as absent (TTL enforced on read)', async () => {
    const row = seedReferenceRow('tenant-1', 'conversation-1');
    row.context = JSON.stringify({
      items: [{ entityType: 'ticket', id: 'ticket-1' }],
      listedAt: new Date().toISOString(),
    });
    row.context_expires_at = new Date(Date.now() - 60_000).toISOString();

    await expect(
      getTeamsConversationContext({ tenantId: 'tenant-1', conversationId: 'conversation-1' })
    ).resolves.toBeNull();

    row.context = null;
    row.context_expires_at = new Date(Date.now() + 60_000).toISOString();
    await expect(
      getTeamsConversationContext({ tenantId: 'tenant-1', conversationId: 'conversation-1' })
    ).resolves.toBeNull();
  });

  it('handles JSONB values that arrive pre-parsed from PostgreSQL', async () => {
    const row = seedReferenceRow('tenant-1', 'conversation-1');
    row.context = {
      items: [{ entityType: 'ticket', id: 'ticket-9', displayId: 'ALGA-9' }],
      listedAt: new Date().toISOString(),
    };
    row.context_expires_at = new Date(Date.now() + 60_000);

    await expect(
      getTeamsConversationContext({ tenantId: 'tenant-1', conversationId: 'conversation-1' })
    ).resolves.toMatchObject({
      items: [{ entityType: 'ticket', id: 'ticket-9', displayId: 'ALGA-9' }],
    });
  });

  it('never persists an empty list', async () => {
    seedReferenceRow('tenant-1', 'conversation-1');
    const saved = await saveTeamsConversationContext({
      tenantId: 'tenant-1',
      conversationId: 'conversation-1',
      items: [],
    });
    expect(saved).toBe(false);
  });

  it('preserves channelMetadata when saving ordinal list context and preserves ordinal list context when updating channelMetadata', async () => {
    const channelId = '19:channel-triage@thread.tacv2';
    const upserted = await upsertTeamsChannelConversationReference({
      tenantId: 'tenant-1',
      activity: {
        serviceUrl: 'https://smba.trafficmanager.net/amer/',
        conversation: { id: channelId, conversationType: 'channel' },
        channelData: {
          tenant: { id: 'aad-tenant-1' },
          team: { id: '19:team-1@thread.tacv2', aadGroupId: 'group-1', name: 'Service Desk' },
          channel: { id: channelId, name: 'Triage' },
        },
      },
    });
    expect(upserted).toBe(true);

    // Channel metadata alone has no items and no TTL -> getTeamsConversationContext returns null.
    await expect(
      getTeamsConversationContext({ tenantId: 'tenant-1', conversationId: channelId })
    ).resolves.toBeNull();

    // Saving ordinal items preserves channelMetadata.
    const saved = await saveTeamsConversationContext({
      tenantId: 'tenant-1',
      conversationId: channelId,
      items: [{ entityType: 'ticket', id: 'ticket-1', displayId: 'ALGA-100' }],
    });
    expect(saved).toBe(true);

    await expect(
      getTeamsConversationContext({ tenantId: 'tenant-1', conversationId: channelId })
    ).resolves.toMatchObject({
      items: [{ entityType: 'ticket', id: 'ticket-1', displayId: 'ALGA-100' }],
    });

    const refAfterList = await findTeamsConversationReferenceByConversationId({
      tenantId: 'tenant-1',
      conversationId: channelId,
    });
    expect(refAfterList?.channelMetadata).toEqual({
      teamId: '19:team-1@thread.tacv2',
      teamAadGroupId: 'group-1',
      teamName: 'Service Desk',
      channelId,
      channelName: 'Triage',
    });

    // Re-upserting channel metadata merges cleanly without clobbering existing ordinal items.
    await upsertTeamsChannelConversationReference({
      tenantId: 'tenant-1',
      activity: {
        serviceUrl: 'https://smba.trafficmanager.net/emea/',
        conversation: { id: channelId, conversationType: 'channel' },
        channelData: {
          tenant: { id: 'aad-tenant-1' },
          team: { id: '19:team-1@thread.tacv2', name: 'Service Desk' },
          channel: { id: channelId, name: 'Tier 1 Triage' },
        },
      },
    });

    await expect(
      getTeamsConversationContext({ tenantId: 'tenant-1', conversationId: channelId })
    ).resolves.toMatchObject({
      items: [{ entityType: 'ticket', id: 'ticket-1', displayId: 'ALGA-100' }],
    });

    const refAfterReinstall = await findTeamsConversationReferenceByConversationId({
      tenantId: 'tenant-1',
      conversationId: channelId,
    });
    expect(refAfterReinstall?.channelName).toBe('Tier 1 Triage');
    expect(refAfterReinstall?.teamAadGroupId).toBe('group-1');
  });
});
