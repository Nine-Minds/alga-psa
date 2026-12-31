/**
 * Saving, listing and removing an operator's connections to a source system.
 *
 * Every entry point here needs `import_export:manage`, the same permission an
 * upload needs (FR19): a connection is a credential for somebody else's system,
 * and reading the list tells you which systems a tenant has.
 *
 * Nothing in this module ever returns a secret. The credential is written to
 * the tenant secret provider by `writePullConnectionSecrets` and read back only
 * by the pull job, in the worker. There is no route from a saved secret to the
 * browser — not even a masked one, because a mask is still a disclosure of
 * length.
 */
import type { Knex } from 'knex';
import { randomUUID } from 'node:crypto';
import { tenantDb } from '@alga-psa/db';
import logger from '@alga-psa/core/logger';
import {
  PullConnectionInvalid,
  getPuller,
  validatePullConnection,
  type ValidatedPullConnection,
} from '@alga-psa/migration-sources';
import { MspManagerUploadError } from '@alga-psa/jobs/lib/migrations/mspManagerUpload';
import {
  MIGRATION_SOURCE_CONNECTIONS_TABLE,
  connectionsInUse,
  deletePullConnectionSecrets,
  loadPullConnectionRow,
  parseConnectionSummary,
  writePullConnectionSecrets,
} from '@alga-psa/jobs/lib/migrations/pullConnections';
import {
  isMigrationSourceType,
  type MigrationSourceConnectionSummary,
  type MigrationSourceType,
} from './types';

export interface SaveSourceConnectionInput {
  sourceType: unknown;
  /** The operator's own name for the connection, shown in the list. */
  name: unknown;
  /** Field values, checked against the puller's descriptors. */
  connection: unknown;
}

/** A connection the operator may use for a pull, with its secrets separated. */
export interface PreparedSourceConnection {
  sourceType: MigrationSourceType;
  name: string;
  validated: ValidatedPullConnection;
}

const MAX_CONNECTION_NAME = 120;
const MAX_CONNECTIONS_PER_TENANT = 50;

/**
 * Check operator input against the puller's own field descriptors (F025) and
 * split it into what may be stored on the row and what may only go to the
 * secret provider. Refuses a source type with no puller: there is nothing to
 * pull with, so a saved connection would be a stored credential for no purpose.
 */
export function prepareSourceConnection(input: SaveSourceConnectionInput): PreparedSourceConnection {
  if (!isMigrationSourceType(input.sourceType)) {
    throw new MspManagerUploadError('AMP_PULL_SOURCE_UNSUPPORTED');
  }
  const puller = getPuller(input.sourceType);
  if (!puller) {
    throw new MspManagerUploadError('AMP_PULL_SOURCE_UNSUPPORTED');
  }
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  if (name.length === 0 || name.length > MAX_CONNECTION_NAME) {
    throw new MspManagerUploadError('AMP_PULL_CONNECTION_INVALID');
  }
  let validated: ValidatedPullConnection;
  try {
    validated = validatePullConnection(puller.fields, input.connection);
  } catch (error) {
    if (error instanceof PullConnectionInvalid) {
      throw new MspManagerUploadError('AMP_PULL_CONNECTION_INVALID', error.fields);
    }
    throw error;
  }
  return { sourceType: input.sourceType, name, validated };
}

/**
 * Write the connection: the row first, then the credential under the row's id.
 *
 * In that order, because a secret under an id no row points at is unreachable
 * and would never be cleaned up, while a row whose secret failed to write is
 * visible, removable, and fails its first pull with
 * `source_connection_removed` — a state the operator can act on.
 */
export async function saveSourceConnection(
  knex: Knex,
  tenant: string,
  userId: string,
  prepared: PreparedSourceConnection,
): Promise<{ connectionId: string }> {
  const existing = Number(
    (await tenantDb(knex, tenant).table(MIGRATION_SOURCE_CONNECTIONS_TABLE).count({ count: '*' }).first())?.count ?? 0,
  );
  if (existing >= MAX_CONNECTIONS_PER_TENANT) {
    throw new MspManagerUploadError('AMP_PULL_CONNECTION_LIMIT');
  }
  const connectionId = randomUUID();
  await tenantDb(knex, tenant).table(MIGRATION_SOURCE_CONNECTIONS_TABLE).insert({
    tenant,
    connection_id: connectionId,
    source_type: prepared.sourceType,
    name: prepared.name,
    summary: JSON.stringify(prepared.validated.summary),
    created_by: userId,
  });
  await writePullConnectionSecrets(
    tenant,
    connectionId,
    Object.fromEntries(prepared.validated.secretFields.map((field) => [field, prepared.validated.values[field]])),
  );
  logger.info('[migrations] saved a source connection', {
    tenant, connectionId, sourceType: prepared.sourceType, fields: Object.keys(prepared.validated.summary),
  });
  return { connectionId };
}

/** Every saved connection, with the previous pull's start for **Pull again**. */
export async function listSourceConnections(
  knex: Knex,
  tenant: string,
): Promise<MigrationSourceConnectionSummary[]> {
  const db = tenantDb(knex, tenant);
  const rows = await db.table(MIGRATION_SOURCE_CONNECTIONS_TABLE).orderBy('created_at', 'desc').limit(MAX_CONNECTIONS_PER_TENANT);
  if (rows.length === 0) return [];
  const inUse = await connectionsInUse(knex, tenant);
  const jobs = await db
    .table('migration_jobs')
    .whereIn('source_connection_id', rows.map((row: { connection_id: string }) => row.connection_id))
    .orderBy('created_at', 'desc')
    .select('source_connection_id', 'pull_progress', 'source_account_key', 'created_at');

  /** The most recent job per connection decides the since default. */
  const latest = new Map<string, { startedAt: string | null; accountKey: string | null }>();
  for (const job of jobs) {
    const key = String(job.source_connection_id);
    if (latest.has(key)) continue;
    const progress = typeof job.pull_progress === 'string' ? JSON.parse(job.pull_progress) : job.pull_progress;
    const startedAt = progress && typeof progress === 'object' && typeof (progress as { startedAt?: unknown }).startedAt === 'string'
      ? (progress as { startedAt: string }).startedAt
      : isoOrNull(job.created_at);
    latest.set(key, { startedAt, accountKey: (job.source_account_key as string | null) ?? null });
  }

  /**
   * Who saved each one (F049). A credential for somebody else's system is
   * somebody's to answer for, so the list says whose — by name, because a user
   * id tells the next operator nothing. A user since deleted keeps the id and
   * no name.
   */
  const creators = await db
    .table('users')
    .whereIn('user_id', rows.map((row: { created_by: string }) => row.created_by))
    .select('user_id', 'first_name', 'last_name', 'email');
  const creatorNames = new Map<string, string>(
    creators.map((user: { user_id: string; first_name?: string | null; last_name?: string | null; email?: string | null }) => [
      String(user.user_id),
      [user.first_name, user.last_name].filter(Boolean).join(' ') || String(user.email ?? ''),
    ]),
  );

  return rows.map((row: Record<string, unknown>) => ({
    connectionId: String(row.connection_id),
    sourceType: String(row.source_type) as MigrationSourceType,
    name: String(row.name),
    summary: parseConnectionSummary(row.summary),
    createdBy: String(row.created_by),
    createdByName: creatorNames.get(String(row.created_by)) || null,
    createdAt: isoOrNull(row.created_at) ?? '',
    lastUsedAt: isoOrNull(row.last_used_at),
    lastPullStartedAt: latest.get(String(row.connection_id))?.startedAt ?? null,
    sourceAccountKey: latest.get(String(row.connection_id))?.accountKey ?? null,
    inUse: inUse.has(String(row.connection_id)),
  }));
}

/**
 * Remove a connection and its credential (FR16). Refused while a job is
 * connecting, reviewing or pulling with it: that job reads the secret on every
 * attempt, and taking it away mid-pull would fail it as removed rather than
 * stopping it, which is not what the operator asked for.
 */
export async function removeSourceConnection(
  knex: Knex,
  tenant: string,
  connectionId: string,
): Promise<void> {
  const row = await loadPullConnectionRow(knex, tenant, connectionId);
  if (!row) throw new MspManagerUploadError('AMP_PULL_CONNECTION_UNKNOWN');
  if ((await connectionsInUse(knex, tenant)).has(connectionId)) {
    throw new MspManagerUploadError('AMP_PULL_CONNECTION_IN_USE');
  }
  // The secret goes first: a deleted row whose secret survived leaves a
  // credential nothing can reach or remove.
  await deletePullConnectionSecrets(tenant, connectionId);
  await tenantDb(knex, tenant)
    .table(MIGRATION_SOURCE_CONNECTIONS_TABLE)
    .where({ connection_id: connectionId })
    .delete();
  logger.info('[migrations] removed a source connection', { tenant, connectionId });
}

/** A timestamp column as an ISO string, tolerating a null or an unreadable value. */
function isoOrNull(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const parsed = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

/** Stamp the connection as used, when a pull starts from it. */
export async function markConnectionUsed(knex: Knex, tenant: string, connectionId: string): Promise<void> {
  await tenantDb(knex, tenant)
    .table(MIGRATION_SOURCE_CONNECTIONS_TABLE)
    .where({ connection_id: connectionId })
    .update({ last_used_at: knex.fn.now() });
}
