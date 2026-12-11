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
const { ensureTenantDistribution, isFkCompatible } = require('./utils/citusDistribution.cjs');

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

  // The composite FKs are added separately: on Citus a distributed table can
  // only reference another distributed one, and both parents are created
  // elsewhere in the migration order.
  if (await isFkCompatible(knex, 'kb_article_clients', 'kb_articles')) {
    await knex.raw(`
      ALTER TABLE kb_article_clients
        DROP CONSTRAINT IF EXISTS kb_article_clients_article_foreign
    `);
    await knex.raw(`
      ALTER TABLE kb_article_clients
        ADD CONSTRAINT kb_article_clients_article_foreign
        FOREIGN KEY (tenant, article_id) REFERENCES kb_articles (tenant, article_id) ON DELETE CASCADE
    `);
  }
  if (await isFkCompatible(knex, 'kb_article_clients', 'clients')) {
    await knex.raw(`
      ALTER TABLE kb_article_clients
        DROP CONSTRAINT IF EXISTS kb_article_clients_client_foreign
    `);
    // Deleting a client removes its rows and leaves the article RESTRICTED
    // with one fewer client — hidden, never silently unrestricted. `client_scope`
    // is a column precisely so an emptied list cannot read as "all clients".
    await knex.raw(`
      ALTER TABLE kb_article_clients
        ADD CONSTRAINT kb_article_clients_client_foreign
        FOREIGN KEY (tenant, client_id) REFERENCES clients (tenant, client_id) ON DELETE CASCADE
    `);
  }

  await ensureTenantDistribution(knex, 'kb_article_clients');
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists('kb_article_clients');
  if (await knex.schema.hasColumn('kb_articles', 'client_scope')) {
    await knex.schema.alterTable('kb_articles', (table) => {
      table.dropColumn('client_scope');
    });
  }
};
