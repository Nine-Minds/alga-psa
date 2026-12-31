import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { listTemplateCurrencies } from '@alga-psa/shared/billingClients/templateAmounts';
import type { ContractTemplateTotals } from '../types';
import type { ApplierContext } from './context';

/** What new contracts can be made from. Undefined when the package has neither templates nor presets. */
export async function reconcileContractTemplates(trx: Knex.Transaction, { tenant, migrationJobId }: ApplierContext,
  counts: Readonly<Record<string, number>>): Promise<ContractTemplateTotals | undefined> {
  if (!counts.contract_templates && !counts.contract_line_presets) return undefined;
  const own = tenantDb(trx, tenant);
  const restored = (entity: string) => own.table('migration_identity_mappings').where({ migration_job_id: migrationJobId, entity_type: entity }).select('target_entity_id');
  const rows: Array<{ template_id: string; template_status: string; discounts: unknown }> = await own.table('contract_templates')
    .whereIn('template_id', restored('contract_templates')).orderBy(['template_status', 'template_id'])
    .select('template_id', 'template_status', trx.raw("template_metadata->'default_discounts' as discounts"));
  const templates: Record<string, number> = {};
  for (const { template_status } of rows) templates[template_status] = (templates[template_status] ?? 0) + 1;
  const currencies = await listTemplateCurrencies(trx, tenant, rows.map(row => row.template_id));
  const contracts = await own.table('client_contracts').whereIn('client_contract_id', restored('client_contracts')).whereNotNull('template_contract_id').count({ count: '*' }).first();
  return {
    templates, presets: counts.contract_line_presets ?? 0, contracts: Number(contracts?.count ?? 0),
    incompleteCurrencies: [...currencies.values()].reduce((total, { incomplete_sets }) => total + incomplete_sets.length, 0),
    brokenDiscounts: await brokenDiscounts(own, rows),
  };
}

/** Default discounts for a line the template no longer has, or for a service that is gone. The source has them too, and refuses to make a contract with the first kind. */
async function brokenDiscounts(own: ReturnType<typeof tenantDb>, templates: ReadonlyArray<{ template_id: string; discounts: unknown }>): Promise<number> {
  const named = templates.flatMap(({ template_id, discounts }) => (Array.isArray(discounts) ? discounts : [])
    .filter(discount => discount?.scope === 'line' || discount?.scope === 'service')
    .map(({ scope, contract_line_id, scope_service_id }) => ({ template_id, line: scope === 'line', id: String(scope === 'line' ? contract_line_id : scope_service_id) })));
  if (!named.length) return 0;
  const lines = new Set((await own.table('contract_template_lines').whereIn('template_id', named.map(discount => discount.template_id))
    .select('template_id', 'template_line_id')).map(row => `${row.template_id} ${row.template_line_id}`));
  const services = new Set((await own.table('service_catalog').pluck('service_id')).map(String));
  return named.filter(({ template_id, line, id }) => line ? !lines.has(`${template_id} ${id}`) : !services.has(id)).length;
}
