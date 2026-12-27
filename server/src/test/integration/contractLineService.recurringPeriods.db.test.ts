import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import knexLib, { type Knex } from 'knex';
import { randomUUID } from 'node:crypto';
import { runWithTenant } from '@alga-psa/db';
import { ContractLineService } from '../../lib/api/services/ContractLineService';
import { syncRecurringServicePeriodsForContractLine } from '@alga-psa/billing/actions/recurringServicePeriodSync';
import { getContractMonthlyFixedValuesByContract } from '@shared/billingClients/contractMonthlyValue';
import { getClientCadenceRateImpact } from '@shared/billingClients/clientCadenceLineFrequency';
import { listUnmaterializedClientCadenceWindowLineIds } from '@alga-psa/billing/lib/billing/clientCadenceWindowMaterialization';

// Uses the same opt-in connection as billingFrequencyClientCadence.db.test.ts
// and the workspace DB lane. Every fixture and REST mutation is rolled back.
const enabled = process.env.BILLING_FREQUENCY_CADENCE_DB_TESTS === '1';

describe.runIf(enabled)('REST cadence resolution persists its invoicing schedule', () => {
  let db: Knex;
  let trx: Knex.Transaction;
  let service: ContractLineService;
  let tenant: string;
  let clientId: string;
  let contractId: string;
  let lineId: string;
  let templateId: string;
  let templateLineId: string;
  let assignmentId: string;
  const context = () => ({ tenant, userId: randomUUID() });
  const rows = (id = lineId) => trx('recurring_service_periods')
    .where({ tenant, obligation_id: id }).orderBy('record_id');
  const activeRows = (id = lineId) => rows(id)
    .whereNotIn('lifecycle_state', ['archived', 'superseded', 'billed']);
  const scoped = <T>(fn: () => Promise<T>) => runWithTenant(tenant, fn);
  const start = `${new Date().getUTCFullYear()}-01-01`;

  beforeAll(() => {
    db = knexLib({
      client: 'pg',
      connection: {
        host: process.env.BILLING_FREQUENCY_CADENCE_DB_HOST || '127.0.0.1',
        port: Number(process.env.BILLING_FREQUENCY_CADENCE_DB_PORT || 6472),
        user: process.env.BILLING_FREQUENCY_CADENCE_DB_USER || 'app_user',
        password: process.env.BILLING_FREQUENCY_CADENCE_DB_PASSWORD || '',
        database: process.env.BILLING_FREQUENCY_CADENCE_DB_NAME || 'server',
      },
      pool: { min: 0, max: 2 },
    });
  });
  afterAll(async () => { await db?.destroy(); });
  afterEach(async () => {
    await trx?.rollback();
    vi.restoreAllMocks();
  });

  beforeEach(async () => {
    trx = await db.transaction();
    tenant = randomUUID();
    clientId = randomUUID();
    contractId = randomUUID();
    lineId = randomUUID();
    templateId = randomUUID();
    templateLineId = randomUUID();
    assignmentId = randomUUID();
    await trx('tenants').insert({ tenant, client_name: 'REST cadence mc12', email: 'cadence-mc12@test.local', billing_source: 'test' });
    await trx('clients').insert({ tenant, client_id: clientId, client_name: 'Monthly client mc12', billing_cycle: 'monthly' });
    await trx('contract_templates').insert({
      tenant, template_id: templateId, template_name: 'Quarterly template mc12',
      default_billing_frequency: 'quarterly', currency_code: 'USD', template_status: 'published',
    });
    await trx('contract_template_lines').insert({
      tenant, template_id: templateId, template_line_id: templateLineId,
      template_line_name: 'Quarterly 900', line_type: 'Fixed', custom_rate: 90000,
      billing_frequency: 'quarterly', cadence_owner: 'client', billing_timing: 'arrears',
    });
    await trx('contract_template_line_fixed_config').insert({
      tenant, template_line_id: templateLineId, base_rate: 90000, enable_proration: false,
    });
    await trx('contracts').insert({
      tenant, contract_id: contractId, contract_name: 'REST cadence mc12', owner_client_id: clientId,
      billing_frequency: 'monthly', currency_code: 'USD', is_active: true,
    });
    await trx('client_contracts').insert({
      tenant, client_contract_id: assignmentId, client_id: clientId, contract_id: contractId,
      template_contract_id: templateId, start_date: start, is_active: true,
    });
    await trx('contract_lines').insert({
      tenant, contract_line_id: lineId, contract_id: contractId, contract_line_name: 'Quarterly 900',
      contract_line_type: 'Fixed', custom_rate: 90000, billing_frequency: 'quarterly',
      cadence_owner: 'client', billing_timing: 'arrears', is_active: true,
    });
    // The legacy assignment endpoint reads its source from contract_lines;
    // template provenance supplies the configuration cloned onto the new line.
    await trx('contract_lines').insert({
      tenant, contract_line_id: templateLineId, contract_line_name: 'Quarterly source',
      contract_line_type: 'Fixed', custom_rate: 90000, billing_frequency: 'quarterly',
      cadence_owner: 'client', billing_timing: 'arrears', is_active: true,
    });
    service = new ContractLineService();
    // Let the service own a real transaction/savepoint, as it does per REST
    // request, while the outer fixture transaction keeps the slot DB clean.
    vi.spyOn(service as any, 'getKnex').mockResolvedValue({
      knex: { transaction: trx.transaction.bind(trx) },
    });
    await scoped(() => syncRecurringServicePeriodsForContractLine(trx, {
      tenant, contractLineId: lineId, sourceRunPrefix: 'rest_cadence_fixture_mc12',
    }));
    expect((await activeRows()).length).toBeGreaterThan(0);
  });

  it('removes only the live service when a template snapshot shares the line and service IDs', async () => {
    const serviceId = randomUUID();
    const serviceTypeId = randomUUID();
    const liveConfigId = randomUUID();
    const templateConfigId = randomUUID();
    const liveMember = { tenant, contract_line_id: lineId, service_id: serviceId };
    const templateMember = { tenant, template_line_id: lineId, service_id: serviceId };

    await trx('service_types').insert({ tenant, id: serviceTypeId, name: 'Support' });
    await trx('service_catalog').insert({
      tenant, service_id: serviceId, service_name: 'Shared support service', custom_service_type_id: serviceTypeId,
      default_rate: 5000, unit_of_measure: 'each', billing_method: 'fixed', item_kind: 'service',
    });
    await trx('contract_template_lines').insert({
      tenant, template_id: templateId, template_line_id: lineId,
      template_line_name: 'Live line snapshot', line_type: 'Fixed',
    });
    await trx('contract_line_services').insert(liveMember);
    await trx('contract_template_line_services').insert(templateMember);
    await trx('contract_line_service_configuration').insert({
      ...liveMember, config_id: liveConfigId, configuration_type: 'Fixed',
    });
    await trx('contract_template_line_service_configuration').insert({
      ...templateMember, config_id: templateConfigId, configuration_type: 'Fixed',
    });
    await trx('contract_line_service_fixed_config').insert({ tenant, config_id: liveConfigId });
    await trx('contract_template_line_service_fixed_config').insert({ tenant, config_id: templateConfigId });

    await scoped(() => service.removeServiceFromPlan(lineId, serviceId, context()));

    expect(await trx('contract_line_services').where(liveMember)).toEqual([]);
    expect(await trx('contract_line_service_configuration').where(liveMember)).toEqual([]);
    expect(await trx('contract_line_service_fixed_config').where({ tenant, config_id: liveConfigId })).toEqual([]);
    expect(await trx('contract_template_line_services').where(templateMember)).toHaveLength(1);
    expect(await trx('contract_template_line_service_configuration').where(templateMember))
      .toMatchObject([{ config_id: templateConfigId, configuration_type: 'Fixed' }]);
    expect(await trx('contract_template_line_service_fixed_config').where({ tenant, config_id: templateConfigId }))
      .toHaveLength(1);
  });

  async function expectQuarterlySchedule(id: string) {
    const periods = await activeRows(id);
    expect(periods.length).toBeGreaterThan(0);
    expect(periods.every(row => row.cadence_owner === 'contract')).toBe(true);
    for (const period of periods) {
      const from = new Date(period.service_period_start);
      const to = new Date(period.service_period_end);
      expect((to.getUTCFullYear() - from.getUTCFullYear()) * 12 + to.getUTCMonth() - from.getUTCMonth()).toBe(3);
      expect(period.invoice_window_start).toBeTruthy();
      expect(period.invoice_window_end).toBeTruthy();
    }
  }

  describe.each(['update', 'updatePlan'] as const)('%s', (method) => {
    it('retires selectable monthly rows and materializes quarterly rows when resolving cadence', async () => {
      const before = await activeRows();
      expect(before.every(row => row.cadence_owner === 'client')).toBe(true);
      await scoped(() => service[method](lineId, { cadence_owner: 'contract' }, context()));
      await expectQuarterlySchedule(lineId);
      const retired = await rows().whereIn('record_id', before.map(row => row.record_id));
      expect(retired.every(row => row.lifecycle_state === 'superseded')).toBe(true);
      const values = await getContractMonthlyFixedValuesByContract(trx, tenant, [contractId]);
      expect(values.get(contractId)?.monthlyValueCents).toBe(30000);
    });

    it('preserves period identities and contents for repeated values, rate edits and label confirmation', async () => {
      const before = await rows();
      await scoped(() => service[method](lineId, {
        custom_rate: 95000, cadence_owner: 'client', billing_frequency: 'quarterly',
      }, context()));
      expect(await rows()).toEqual(before);
      expect((await trx('contract_lines').where({ tenant, contract_line_id: lineId }).first()).billing_frequency).toBe('quarterly');
      await scoped(() => service[method](lineId, { billing_frequency: 'monthly' }, context()));
      expect(await rows()).toEqual(before);
    });

    it('rolls back the line update if the period write fails', async () => {
      const before = await rows();
      // Fail the real ledger write, after the line UPDATE, inside its savepoint.
      vi.mocked((service as any).getKnex).mockResolvedValue({
        knex: {
          transaction: (callback: (requestTrx: Knex.Transaction) => Promise<unknown>) =>
            trx.transaction(async (requestTrx) => {
              const query = requestTrx.client.query.bind(requestTrx.client);
              vi.spyOn(requestTrx.client, 'query').mockImplementation((connection, statement: any) => {
                if (/^(insert into|update) "recurring_service_periods"/i.test(statement.sql)) {
                  return Promise.reject(new Error('period persistence failed'));
                }
                return query(connection, statement);
              });
              return callback(requestTrx);
            }),
        },
      });
      await expect(scoped(() => service[method](lineId, { cadence_owner: 'contract' }, context())))
        .rejects.toThrow('period persistence failed');
      expect((await trx('contract_lines').where({ tenant, contract_line_id: lineId }).first()).cadence_owner).toBe('client');
      expect(await rows()).toEqual(before);
    });
  });

  it.each(['contract-cadence', 'client-period'] as const)('materializes a standalone template attachment resolved as %s', async (resolution) => {
    const copy = await scoped(() => service.addContractLine(contractId, templateLineId, undefined, context(), resolution));
    expect(copy.contract_line_id).not.toBe(templateLineId);
    if (resolution === 'contract-cadence') {
      await expectQuarterlySchedule(copy.contract_line_id);
    } else {
      const periods = await activeRows(copy.contract_line_id);
      expect(periods.length).toBeGreaterThan(0);
      expect(periods.every(row => row.cadence_owner === 'client')).toBe(true);
    }
  });

  it.each(['contract-cadence', 'client-period'] as const)('materializes an assignment clone resolved as %s', async (resolution) => {
    const copy = await scoped(() => service.assignPlanToClient({
      client_id: clientId, client_contract_id: assignmentId, contract_line_id: templateLineId,
      start_date: start, divergent_frequency_resolution: resolution,
    }, context()));
    const id = copy.client_contract_line_id;
    expect(id).not.toBe(templateLineId);
    if (resolution === 'contract-cadence') {
      await expectQuarterlySchedule(id);
    } else {
      const periods = await activeRows(id);
      expect(periods.length).toBeGreaterThan(0);
      expect(periods.every(row => row.cadence_owner === 'client')).toBe(true);
    }
  });

  const copyPlan = (resolution?: 'contract-cadence' | 'client-period') => scoped(() => service.copyPlan({
    source_contract_line_id: lineId, new_contract_line_name: 'Copied quarterly 900',
    copy_services: false, copy_configurations: false, divergent_frequency_resolution: resolution,
  }, context()));

  it('copies prepaid configuration and creates issuances in the copy transaction', async () => {
    await trx('contracts').where({ tenant, contract_id: contractId }).update({ status: 'active' });
    await trx('contract_lines').where({ tenant, contract_line_id: lineId }).update({
      contract_line_type: 'Hourly', billing_frequency: 'monthly', cadence_owner: 'client',
    });
    await trx('contract_line_prepaid_blocks').insert({
      tenant, contract_line_id: lineId, block_minutes: 2400, block_price: 440000,
      expiry_months: 12, trigger_on_exhaustion: true, trigger_threshold_percent: 20,
      trigger_on_expiry: true, trigger_on_renewal: false, replenishment_tier: 'auto_issue',
    });
    const copy = await scoped(() => service.copyPlan({
      source_contract_line_id: lineId, new_contract_line_name: 'Prepaid copy',
      copy_services: false, copy_configurations: true,
    }, context()));
    expect(await trx('contract_line_prepaid_blocks')
      .where({ tenant, contract_line_id: copy.contract_line_id }).first()).toMatchObject({ block_minutes: 2400 });
    const issuances = await trx('contract_line_block_issuances')
      .where({ tenant, contract_line_id: copy.contract_line_id });
    expect(issuances.length).toBeGreaterThan(0);
    expect(issuances.every(row => row.client_contract_id === assignmentId)).toBe(true);
  });

  it.each(['contract-cadence', 'client-period'] as const)('persists invoice-selectable periods for a live REST copy resolved as %s', async (resolution) => {
    const source = await trx('contract_lines').where({ tenant, contract_line_id: lineId }).first();
    const copy = await copyPlan(resolution);
    expect(copy.contract_line_id).not.toBe(lineId);
    expect(await trx('contract_lines').where({ tenant, contract_line_id: copy.contract_line_id }).first())
      .toMatchObject({ contract_id: contractId, is_active: true, custom_rate: source.custom_rate });
    if (resolution === 'contract-cadence') {
      await expectQuarterlySchedule(copy.contract_line_id);
    } else {
      const periods = await activeRows(copy.contract_line_id);
      expect(periods.length).toBeGreaterThan(0);
      for (const period of periods) {
        expect(period.cadence_owner).toBe('client');
        expect(period.schedule_key).toBeTruthy();
        expect(period.period_key).toBeTruthy();
        const from = new Date(period.service_period_start);
        const to = new Date(period.service_period_end);
        expect((to.getUTCFullYear() - from.getUTCFullYear()) * 12 + to.getUTCMonth() - from.getUTCMonth()).toBe(1);
      }
      const window = periods[0];
      expect(await listUnmaterializedClientCadenceWindowLineIds({
        knex: trx, tenant, clientId,
        windowStart: new Date(window.invoice_window_start).toISOString(),
        windowEnd: new Date(window.invoice_window_end).toISOString(),
      })).toEqual([]);
    }
    expect(await trx('contract_lines').where({ tenant, contract_line_id: lineId }).first()).toEqual(source);
  });

  it.each(['contract-cadence', 'client-period'] as const)('rolls back the live REST copy if %s period persistence fails', async (resolution) => {
    const beforeLines = await trx('contract_lines').where({ tenant }).orderBy('contract_line_id');
    const beforePeriods = await trx('recurring_service_periods').where({ tenant }).orderBy('record_id');
    vi.mocked((service as any).getKnex).mockResolvedValue({
      knex: {
        transaction: (callback: (requestTrx: Knex.Transaction) => Promise<unknown>) =>
          trx.transaction(async (requestTrx) => {
            const query = requestTrx.client.query.bind(requestTrx.client);
            vi.spyOn(requestTrx.client, 'query').mockImplementation((connection, statement: any) => {
              if (/^(insert into|update) "recurring_service_periods"/i.test(statement.sql)) {
                return Promise.reject(new Error('copy period persistence failed'));
              }
              return query(connection, statement);
            });
            return callback(requestTrx);
          }),
      },
    });
    await expect(copyPlan(resolution)).rejects.toThrow('copy period persistence failed');
    expect(await trx('contract_lines').where({ tenant }).orderBy('contract_line_id')).toEqual(beforeLines);
    expect(await trx('recurring_service_periods').where({ tenant }).orderBy('record_id')).toEqual(beforePeriods);
  });

  it.each([
    { label: 'expired assignment', assignmentEnd: '2026-11-30', lineEnd: null, count: 0 },
    { label: 'ended line', assignmentEnd: null, lineEnd: '2026-11-30', count: 0 },
    { label: 'inclusive assignment end', assignmentEnd: '2026-12-02', lineEnd: null, count: 1 },
    { label: 'exclusive line end', assignmentEnd: null, lineEnd: '2026-12-02', count: 0 },
    { label: 'future starts', assignmentEnd: null, lineEnd: null, futureStart: '2027-01-01', count: 1 },
  ])('rate-impact confirmation handles $label', async ({ assignmentEnd, lineEnd, futureStart, count }) => {
    await trx('client_contracts').where({ tenant, client_contract_id: assignmentId }).update({
      end_date: assignmentEnd, start_date: futureStart ?? '2026-01-01',
    });
    await trx('contract_lines').where({ tenant, contract_line_id: lineId }).update({
      end_date: lineEnd, start_date: futureStart ?? '2026-01-01',
    });
    const impact = await getClientCadenceRateImpact(trx, { tenant, clientId, asOfDate: '2026-12-02' });
    expect(impact.clientCadenceLineCount).toBe(count);
    expect(impact.exampleLinePeriodCents).toBe(count ? 90000 : null);
  });

  it('writes neither a copy nor periods when the frequency choice is missing', async () => {
    const beforeLines = await trx('contract_lines').where({ tenant }).orderBy('contract_line_id');
    const beforePeriods = await trx('recurring_service_periods').where({ tenant }).orderBy('record_id');
    await expect(copyPlan()).rejects.toMatchObject({ choiceRequired: true });
    await expect(scoped(() => service.addContractLine(contractId, templateLineId, undefined, context())))
      .rejects.toMatchObject({ choiceRequired: true });
    await expect(scoped(() => service.assignPlanToClient({
      client_id: clientId, client_contract_id: assignmentId, contract_line_id: templateLineId, start_date: start,
    }, context())))
      .rejects.toMatchObject({ choiceRequired: true });
    expect(await trx('contract_lines').where({ tenant }).orderBy('contract_line_id')).toEqual(beforeLines);
    expect(await trx('recurring_service_periods').where({ tenant }).orderBy('record_id')).toEqual(beforePeriods);
  });
});
