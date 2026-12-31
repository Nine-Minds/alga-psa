'use strict';

/**
 * The site (`realm`) becomes part of what identifies an external record.
 *
 * Both partial unique indexes on external_entity_links ignored `realm`, so the same key on two Jira
 * sites, or issue 42 in two GitHub repositories, counted as one record. Each index is rebuilt with
 * COALESCE(realm, '') in its key (NULL and '' are the same "no site"); the predicates are unchanged.
 * `assertNoLinkConflict` applies the same rule before a write, and
 * externalLinkUniquenessRule.contract.test.ts keeps the two in step through INDEXES below.
 *
 * Lock profile (migration-lint rule 1): each replacement is built CONCURRENTLY under a staging name
 * while the old index keeps enforcing uniqueness, the old index is dropped CONCURRENTLY, and the
 * replacement takes over its name. No step blocks writes, and a rerun completes an interrupted swap.
 * A longer key is strictly looser, so `up` cannot fail on existing rows.
 *
 * Citus: plain partial indexes on a distributed table, still led by the distribution column.
 */

const LINKS = 'external_entity_links';
const IDENTITY_INDEX = 'external_entity_links_external_unique';
const REFERENCE_INDEX = 'external_entity_links_reference_unique';

const INDEXES = {
  [IDENTITY_INDEX]: {
    key: "tenant, system, external_id, COALESCE(realm, ''), COALESCE(external_parent_id, ''), entity_type",
    keyWithoutRealm: "tenant, system, external_id, COALESCE(external_parent_id, ''), entity_type",
    predicate: "relationship IN ('origin', 'mirror')",
  },
  [REFERENCE_INDEX]: {
    key: "tenant, entity_type, entity_id, system, external_id, COALESCE(external_parent_id, ''), COALESCE(realm, '')",
    keyWithoutRealm: "tenant, entity_type, entity_id, system, external_id, COALESCE(external_parent_id, '')",
    predicate: "relationship = 'reference'",
  },
};

/** 'missing', 'usable' (valid, with the wanted key) or 'unusable' (a failed build, or the other key). */
async function indexState(knex, indexName, withRealm) {
  const result = await knex.raw(
    `SELECT i.indisvalid AS valid, pg_get_indexdef(i.indexrelid) AS definition
     FROM pg_index i
     JOIN pg_class c ON c.oid = i.indexrelid
     JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE c.relname = ? AND n.nspname = current_schema()`,
    [indexName]
  );
  const row = result.rows?.[0];
  if (!row) return 'missing';
  return row.valid && /COALESCE\(realm\b/i.test(row.definition) === withRealm ? 'usable' : 'unusable';
}

async function swapIndex(knex, name, withRealm) {
  if ((await indexState(knex, name, withRealm)) === 'usable') return;

  const { key, keyWithoutRealm, predicate } = INDEXES[name];
  const staging = `${name}_swap`;
  if ((await indexState(knex, staging, withRealm)) === 'unusable') {
    await knex.raw(`DROP INDEX CONCURRENTLY IF EXISTS ${staging}`);
  }
  await knex.raw(`
    CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS ${staging}
    ON ${LINKS} (${withRealm ? key : keyWithoutRealm})
    WHERE ${predicate}
  `);
  await knex.raw(`DROP INDEX CONCURRENTLY IF EXISTS ${name}`);
  await knex.raw(`ALTER INDEX ${staging} RENAME TO ${name}`);
}

/** @param {import('knex').Knex} knex */
exports.up = async function up(knex) {
  await swapIndex(knex, IDENTITY_INDEX, true);
  await swapIndex(knex, REFERENCE_INDEX, true);
};

/** @param {import('knex').Knex} knex */
exports.down = async function down(knex) {
  // Links that differ only by site are valid data now and duplicates under the old rule. Refuse
  // before touching either index rather than delete somebody's link.
  for (const [name, { keyWithoutRealm, predicate }] of Object.entries(INDEXES)) {
    const result = await knex.raw(`
      SELECT COUNT(*)::int AS groups FROM (
        SELECT 1
        FROM ${LINKS}
        WHERE ${predicate}
        GROUP BY ${keyWithoutRealm}
        HAVING COUNT(*) > 1
      ) d
    `);
    const groups = result.rows[0].groups;
    if (groups > 0) {
      throw new Error(
        `Cannot restore ${name} without realm: ${groups} group(s) of links differ only by realm. ` +
          'Remove the extra links first, then re-run the rollback. No links were deleted.'
      );
    }
  }

  await swapIndex(knex, IDENTITY_INDEX, false);
  await swapIndex(knex, REFERENCE_INDEX, false);
};

// CREATE INDEX CONCURRENTLY cannot run inside a transaction block.
exports.config = { transaction: false };
exports.INDEXES = INDEXES;
