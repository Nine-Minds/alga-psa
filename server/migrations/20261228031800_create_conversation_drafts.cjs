const { ensureTenantDistribution, ensureCompositeFk, inLockBoundedTransaction } = require('./utils/citusDistribution.cjs');
const { ensureConcurrentIndex } = require('./utils/ensureConcurrentIndex.cjs');

const TABLE = 'conversation_drafts';
exports.config = { transaction: false };

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable(TABLE))) {
    await knex.transaction(async (trx) => {
      await trx.schema.createTable(TABLE, (table) => {
        table.uuid('tenant').notNullable();
        table.uuid('draft_id').notNullable();
        table.uuid('author_id').notNullable();
        table.text('owner_type').notNullable();
        table.uuid('owner_id').notNullable();
        table.uuid('conversation_id');
        // NULL content is a tombstone. Empty text is an active draft.
        table.text('content');
        table.uuid('parent_comment_id');
        table.jsonb('selected_files');
        table.jsonb('extension_fields');
        table.jsonb('provenance');
        table.integer('revision').notNullable();
        // Last prepared main-stream consumption, kept across subsequent saves.
        table.integer('consumed_revision');
        table.uuid('consumed_comment_id');
        table.timestamp('created_at', { useTz: true }).notNullable();
        table.timestamp('updated_at', { useTz: true }).notNullable();
        table.primary(['tenant', 'draft_id']);
        table.check("owner_type ~ '^[a-z][a-z0-9_]{0,63}$'", [], 'conversation_drafts_owner_type_check');
        table.check('revision >= 1', [], 'conversation_drafts_revision_check');
        table.check('content IS NOT NULL OR (parent_comment_id IS NULL AND selected_files IS NULL AND extension_fields IS NULL AND provenance IS NULL)',
          [], 'conversation_drafts_cleared_check');
        table.check(`(consumed_revision IS NULL AND consumed_comment_id IS NULL) OR
          (conversation_id IS NULL AND consumed_comment_id IS NOT NULL AND
           consumed_revision IS NOT NULL AND consumed_revision BETWEEN 1 AND revision - 1)`,
        [], 'conversation_drafts_consumption_check');
      });
      await trx.raw(`CREATE UNIQUE INDEX conversation_drafts_destination_unique ON conversation_drafts
        (tenant, owner_type, owner_id, author_id, conversation_id) NULLS NOT DISTINCT`);
      await trx.raw(`CREATE INDEX conversation_drafts_conversation_idx ON conversation_drafts
        (tenant, conversation_id, owner_type, owner_id) WHERE conversation_id IS NOT NULL`);
    });
  }
  await ensureTenantDistribution(knex, TABLE);

  // The existing conversation key already guarantees uniqueness of the prefix.
  await ensureConcurrentIndex(knex, 'conversations_draft_owner_pin_unique',
    `CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS conversations_draft_owner_pin_unique
      ON conversations (tenant, conversation_id, owner_type, owner_id)`);
  await inLockBoundedTransaction(knex, async (trx) => {
    await ensureCompositeFk(trx, {
      table: TABLE,
      constraint: 'conversation_drafts_conversation_fk',
      columns: ['tenant', 'conversation_id', 'owner_type', 'owner_id'],
      referencedTable: 'conversations',
      referencedColumns: ['tenant', 'conversation_id', 'owner_type', 'owner_id'],
    });
  });
  await inLockBoundedTransaction(knex, (trx) => trx.raw(`
    ALTER TABLE conversation_message_publications ADD COLUMN IF NOT EXISTS draft_revision integer
  `));
};

exports.down = async function down(knex) {
  await inLockBoundedTransaction(knex, async (trx) => {
    if ((await trx.schema.hasTable(TABLE)) && (await trx(TABLE).first())) {
      throw new Error(`Cannot discard retained ${TABLE} rows`);
    }
    if (await trx.schema.hasColumn('conversation_message_publications', 'draft_revision')) {
      if (await trx('conversation_message_publications').whereNotNull('draft_revision').first()) {
        throw new Error('Cannot discard retained draft publication receipts');
      }
      await trx.raw('ALTER TABLE conversation_message_publications DROP COLUMN draft_revision');
    }
    await trx.schema.dropTableIfExists(TABLE);
    await trx.raw('DROP INDEX IF EXISTS conversations_draft_owner_pin_unique');
  });
};
