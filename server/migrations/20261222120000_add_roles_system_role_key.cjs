'use strict';

/**
 * Identify the built-in MSP Admin role by an immutable key, not by its name
 * (alga-2026-0003730).
 *
 * The last-MSP-admin floor used to treat any `msp = true` role whose name lower-cased to
 * "admin" as the built-in role, so a role manager could create a second "Admin" role, hand it to
 * another user and remove the real one from the only genuine admin.
 *
 *   1. `roles.system_role_key` — nullable; `'msp_admin'` marks the built-in MSP Admin role. It is
 *      never accepted from a caller and never changes after the backfill / tenant creation.
 *   2. `roles_system_role_key_unique` — at most one role per (tenant, key).
 *   3. Backfill — exactly one `msp_admin` per tenant, chosen among roles with msp = true,
 *      client = false and lower(role_name) = 'admin'. Tie-break (deterministic):
 *        a. the role with the most role_permissions rows (the genuine, seeded admin carries the
 *           full catalog; an impostor created through the UI starts with none),
 *        b. then the oldest created_at (NULLs last),
 *        c. then the lowest role_id.
 *      CAVEAT: the grant count is only a stand-in for "the genuine seeded admin". A tenant whose
 *      look-alike Admin was later given more grants than the real one would get the wrong pick.
 *      The pick order is not changed, but the migration logs a warning for every tenant that had
 *      more than one candidate so operators can audit it.
 *      A tenant with no such role gets no key and the floor does not apply there (unchanged
 *      behaviour: there was no admin role to protect).
 *
 * Citus: `roles` is distributed on `tenant`. The unique index leads with `tenant`. The backfill
 * reads with tenant in every join and issues one UPDATE per tenant whose SET is a constant and
 * whose WHERE names tenant and role_id. The stale-local-heap trap does not apply: the new column
 * is NULL in any leftover parent-heap row and the index is partial on NOT NULL.
 * `transaction: false` because CREATE INDEX CONCURRENTLY cannot run in a transaction; every step
 * is idempotent so a partial run can simply be re-run. A failed CREATE INDEX CONCURRENTLY leaves
 * an INVALID index behind and `IF NOT EXISTS` would skip it on retry, so an invalid
 * roles_system_role_key_unique is dropped (DROP INDEX CONCURRENTLY) before the create. A valid,
 * ready index with the expected definition is skipped without any CREATE INDEX: on Citus 12.1.4
 * `CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS` against an existing index can leave it INVALID
 * after PostgreSQL skips the creation (src/backend/distributed/commands/index.c:197-204,
 * utility_hook.c:752-845).
 */

const KEY = 'msp_admin';

exports.up = async function up(knex) {
  await knex.raw('ALTER TABLE roles ADD COLUMN IF NOT EXISTS system_role_key text NULL');

  // Tenants that already carry the key are left alone (idempotent re-run).
  const picks = await knex.raw(`
    SELECT DISTINCT ON (r.tenant) r.tenant, r.role_id
    FROM roles r
    LEFT JOIN (
      SELECT tenant, role_id, count(*) AS grants
      FROM role_permissions
      GROUP BY tenant, role_id
    ) g ON g.tenant = r.tenant AND g.role_id = r.role_id
    WHERE r.msp = true
      AND r.client = false
      AND lower(r.role_name) = 'admin'
      AND NOT EXISTS (
        SELECT 1 FROM roles k WHERE k.tenant = r.tenant AND k.system_role_key = ?
      )
    ORDER BY r.tenant, COALESCE(g.grants, 0) DESC, r.created_at ASC NULLS LAST, r.role_id ASC
  `, [KEY]);

  for (const { tenant, role_id: roleId } of picks.rows) {
    await knex.raw(
      'UPDATE roles SET system_role_key = ? WHERE tenant = ? AND role_id = ? AND system_role_key IS NULL',
      [KEY, tenant, roleId]
    );
  }
  const ambiguous = await knex.raw(`
    SELECT tenant, count(*) AS candidates
    FROM roles
    WHERE msp = true AND client = false AND lower(role_name) = 'admin'
    GROUP BY tenant
    HAVING count(*) > 1
  `);
  for (const row of ambiguous.rows) {
    console.warn(
      `[system-role-key] WARNING tenant ${row.tenant} has ${row.candidates} candidate MSP Admin roles; ` +
      'picked by grant count, then created_at, then role_id. Please audit.'
    );
  }
  console.log(`[system-role-key] marked ${picks.rows.length} tenants' MSP Admin role`);

  const state = await knex.raw(`
    SELECT i.indisvalid, i.indisready, i.indisunique, pg_get_indexdef(i.indexrelid) AS def
    FROM pg_index i
    JOIN pg_class c ON c.oid = i.indexrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relname = 'roles_system_role_key_unique'
      AND n.nspname = current_schema()
  `);
  if (state.rows.length > 0) {
    const idx = state.rows[0];
    const def = String(idx.def).replace(/\s+/g, ' ').replace(/"/g, '').replace(/\(\s+/g, '(').replace(/\s+\)/g, ')');
    const matches =
      idx.indisunique &&
      /\bON (\S+\.)?roles\b/.test(def) &&
      /\(tenant, system_role_key\)/.test(def) &&
      /WHERE \(*system_role_key IS NOT NULL\)*$/.test(def);
    if (idx.indisvalid && idx.indisready && matches) {
      console.log('[system-role-key] roles_system_role_key_unique already valid; skipping CREATE INDEX');
      return;
    }
    console.warn('[system-role-key] dropping invalid or mismatched roles_system_role_key_unique');
    await knex.raw('DROP INDEX CONCURRENTLY IF EXISTS roles_system_role_key_unique');
  }

  await knex.raw(`
    CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS roles_system_role_key_unique
    ON roles (tenant, system_role_key) WHERE system_role_key IS NOT NULL
  `);
};

exports.down = async function down(knex) {
  await knex.raw('DROP INDEX IF EXISTS roles_system_role_key_unique');
  await knex.raw('ALTER TABLE roles DROP COLUMN IF EXISTS system_role_key');
};

exports.config = { transaction: false };
