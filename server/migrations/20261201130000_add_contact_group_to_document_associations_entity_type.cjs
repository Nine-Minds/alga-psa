/**
 * Allows a document to be associated with a contact group.
 *
 * Group-scoped paperwork — a distribution list's shared agreements, a
 * department's onboarding packet — belongs to the group rather than to any
 * single member, so the group detail page needs its own document surface.
 */
exports.up = async function up(knex) {
  await knex.raw(`
    ALTER TABLE document_associations
    DROP CONSTRAINT IF EXISTS document_associations_entity_type_check;
  `);

  await knex.raw(`
    ALTER TABLE document_associations
    ADD CONSTRAINT document_associations_entity_type_check
    CHECK (entity_type IN (
      'asset',
      'client',
      'contact',
      'contact_group',
      'contract',
      'document',
      'interaction',
      'invoice',
      'opportunity',
      'project_task',
      'quote',
      'sales_order',
      'team',
      'tenant',
      'ticket',
      'user'
    )) NOT VALID;
  `);
};

exports.down = async function down(knex) {
  await knex('document_associations').where('entity_type', 'contact_group').del();

  await knex.raw(`
    ALTER TABLE document_associations
    DROP CONSTRAINT IF EXISTS document_associations_entity_type_check;
  `);

  await knex.raw(`
    ALTER TABLE document_associations
    ADD CONSTRAINT document_associations_entity_type_check
    CHECK (entity_type IN (
      'asset',
      'client',
      'contact',
      'contract',
      'document',
      'interaction',
      'invoice',
      'opportunity',
      'project_task',
      'quote',
      'sales_order',
      'team',
      'tenant',
      'ticket',
      'user'
    )) NOT VALID;
  `);
};
