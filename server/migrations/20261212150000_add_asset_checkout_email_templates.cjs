/**
 * Asset checkout email catalog (plan 2026-11-09-asset-checkout-parity, F038).
 *
 * Adds the `Assets` email category with its five subtypes (Checkout Receipt,
 * Check-in Receipt, Acceptance Request, Check-in Reminder, Checkout Overdue)
 * and the five system email templates, each in every supported locale.
 * Idempotent: every write is an upsert, and the category/subtype upsert is the
 * shared one. Additive only; `down` removes just what this migration adds.
 */

const { upsertEmailCategoriesAndSubtypes } = require('./utils/templates/_shared/emailCategoriesAndSubtypes.cjs');
const { upsertEmailTemplate } = require('./utils/templates/_shared/upsertEmailTemplates.cjs');
const checkoutReceipt = require('./utils/templates/email/assets/assetCheckoutReceipt.cjs');
const checkinReceipt = require('./utils/templates/email/assets/assetCheckinReceipt.cjs');
const acceptanceRequest = require('./utils/templates/email/assets/assetAcceptanceRequest.cjs');
const checkinReminder = require('./utils/templates/email/assets/assetCheckinReminder.cjs');
const checkoutOverdue = require('./utils/templates/email/assets/assetCheckoutOverdue.cjs');

const MODULES = [checkoutReceipt, checkinReceipt, acceptanceRequest, checkinReminder, checkoutOverdue];
const TEMPLATE_NAMES = MODULES.map((m) => m.TEMPLATE_NAME);
const SUBTYPE_NAMES = MODULES.map((m) => m.SUBTYPE_NAME);

exports.up = async function up(knex) {
  await upsertEmailCategoriesAndSubtypes(knex);
  for (const mod of MODULES) {
    await upsertEmailTemplate(knex, mod.getTemplate());
  }
};

exports.down = async function down(knex) {
  const category = await knex('notification_categories').where({ name: 'Assets' }).first('id');
  await knex('system_email_templates').whereIn('name', TEMPLATE_NAMES).del();
  if (!category) return;
  await knex('notification_subtypes').where({ category_id: category.id }).whereIn('name', SUBTYPE_NAMES).del();
  await knex('notification_categories')
    .where({ id: category.id })
    .whereNotExists(
      knex('notification_subtypes')
        .select(knex.raw('1'))
        .whereRaw('notification_subtypes.category_id = notification_categories.id')
    )
    .del();
};

// Citus: upserts are idempotent; keep them out of a single wrapping transaction so a
// coordinator-local reference-table write is never coupled to a parallel multi-shard operation.
exports.config = { transaction: false };
