import { tenantDb } from '@alga-psa/db';
import type { Knex } from 'knex';
import Invoice from '@alga-psa/billing/models/invoice';

/**
 * The one definition of "which template renders this client's invoices": the
 * client's own assignment, else the tenant default, else the first template.
 * Shared by the portal's template id lookup, the bundle price gate and the
 * contract simulator preview, so the data a client receives always matches the
 * template that renders it. Lives outside the "use server" modules so it is not
 * callable from the browser.
 */
export async function resolveClientInvoiceTemplate(
  knex: Knex | Knex.Transaction,
  tenant: string,
  clientId: string | null | undefined,
): Promise<{ templateId: string | null; templates: Awaited<ReturnType<typeof Invoice.getAllTemplates>> }> {
  let assigned: string | null = null;
  if (clientId) {
    try {
      const client = await tenantDb(knex, tenant).table('clients')
        .select('invoice_template_id')
        .where({ client_id: clientId, tenant })
        .first();
      assigned = client?.invoice_template_id ?? null;
    } catch {
      // Fall back to tenant default template selection below.
    }
  }
  const templates = await Invoice.getAllTemplates(knex, tenant);
  if (assigned) return { templateId: assigned, templates };
  const defaultTemplate = templates.find((template) => template.is_default || template.isTenantDefault) ?? templates[0];
  return { templateId: defaultTemplate?.template_id ?? null, templates };
}
