/**
 * A survey's response form, stored the way a service request's is.
 *
 *   survey_templates.form_schema          the draft the designer edits
 *   survey_templates.published_version_id which version an invitation is sent against
 *   survey_form_versions                  the published snapshots, one row per publish
 *   survey_invitations.form_version_id    the version pinned at send
 *   survey_responses.answers              every answer, with the version answered
 *
 * One version end to end: the email's rating marks, the respond page and the
 * submit validation all read the version the invitation pinned, so a publish
 * between send and answer never changes the question under the visitor.
 *
 * `rating` and `comment` stay real columns on the response — every existing
 * reader (the responses list, the ticket and client cards, the analytics, the
 * SURVEY_* events) keeps working untouched.
 *
 * Citus: the survey tables are tenant-local, like their siblings, so the new
 * table follows them — tenant leads every key, the foreign keys are composite,
 * and nothing is distributed here. No new foreign key is added to an existing
 * table (the invitation / response pointers are enforced in the application),
 * so this needs no NOT VALID dance.
 */

const TEMPLATES = 'survey_templates';
const VERSIONS = 'survey_form_versions';
const INVITATIONS = 'survey_invitations';
const RESPONSES = 'survey_responses';

exports.up = async function up(knex) {
  if (!(await knex.schema.hasColumn(TEMPLATES, 'form_schema'))) {
    await knex.raw(`ALTER TABLE ${TEMPLATES} ADD COLUMN IF NOT EXISTS form_schema JSONB`);
  }
  if (!(await knex.schema.hasColumn(TEMPLATES, 'published_version_id'))) {
    await knex.raw(`ALTER TABLE ${TEMPLATES} ADD COLUMN IF NOT EXISTS published_version_id UUID`);
  }

  if (!(await knex.schema.hasTable(VERSIONS))) {
    await knex.schema.createTable(VERSIONS, (table) => {
      table.uuid('tenant').notNullable();
      table.uuid('version_id').notNullable().defaultTo(knex.raw('gen_random_uuid()'));
      table.uuid('template_id').notNullable();
      table.integer('version_number').notNullable();
      table.jsonb('form_schema_snapshot').notNullable();
      table.uuid('published_by');
      table.timestamp('published_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
      table.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());

      table.primary(['tenant', 'version_id']);
      table.unique(['tenant', 'template_id', 'version_number'], {
        indexName: 'survey_form_versions_template_version_unique',
      });
      table
        .foreign(['template_id', 'tenant'])
        .references(['template_id', 'tenant'])
        .inTable(TEMPLATES)
        .onDelete('CASCADE');
      table.foreign('tenant').references('tenant').inTable('tenants');
    });

    await knex.raw(`
      CREATE INDEX IF NOT EXISTS survey_form_versions_tenant_template_idx
      ON ${VERSIONS} (tenant, template_id)
    `);
  }

  if (!(await knex.schema.hasColumn(INVITATIONS, 'form_version_id'))) {
    await knex.raw(`ALTER TABLE ${INVITATIONS} ADD COLUMN IF NOT EXISTS form_version_id UUID`);
  }

  if (!(await knex.schema.hasColumn(RESPONSES, 'answers'))) {
    await knex.raw(`ALTER TABLE ${RESPONSES} ADD COLUMN IF NOT EXISTS answers JSONB`);
  }
  if (!(await knex.schema.hasColumn(RESPONSES, 'form_version_id'))) {
    await knex.raw(`ALTER TABLE ${RESPONSES} ADD COLUMN IF NOT EXISTS form_version_id UUID`);
  }
};

exports.down = async function down(knex) {
  await knex.raw(`ALTER TABLE ${RESPONSES} DROP COLUMN IF EXISTS form_version_id`);
  await knex.raw(`ALTER TABLE ${RESPONSES} DROP COLUMN IF EXISTS answers`);
  await knex.raw(`ALTER TABLE ${INVITATIONS} DROP COLUMN IF EXISTS form_version_id`);
  await knex.schema.dropTableIfExists(VERSIONS);
  await knex.raw(`ALTER TABLE ${TEMPLATES} DROP COLUMN IF EXISTS published_version_id`);
  await knex.raw(`ALTER TABLE ${TEMPLATES} DROP COLUMN IF EXISTS form_schema`);
};
