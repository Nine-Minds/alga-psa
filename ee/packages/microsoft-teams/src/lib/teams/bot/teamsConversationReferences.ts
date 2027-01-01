import logger from '@alga-psa/core/logger';
import { createTenantKnex, tenantDb } from '@alga-psa/db';
import { isTrustedServiceUrl } from './teamsBotConnector';

export type TeamsConversationReferenceType = 'personal' | 'groupChat' | 'channel';

/**
 * Canonical microsoft_user_id used for bot-level channel references captured on
 * team/channel install or update events (where `from` may be absent or vary by
 * installing admin). Guarantees one deterministic row per (tenant, channel).
 */
export const TEAMS_CHANNEL_BOT_USER_ID = 'bot:channel';

export interface TeamsChannelMetadata {
  teamId: string | null;
  teamAadGroupId: string | null;
  teamName: string | null;
  channelId: string | null;
  channelName: string | null;
}

export interface TeamsConversationReferenceActivity {
  serviceUrl?: string | null;
  channelId?: string | null;
  from?: {
    id?: string | null;
    aadObjectId?: string | null;
  } | null;
  recipient?: {
    id?: string | null;
    name?: string | null;
  } | null;
  conversation?: {
    id?: string | null;
    conversationType?: string | null;
  } | null;
  channelData?: {
    tenant?: {
      id?: string | null;
    } | null;
    team?: {
      id?: string | null;
      aadGroupId?: string | null;
      name?: string | null;
    } | null;
    channel?: {
      id?: string | null;
      name?: string | null;
    } | null;
    eventType?: string | null;
  } | null;
}

export interface UpsertTeamsConversationReferenceInput {
  tenantId: string;
  activity: TeamsConversationReferenceActivity;
  activityAt?: string | Date;
  /**
   * Persist as a canonical channel-install reference keyed under
   * TEAMS_CHANNEL_BOT_USER_ID with conversation_type = 'channel' and a
   * normalized channel conversation_id (no ';messageid=...' suffix).
   */
  channelInstall?: boolean;
}

export interface GetLatestTeamsConversationReferenceInput {
  tenant: string;
  microsoftUserId: string;
  conversationType?: TeamsConversationReferenceType;
}

export interface TeamsConversationReferenceRecord {
  tenant: string;
  microsoftUserId: string;
  conversationId: string;
  conversationType: TeamsConversationReferenceType;
  serviceUrl: string;
  tenantIdAad: string | null;
  channelIdBotFramework: string | null;
  teamId: string | null;
  teamAadGroupId: string | null;
  teamName: string | null;
  channelId: string | null;
  channelName: string | null;
  channelMetadata: TeamsChannelMetadata | null;
  lastActivityAt: string | null;
  createdAt: string | null;
  updatedAt: string | null;
}

const CONVERSATION_REFERENCE_SELECT_COLUMNS = [
  'tenant',
  'microsoft_user_id',
  'conversation_id',
  'conversation_type',
  'service_url',
  'tenant_id_aad',
  'channel_id_bot_framework',
  'context',
  'last_activity_at',
  'created_at',
  'updated_at',
] as const;

function normalizeOptionalString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

function stripTeamsChannelMessageId(conversationId: string | null): string | null {
  if (!conversationId) {
    return null;
  }
  const stripped = conversationId.replace(/;messageid=[^;]+/gi, '').trim();
  return stripped.length > 0 ? stripped : null;
}

export function resolveTeamsChannelConversationId(
  activity: TeamsConversationReferenceActivity
): string | null {
  return (
    stripTeamsChannelMessageId(normalizeOptionalString(activity.channelData?.channel?.id)) ||
    stripTeamsChannelMessageId(normalizeOptionalString(activity.conversation?.id)) ||
    stripTeamsChannelMessageId(normalizeOptionalString(activity.channelData?.team?.id))
  );
}

function parseContextObject(value: unknown): Record<string, unknown> | null {
  let parsed: unknown = value;
  if (typeof value === 'string') {
    try {
      parsed = JSON.parse(value);
    } catch {
      return null;
    }
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return null;
  }

  return { ...(parsed as Record<string, unknown>) };
}

function parseStoredChannelMetadata(value: unknown): TeamsChannelMetadata | null {
  const contextObj = parseContextObject(value);
  if (!contextObj) {
    return null;
  }

  const nested =
    contextObj.channelMetadata &&
    typeof contextObj.channelMetadata === 'object' &&
    !Array.isArray(contextObj.channelMetadata)
      ? (contextObj.channelMetadata as Record<string, unknown>)
      : contextObj;

  const teamId = normalizeOptionalString(nested.teamId);
  const teamAadGroupId = normalizeOptionalString(nested.teamAadGroupId);
  const teamName = normalizeOptionalString(nested.teamName);
  const channelId = normalizeOptionalString(nested.channelId);
  const channelName = normalizeOptionalString(nested.channelName);

  if (!teamId && !teamAadGroupId && !teamName && !channelId && !channelName) {
    return null;
  }

  return {
    teamId,
    teamAadGroupId,
    teamName,
    channelId,
    channelName,
  };
}

function extractIncomingChannelMetadata(
  activity: TeamsConversationReferenceActivity,
  conversationId: string,
  isChannelContext: boolean
): TeamsChannelMetadata | null {
  const teamId = normalizeOptionalString(activity.channelData?.team?.id);
  const teamAadGroupId = normalizeOptionalString(activity.channelData?.team?.aadGroupId);
  const teamName = normalizeOptionalString(activity.channelData?.team?.name);
  const rawChannelId = stripTeamsChannelMessageId(normalizeOptionalString(activity.channelData?.channel?.id));
  const channelName = normalizeOptionalString(activity.channelData?.channel?.name);
  const channelId = rawChannelId || (isChannelContext ? stripTeamsChannelMessageId(conversationId) : null);

  if (!teamId && !teamAadGroupId && !teamName && !channelId && !channelName) {
    return null;
  }

  return {
    teamId,
    teamAadGroupId,
    teamName,
    channelId,
    channelName,
  };
}

export function normalizeTeamsConversationType(value: unknown): TeamsConversationReferenceType {
  const normalized = normalizeOptionalString(value);
  if (normalized === 'groupChat') {
    return 'groupChat';
  }
  if (normalized === 'channel') {
    return 'channel';
  }
  return 'personal';
}

export async function upsertTeamsConversationReference(
  input: UpsertTeamsConversationReferenceInput
): Promise<boolean> {
  const serviceUrl = normalizeOptionalString(input.activity.serviceUrl);
  if (!serviceUrl) {
    return false;
  }
  if (!isTrustedServiceUrl(serviceUrl)) {
    logger.warn(
      '[TeamsConversationReferences] Refusing to persist Teams conversation reference with untrusted serviceUrl',
      {
        tenant: input.tenantId,
        serviceUrl,
      }
    );
    return false;
  }

  const hasChannelData = Boolean(
    normalizeOptionalString(input.activity.channelData?.team?.id) ||
      normalizeOptionalString(input.activity.channelData?.channel?.id)
  );
  const rawConversationType = normalizeOptionalString(input.activity.conversation?.conversationType);
  const isChannelInstall = Boolean(input.channelInstall);
  const conversationType: TeamsConversationReferenceType = isChannelInstall
    ? 'channel'
    : rawConversationType
      ? normalizeTeamsConversationType(rawConversationType)
      : hasChannelData
        ? 'channel'
        : 'personal';

  const senderUserId =
    normalizeOptionalString(input.activity.from?.aadObjectId) ||
    normalizeOptionalString(input.activity.from?.id);
  const microsoftUserId = isChannelInstall
    ? TEAMS_CHANNEL_BOT_USER_ID
    : senderUserId || (conversationType === 'channel' ? TEAMS_CHANNEL_BOT_USER_ID : null);

  const conversationId =
    isChannelInstall || (conversationType === 'channel' && !senderUserId)
      ? resolveTeamsChannelConversationId(input.activity)
      : normalizeOptionalString(input.activity.conversation?.id);

  if (!microsoftUserId || !conversationId) {
    return false;
  }

  const now = input.activityAt instanceof Date
    ? input.activityAt.toISOString()
    : normalizeOptionalString(input.activityAt) || new Date().toISOString();

  const incomingChannelMetadata = extractIncomingChannelMetadata(
    input.activity,
    conversationId,
    conversationType === 'channel'
  );

  try {
    const { knex, tenant } = await createTenantKnex(input.tenantId);
    const scopedTenant = tenant || input.tenantId;

    const sharedFields = {
      conversation_type: conversationType,
      service_url: serviceUrl,
      tenant_id_aad: normalizeOptionalString(input.activity.channelData?.tenant?.id),
      channel_id_bot_framework: normalizeOptionalString(input.activity.channelId) || 'msteams',
      last_activity_at: now,
      updated_at: now,
    };

    const serializedIncomingMetadata = incomingChannelMetadata
      ? JSON.stringify(incomingChannelMetadata)
      : null;

    // Single atomic SQL upsert + JSONB merge under Postgres/Citus row locking:
    // preserves ordinal context ({ items, listedAt }) and existing non-null
    // channelMetadata fields without an unlocked read-merge-write race.
    await tenantDb(knex, scopedTenant).table('teams_conversation_references')
      .insert({
        tenant: scopedTenant,
        microsoft_user_id: microsoftUserId,
        conversation_id: conversationId,
        ...sharedFields,
        ...(incomingChannelMetadata
          ? { context: JSON.stringify({ channelMetadata: incomingChannelMetadata }) }
          : {}),
      })
      .onConflict(['tenant', 'microsoft_user_id', 'conversation_id'])
      .merge({
        ...sharedFields,
        ...(serializedIncomingMetadata
          ? {
              context: knex.raw(
                `jsonb_set(
                  COALESCE(teams_conversation_references.context, '{}'::jsonb),
                  '{channelMetadata}',
                  COALESCE(
                    teams_conversation_references.context->'channelMetadata',
                    '{"teamId":null,"teamAadGroupId":null,"teamName":null,"channelId":null,"channelName":null}'::jsonb
                  ) || jsonb_strip_nulls(?::jsonb),
                  true
                )`,
                [serializedIncomingMetadata]
              ),
            }
          : {}),
      });

    return true;
  } catch (error) {
    logger.warn('[TeamsConversationReferences] Failed to upsert Teams conversation reference', {
      tenant: input.tenantId,
      microsoftUserId,
      conversationId,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

export async function upsertTeamsChannelConversationReference(
  input: Omit<UpsertTeamsConversationReferenceInput, 'channelInstall'>
): Promise<boolean> {
  return upsertTeamsConversationReference({
    ...input,
    channelInstall: true,
  });
}

function normalizeTimestampForResult(value: unknown): string | null {
  if (value instanceof Date) {
    return value.toISOString();
  }

  return normalizeOptionalString(value);
}

function mapConversationReferenceRow(row: Record<string, unknown>): TeamsConversationReferenceRecord {
  const channelMetadata = parseStoredChannelMetadata(row.context);
  return {
    tenant: normalizeOptionalString(row.tenant) || '',
    microsoftUserId: normalizeOptionalString(row.microsoft_user_id) || '',
    conversationId: normalizeOptionalString(row.conversation_id) || '',
    conversationType: normalizeTeamsConversationType(row.conversation_type),
    serviceUrl: normalizeOptionalString(row.service_url) || '',
    tenantIdAad: normalizeOptionalString(row.tenant_id_aad),
    channelIdBotFramework: normalizeOptionalString(row.channel_id_bot_framework),
    teamId: channelMetadata?.teamId ?? null,
    teamAadGroupId: channelMetadata?.teamAadGroupId ?? null,
    teamName: channelMetadata?.teamName ?? null,
    channelId: channelMetadata?.channelId ?? null,
    channelName: channelMetadata?.channelName ?? null,
    channelMetadata,
    lastActivityAt: normalizeTimestampForResult(row.last_activity_at),
    createdAt: normalizeTimestampForResult(row.created_at),
    updatedAt: normalizeTimestampForResult(row.updated_at),
  };
}

export async function findTeamsConversationReferenceByConversationId(input: {
  tenantId: string;
  conversationId: string;
}): Promise<TeamsConversationReferenceRecord | null> {
  const tenantId = normalizeOptionalString(input.tenantId);
  const conversationId = normalizeOptionalString(input.conversationId);
  if (!tenantId || !conversationId) {
    return null;
  }

  try {
    const { knex, tenant } = await createTenantKnex(tenantId);
    const scopedTenant = tenant || tenantId;
    const row = await tenantDb(knex, scopedTenant).table('teams_conversation_references')
      .where({ conversation_id: conversationId })
      .orderBy('last_activity_at', 'desc')
      .first([...CONVERSATION_REFERENCE_SELECT_COLUMNS]);

    return row ? mapConversationReferenceRow(row) : null;
  } catch (error) {
    logger.warn('[TeamsConversationReferences] Failed to read Teams conversation reference by conversation id', {
      tenant: input.tenantId,
      conversationId,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

export async function listTeamsChannelConversationReferences(input: {
  tenantId: string;
}): Promise<TeamsConversationReferenceRecord[]> {
  const tenantId = normalizeOptionalString(input.tenantId);
  if (!tenantId) {
    return [];
  }

  try {
    const { knex, tenant } = await createTenantKnex(tenantId);
    const scopedTenant = tenant || tenantId;
    const rows = await tenantDb(knex, scopedTenant)
      .table('teams_conversation_references')
      .where({ conversation_type: 'channel' })
      .orderBy('last_activity_at', 'desc')
      .select([...CONVERSATION_REFERENCE_SELECT_COLUMNS]);

    return Array.isArray(rows)
      ? rows.map((row) => mapConversationReferenceRow(row as Record<string, unknown>))
      : [];
  } catch (error) {
    logger.warn('[TeamsConversationReferences] Failed to list Teams channel conversation references', {
      tenant: input.tenantId,
      error: error instanceof Error ? error.message : String(error),
    });
    return [];
  }
}

export interface TeamsConversationContextItem {
  entityType: string;
  id: string;
  displayId?: string;
}

export interface TeamsConversationContext {
  items: TeamsConversationContextItem[];
  listedAt: string;
}

export const TEAMS_CONVERSATION_CONTEXT_TTL_MINUTES = 30;

/**
 * Persist the last-listed-entities context for a conversation so follow-up
 * commands can use ordinal references ("ticket 2", "approve 2"). Stored on
 * teams_conversation_references (tenant in every WHERE — Citus) with a TTL,
 * while preserving any stored channelMetadata on the same JSONB column.
 */
export async function saveTeamsConversationContext(input: {
  tenantId: string;
  conversationId: string;
  items: TeamsConversationContextItem[];
  ttlMinutes?: number;
}): Promise<boolean> {
  const tenantId = normalizeOptionalString(input.tenantId);
  const conversationId = normalizeOptionalString(input.conversationId);
  if (!tenantId || !conversationId || input.items.length === 0) {
    return false;
  }

  const ttlMinutes = input.ttlMinutes ?? TEAMS_CONVERSATION_CONTEXT_TTL_MINUTES;
  const context: TeamsConversationContext = {
    items: input.items.map((item) => ({
      entityType: item.entityType,
      id: item.id,
      ...(item.displayId ? { displayId: item.displayId } : {}),
    })),
    listedAt: new Date().toISOString(),
  };

  try {
    const { knex, tenant } = await createTenantKnex(tenantId);
    const scopedTenant = tenant || tenantId;
    const expiresAt = new Date(Date.now() + ttlMinutes * 60_000).toISOString();
    const updatedAt = new Date().toISOString();

    // Single atomic SQL JSONB top-level merge under Postgres/Citus row locking:
    // updates { items, listedAt } across all rows for (tenant, conversation_id)
    // while preserving channelMetadata without an unlocked read-merge-write race.
    await tenantDb(knex, scopedTenant)
      .table('teams_conversation_references')
      .where({ conversation_id: conversationId })
      .update({
        context: knex.raw("COALESCE(context, '{}'::jsonb) || ?::jsonb", [
          JSON.stringify(context),
        ]),
        context_expires_at: expiresAt,
        updated_at: updatedAt,
      });
    return true;
  } catch (error) {
    logger.warn('[TeamsConversationReferences] Failed to save Teams conversation context', {
      tenant: input.tenantId,
      conversationId,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

function parseStoredConversationContext(value: unknown): TeamsConversationContext | null {
  const parsed = parseContextObject(value);
  if (!parsed) {
    return null;
  }

  const candidate = parsed as { items?: unknown; listedAt?: unknown };
  if (!Array.isArray(candidate.items)) {
    return null;
  }

  const items = candidate.items
    .map((item) => {
      if (!item || typeof item !== 'object') return null;
      const row = item as Record<string, unknown>;
      const entityType = normalizeOptionalString(row.entityType);
      const id = normalizeOptionalString(row.id);
      if (!entityType || !id) return null;
      const displayId = normalizeOptionalString(row.displayId);
      return { entityType, id, ...(displayId ? { displayId } : {}) };
    })
    .filter((item): item is TeamsConversationContextItem => item !== null);

  if (items.length === 0) {
    return null;
  }

  return {
    items,
    listedAt: normalizeOptionalString(candidate.listedAt) || '',
  };
}

/**
 * Read the last-listed-entities context for a conversation. Returns null when
 * missing or expired (TTL enforced on read; tenant-keyed lookup).
 */
export async function getTeamsConversationContext(input: {
  tenantId: string;
  conversationId: string;
}): Promise<TeamsConversationContext | null> {
  const tenantId = normalizeOptionalString(input.tenantId);
  const conversationId = normalizeOptionalString(input.conversationId);
  if (!tenantId || !conversationId) {
    return null;
  }

  try {
    const { knex, tenant } = await createTenantKnex(tenantId);
    const scopedTenant = tenant || tenantId;
    const row = await tenantDb(knex, scopedTenant).table('teams_conversation_references')
      .where({ conversation_id: conversationId })
      .orderBy('last_activity_at', 'desc')
      .first(['context', 'context_expires_at']);

    if (!row) {
      return null;
    }

    const expiresAtRaw = (row as Record<string, unknown>).context_expires_at;
    const expiresAt = expiresAtRaw instanceof Date
      ? expiresAtRaw.getTime()
      : typeof expiresAtRaw === 'string'
        ? Date.parse(expiresAtRaw)
        : Number.NaN;
    if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
      return null;
    }

    return parseStoredConversationContext((row as Record<string, unknown>).context);
  } catch (error) {
    logger.warn('[TeamsConversationReferences] Failed to read Teams conversation context', {
      tenant: input.tenantId,
      conversationId,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

export async function getLatestTeamsConversationReferenceImpl(
  input: GetLatestTeamsConversationReferenceInput
): Promise<TeamsConversationReferenceRecord | null> {
  const microsoftUserId = normalizeOptionalString(input.microsoftUserId);
  const tenantId = normalizeOptionalString(input.tenant);

  if (!tenantId || !microsoftUserId) {
    return null;
  }

  try {
    const { knex, tenant } = await createTenantKnex(tenantId);
    const scopedTenant = tenant || tenantId;
    const conversationType = input.conversationType ?? 'personal';
    const row = await tenantDb(knex, scopedTenant).table('teams_conversation_references')
      .where({
        microsoft_user_id: microsoftUserId,
        conversation_type: conversationType,
      })
      .orderBy('last_activity_at', 'desc')
      .first([...CONVERSATION_REFERENCE_SELECT_COLUMNS]);

    return row ? mapConversationReferenceRow(row) : null;
  } catch (error) {
    logger.warn('[TeamsConversationReferences] Failed to read Teams conversation reference', {
      tenant: input.tenant,
      microsoftUserId,
      conversationType: input.conversationType ?? 'personal',
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}
