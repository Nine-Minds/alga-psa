/**
 * Optional client restriction for knowledge base articles.
 *
 * `kb_articles.client_scope` is 'all' (the default, and what every existing
 * article is) or 'restricted'. A restricted article names its clients in
 * `kb_article_clients`; a restricted article with NO rows is visible to no
 * client. The emptiness is never read as "all" — deleting or merging a client
 * must not publish an article to everyone — which is why the scope is its own
 * column rather than being inferred from the join table.
 *
 * Citus-safe like the rest of the knowledge base: distributed on `tenant`,
 * composite primary key, composite foreign keys.
 *
 * @param { import("knex").Knex } knex
 * @returns { Promise<void> }
 */
const { ensureTenantDistribution, ensureCompositeFk } = require('./utils/citusDistribution.cjs');

exports.up = async function up(knex) {
  if (!(await knex.schema.hasColumn('kb_articles', 'client_scope'))) {
    await knex.schema.alterTable('kb_articles', (table) => {
      // 'all' | 'restricted'. Added with a default so every existing article
      // keeps behaving exactly as it did.
      table.text('client_scope').notNullable().defaultTo('all');
    });
  }

  if (!(await knex.schema.hasTable('kb_article_clients'))) {
    await knex.schema.createTable('kb_article_clients', (table) => {
      table.uuid('tenant').notNullable();
      table.uuid('article_id').notNullable();
      table.uuid('client_id').notNullable();
      table.timestamp('created_at', { useTz: true }).defaultTo(knex.fn.now());
      table.uuid('created_by');

      table.primary(['tenant', 'article_id', 'client_id']);
      // Reading "which articles may this client see" is the hot path.
      table.index(['tenant', 'client_id'], 'idx_kb_article_clients_tenant_client');
    });
  }

  await ensureTenantDistribution(knex, 'kb_article_clients');

  // The composite FKs come AFTER the distribution: whether Citus can enforce a
  // foreign key is only knowable once both sides have their final distribution
  // state, and `kb_articles` / `clients` are already distributed.
  //
  // Deleting a client removes its rows and leaves the article RESTRICTED with
  // one fewer client — hidden, never silently unrestricted. `client_scope` is a
  // column precisely so an emptied list cannot read as "all clients".
  const fk = (constraint, columns, referencedTable, referencedColumns) =>
    ensureCompositeFk(knex, {
      table: 'kb_article_clients',
      constraint,
      columns,
      referencedTable,
      referencedColumns,
      onDelete: 'CASCADE',
    });
  await fk('kb_article_clients_article_foreign', ['tenant', 'article_id'], 'kb_articles', ['tenant', 'article_id']);
  await fk('kb_article_clients_client_foreign', ['tenant', 'client_id'], 'clients', ['tenant', 'client_id']);
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists('kb_article_clients');
  if (await knex.schema.hasColumn('kb_articles', 'client_scope')) {
    await knex.schema.alterTable('kb_articles', (table) => {
      table.dropColumn('client_scope');
    });
  }
};
