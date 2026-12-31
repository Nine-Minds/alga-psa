/** default_billing_profile_id on client locations over the service, against the real schema. */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';

vi.mock('@/lib/api/middleware/apiContextPermission', () => ({ hasApiContextPermission: vi.fn(async () => true) }));
vi.mock('server/src/lib/eventBus/publishers', () => ({
  publishEvent: vi.fn(async () => undefined),
  publishWorkflowEvent: vi.fn(async () => undefined),
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
  publishStoredWorkflowEvent: vi.fn(async () => undefined),
  publishBuiltWorkflowPayload: vi.fn(async () => undefined),
  publishNonCatalogEventByName: vi.fn(async () => undefined),
  publishUnregisteredEventType: vi.fn(async () => undefined),
}));

import { tenantDb } from '@alga-psa/db';
import { createTestDbConnection } from '../../../../test-utils/dbConfig';
import { createUser } from '../../../../test-utils/testDataFactory';
import { ClientService } from '@/lib/api/services/ClientService';
import { createClientLocationSchema, updateClientLocationSchema } from '@/lib/api/schemas/client';

let db: Knex;
let tenant: string;
let userId: string;
let clientId: string;

const rows = (name: string) => tenantDb(db, tenant).table(name);
const context = (): any => ({ tenant, userId });

function service(): ClientService {
  const instance = new ClientService();
  vi.spyOn(instance as any, 'getKnex').mockResolvedValue({ knex: db, tenant });
  return instance;
}

async function seedClient(): Promise<string> {
  const id = uuidv4();
  await rows('clients').insert({ tenant, client_id: id, client_name: `Client ${id.slice(0, 8)}` });
  return id;
}
const profile = async (ownerId: string) =>
  (await service().createBillingProfile(ownerId, { name: `Profile ${uuidv4().slice(0, 8)}` }, context())).billing_profile_id;

const body = (extra: Record<string, unknown>) => createClientLocationSchema.parse({
  address_line1: '1 Main St', city: 'Springfield', country_code: 'US', country_name: 'United States', ...extra,
});
const change = (locationId: string, data: Record<string, unknown>) =>
  service().updateLocation(clientId, locationId, updateClientLocationSchema.parse(data) as any, context());

describe('default billing profile of a client location (real DB)', () => {
  beforeAll(async () => {
    db = await createTestDbConnection();
    tenant = uuidv4();
    await tenantDb(db, '__test_tenant_fixture__').unscoped('tenants', 'test fixture creates tenant rows')
      .insert({ tenant, client_name: 'Locations', email: `t-${tenant.slice(0, 8)}@example.com` });
    userId = await createUser(db, tenant);
  });
  afterAll(async () => { await db?.destroy(); });
  beforeEach(async () => { clientId = await seedClient(); });

  it('is set, read back, kept by other edits and cleared', async () => {
    const north = await profile(clientId);
    const created = await service().createLocation(clientId, body({ default_billing_profile_id: north }), context());
    expect(created.default_billing_profile_id).toBe(north);
    expect(await service().getClientLocations(clientId, context()))
      .toEqual([expect.objectContaining({ default_billing_profile_id: north })]);

    expect(await change(created.location_id, { city: 'Shelbyville' }))
      .toMatchObject({ city: 'Shelbyville', default_billing_profile_id: north });
    expect((await change(created.location_id, { default_billing_profile_id: null })).default_billing_profile_id).toBeNull();
  });

  it("refuses another client's and an archived profile", async () => {
    const foreign = await profile(await seedClient());
    const archived = await profile(clientId);
    await service().updateBillingProfile(clientId, archived, { is_active: false }, context());
    const { location_id: locationId } = await service().createLocation(clientId, body({}), context());

    for (const id of [foreign, archived]) {
      const refused = { statusCode: 400, details: [expect.objectContaining({ path: ['default_billing_profile_id'] })] };
      await expect(service().createLocation(clientId, body({ default_billing_profile_id: id }), context())).rejects.toMatchObject(refused);
      await expect(change(locationId, { default_billing_profile_id: id })).rejects.toMatchObject(refused);
    }
    expect(await rows('client_locations').where({ client_id: clientId })).toHaveLength(1);
  });

  it('keeps a location editable after its profile is archived', async () => {
    const north = await profile(clientId);
    const { location_id: locationId } = await service().createLocation(
      clientId, body({ default_billing_profile_id: north }), context());
    await service().updateBillingProfile(clientId, north, { is_active: false }, context());
    expect(await change(locationId, { default_billing_profile_id: north, city: 'Shelbyville' }))
      .toMatchObject({ city: 'Shelbyville', default_billing_profile_id: north });
  });
});
