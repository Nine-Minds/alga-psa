import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { tenantDb } from '@alga-psa/db';
import { ensureFixtureTenant } from './perSeatFixtures';
import { insertTestServiceType } from './serviceTypeFixtures';

/** `YYYY-MM-DD`, `days` away from today (UTC). */
export const dayFromToday = (days: number): string =>
  new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);

/**
 * Client-owned contract lines and what can block their removal, on the real
 * schema. Every call creates a tenant of its own, so tests share no rows.
 */
export async function createContractLineFixture(connection: Knex) {
  const tenant = await ensureFixtureTenant(connection);
  const table = (name: string) => tenantDb(connection, tenant).table(name);
  const { serviceTypeId } = await insertTestServiceType(connection, tenant);

  async function client(): Promise<string> {
    const clientId = uuidv4();
    await table('clients').insert({
      tenant, client_id: clientId, client_name: `Client ${clientId.slice(0, 8)}`, billing_cycle: 'monthly',
    });
    return clientId;
  }

  async function assign(contractId: string, clientId: string): Promise<string> {
    const clientContractId = uuidv4();
    await table('client_contracts').insert({
      tenant, client_contract_id: clientContractId, client_id: clientId, contract_id: contractId,
      start_date: '2026-01-01', is_active: true,
    });
    return clientContractId;
  }

  async function contract(clientId: string) {
    const contractId = uuidv4();
    await table('contracts').insert({
      tenant, contract_id: contractId, contract_name: `Contract ${contractId.slice(0, 8)}`,
      billing_frequency: 'monthly', owner_client_id: clientId, is_template: false, status: 'active', is_active: true,
    });
    return { contractId, clientContractId: await assign(contractId, clientId) };
  }

  async function line(contractId: string | null, overrides: Record<string, unknown> = {}): Promise<string> {
    const contractLineId = uuidv4();
    await table('contract_lines').insert({
      tenant, contract_line_id: contractLineId, contract_id: contractId,
      contract_line_name: `Line ${contractLineId.slice(0, 8)}`, contract_line_type: 'Fixed',
      billing_frequency: 'monthly', cadence_owner: 'client', is_active: true, ...overrides,
    });
    return contractLineId;
  }

  async function service(unitOfMeasure = 'each'): Promise<string> {
    const serviceId = uuidv4();
    await table('service_catalog').insert({
      tenant, service_id: serviceId, service_name: `Service ${serviceId.slice(0, 8)}`, default_rate: 5000,
      unit_of_measure: unitOfMeasure, billing_method: 'fixed', custom_service_type_id: serviceTypeId,
    });
    await table('service_prices').insert({ tenant, service_id: serviceId, currency_code: 'USD', rate: 5000 });
    return serviceId;
  }

  /** Bills one service period of the line the way an invoice run links it: through the service configuration. */
  async function invoice(
    clientId: string,
    contractLineId: string,
    period: { start: string; end: string; status?: string },
  ): Promise<string> {
    const serviceId = await service();
    const [configId, invoiceId, itemId] = [uuidv4(), uuidv4(), uuidv4()];
    await table('contract_line_service_configuration').insert({
      tenant, config_id: configId, service_id: serviceId, contract_line_id: contractLineId,
      configuration_type: 'Fixed', quantity: 1,
    });
    await table('invoices').insert({
      tenant, invoice_id: invoiceId, invoice_number: `INV-${invoiceId.slice(0, 8)}`, client_id: clientId,
      invoice_date: period.start, due_date: period.start, total_amount: 5000, subtotal: 5000,
      status: period.status ?? 'draft',
    });
    await table('invoice_charges').insert({
      tenant, item_id: itemId, invoice_id: invoiceId, description: 'Service', quantity: 1,
      unit_price: 5000, total_price: 5000,
    });
    await table('invoice_charge_details').insert({
      tenant, item_id: itemId, service_id: serviceId, config_id: configId, quantity: 1, rate: 5000,
      service_period_start: period.start, service_period_end: period.end,
    });
    return invoiceId;
  }

  async function bucketUsage(
    clientId: string,
    contractLineId: string,
    usage: { start: string; end: string; minutes?: number; overage?: number },
  ): Promise<void> {
    const bucketId = uuidv4();
    await table('contract_line_buckets').insert({
      tenant, bucket_id: bucketId, contract_line_id: contractLineId, total_minutes: 600,
    });
    await table('bucket_usage').insert({
      tenant, bucket_id: bucketId, contract_line_id: contractLineId, client_id: clientId,
      period_start: usage.start, period_end: usage.end,
      minutes_used: usage.minutes ?? 60, overage_minutes: usage.overage ?? 0,
    });
  }

  const isActive = async (contractLineId: string): Promise<boolean> =>
    (await table('contract_lines').where({ contract_line_id: contractLineId }).first('is_active')).is_active;

  return { tenant, table, client, contract, assign, line, service, invoice, bucketUsage, isActive };
}

export type ContractLineFixture = Awaited<ReturnType<typeof createContractLineFixture>>;
