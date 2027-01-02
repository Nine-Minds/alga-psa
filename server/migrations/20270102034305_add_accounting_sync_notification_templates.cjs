/**
 * Migration: seed localized internal notification templates for accounting sync
 * (new exceptions, connection expired, token expiring) across all supported
 * locales, and keep the shared accounting-sync-exception-form fallback clean
 * for REST/mobile consumers.
 *
 * Idempotent and Citus-safe (all touched tables are non-distributed reference
 * tables; uses onConflict/merge and guarded updates).
 */

const { upsertCategoriesAndSubtypes } = require('./utils/templates/internal/categoriesAndSubtypes.cjs');
const { upsertInternalTemplates, deleteInternalTemplate } = require('./utils/templates/_shared/upsertInternalTemplates.cjs');
const { TEMPLATES } = require('./utils/templates/internal/accountingSync.cjs');

const FORM_NAME = 'accounting-sync-exception-form';

const UPDATED_FORM = {
  json_schema: {
    type: 'object',
    properties: {
      message: { type: 'string', title: 'What happened', readOnly: true },
      details: { type: 'string', title: 'Summary & next step', readOnly: true },
      settingsLink: {
        type: 'string',
        title: 'Accounting Integration Settings',
        format: 'uri',
        description: 'Open the accounting integration settings'
      }
    },
    required: ['message']
  },
  ui_schema: {
    message: { 'ui:widget': 'AlertWidget', 'ui:options': { alertType: 'warning' } },
    details: { 'ui:widget': 'textarea', 'ui:options': { rows: 6 } },
    settingsLink: {
      'ui:widget': 'ButtonLinkWidget',
      'ui:options': { buttonText: 'Open Accounting Settings', target: '_blank' }
    },
    'ui:order': ['message', 'details', 'settingsLink']
  },
  default_values: {
    message: '${contextData.what_happened || contextData.message}',
    details: '${contextData.details}',
    settingsLink: '${contextData.record_links.settings_href || "/msp/settings?tab=integrations&category=accounting"}'
  }
};

/**
 * @param {import('knex').Knex} knex
 */
exports.up = async function up(knex) {
  await upsertCategoriesAndSubtypes(knex);
  await upsertInternalTemplates(knex, TEMPLATES);

  const existingForm = await knex('system_workflow_form_definitions')
    .where({ name: FORM_NAME })
    .first();
  if (existingForm) {
    // migration-lint: allow R5 - single-row UPDATE keyed by unique form name 'accounting-sync-exception-form' on the small system_workflow_form_definitions reference table
    await knex('system_workflow_form_definitions')
      .where({ name: FORM_NAME })
      .update({
        json_schema: JSON.stringify(UPDATED_FORM.json_schema),
        ui_schema: JSON.stringify(UPDATED_FORM.ui_schema),
        default_values: JSON.stringify(UPDATED_FORM.default_values),
        updated_at: new Date()
      });
  }
};

/**
 * @param {import('knex').Knex} knex
 */
exports.down = async function down(knex) {
  for (const template of TEMPLATES) {
    await deleteInternalTemplate(knex, template.templateName);
  }
};

// Citus: category/subtype upserts cannot share a transaction with a parallel
// multi-shard operation from an earlier migration. All operations here are idempotent.
exports.config = { transaction: false };
