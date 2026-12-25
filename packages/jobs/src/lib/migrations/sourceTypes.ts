/**
 * Where a migration job's records come from, and therefore what prepares them.
 *
 * Here rather than in the server's `lib/migrations/types.ts` because
 * `migration_prepare` branches on it and runs in the Temporal worker, which
 * cannot load the server tree. The server barrel re-exports these three so the
 * dialog, the endpoint and the job all read one vocabulary.
 */

export const MIGRATION_SOURCE_TYPES = ['amp', 'generic', 'mspmanager-odata', 'connectwise-psa-csv', 'snipeit', 'halopsa-rest'] as const;

export type MigrationSourceType = (typeof MIGRATION_SOURCE_TYPES)[number];

export function isMigrationSourceType(value: unknown): value is MigrationSourceType {
  return typeof value === 'string' && (MIGRATION_SOURCE_TYPES as readonly string[]).includes(value);
}

/** AMP manifest source_system, shared by uploads and live pulls. */
export function isExternalPsaSource(sourceSystem: string | null): boolean {
  return sourceSystem === 'connectwise-psa' || sourceSystem === 'nable-msp-manager' || sourceSystem === 'halopsa';
}
