/**
 * Checkouts ledger (plan 2026-11-09-asset-checkout-parity, FR-A A1/A6/A8).
 *
 * Dark slice: creates `checkouts`, adds `assets.holder_kind` / `assets.holder_id`,
 * and backfills the ledger from `asset_assignments` and on-loan `stock_units`.
 * Nothing reads or writes the new table or columns yet.
 *
 * Placement: CE (`server/migrations`), per the plan. The ledger generalises two
 * CE tables (`asset_assignments`, `stock_units` loans) and the backfill has to
 * run for every tenant on deploy, so it is part of the base schema rather than
 * a Pro overlay.
 *
 * Idempotency: every step is guarded (hasTable / hasColumn / hasConstraint /
 * IF NOT EXISTS), and the backfill inserts are keyed on a deterministic
 * `checkout_id` derived from the source row, so no extra source-reference
 * column is needed:
 *   - asset_assignments row  -> checkout_id = assignment_id
 *   - on-loan stock_units row -> checkout_id = md5('stock_units:' || unit_id)::uuid
 * A re-run inserts nothing because `NOT EXISTS (checkout_id)` is false.
 *
 * Backfill collision rules (the partial unique index allows one open asset
 * checkout per asset):
 *   1. `asset_assignments` has no DB-level single-open-row constraint, so an
 *      asset can carry several open rows. The newest (assigned_at, then
 *      assignment_id) stays open; each older one is closed at the assigned_at
 *      of the next newer open row, by that row's actor.
 *   2. An on-loan unit whose asset already has an open checkout (an open
 *      assignment, or another on-loan unit of the same asset) keeps its
 *      ledger row but as a product checkout (service_id, quantity 1); the
 *      asset id is recorded in checkout_note. The open contact assignment owns
 *      the asset slot because assets.contact_name_id reflects it.
 *   3. On-loan units with no client_id cannot be a client holder and are
 *      skipped (a NOTICE reports the count).
 *
 * checkouts.client_id is the item's owning client (PRD A1), never the borrower:
 *   - asset-backed loan: assets.client_id
 *   - product loan: the tenant's own client record (tenant_companies.is_default),
 *     since loaned units are MSP stock; falls back to the unit's client_id only
 *     when the tenant has no default row (the column is NOT NULL).
 * The borrower is the holder (holder_kind='client', holder_id = unit.client_id).
 * After the loan inserts, assets with an open client-held asset checkout and no
 * holder yet get assets.holder_kind/holder_id set to match (A6); contact_name_id
 * is not touched.
 *
 * Citus: the table is distributed by tenant (colocated with tenants) before
 * the backfill; the unique index includes the distribution column. Created
 * empty, so there is no stale local heap to truncate. The client FK is added
 * only when its distribution state is compatible. create_distributed_table
 * cannot run in a transaction block, hence transaction:false.
 * tenant_companies stays coordinator-local on Citus, and a statement that joins
 * it to a distributed table fails to plan. The default company is therefore
 * read in its own query and the product-loan insert runs once per tenant with
 * that id bound as a parameter.
 */

const { ensureTenantDistribution, ensureCompositeFk, hasConstraint } = require('./utils/citusDistribution.cjs');

const TABLE = 'checkouts';
const OPEN_ASSET_INDEX = 'idx_checkouts_one_open_asset';
const BATCH_SIZE = 1000;

const ITEM_KINDS = ['asset', 'license', 'product'];
const HOLDER_KINDS = ['contact', 'user', 'location', 'asset', 'client'];
const SOURCES = ['manual', 'api', 'rmm', 'bundle', 'import', 'merge', 'system', 'request', 'receiving', 'delivery', 'staging'];
const STATES = ['requested', 'open', 'closed', 'rejected'];
const ACCEPTANCE_STATES = ['not_required', 'pending', 'accepted', 'declined'];

const list = (values) => values.map((v) => `'${v}'`).join(', ');

async function addCheck(knex, table, name, expr) {
  if (!(await hasConstraint(knex, table, name))) {
    await knex.raw(`ALTER TABLE ${table} ADD CONSTRAINT ${name} CHECK (${expr})`);
  }
}

exports.up = async function up(knex) {
  // --- F001: ledger table ---
  if (!(await knex.schema.hasTable(TABLE))) {
    await knex.schema.createTable(TABLE, (table) => {
      table.uuid('tenant').notNullable().references('tenant').inTable('tenants');
      table.uuid('checkout_id').notNullable().defaultTo(knex.raw('gen_random_uuid()'));
      table.text('item_kind').notNullable();
      table.uuid('item_id').notNullable();
      table.integer('quantity').notNullable().defaultTo(1);
      table.text('holder_kind').notNullable();
      table.uuid('holder_id').notNullable();
      table.uuid('client_id').notNullable();
      table.timestamp('checked_out_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
      table.uuid('checked_out_by').nullable();
      table.timestamp('expected_checkin_at', { useTz: true }).nullable();
      table.timestamp('checked_in_at', { useTz: true }).nullable();
      table.uuid('checked_in_by').nullable();
      table.text('checkout_note').nullable();
      table.text('checkin_note').nullable();
      table.text('source').notNullable().defaultTo('manual');
      table.text('state').notNullable().defaultTo('open');
      table.uuid('requested_by').nullable();
      table.uuid('approved_by').nullable();
      table.timestamp('approved_at', { useTz: true }).nullable();
      table.text('rejection_note').nullable();
      table.text('acceptance_state').notNullable().defaultTo('not_required');
      table.uuid('acceptance_request_id').nullable();
      table.uuid('origin_stock_location_id').nullable();

      table.primary(['tenant', 'checkout_id']);
      table.index(['tenant', 'item_kind', 'item_id'], 'idx_checkouts_item');
      table.index(['tenant', 'holder_kind', 'holder_id'], 'idx_checkouts_holder');
      table.index(['tenant', 'client_id'], 'idx_checkouts_client');
    });
  }

  await addCheck(knex, TABLE, 'checkouts_item_kind_check', `item_kind IN (${list(ITEM_KINDS)})`);
  await addCheck(knex, TABLE, 'checkouts_holder_kind_check', `holder_kind IN (${list(HOLDER_KINDS)})`);
  await addCheck(knex, TABLE, 'checkouts_source_check', `source IN (${list(SOURCES)})`);
  await addCheck(knex, TABLE, 'checkouts_state_check', `state IN (${list(STATES)})`);
  await addCheck(knex, TABLE, 'checkouts_acceptance_state_check', `acceptance_state IN (${list(ACCEPTANCE_STATES)})`);
  await addCheck(knex, TABLE, 'checkouts_quantity_check', 'quantity > 0');

  // One open asset checkout per asset. Requested checkouts hold nothing (A10).
  await knex.raw(`
    CREATE UNIQUE INDEX IF NOT EXISTS ${OPEN_ASSET_INDEX}
    ON ${TABLE} (tenant, item_id)
    WHERE item_kind = 'asset' AND checked_in_at IS NULL AND state <> 'requested'
  `);

  await ensureTenantDistribution(knex, TABLE);
  // ON DELETE CASCADE, like every other client-owned table (assets, contacts,
  // client_locations, tenant_companies): deleteClient on main does not know
  // this table, so a NO ACTION key would refuse a delete main allows (e.g. a
  // former default company that owns product-loan checkouts). An earlier draft
  // of this migration added the key without a delete rule; replace it.
  const { rows: clientFk } = await knex.raw(
    "SELECT confdeltype FROM pg_constraint WHERE conname = 'checkouts_client_fk' AND conrelid = ?::regclass",
    [TABLE],
  );
  if (clientFk.length > 0 && clientFk[0].confdeltype !== 'c') {
    await knex.raw(`ALTER TABLE ${TABLE} DROP CONSTRAINT IF EXISTS checkouts_client_fk`);
  }
  await ensureCompositeFk(knex, {
    table: TABLE,
    constraint: 'checkouts_client_fk',
    columns: ['tenant', 'client_id'],
    referencedTable: 'clients',
    referencedColumns: ['tenant', 'client_id'],
    onDelete: 'CASCADE',
  });

  // --- F002: holder columns on assets ---
  if (!(await knex.schema.hasColumn('assets', 'holder_kind'))) {
    await knex.schema.alterTable('assets', (table) => table.text('holder_kind').nullable());
  }
  if (!(await knex.schema.hasColumn('assets', 'holder_id'))) {
    await knex.schema.alterTable('assets', (table) => table.uuid('holder_id').nullable());
  }
  // NOT VALID: no full scan of assets under lock. Validated by
  // 20261206120100_validate_assets_holder_kind_check. Added only when missing,
  // so a re-run neither locks assets nor undoes that validation.
  if (!(await hasConstraint(knex, 'assets', 'assets_holder_kind_check'))) {
    await knex.raw(
      `ALTER TABLE assets ADD CONSTRAINT assets_holder_kind_check ` +
        `CHECK (holder_kind IS NULL OR holder_kind IN (${list(HOLDER_KINDS)})) NOT VALID`
    );
  }

  // Batched per tenant (router-planned on Citus).
  const contactHolderTenants = await knex.raw(
    `SELECT DISTINCT tenant FROM assets WHERE contact_name_id IS NOT NULL AND holder_kind IS NULL`
  );
  for (const { tenant } of contactHolderTenants.rows) {
    let updated;
    do {
      updated = await knex.raw(`
        UPDATE assets
        SET holder_kind = 'contact', holder_id = contact_name_id
        WHERE tenant = ? AND contact_name_id IS NOT NULL AND holder_kind IS NULL
          AND asset_id IN (
            SELECT asset_id FROM assets
            WHERE tenant = ? AND contact_name_id IS NOT NULL AND holder_kind IS NULL
            LIMIT ${BATCH_SIZE}
          )
      `, [tenant, tenant]);
    } while (updated.rowCount > 0);
  }

  // --- F003: asset_assignments -> contact checkouts ---
  // Open rows: newest per asset stays open, older ones are closed at the next
  // newer row's assigned_at (rule 1). Closed rows copy through unchanged.
  await knex.raw(`
    INSERT INTO ${TABLE} (
      tenant, checkout_id, item_kind, item_id, quantity, holder_kind, holder_id, client_id,
      checked_out_at, checked_out_by, checked_in_at, checked_in_by, checkout_note, source, state
    )
    SELECT s.tenant, s.assignment_id, 'asset', s.asset_id, 1, 'contact', s.contact_name_id, a.client_id,
           s.assigned_at, s.assigned_by_user_id,
           CASE WHEN s.unassigned_at IS NOT NULL THEN s.unassigned_at ELSE s.next_assigned_at END,
           CASE WHEN s.unassigned_at IS NOT NULL THEN s.unassigned_by_user_id
                WHEN s.next_assigned_at IS NOT NULL THEN s.next_assigned_by END,
           s.note, s.source,
           CASE WHEN s.unassigned_at IS NULL AND s.next_assigned_at IS NULL THEN 'open' ELSE 'closed' END
    FROM (
      SELECT aa.*,
             CASE WHEN aa.unassigned_at IS NULL THEN
               LEAD(aa.assigned_at) OVER w END AS next_assigned_at,
             CASE WHEN aa.unassigned_at IS NULL THEN
               LEAD(aa.assigned_by_user_id) OVER w END AS next_assigned_by
      FROM asset_assignments aa
      WINDOW w AS (
        PARTITION BY aa.tenant, aa.asset_id, (aa.unassigned_at IS NULL)
        ORDER BY aa.assigned_at, aa.assignment_id
      )
    ) s
    JOIN assets a ON a.tenant = s.tenant AND a.asset_id = s.asset_id
    WHERE NOT EXISTS (
      SELECT 1 FROM ${TABLE} c WHERE c.tenant = s.tenant AND c.checkout_id = s.assignment_id
    )
  `);

  // --- F004: on-loan stock units -> client checkouts ---
  // (a) asset-backed units whose asset has no open checkout (first unit wins).
  await knex.raw(`
    INSERT INTO ${TABLE} (
      tenant, checkout_id, item_kind, item_id, quantity, holder_kind, holder_id, client_id,
      checked_out_at, expected_checkin_at, source, state, origin_stock_location_id
    )
    SELECT u.tenant, md5('stock_units:' || u.unit_id::text)::uuid, 'asset', u.asset_id, 1,
           'client', u.client_id, a.client_id,
           COALESCE(u.updated_at, u.created_at, now()), u.loan_due_at, 'system', 'open', u.location_id
    FROM (
      SELECT su.*, ROW_NUMBER() OVER (PARTITION BY su.tenant, su.asset_id ORDER BY su.unit_id) AS rn
      FROM stock_units su
      WHERE su.status = 'on_loan' AND su.asset_id IS NOT NULL AND su.client_id IS NOT NULL
    ) u
    JOIN assets a ON a.tenant = u.tenant AND a.asset_id = u.asset_id
    WHERE u.rn = 1
      AND NOT EXISTS (
        SELECT 1 FROM ${TABLE} c WHERE c.tenant = u.tenant AND c.checkout_id = md5('stock_units:' || u.unit_id::text)::uuid
      )
      AND NOT EXISTS (
        SELECT 1 FROM ${TABLE} c
        WHERE c.tenant = u.tenant AND c.item_kind = 'asset' AND c.item_id = u.asset_id
          AND c.checked_in_at IS NULL AND c.state <> 'requested'
      )
  `);

  // (b) every remaining on-loan unit: product, quantity 1 (no asset, or asset slot taken: rule 2).
  // The owning client is the tenant's default company, read separately because
  // tenant_companies is coordinator-local on Citus (see header).
  const loanTenants = await knex.raw(
    `SELECT DISTINCT tenant FROM stock_units WHERE status = 'on_loan' AND client_id IS NOT NULL`
  );
  const defaults = await knex.raw(
    `SELECT tenant, client_id FROM tenant_companies WHERE is_default = true`
  );
  const defaultCompany = new Map(defaults.rows.map((row) => [row.tenant, row.client_id]));
  for (const { tenant } of loanTenants.rows) {
    await knex.raw(`
      INSERT INTO ${TABLE} (
        tenant, checkout_id, item_kind, item_id, quantity, holder_kind, holder_id, client_id,
        checked_out_at, expected_checkin_at, checkout_note, source, state, origin_stock_location_id
      )
      SELECT u.tenant, md5('stock_units:' || u.unit_id::text)::uuid, 'product', u.service_id, 1,
             'client', u.client_id, COALESCE(?::uuid, u.client_id),
             COALESCE(u.updated_at, u.created_at, now()), u.loan_due_at,
             CASE WHEN u.asset_id IS NOT NULL
                  THEN 'Backfilled from on-loan stock unit ' || u.unit_id::text
                       || '; asset ' || u.asset_id::text || ' already has an open checkout'
             END,
             'system', 'open', u.location_id
      FROM stock_units u
      WHERE u.tenant = ? AND u.status = 'on_loan' AND u.client_id IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM ${TABLE} c WHERE c.tenant = u.tenant AND c.checkout_id = md5('stock_units:' || u.unit_id::text)::uuid
        )
    `, [defaultCompany.get(tenant) ?? null, tenant]);
  }

  // A6: keep the denormalised holder columns in step with client-held asset loans.
  // Batched per tenant, like the contact holder backfill above.
  const clientHolderTenants = await knex.raw(`
    SELECT DISTINCT tenant FROM ${TABLE}
    WHERE item_kind = 'asset' AND holder_kind = 'client'
      AND checked_in_at IS NULL AND state <> 'requested'
  `);
  for (const { tenant } of clientHolderTenants.rows) {
    let updated;
    do {
      updated = await knex.raw(`
        UPDATE assets a
        SET holder_kind = 'client', holder_id = c.holder_id
        FROM ${TABLE} c
        WHERE a.tenant = ? AND c.tenant = a.tenant AND c.item_id = a.asset_id
          AND c.item_kind = 'asset' AND c.holder_kind = 'client'
          AND c.checked_in_at IS NULL AND c.state <> 'requested'
          AND a.holder_kind IS NULL
          AND a.asset_id IN (
            SELECT a2.asset_id FROM assets a2
            JOIN ${TABLE} c2 ON c2.tenant = a2.tenant AND c2.item_id = a2.asset_id
            WHERE a2.tenant = ? AND a2.holder_kind IS NULL
              AND c2.item_kind = 'asset' AND c2.holder_kind = 'client'
              AND c2.checked_in_at IS NULL AND c2.state <> 'requested'
            LIMIT ${BATCH_SIZE}
          )
      `, [tenant, tenant]);
    } while (updated.rowCount > 0);
  }

  const skipped = await knex.raw(
    `SELECT count(*)::int AS n FROM stock_units WHERE status = 'on_loan' AND client_id IS NULL`
  );
  if (skipped.rows[0].n > 0) {
    console.log(`checkouts backfill: skipped ${skipped.rows[0].n} on-loan stock unit(s) with no client_id`);
  }
};

exports.down = async function down(knex) {
  await knex.raw(`DROP INDEX IF EXISTS ${OPEN_ASSET_INDEX}`);
  await knex.schema.dropTableIfExists(TABLE);
  if (await knex.schema.hasColumn('assets', 'holder_kind')) {
    await knex.raw('ALTER TABLE assets DROP CONSTRAINT IF EXISTS assets_holder_kind_check');
  }
  for (const column of ['holder_kind', 'holder_id']) {
    if (await knex.schema.hasColumn('assets', column)) {
      await knex.schema.alterTable('assets', (table) => table.dropColumn(column));
    }
  }
};

exports.CHECKOUT_HOLDER_KINDS = HOLDER_KINDS;

// create_distributed_table cannot run inside a transaction block.
exports.config = { transaction: false };
