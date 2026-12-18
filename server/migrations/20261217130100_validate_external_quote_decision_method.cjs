const { validateWidenedCheck, promoteWidenedCheck, literalsOf } = require('./utils/widenCheckIn.cjs');

// Steps 2 and 3 of widening quote_decisions.method to admit 'external'. VALIDATE the replacement
// (SHARE UPDATE EXCLUSIVE, reads and writes continue), then re-create the widened check under the
// original name and drop the replacement. The drop never precedes a successful validate. Idempotent.
exports.config = { transaction: false };

const TABLE = 'quote_decisions';
const NAME = 'quote_decisions_method_check';

exports.up = async function up(knex) {
  const spec = { table: TABLE, name: NAME };
  await validateWidenedCheck(knex, spec);
  await promoteWidenedCheck(knex, spec);
};

// Narrowing is refused while any external decision exists: those rows are the audit record of an
// imported order and must not be rewritten or deleted to make a rollback pass.
exports.down = async function down(knex) {
  if (!(await knex.schema.hasTable(TABLE))) return;
  const used = await knex(TABLE).where({ method: 'external' }).first('decision_id');
  if (used) {
    throw new Error(
      "quote_decisions has rows with method 'external' (imported ordered quotes); remove those quotes before rolling back."
    );
  }
  const { rows } = await knex.raw(
    'SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint WHERE conrelid = ?::regclass AND conname = ?',
    [TABLE, NAME],
  );
  if (!rows[0]) return;
  const values = literalsOf(rows[0].definition).filter((value) => value !== 'external');
  if (values.length === literalsOf(rows[0].definition).length) return;
  const list = values.map((value) => `'${String(value).replace(/'/g, "''")}'`).join(', ');
  await knex.raw(`ALTER TABLE ${TABLE} DROP CONSTRAINT IF EXISTS ${NAME}`);
  await knex.raw(`ALTER TABLE ${TABLE} ADD CONSTRAINT ${NAME} CHECK (method IN (${list})) NOT VALID`);
  await knex.raw(`ALTER TABLE ${TABLE} VALIDATE CONSTRAINT ${NAME}`);
};
