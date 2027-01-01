import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { runWithTenant } from '@alga-psa/db';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../../../packages/billing/src/actions/_dbTestUtils';
import { InvoiceService } from '../../../lib/api/services/InvoiceService';
import { createManualInvoice } from '../../../../../ee/server/src/lib/extensions/invoicingHostApi';

// The API and extension entry points share the manual-invoice tax calculation:
// an untaxable line is refused with its reason, and nothing is saved.

let db: Knex;
let tenant: string;
let userId: string;
let serviceId: string;

async function seedClient(): Promise<string> {
  const clientId = uuidv4();
  await db('clients').insert({ tenant, client_id: clientId, client_name: `Tax ${clientId.slice(0, 8)}` });
  return clientId;
}

const savedInvoices = (clientId: string) => db('invoices').where({ tenant, client_id: clientId });

beforeAll(async () => {
  wireLocalTestDbEnv();
  db = await createTestDbConnection();
  tenant = (await db('tenants').first('tenant')).tenant;
  userId = (await db('users').where({ tenant }).first('user_id')).user_id;

  const taxRateId = uuidv4();
  const serviceTypeId = uuidv4();
  serviceId = uuidv4();
  await db('tax_regions').insert({ tenant, region_code: 'T-NORATE', region_name: 'No rate' });
  await db('tax_rates').insert({
    tenant, tax_rate_id: taxRateId, region_code: 'T-NORATE', tax_percentage: 10,
    start_date: '2020-01-01', is_active: false,
  });
  await db('service_types').insert({ tenant, id: serviceTypeId, name: 'Tax refusal', order_number: 987654 });
  await db('service_catalog').insert({
    tenant, service_id: serviceId, service_name: 'Unrated', custom_service_type_id: serviceTypeId,
    billing_method: 'fixed', default_rate: 10000, tax_rate_id: taxRateId,
  });
}, 600_000);

afterAll(async () => {
  await db?.destroy().catch(() => undefined);
});

describe('tax refusal at the API and extension entry points (DB-backed)', () => {
  it('REST manual invoice answers 422 and writes nothing', async () => {
    const clientId = await seedClient();
    const service = new InvoiceService();
    vi.spyOn(service as any, 'validatePermissions').mockResolvedValue(undefined);

    const attempt = runWithTenant(tenant, () => service.generateManualInvoice(
      { clientId, items: [{ service_id: serviceId, quantity: 1, rate: 10000, description: 'Work' }] } as any,
      { tenant, userId, user: { user_id: userId } } as any,
    ));

    await expect(attempt).rejects.toMatchObject({
      statusCode: 422,
      details: { code: 'NO_TAX_RATE', region: 'T-NORATE' },
    });
    expect(await savedInvoices(clientId)).toEqual([]);
  });

  it('extension invoicing returns the reason and writes nothing', async () => {
    const clientId = await seedClient();

    const result = await runWithTenant(tenant, () => createManualInvoice(
      { tenantId: tenant, installId: uuidv4(), versionId: uuidv4(), registryId: uuidv4() },
      { clientId, items: [{ serviceId, quantity: 1, rate: 10000, description: 'Work' }] },
    ));

    expect(result).toMatchObject({ success: false, error: expect.stringContaining('No active tax rate') });
    expect(await savedInvoices(clientId)).toEqual([]);
  });
});
