/**
 * Ticket conversations (2 of 4): thread membership. NULL means the ticket's main stream.
 *
 * Expand-only on a hot table: a nullable column with no default (metadata only, so N-1
 * writers never name it) and two constraints added NOT VALID, so no step scans rows.
 * 20261224200200 validates them and 20261224200300 builds the index. Each step runs alone
 * in a transaction that gives up after 2s rather than queue readers and writers.
 *
 * - The foreign key (tenant, conversation_id, ticket_id) pins a named thread to a
 *   conversation of its own ticket. NO ACTION on delete: removing a conversation must never
 *   silently remove its messages, so callers delete the threads first.
 * - The key is MATCH SIMPLE, so a NULL ticket_id would escape it. The check closes that:
 *   a project-task thread cannot carry a conversation_id.
 *
 * Citus: both tables are tenant-distributed and colocated, and `tenant` leads the key.
 */
const { hasConstraint, isFkCompatible, inLockBoundedTransaction } = require('./utils/citusDistribution.cjs');

const THREADS = 'comment_threads';
const CHECK = 'comment_threads_conversation_ticket_check';
const FK = 'comment_threads_conversation_fk';
exports.config = { transaction: false };

exports.up = async function up(knex) {
  if (!(await knex.schema.hasColumn(THREADS, 'conversation_id'))) {
    await inLockBoundedTransaction(knex, (trx) =>
      trx.raw('ALTER TABLE comment_threads ADD COLUMN IF NOT EXISTS conversation_id uuid'));
  }
  if (!(await hasConstraint(knex, THREADS, CHECK))) {
    // migration-lint: allow 7 - added only when hasConstraint finds it absent; a DROP first would take a stronger lock on a hot table
    await inLockBoundedTransaction(knex, (trx) => trx.raw(`ALTER TABLE comment_threads ADD CONSTRAINT ${CHECK}
      CHECK (conversation_id IS NULL OR ticket_id IS NOT NULL) NOT VALID`));
  }
  if (!(await hasConstraint(knex, THREADS, FK))) {
    if (!(await isFkCompatible(knex, THREADS, 'conversations'))) {
      console.log(`${THREADS} and conversations have incompatible distribution - skipping foreign key ${FK}`);
      return;
    }
    // migration-lint: allow 7 - added only when hasConstraint finds it absent; a DROP first would take a stronger lock on a hot table
    await inLockBoundedTransaction(knex, (trx) => trx.raw(`ALTER TABLE comment_threads ADD CONSTRAINT ${FK}
      FOREIGN KEY (tenant, conversation_id, ticket_id)
      REFERENCES conversations (tenant, conversation_id, owner_id) NOT VALID`));
  }
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasColumn(THREADS, 'conversation_id'))) return;
  // Dropping the column would move named messages into the main stream, where the
  // customer-facing readers would see them.
  if (await knex(THREADS).whereNotNull('conversation_id').first('thread_id')) {
    throw new Error('Cannot discard retained comment thread conversation membership');
  }
  // Dropping the column also drops its index and both constraints.
  await inLockBoundedTransaction(knex, (trx) =>
    trx.raw('ALTER TABLE comment_threads DROP COLUMN IF EXISTS conversation_id'));
};
