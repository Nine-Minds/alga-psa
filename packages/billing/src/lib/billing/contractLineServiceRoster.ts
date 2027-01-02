import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import type { IService, IContractLineServiceConfiguration } from '@alga-psa/types';
import { joinEffectiveServicePrice } from './pricing/joinEffectiveServicePrice';
import { isSupportedServiceConfigurationType } from './chargeResolution/registry';
import { readStoredHourlyRate, resolveHourlyServiceRate, selectPreferredUsageRow } from '../contractLineServiceConfigPolicy';

/** Membership drives the read; overlays and legacy duplicate configs decorate it. */
export async function loadContractLineServiceRoster(
  knex: Knex | Knex.Transaction,
  tenant: string,
  lineId: string,
  lineType: string,
  currency: string,
  asOf: string,
) {
  const db = tenantDb(knex, tenant);
  const query = db.table('contract_line_services as member');
  db.tenantJoin(query, 'service_catalog as sc', 'member.service_id', 'sc.service_id', { type: 'left' });
  db.tenantJoin(query, 'service_types as st', 'sc.custom_service_type_id', 'st.id', { type: 'left' });
  db.tenantJoin(query, 'contract_line_service_configuration as cfg', 'member.contract_line_id', 'cfg.contract_line_id', {
    type: 'left',
    on(join) {
      join.andOn('member.service_id', '=', 'cfg.service_id');
    },
  });
  db.tenantJoin(query, 'contract_line_service_hourly_configs as hourly', 'cfg.config_id', 'hourly.config_id', { type: 'left' });
  db.tenantJoin(query, 'contract_line_service_fixed_config as fixed', 'cfg.config_id', 'fixed.config_id', { type: 'left' });
  db.tenantJoin(query, 'contract_line_service_usage_config as usage', 'cfg.config_id', 'usage.config_id', { type: 'left' });
  joinEffectiveServicePrice({
    db, query, currency, asOf, catalogExpression: 'service_catalog as sc', catalogServiceColumn: 'sc.service_id',
  });
  type Row = IService & {
    service_type_name?: string;
    member_rate: string | number | null;
    member_quantity: number | null;
    configuration: IContractLineServiceConfiguration | null;
    hourly_rate: string | number | null;
    hourly_rate_explicit_zero: boolean | null;
    currency_rate: string | number | null;
    fixed: { config_id: string; pricing_basis: 'unit' | 'bundle' | null; base_rate: number | null } | null;
    usage: { config_id: string; measurement_mode: 'additive' | 'period_total' | null } | null;
  };
  const rows = await query.where('member.contract_line_id', lineId)
    .select<Row[]>(
      'sc.*', 'member.service_id as service_id', 'st.name as service_type_name',
      'member.custom_rate as member_rate', 'member.quantity as member_quantity', 'hourly.hourly_rate', 'hourly.hourly_rate_explicit_zero',
      knex.raw('case when esp.is_retired then null else esp.rate end as currency_rate'),
      knex.raw('row_to_json(cfg) as configuration'),
      knex.raw('row_to_json(fixed) as fixed'),
      knex.raw('row_to_json(usage) as usage'),
    )
    .orderBy('member.service_id')
    .orderBy('cfg.config_id');

  const byService = new Map<string, Row[]>();
  for (const row of rows) {
    const group = byService.get(row.service_id) ?? [];
    group.push(row);
    byService.set(row.service_id, group);
  }
  return Array.from(byService.values(), (group) => {
    // Usage rows follow billing's preference (authored over pool-only), not ID order.
    const preferredUsage = selectPreferredUsageRow(
      group.filter((row) => row.usage != null),
      (row) => row.configuration!,
    );
    // An unsupported type wins so the editor can offer its repair.
    const primary = group.find((row) => row.configuration && !isSupportedServiceConfigurationType(row.configuration.configuration_type))
      ?? group.find((row) => row.configuration?.configuration_type === lineType)
      ?? group.find((row) => row.configuration && row.configuration.configuration_type !== 'Bucket')
      ?? group[0];
    const chosen = primary.configuration?.configuration_type === 'Usage' && preferredUsage ? preferredUsage : primary;
    const bucket = group.find((row) => row.configuration?.configuration_type === 'Bucket');
    const { configuration, hourly_rate, hourly_rate_explicit_zero, currency_rate, member_rate, member_quantity, fixed, usage, ...service } = chosen;
    return {
      service,
      configuration,
      fixed,
      usage,
      quantity: member_quantity,
      memberRate: member_rate == null ? null : Number(member_rate),
      bucketConfiguration: bucket?.configuration ?? null,
      catalogRate: currency_rate == null ? null : Number(currency_rate),
      effectiveHourlyRate: lineType === 'Hourly' || configuration?.configuration_type === 'Hourly'
        ? resolveHourlyServiceRate(readStoredHourlyRate(hourly_rate, hourly_rate_explicit_zero ?? false), configuration?.custom_rate, currency_rate) ?? null
        : null,
    };
  });
}
