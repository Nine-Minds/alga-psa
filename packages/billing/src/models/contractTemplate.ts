import { lockTenantBilling } from '../lib/billing/billingMutationLock';
import { deleteTemplateLineDependents } from '../lib/billing/templateLineDeletion';
import { createTenantKnex, tenantDb } from '@alga-psa/db';
import type { CadenceOwner, IContractTemplate, IContractTemplateWithLines } from '@alga-psa/types';
import { normalizeTemplateRecurringStorage, type RecurringBillingTiming } from '@shared/billingClients/recurrenceStorageModel';
import type { Knex } from 'knex';

function tenantScopedTable(
  conn: Knex | Knex.Transaction,
  tenant: string,
  table: string
): Knex.QueryBuilder {
  return tenantDb(conn, tenant).table(table);
}

type ContractTemplateLineSummaryRow = Record<string, any> & {
  custom_rate: number | string | null;
  display_order: number | null;
  billing_timing?: RecurringBillingTiming | null;
  cadence_owner?: CadenceOwner | null;
};

type TemplateLineIdRow = {
  template_line_id: string;
};

type ServiceConfigurationIdRow = {
  config_id: string;
};

// ensureTemplateLineSnapshot can reuse an ordinary line's ID. Even detached
// lines default to is_template=true. The wizard creates custom backing rows
// with no live services and stamps the header and its members with one nowIso.
// Leave ambiguous snapshots alone, including ones with independent live data.
async function deleteWizardBackingLines(
  trx: Knex.Transaction,
  tenant: string,
  lineIds: string[],
  templateCreatedAt: Date,
) {
  const db = tenantDb(trx, tenant);
  const wizardIds: string[] = await db.table('contract_template_line_services')
    .whereIn('template_line_id', lineIds)
    .where('created_at', templateCreatedAt)
    .distinct().pluck('template_line_id');
  if (!wizardIds.length) return;

  const candidates: string[] = await db.table('contract_lines')
    .whereIn('contract_line_id', wizardIds)
    .where({ is_template: true, is_custom: true })
    .whereNull('contract_id')
    .forUpdate().pluck('contract_line_id');
  if (!candidates.length) return;

  const unused = new Set(candidates);
  for (const table of [
    'contract_line_services', 'contract_line_service_configuration', 'contract_line_service_defaults',
    'contract_line_buckets', 'contract_line_bucket_services', 'contract_line_prepaid_blocks',
    'contract_pricing_schedules', 'contract_template_services', 'contract_line_discounts',
    'time_entries', 'usage_tracking', 'bucket_usage', 'hour_blocks',
  ]) {
    const used = await db.table(table).whereIn('contract_line_id', [...unused]).distinct().pluck('contract_line_id');
    for (const id of used) unused.delete(id);
    if (!unused.size) return;
  }
  await db.table('contract_lines').whereIn('contract_line_id', [...unused]).delete();
}

const ContractTemplateModel = {
  async getAll(tenantId: string): Promise<IContractTemplate[]> {
    const { knex, tenant } = await createTenantKnex(tenantId);
    if (!tenant) {
      throw new Error('Tenant context is required for fetching contract templates');
    }

    return tenantScopedTable(knex, tenant, 'contract_templates')
      .orderBy('created_at', 'desc');
  },

  async getById(templateId: string, tenantId: string): Promise<IContractTemplateWithLines | null> {
    const { knex, tenant } = await createTenantKnex(tenantId);
    if (!tenant) {
      throw new Error('Tenant context is required for fetching a contract template');
    }

    const template = await tenantScopedTable(knex, tenant, 'contract_templates')
      .where('template_id', templateId)
      .first();

    if (!template) {
      return null;
    }

    const lines: ContractTemplateLineSummaryRow[] = await tenantScopedTable(knex, tenant, 'contract_template_lines as lines')
      .where('lines.template_id', templateId)
      .orderBy('lines.display_order', 'asc')
      .select([
        'lines.template_line_id',
        'lines.template_line_name',
        'lines.line_type',
        'lines.billing_frequency',
        'lines.is_active',
        'lines.description',
        'lines.display_order',
        'lines.custom_rate',
        'lines.billing_timing',
        'lines.cadence_owner',
      ]);

    const normalizedLines = lines.map((line) => {
      const recurringStorage = normalizeTemplateRecurringStorage(line);
      return {
        ...recurringStorage,
        custom_rate: line.custom_rate != null ? Number(line.custom_rate) : null,
        display_order: line.display_order ?? 0,
      };
    });

    return { ...template, lines: normalizedLines };
  },

  async create(
    payload: Omit<IContractTemplate, 'template_id' | 'created_at' | 'updated_at' | 'tenant'>,
    tenantId: string
  ): Promise<IContractTemplate> {
    const { knex, tenant } = await createTenantKnex(tenantId);
    if (!tenant) {
      throw new Error('Tenant context is required for creating contract templates');
    }
    if (!payload.currency_code) {
      throw new Error('A contract template requires a base currency_code');
    }

    const [record] = await tenantScopedTable(knex, tenant, 'contract_templates')
      .insert({
        tenant,
        template_name: payload.template_name,
        template_description: payload.template_description ?? null,
        default_billing_frequency: payload.default_billing_frequency,
        currency_code: payload.currency_code,
        template_status: payload.template_status ?? 'draft',
        template_metadata: payload.template_metadata ?? null,
      })
      .returning('*');

    return record;
  },

  async update(
    templateId: string,
    updates: Partial<Omit<IContractTemplate, 'template_id' | 'tenant'>>,
    tenantId: string
  ): Promise<IContractTemplate> {
    const { knex, tenant } = await createTenantKnex(tenantId);
    if (!tenant) {
      throw new Error('Tenant context is required for updating contract templates');
    }

    const [record] = await tenantScopedTable(knex, tenant, 'contract_templates')
      .where('template_id', templateId)
      .update(
        {
          ...updates,
          updated_at: knex.fn.now(),
        },
        '*'
      );

    if (!record) {
      throw new Error(`Template ${templateId} not found for update`);
    }

    return record;
  },

  async delete(templateId: string, tenantId: string): Promise<void> {
    const { knex, tenant } = await createTenantKnex(tenantId);
    if (!tenant) {
      throw new Error('Tenant context is required for deleting contract templates');
    }

    await knex.transaction(async (trx) => {
      await lockTenantBilling(trx, tenant);
      const template = await tenantScopedTable(trx, tenant, 'contract_templates')
        .where({ template_id: templateId }).forUpdate().first('template_id', 'created_at');
      if (!template) return;

      await tenantScopedTable(trx, tenant, 'contract_template_pricing_schedules')
        .where('template_id', templateId)
        .delete();

      const lineRows: TemplateLineIdRow[] = await tenantScopedTable(trx, tenant, 'contract_template_lines')
        .where('template_id', templateId)
        .forUpdate().select('template_line_id');

      const lineIds = lineRows.map((row) => row.template_line_id);

      if (lineIds.length > 0) {
        await deleteWizardBackingLines(trx, tenant, lineIds, template.created_at);
        const configRows: ServiceConfigurationIdRow[] = await tenantScopedTable(trx, tenant, 'contract_template_line_service_configuration')
          .whereIn('template_line_id', lineIds)
          .select('config_id');

        const configIds = configRows.map((row) => row.config_id);

        if (configIds.length > 0) {
          await tenantScopedTable(trx, tenant, 'contract_template_line_service_bucket_config')
            .whereIn('config_id', configIds)
            .delete();

          await tenantScopedTable(trx, tenant, 'contract_template_line_service_fixed_config')
            .whereIn('config_id', configIds)
            .delete();

          await tenantScopedTable(trx, tenant, 'contract_template_line_service_hourly_config')
            .whereIn('config_id', configIds)
            .delete();

          await tenantScopedTable(trx, tenant, 'contract_template_line_service_usage_config')
            .whereIn('config_id', configIds)
            .delete();

          await tenantScopedTable(trx, tenant, 'contract_template_line_service_configuration')
            .whereIn('config_id', configIds)
            .delete();
        }

        await tenantScopedTable(trx, tenant, 'contract_template_line_services')
          .whereIn('template_line_id', lineIds)
          .delete();

        await tenantScopedTable(trx, tenant, 'contract_template_line_defaults')
          .whereIn('template_line_id', lineIds)
          .delete();

        await tenantScopedTable(trx, tenant, 'contract_template_line_terms')
          .whereIn('template_line_id', lineIds)
          .delete();

        await tenantScopedTable(trx, tenant, 'contract_template_line_fixed_config')
          .whereIn('template_line_id', lineIds)
          .delete();

        await deleteTemplateLineDependents(trx, tenant, lineIds);
        await tenantScopedTable(trx, tenant, 'contract_template_lines')
          .whereIn('template_line_id', lineIds)
          .delete();
      }

      // Price sets can exist even when the template has no lines.
      await tenantScopedTable(trx, tenant, 'contract_template_prices').where({ template_id: templateId }).delete();
      await tenantScopedTable(trx, tenant, 'contract_template_price_sets').where({ template_id: templateId }).delete();
      await tenantScopedTable(trx, tenant, 'contract_templates')
        .where('template_id', templateId)
        .delete();
    });
  },
};

export default ContractTemplateModel;
