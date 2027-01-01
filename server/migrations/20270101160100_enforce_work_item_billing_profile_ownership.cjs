const PROFILE_TABLE = 'client_billing_profiles';
const WORK_ITEMS = [
  { table: 'tickets', id: 'ticket_id' },
  { table: 'projects', id: 'project_id' },
];
const OWNER_KEY = 'client_billing_profiles_owner_key';

async function hasConstraint(knex, table, name) {
  const { rows } = await knex.raw('SELECT 1 FROM pg_constraint WHERE conrelid = ?::regclass AND conname = ?', [table, name]);
  return rows.length > 0;
}

async function clearDistributedParentHeaps(knex) {
  const { rows: [{ installed }] } = await knex.raw(
    "SELECT to_regclass('pg_catalog.pg_dist_partition') IS NOT NULL AS installed",
  );
  if (!installed) return;

  const tables = [PROFILE_TABLE, ...WORK_ITEMS.map(({ table }) => table)];
  const distribution = await knex('pg_dist_partition')
    .whereIn(knex.raw('logicalrelid::text'), tables)
    .select(knex.raw('logicalrelid::text AS name'), 'colocationid');
  if (distribution.length > 0 && (distribution.length !== tables.length ||
    new Set(distribution.map(({ colocationid }) => colocationid)).size !== 1)) {
    throw new Error('Billing-profile ownership requires tickets, projects and client_billing_profiles to be colocated by tenant');
  }

  for (const { name } of distribution) {
    const { rows: [{ bytes }] } = await knex.raw('SELECT pg_relation_size(?::regclass) AS bytes', [name]);
    if (Number(bytes) > 0) {
      await knex.raw('SELECT truncate_local_data_after_distributing_table(?::regclass)', [name]);
    }
  }
}

exports.up = async function up(knex) {
  await clearDistributedParentHeaps(knex);

  for (const { table, id } of WORK_ITEMS) {
    const invalid = await knex({ item: table })
      .leftJoin({ profile: PROFILE_TABLE }, function () {
        this.on('profile.tenant', '=', 'item.tenant')
          .andOn('profile.client_id', '=', 'item.client_id')
          .andOn('profile.billing_profile_id', '=', 'item.billing_profile_id');
      })
      .whereNotNull('item.billing_profile_id')
      .whereNull('profile.billing_profile_id')
      .select('item.tenant', `item.${id}`, 'item.client_id', 'item.billing_profile_id');

    for (const item of invalid) {
      console.warn(`Clearing invalid billing profile on ${table}`, item);
      const { tenant, client_id, billing_profile_id } = item;
      // migration-lint: allow UNRESOLVED - The work-item table is limited to tickets and projects, and the update matches the original tenant and assignment.
      await knex(table).where({ tenant, [id]: item[id], client_id, billing_profile_id })
        .update({ billing_profile_id: null });
    }
  }

  if (!await hasConstraint(knex, PROFILE_TABLE, OWNER_KEY)) {
    await knex.raw('ALTER TABLE ?? ADD CONSTRAINT ?? UNIQUE (tenant, client_id, billing_profile_id)', [PROFILE_TABLE, OWNER_KEY]);
  }
  for (const { table } of WORK_ITEMS) {
    const requiresClient = `${table}_billing_profile_requires_client`;
    if (!await hasConstraint(knex, table, requiresClient)) {
      // migration-lint: allow UNRESOLVED - The table is one of two fixed work-item tables and the preceding remediation clears profiles without a client.
      await knex.raw('ALTER TABLE ?? ADD CONSTRAINT ?? CHECK (billing_profile_id IS NULL OR client_id IS NOT NULL)', [table, requiresClient]);
    }
    const foreignKey = `${table}_billing_profile_owner_fk`;
    if (!await hasConstraint(knex, table, foreignKey)) {
      // migration-lint: allow UNRESOLVED - The foreign key uses the fixed work-item tables and the tenant-scoped owner key after invalid assignments are cleared.
      await knex.raw(`ALTER TABLE ?? ADD CONSTRAINT ?? FOREIGN KEY (tenant, client_id, billing_profile_id)
        REFERENCES ?? (tenant, client_id, billing_profile_id) ON DELETE RESTRICT`, [table, foreignKey, PROFILE_TABLE]);
    }
  }
};

exports.down = async function down(knex) {
  for (const { table } of WORK_ITEMS) {
    await knex.raw('ALTER TABLE ?? DROP CONSTRAINT IF EXISTS ??, DROP CONSTRAINT IF EXISTS ??', [
      table, `${table}_billing_profile_owner_fk`, `${table}_billing_profile_requires_client`,
    ]);
  }
  await knex.raw('ALTER TABLE ?? DROP CONSTRAINT IF EXISTS ??', [PROFILE_TABLE, OWNER_KEY]);
};

exports.config = { transaction: true };
