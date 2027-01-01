/**
 * Add Afrikaans internal notification templates.
 *
 * Upserts the `af` variants from the internal notification source-of-truth
 * files. Idempotent via (name, language_code).
 */

const { upsertCategoriesAndSubtypes } = require('./utils/templates/internal/categoriesAndSubtypes.cjs');
const { TEMPLATES: ticketTemplates } = require('./utils/templates/internal/tickets.cjs');
const { TEMPLATES: projectTemplates } = require('./utils/templates/internal/projects.cjs');
const { TEMPLATES: invoiceTemplates } = require('./utils/templates/internal/invoices.cjs');
const { TEMPLATES: quoteTemplates } = require('./utils/templates/internal/quotes.cjs');
const { TEMPLATES: systemTemplates } = require('./utils/templates/internal/system.cjs');
const { TEMPLATES: appointmentTemplates } = require('./utils/templates/internal/appointments.cjs');
const { TEMPLATES: calendarShareGrantedTemplate } = require('./utils/templates/internal/calendarShareGranted.cjs');
const { ALL_SCHEDULE_REMINDER_TEMPLATES: scheduleReminderTemplates } = require('./utils/templates/internal/scheduleEntryReminder.cjs');
const { TEMPLATES: slaTemplates } = require('./utils/templates/internal/sla.cjs');
const { TEMPLATES: inventoryTemplates } = require('./utils/templates/internal/inventory.cjs');
const { TEMPLATES: opportunityTemplates } = require('./utils/templates/internal/opportunities.cjs');
const { TEMPLATES: prepaidBalanceTemplates } = require('./utils/templates/internal/prepaidBalanceAlerts.cjs');
const { TEMPLATES: prepaidReplenishmentTemplate } = require('./utils/templates/internal/prepaidReplenishmentCreated.cjs');
const { TEMPLATES: rmmTemplates } = require('./utils/templates/internal/rmm.cjs');

const ALL_TEMPLATES = [
  ...ticketTemplates,
  ...projectTemplates,
  ...invoiceTemplates,
  ...quoteTemplates,
  ...systemTemplates,
  ...appointmentTemplates,
  calendarShareGrantedTemplate,
  ...scheduleReminderTemplates,
  ...slaTemplates,
  ...inventoryTemplates,
  ...opportunityTemplates,
  ...prepaidBalanceTemplates,
  prepaidReplenishmentTemplate,
  ...rmmTemplates,
];

function buildAfrikaansInternalTemplateDefs() {
  return ALL_TEMPLATES.map((template) => {
    const af = template.translations.af;
    if (!af) {
      throw new Error(`Internal template '${template.templateName}' must define an af translation`);
    }
    return {
      ...template,
      translations: {
        af,
      },
    };
  });
}

function templateNames() {
  return buildAfrikaansInternalTemplateDefs().map((template) => template.templateName);
}

function buildAfrikaansRows(subtypes) {
  const subtypeIdsByName = new Map(subtypes.map((subtype) => [subtype.name, subtype.internal_notification_subtype_id]));

  return buildAfrikaansInternalTemplateDefs().map((template) => {
    const subtypeId = subtypeIdsByName.get(template.subtypeName);
    if (!subtypeId) {
      throw new Error(`Internal notification subtype '${template.subtypeName}' not found for template '${template.templateName}'`);
    }

    return {
      name: template.templateName,
      language_code: 'af',
      title: template.translations.af.title,
      message: template.translations.af.message,
      subtype_id: subtypeId,
    };
  });
}

async function upsertAfrikaansInternalRows(knex, rows) {
  if (rows.length === 0) return;
  // migration-lint: allow 8 - all tenants share these notification defaults and the upsert targets only af variants by name and language
  await knex('internal_notification_templates')
    .insert(rows)
    .onConflict(['name', 'language_code'])
    .merge({
      title: knex.raw('excluded.title'),
      message: knex.raw('excluded.message'),
      subtype_id: knex.raw('excluded.subtype_id'),
    });
}

async function deleteAfrikaansInternalRows(knex) {
  // migration-lint: allow 8 - rollback removes only the shared af defaults named by this migration's notification template list
  await knex('internal_notification_templates')
    .where({ language_code: 'af' })
    .whereIn('name', templateNames())
    .del();
}

exports.up = async function up(knex) {
  await upsertCategoriesAndSubtypes(knex);
  const subtypes = await knex('internal_notification_subtypes')
    .select('internal_notification_subtype_id', 'name');
  const rows = buildAfrikaansRows(subtypes);
  await upsertAfrikaansInternalRows(knex, rows);
  console.log(`Added/updated ${rows.length} Afrikaans internal notification templates.`);
};

exports.down = async function down(knex) {
  await deleteAfrikaansInternalRows(knex);
};

exports.ALL_TEMPLATES = ALL_TEMPLATES;
exports.buildAfrikaansInternalTemplateDefs = buildAfrikaansInternalTemplateDefs;
exports.buildAfrikaansRows = buildAfrikaansRows;
exports.templateNames = templateNames;
exports.upsertAfrikaansInternalRows = upsertAfrikaansInternalRows;
exports.deleteAfrikaansInternalRows = deleteAfrikaansInternalRows;

// Citus: category/subtype upserts cannot share a transaction with a parallel
// multi-shard operation from an earlier migration. These upserts are idempotent.
exports.config = { transaction: false };
