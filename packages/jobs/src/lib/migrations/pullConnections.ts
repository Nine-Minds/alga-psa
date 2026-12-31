/**
 * Saved connections to source systems, and the one place their credentials are
 * read or written.
 *
 * Two hosts need this: the web server, which saves and removes a connection,
 * and the pull job, which reads the credential again on every attempt — a
 * Temporal retry, a **Try again** days later. It therefore lives in
 * `@alga-psa/jobs` rather than the server tree, like the rest of the migration
 * pipeline the Temporal worker runs.
 *
 * The split is the whole point: the row keeps the half of a connection that may
 * be shown back (host, port, database, base URL, account name, encryption
 * mode), and the secret fields go to the tenant secret provider under
 * `migration_source_connection_<id>` and nowhere else (FR14). They are
 * encrypted at rest by the provider and *recoverable*, not hashed, because the
 * job has to present them to the source.
 */
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { getSecretProviderInstance } from '@alga-psa/core/secrets';
import {
  PullError,
  validatePullConnection,
  type PullFieldDescriptor,
  type ValidatedPullConnection,
} from '@alga-psa/migration-sources';
import type { MigrationSourceType } from './sourceTypes';

export const MIGRATION_SOURCE_CONNECTIONS_TABLE = 'migration_source_connections';

/** States in which a job still needs its connection, so it cannot be removed. */
export const CONNECTION_IN_USE_STATES = ['connecting', 'pull_review', 'pulling'] as const;

export interface MigrationSourceConnectionRow {
  tenant: string;
  connection_id: string;
  source_type: string;
  name: string;
  summary: unknown;
  created_by: string;
  created_at: string | Date;
  last_used_at: string | Date | null;
}

/** The secret-store key for one connection. Derived, never operator-supplied. */
export function pullConnectionSecretKey(connectionId: string): string {
  return `migration_source_connection_${connectionId}`;
}

/** The non-secret summary, whichever way the driver hands jsonb back. */
export function parseConnectionSummary(raw: unknown): Record<string, string | number | boolean> {
  const value = typeof raw === 'string' ? JSON.parse(raw) : raw;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).filter(
      (entry): entry is [string, string | number | boolean] => ['string', 'number', 'boolean'].includes(typeof entry[1]),
    ),
  );
}

export async function writePullConnectionSecrets(
  tenant: string,
  connectionId: string,
  secrets: Record<string, string | number | boolean>,
): Promise<void> {
  const provider = await getSecretProviderInstance();
  await provider.setTenantSecret(tenant, pullConnectionSecretKey(connectionId), JSON.stringify(secrets));
}

export async function readPullConnectionSecrets(
  tenant: string,
  connectionId: string,
): Promise<Record<string, string | number | boolean> | null> {
  const provider = await getSecretProviderInstance();
  const stored = await provider.getTenantSecret(tenant, pullConnectionSecretKey(connectionId));
  if (!stored) return null;
  try {
    const parsed = JSON.parse(stored) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed as Record<string, string | number | boolean>;
  } catch {
    return null;
  }
}

export async function deletePullConnectionSecrets(tenant: string, connectionId: string): Promise<void> {
  const provider = await getSecretProviderInstance();
  await provider.deleteTenantSecret(tenant, pullConnectionSecretKey(connectionId));
}

export async function loadPullConnectionRow(
  knex: Knex,
  tenant: string,
  connectionId: string,
): Promise<MigrationSourceConnectionRow | null> {
  const row = await tenantDb(knex, tenant)
    .table(MIGRATION_SOURCE_CONNECTIONS_TABLE)
    .where({ connection_id: connectionId })
    .first();
  return (row as MigrationSourceConnectionRow | undefined) ?? null;
}

/**
 * The connection an attempt will authenticate with: the row's summary plus the
 * credential, read fresh from the provider (FR15). A connection the operator
 * removed in the meantime fails as exactly that rather than as refused
 * credentials (FR17), because the fix is different — save it again, not check
 * the password.
 */
export async function resolvePullConnection(
  knex: Knex,
  tenant: string,
  connectionId: string,
  fields: readonly PullFieldDescriptor[],
): Promise<{ row: MigrationSourceConnectionRow; connection: ValidatedPullConnection }> {
  const row = await loadPullConnectionRow(knex, tenant, connectionId);
  if (!row) {
    throw new PullError('source_connection_removed',
      'The saved connection this migration pulls from has been removed. Save the connection again to continue.');
  }
  const secrets = await readPullConnectionSecrets(tenant, connectionId);
  if (!secrets) {
    throw new PullError('source_connection_removed',
      'The credentials for this migration\'s saved connection are no longer stored. Save the connection again to continue.');
  }
  const connection = validatePullConnection(fields, { ...parseConnectionSummary(row.summary), ...secrets });
  return { row, connection };
}

/** Jobs that still need a connection; a connection in use cannot be removed (FR16). */
export async function connectionsInUse(
  knex: Knex,
  tenant: string,
): Promise<Set<string>> {
  const rows = await tenantDb(knex, tenant)
    .table('migration_jobs')
    .whereIn('state', CONNECTION_IN_USE_STATES as unknown as string[])
    .whereNotNull('source_connection_id')
    .select('source_connection_id');
  return new Set(rows.map((row: { source_connection_id: string }) => String(row.source_connection_id)));
}

/** The source type of a saved connection, when it is one the product knows. */
export function connectionSourceType(row: MigrationSourceConnectionRow): MigrationSourceType {
  return row.source_type as MigrationSourceType;
}
