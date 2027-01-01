const BRANDING_COLUMNS = [
  {
    name: 'branding_enabled',
    add(table) {
      // Opt-in: every existing and new tenant keeps the AlgaPSA package and texts.
      table.boolean('branding_enabled').notNullable().defaultTo(false);
    },
  },
  {
    name: 'branding',
    add(table) {
      // Saved Teams-only values, kept while branding is off:
      // { appName, accentColor, iconOrigin, iconFileId, iconHash }.
      table.jsonb('branding').nullable();
    },
  },
  {
    name: 'branding_revision',
    add(table) {
      // Raises the app package version. Not in package_metadata, which a profile change clears.
      table.integer('branding_revision').notNullable().defaultTo(0);
    },
  },
];

exports.up = async function up(knex) {
  const hasTable = await knex.schema.hasTable('teams_integrations');
  if (!hasTable) {
    return;
  }

  for (const column of BRANDING_COLUMNS) {
    const hasColumn = await knex.schema.hasColumn('teams_integrations', column.name);
    if (!hasColumn) {
      await knex.schema.alterTable('teams_integrations', (table) => {
        column.add(table);
      });
    }
  }
};

exports.down = async function down(knex) {
  const hasTable = await knex.schema.hasTable('teams_integrations');
  if (!hasTable) {
    return;
  }

  for (const column of [...BRANDING_COLUMNS].reverse()) {
    const hasColumn = await knex.schema.hasColumn('teams_integrations', column.name);
    if (hasColumn) {
      await knex.schema.alterTable('teams_integrations', (table) => {
        table.dropColumn(column.name);
      });
    }
  }
};
