/**
 * Migration: Add per-line tax treatment intent
 *
 * A null `service_catalog.tax_rate_id` (and therefore a null internal rate)
 * cannot by itself mean "non-taxable" when tax is delegated to the accounting
 * system: the line may instead be taxable via a realm-scoped external tax-code
 * mapping. Persist the operator's intent explicitly so the external adapter can
 * tell an intentional exemption apart from an unresolved taxable line.
 *
 * Values:
 *   'taxable'     - intended to be taxed (internally or by the provider)
 *   'non_taxable' - operator explicitly chose non-taxable
 *   NULL          - legacy/unset; callers derive from is_taxable for backwards
 *                   compatibility
 *
 * @param { import("knex").Knex } knex
 * @returns { Promise<void> }
 */
exports.up = async function up(knex) {
  const hasColumn = await knex.schema.hasColumn('invoice_charges', 'tax_treatment');
  if (hasColumn) return;

  await knex.schema.alterTable('invoice_charges', (table) => {
    table.string('tax_treatment', 20).nullable();
  });

  await knex.raw(`
    ALTER TABLE invoice_charges
    DROP CONSTRAINT IF EXISTS invoice_charges_tax_treatment_check
  `);
  await knex.raw(`
    ALTER TABLE invoice_charges
    ADD CONSTRAINT invoice_charges_tax_treatment_check
    CHECK (tax_treatment IS NULL OR tax_treatment IN ('taxable', 'non_taxable'))
  `);

  await knex.raw(`
    COMMENT ON COLUMN invoice_charges.tax_treatment IS
    'Per-line tax intent: taxable, non_taxable (explicit exemption), or NULL (legacy: derive from is_taxable)'
  `);
};

/**
 * @param { import("knex").Knex } knex
 * @returns { Promise<void> }
 */
exports.down = async function down(knex) {
  const hasColumn = await knex.schema.hasColumn('invoice_charges', 'tax_treatment');
  if (!hasColumn) return;

  await knex.raw(`
    ALTER TABLE invoice_charges
    DROP CONSTRAINT IF EXISTS invoice_charges_tax_treatment_check
  `);
  await knex.schema.alterTable('invoice_charges', (table) => {
    table.dropColumn('tax_treatment');
  });
};
