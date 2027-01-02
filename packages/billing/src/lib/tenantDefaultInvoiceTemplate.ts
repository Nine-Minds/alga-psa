import { tenantDb } from '@alga-psa/db';
import type { InvoiceTemplateSource } from '@alga-psa/types';
import type { Knex } from 'knex';

export type SetDefaultTemplatePayload =
  | { templateSource: Extract<InvoiceTemplateSource, 'custom'>; templateId: string }
  | { templateSource: Extract<InvoiceTemplateSource, 'standard'>; standardTemplateCode: string };

/**
 * Replaces the tenant default invoice layout. Server-only: it checks no permission,
 * so callers must authorize the change first.
 */
export async function writeTenantDefaultTemplate(
  trx: Knex.Transaction,
  tenant: string,
  payload: SetDefaultTemplatePayload
): Promise<void> {
  const db = tenantDb(trx, tenant);
  await db.table('invoice_template_assignments')
    .where({ scope_type: 'tenant' })
    .whereNull('scope_id')
    .del();

  await db.table('invoice_templates')
    .update({ is_default: false });

  if (payload.templateSource === 'custom') {
    const updated = await db.table('invoice_templates')
      .where({ template_id: payload.templateId })
      .update({ is_default: true });
    if (updated === 0) {
      throw new Error('TEMPLATE_NOT_FOUND');
    }
  }

  await db.table('invoice_template_assignments').insert({
    tenant,
    scope_type: 'tenant',
    scope_id: null,
    template_source: payload.templateSource,
    standard_invoice_template_code: payload.templateSource === 'standard' ? payload.standardTemplateCode : null,
    invoice_template_id: payload.templateSource === 'custom' ? payload.templateId : null,
    created_by: null,
  });
}
