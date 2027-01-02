import { createRequire } from 'node:module';
import knex from 'knex';

/**
 * Connectionless regression fixture: execute Knex's PostgreSQL DML against in-memory SQLite.
 * Only portable DML is supported. This does not replace the Postgres/Citus migration suites.
 * Node 22+ supplies SQLite, so the fixture needs no server or additional native dependency.
 */
export function itilSqliteKnex() {
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
  const sqlite = new DatabaseSync(':memory:');
  const db = knex({ client: 'pg' });
  db.client.acquireConnection = async () => ({});
  db.client.releaseConnection = async () => {};
  (db.client as any)._query = async (_connection: unknown, query: any) => {
    const sql = query.sql.replace(/\$\d+/g, '?').replace(/::(?:uuid|timestamptz|text)/g, '').replace(/\bnow\(\)/gi, 'CURRENT_TIMESTAMP')
      // A single in-memory connection has nothing to contend with, so Postgres' concurrency
      // clauses have no SQLite equivalent and no meaning here: a `SET LOCAL` of a session
      // setting (lock_timeout) answers as a no-op, and a row lock is dropped from the read it
      // decorates, which still returns the same row. What those clauses actually guarantee is
      // covered by the migration's PostgreSQL integration suite, not by this fixture.
      .replace(/\s+for\s+(?:update|no\s+key\s+update|share|key\s+share)(?:\s+of\s+[^\s]+)?(?:\s+nowait|\s+skip\s+locked)?\s*(?=$|;)/i, '');
    if (/^\s*set\s/i.test(sql)) {
      query.response = { command: 'SET', rows: [], rowCount: 0 };
      return query;
    }
    const bindings = (query.bindings ?? []).map((value: any) =>
      typeof value === 'boolean' ? Number(value) : value instanceof Date ? value.toISOString() : value);
    const statement = sqlite.prepare(sql);
    const rows = statement.columns().length ? statement.all(...bindings) : [];
    const result = statement.columns().length ? { changes: rows.length } : statement.run(...bindings);
    for (const row of rows) for (const key of Object.keys(row)) {
      if (key.startsWith('is_') && (row[key] === 0 || row[key] === 1)) row[key] = Boolean(row[key]);
    }
    query.response = { command: sql.trim().split(/\s/)[0].toUpperCase(), rows, rowCount: result.changes };
    return query;
  };
  // Knex constructs transaction clients from the client's constructor prototype. Keep the same
  // portable SQL executor there so BEGIN/COMMIT/ROLLBACK and transactional queries use SQLite too.
  class FixtureClient extends (db.client.constructor as any) {}
  FixtureClient.prototype._query = (db.client as any)._query;
  Object.defineProperty(db.client, 'constructor', { value: FixtureClient });
  // The migration's data phase probes optional tables/columns. DDL and Citus distribution stay
  // covered by its PostgreSQL integration suite, not emulated by this fixture.
  Object.defineProperty(db, 'schema', { get: () => ({
    hasTable: async (table: string) => !!sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(table),
    hasColumn: async (table: string, column: string) => sqlite.prepare(`PRAGMA table_info("${table}")`).all().some((row: any) => row.name === column),
  }) });
  return { db, sqlite, close: async () => { sqlite.close(); await db.destroy(); } };
}

/**
 * Every table `copyItilPrioritiesToTenant` reads to decide whether a priority is in use. Run after a
 * test's own DDL: `IF NOT EXISTS` keeps the test's richer definitions where it has them.
 */
export const PRIORITY_REFERRER_TABLES_SQL = `
  CREATE TABLE IF NOT EXISTS boards (tenant text, board_id text, default_priority_id text);
  CREATE TABLE IF NOT EXISTS tickets (tenant text, priority_id text);
  CREATE TABLE IF NOT EXISTS ticket_templates (tenant text, priority_id text);
  CREATE TABLE IF NOT EXISTS recurring_ticket_definitions (tenant text, priority_id text, overrides text);
  CREATE TABLE IF NOT EXISTS recurring_ticket_definition_clients (tenant text, overrides text);
  CREATE TABLE IF NOT EXISTS inbound_ticket_defaults (tenant text, priority_id text);
  CREATE TABLE IF NOT EXISTS sla_policy_targets (tenant text, priority_id text);
  CREATE TABLE IF NOT EXISTS co_managed_sla_priority_mappings (tenant text, customer_tenant text, msp_priority_id text, customer_priority_id text);
  CREATE TABLE IF NOT EXISTS checklist_template_apply_rules (tenant text, priority_id text, "where" text);
  CREATE TABLE IF NOT EXISTS board_notification_rules (tenant text, filter_priority_ids text);
  CREATE TABLE IF NOT EXISTS client_contracts (tenant text, renewal_ticket_priority text);
  CREATE TABLE IF NOT EXISTS default_billing_settings (tenant text, renewal_ticket_priority text);
  CREATE TABLE IF NOT EXISTS list_views (tenant text, settings text);
  CREATE TABLE IF NOT EXISTS survey_triggers (tenant text, trigger_conditions text);
`;
