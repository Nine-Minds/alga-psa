'use strict';

/**
 * Generic acceptance engine (S30, F031): acceptance_requests, acceptance_links and the
 * append-only acceptance_decisions. Follows quote_decisions / quote_access_links but is
 * subject-agnostic: (subject_kind, subject_id) is polymorphic, so there is deliberately NO
 * FK to the subject. Recipients (contact / user) do get composite FKs.
 *
 * Design choices
 *  - subject_kind is free text with a shape CHECK (lower snake case), not an enum, so a new
 *    consumer (checkouts, later quotes) needs no migration.
 *  - state is pending | accepted | declined | cancelled. "Expired" is derived from expires_at
 *    on the database clock and never stored (nothing would have to flip it).
 *  - acceptance_links stores only sha256 hex of the token (token_hash char(64)); no raw token
 *    column. idx_acceptance_links_token_hash is the single tenantless lookup (hash -> tenant).
 *    consumed_at (not in the PRD column list) marks a link used by a decision so reuse is
 *    rejected.
 *  - acceptance_decisions has UNIQUE (tenant, request_id): the database guarantees one
 *    decision per request.
 *
 * Append-only enforcement (acceptance_decisions)
 *  - Plain Postgres: BEFORE UPDATE OR DELETE row trigger (same style as rma_events). UPDATE is
 *    always refused. DELETE is refused unless the owning acceptance_requests row is already
 *    gone in this transaction, which is exactly the ON DELETE CASCADE path (request delete,
 *    and so tenant teardown that deletes requests). A direct DELETE of a decision while its
 *    request exists is refused. TRUNCATE does not fire row triggers, so it keeps working
 *    (tests / maintenance).
 *  - Because UPDATE is refused, the decision FKs to users/contacts use NO ACTION, not SET NULL
 *    (SET NULL is an UPDATE of the child row and would be rejected). The decisions FK to
 *    requests is CASCADE. link_id has no FK (like quote_decisions.link_id): an FK to links
 *    would force decisions to be deleted before links, which the trigger forbids, and a
 *    CASCADE would let link deletes reach decisions on Citus where there is no trigger.
 *  - Tenant deletion (TENANT_TABLES_DELETION_ORDER) lists acceptance_requests before
 *    acceptance_decisions so decisions go via the cascade. A direct DELETE on decisions that
 *    runs first would be refused (logged, not fatal, in the deletion activity) and the
 *    request delete then cascades them anyway.
 *  - Citus rejects triggers on distributed tables (as for rma_events), so there the guarantee
 *    is: only recordDecision inserts, plus the unique constraint above.
 *
 * Citus: tenant leads every PK and FK; all three tables are distributed on tenant,
 * colocated with tenants. Unique constraints include tenant. No existing rows, so the stale
 * local-heap trap (citus-migration-gotchas #1) does not apply to these brand-new tables.
 */
const { ensureTenantDistribution, ensureCompositeFk } = require('./utils/citusDistribution.cjs');

const T = { requests: 'acceptance_requests', links: 'acceptance_links', decisions: 'acceptance_decisions' };

exports.up = async function up(knex) {
  await knex.raw(`
    CREATE TABLE IF NOT EXISTS acceptance_requests (
      tenant uuid NOT NULL,
      request_id uuid NOT NULL DEFAULT gen_random_uuid(),
      subject_kind text NOT NULL,
      subject_id uuid NOT NULL,
      contact_id uuid NULL,
      user_id uuid NULL,
      recipient_email text NOT NULL,
      agreement_text text NOT NULL,
      agreement_version text NOT NULL,
      agreement_hash char(64) NOT NULL,
      state text NOT NULL DEFAULT 'pending',
      expires_at timestamptz NOT NULL,
      created_by uuid NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT acceptance_requests_pkey PRIMARY KEY (tenant, request_id),
      CONSTRAINT acceptance_requests_state_check CHECK (state IN ('pending', 'accepted', 'declined', 'cancelled')),
      CONSTRAINT acceptance_requests_subject_kind_check CHECK (subject_kind ~ '^[a-z][a-z0-9_]{0,62}$'),
      CONSTRAINT acceptance_requests_recipient_check CHECK (num_nonnulls(contact_id, user_id) = 1),
      CONSTRAINT acceptance_requests_tenant_foreign FOREIGN KEY (tenant) REFERENCES tenants (tenant)
    )
  `);
  await knex.raw(
    `CREATE INDEX IF NOT EXISTS idx_acceptance_requests_subject ON acceptance_requests (tenant, subject_kind, subject_id, state)`
  );

  await knex.raw(`
    CREATE TABLE IF NOT EXISTS acceptance_links (
      tenant uuid NOT NULL,
      link_id uuid NOT NULL DEFAULT gen_random_uuid(),
      request_id uuid NOT NULL,
      token_hash char(64) NOT NULL,
      expires_at timestamptz NOT NULL,
      revoked_at timestamptz NULL,
      revoked_reason text NULL,
      consumed_at timestamptz NULL,
      use_count integer NOT NULL DEFAULT 0,
      last_used_at timestamptz NULL,
      created_by uuid NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT acceptance_links_pkey PRIMARY KEY (tenant, link_id),
      CONSTRAINT uq_acceptance_links_token_hash UNIQUE (tenant, token_hash),
      CONSTRAINT acceptance_links_tenant_foreign FOREIGN KEY (tenant) REFERENCES tenants (tenant)
    )
  `);
  await knex.raw(
    `CREATE INDEX IF NOT EXISTS idx_acceptance_links_tenant_request ON acceptance_links (tenant, request_id, revoked_at)`
  );
  // Tenantless lookup (hash -> tenant only): the public link does not know its tenant.
  await knex.raw(`CREATE INDEX IF NOT EXISTS idx_acceptance_links_token_hash ON acceptance_links (token_hash)`);

  await knex.raw(`
    CREATE TABLE IF NOT EXISTS acceptance_decisions (
      tenant uuid NOT NULL,
      decision_id uuid NOT NULL DEFAULT gen_random_uuid(),
      request_id uuid NOT NULL,
      link_id uuid NULL,
      decision text NOT NULL,
      method text NOT NULL,
      actor_user_id uuid NULL,
      contact_id uuid NULL,
      signer_name text NULL,
      signer_email text NULL,
      comment text NULL,
      agreement_hash char(64) NOT NULL,
      agreement_version text NOT NULL,
      ip text NULL,
      user_agent text NULL,
      decided_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT acceptance_decisions_pkey PRIMARY KEY (tenant, decision_id),
      CONSTRAINT uq_acceptance_decisions_request UNIQUE (tenant, request_id),
      CONSTRAINT acceptance_decisions_decision_check CHECK (decision IN ('accepted', 'declined')),
      CONSTRAINT acceptance_decisions_method_check CHECK (method IN ('email_link', 'portal', 'msp_marked')),
      CONSTRAINT acceptance_decisions_tenant_foreign FOREIGN KEY (tenant) REFERENCES tenants (tenant)
    )
  `);

  for (const table of Object.values(T)) {
    await ensureTenantDistribution(knex, table);
  }

  const fk = (table, constraint, columns, referencedTable, referencedColumns, onDelete) =>
    ensureCompositeFk(knex, { table, constraint, columns, referencedTable, referencedColumns, onDelete });

  await fk(T.requests, `acceptance_requests_contact_fk`, ['tenant', 'contact_id'], 'contacts', ['tenant', 'contact_name_id']);
  await fk(T.requests, `acceptance_requests_user_fk`, ['tenant', 'user_id'], 'users', ['tenant', 'user_id']);
  await fk(T.requests, `acceptance_requests_created_by_fk`, ['tenant', 'created_by'], 'users', ['tenant', 'user_id']);

  await fk(T.links, `acceptance_links_request_fk`, ['tenant', 'request_id'], T.requests, ['tenant', 'request_id'], 'CASCADE');
  await fk(T.links, `acceptance_links_created_by_fk`, ['tenant', 'created_by'], 'users', ['tenant', 'user_id']);

  await fk(T.decisions, `acceptance_decisions_request_fk`, ['tenant', 'request_id'], T.requests, ['tenant', 'request_id'], 'CASCADE');
  await fk(T.decisions, `acceptance_decisions_actor_user_fk`, ['tenant', 'actor_user_id'], 'users', ['tenant', 'user_id']);
  await fk(T.decisions, `acceptance_decisions_contact_fk`, ['tenant', 'contact_id'], 'contacts', ['tenant', 'contact_name_id']);

  const citus = await knex.raw("SELECT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'citus') AS enabled");
  if (!citus.rows?.[0]?.enabled) {
    await knex.raw(`
      CREATE OR REPLACE FUNCTION forbid_acceptance_decision_mutation() RETURNS trigger AS $$
      BEGIN
        IF TG_OP = 'DELETE' AND NOT EXISTS (
          SELECT 1 FROM acceptance_requests r WHERE r.tenant = OLD.tenant AND r.request_id = OLD.request_id
        ) THEN
          -- ON DELETE CASCADE from the request (and so tenant teardown): the parent is already gone.
          RETURN OLD;
        END IF;
        RAISE EXCEPTION 'acceptance_decisions is append-only; % is not allowed', TG_OP;
      END;
      $$ LANGUAGE plpgsql
    `);
    await knex.raw(`DROP TRIGGER IF EXISTS trg_acceptance_decisions_immutable ON acceptance_decisions`);
    await knex.raw(`
      CREATE TRIGGER trg_acceptance_decisions_immutable
        BEFORE UPDATE OR DELETE ON acceptance_decisions
        FOR EACH ROW EXECUTE FUNCTION forbid_acceptance_decision_mutation()
    `);
  }
};

exports.down = async function down(knex) {
  await knex.raw(`DROP TRIGGER IF EXISTS trg_acceptance_decisions_immutable ON acceptance_decisions`);
  await knex.raw('DROP FUNCTION IF EXISTS forbid_acceptance_decision_mutation()');
  await knex.schema.dropTableIfExists(T.decisions);
  await knex.schema.dropTableIfExists(T.links);
  await knex.schema.dropTableIfExists(T.requests);
};

// create_distributed_table cannot run inside a transaction block.
exports.config = { transaction: false };
