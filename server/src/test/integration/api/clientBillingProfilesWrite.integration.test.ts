/**
 * POST / PATCH / DELETE /api/v1/clients/{id}/billing-profiles against a real database.
 *
 * The permission seam is mocked so each test states which permissions the caller holds; the service,
 * the shared rules, the SQL and the database's own default guard are the real ones.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';

const { granted } = vi.hoisted(() => ({ granted: new Set<string>() }));

vi.mock('@/lib/api/middleware/apiContextPermission', () => ({
  hasApiContextPermission: vi.fn(async (_context: unknown, resource: string, action: string) =>
    granted.has(`${resource}:${action}`)),
}));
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

let db: Knex;
let tenant: string;
let otherTenant: string;
let userId: string;
let clientId: string;
let otherClientId: string;

const rows = (name: string, tenantId = tenant) => tenantDb(db, tenantId).table(name);
const tenantRows = () => tenantDb(db, '__test_tenant_fixture__')
  .unscoped('tenants', 'test fixture creates tenant rows');
const context = (tenantId = tenant): any => ({ tenant: tenantId, userId });

function service(tenantId = tenant): ClientService {
  const instance = new ClientService();
  vi.spyOn(instance as any, 'getKnex').mockResolvedValue({ knex: db, tenant: tenantId });
  return instance;
}

async function seedTenant(): Promise<string> {
  const id = uuidv4();
  await tenantRows().insert({ tenant: id, client_name: `Profiles ${id.slice(0, 8)}`, email: `t-${id.slice(0, 8)}@example.com` });
  return id;
}

async function seedClient(tenantId = tenant): Promise<string> {
  const id = uuidv4();
  await rows('clients', tenantId).insert({ tenant: tenantId, client_id: id, client_name: `Client ${id.slice(0, 8)}` });
  return id;
}

async function seedLocation(ownerId: string, extra: Record<string, unknown> = {}): Promise<string> {
  const id = uuidv4();
  await rows('client_locations').insert({
    tenant, location_id: id, client_id: ownerId, address_line1: '1 Main St', city: 'Springfield',
    country_code: 'US', country_name: 'United States', ...extra,
  });
  return id;
}

async function seedContact(ownerId: string): Promise<string> {
  const id = uuidv4();
  await rows('contacts').insert({
    tenant, contact_name_id: id, client_id: ownerId, full_name: 'Pat Doe', email: `pat-${id.slice(0, 8)}@example.com`,
  });
  return id;
}

async function seedTemplate(tenantId = tenant): Promise<string> {
  const id = uuidv4();
  await rows('invoice_templates', tenantId).insert({ tenant: tenantId, template_id: id, name: 'Plain', version: 1, templateAst: {} });
  return id;
}

const defaults = () => rows('client_billing_profiles').where({ client_id: clientId, is_default: true }).pluck('billing_profile_id');

describe('client billing profile writes (real DB)', () => {
  beforeAll(async () => {
    db = await createTestDbConnection();
    tenant = await seedTenant();
    otherTenant = await seedTenant();
    userId = await createUser(db, tenant);
  });
  afterAll(async () => { await db?.destroy(); });
  beforeEach(async () => {
    granted.clear();
    for (const permission of ['client:read', 'client:update', 'billing:read', 'billing:update']) granted.add(permission);
    clientId = await seedClient();
    otherClientId = await seedClient();
  });

  it('creates a profile with its settings and leaves the provisioned default in place', async () => {
    const locationId = await seedLocation(clientId, { location_name: 'North' });
    const contactId = await seedContact(clientId);
    const templateId = await seedTemplate();
    const created = await service().createBillingProfile(clientId, {
      name: 'North Plant', bills_separately: true, bill_to_location_id: locationId, billing_contact_id: contactId,
      invoice_template_id: templateId, billing_email: 'ap@north.test', payment_terms: 'net_15', po_number: 'PO-1',
    }, context());

    expect(created).toMatchObject({
      client_id: clientId, name: 'North Plant', is_default: false, is_active: true, bills_separately: true,
      bill_to_location_name: 'North', billing_contact_name: 'Pat Doe', invoice_template_name: 'Plain',
      payment_terms: 'net_15', po_number: 'PO-1', tax_id_number: null, no_invoice_copies: false,
    });
    expect(await defaults()).toHaveLength(1);
    expect(await defaults()).not.toContain(created.billing_profile_id);
    expect(await rows('client_billing_profiles').where({ billing_profile_id: created.billing_profile_id }).first())
      .toMatchObject({ created_by: userId, updated_by: userId });
  });

  it('changes only the sent fields; null goes back to inheriting', async () => {
    const { billing_profile_id: id } = await service().createBillingProfile(
      clientId, { name: 'North', po_number: 'PO-1', billing_email: 'ap@north.test' }, context());
    const updated = await service().updateBillingProfile(clientId, id, { name: 'North 2', po_number: null }, context());
    expect(updated).toMatchObject({ name: 'North 2', po_number: null, billing_email: 'ap@north.test' });
  });

  it('keeps exactly one default through switches, refusals and restores', async () => {
    const api = service();
    const [original] = [...(await api.createBillingProfile(clientId, { name: 'A' }, context()).then(defaults))];
    const next = await api.createBillingProfile(clientId, { name: 'B' }, context());

    expect((await api.updateBillingProfile(clientId, next.billing_profile_id, { is_default: true }, context())).is_default).toBe(true);
    expect(await defaults()).toEqual([next.billing_profile_id]);

    const refuse = async (id: string, body: any) =>
      expect(api.updateBillingProfile(clientId, id, body, context())).rejects.toMatchObject({ statusCode: 409 });
    await refuse(next.billing_profile_id, { is_active: false });
    await refuse(next.billing_profile_id, { is_default: false });
    await expect(api.deleteBillingProfile(clientId, next.billing_profile_id, context())).rejects.toMatchObject({ statusCode: 409 });

    await api.updateBillingProfile(clientId, original, { is_active: false }, context());
    await refuse(original, { is_default: true });
    // Restoring and promoting in one call is not a contradiction.
    await api.updateBillingProfile(clientId, original, { is_default: true, is_active: true }, context());
    expect(await defaults()).toEqual([original]);
  });

  it('writes nothing when one field of a combined change is refused', async () => {
    const { billing_profile_id: id } = await service().createBillingProfile(clientId, { name: 'North' }, context());
    await expect(service().updateBillingProfile(
      clientId, id, { name: 'Changed', is_default: true, payment_terms: 'whenever' }, context(),
    )).rejects.toMatchObject({ statusCode: 400 });
    expect(await rows('client_billing_profiles').where({ billing_profile_id: id }).first())
      .toMatchObject({ name: 'North', is_default: false });
  });

  it('deletes an unused profile and refuses one in use, naming what uses it', async () => {
    const api = service();
    const unused = await api.createBillingProfile(clientId, { name: 'Unused' }, context());
    await api.deleteBillingProfile(clientId, unused.billing_profile_id, context());
    expect(await rows('client_billing_profiles').where({ billing_profile_id: unused.billing_profile_id }).first()).toBeUndefined();

    const used = await api.createBillingProfile(clientId, { name: 'Used' }, context());
    await seedLocation(clientId, { default_billing_profile_id: used.billing_profile_id });
    await expect(api.deleteBillingProfile(clientId, used.billing_profile_id, context())).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringContaining('is_active false'),
      details: { references: ['locations'] },
    });
  });

  it('404s another client, another tenant and an unknown client on every write', async () => {
    const { billing_profile_id: id } = await service().createBillingProfile(clientId, { name: 'North' }, context());
    const notFound = { statusCode: 404 };
    await expect(service().updateBillingProfile(otherClientId, id, { name: 'X' }, context())).rejects.toMatchObject(notFound);
    await expect(service().deleteBillingProfile(otherClientId, id, context())).rejects.toMatchObject(notFound);
    await expect(service(otherTenant).updateBillingProfile(clientId, id, { name: 'X' }, context(otherTenant))).rejects.toMatchObject(notFound);
    await expect(service(otherTenant).deleteBillingProfile(clientId, id, context(otherTenant))).rejects.toMatchObject(notFound);
    await expect(service().createBillingProfile(uuidv4(), { name: 'X' }, context())).rejects.toMatchObject(notFound);
    expect((await rows('client_billing_profiles').where({ billing_profile_id: id }).first()).name).toBe('North');
  });

  it('refuses a location, contact or template this client cannot use', async () => {
    const { billing_profile_id: id } = await service().createBillingProfile(clientId, { name: 'North' }, context());
    const foreign: Array<[string, any]> = [
      ['invalidBillToLocation', { bill_to_location_id: await seedLocation(otherClientId) }],
      ['invalidBillingContact', { billing_contact_id: await seedContact(otherClientId) }],
      ['invalidInvoiceTemplate', { invoice_template_id: await seedTemplate(otherTenant) }],
    ];
    for (const [code, body] of foreign) {
      const refusal = { statusCode: 400, details: { code } };
      await expect(service().updateBillingProfile(clientId, id, body, context())).rejects.toMatchObject(refusal);
      await expect(service().createBillingProfile(clientId, { name: 'X', ...body }, context())).rejects.toMatchObject(refusal);
    }
  });

  it('accepts a stored reference sent back unchanged after it stopped being valid', async () => {
    const { billing_profile_id: id } = await service().createBillingProfile(clientId, { name: 'North' }, context());
    const stale = uuidv4();
    await rows('client_billing_profiles').where({ billing_profile_id: id }).update({ billing_contact_id: stale });
    await expect(service().updateBillingProfile(clientId, id, { billing_contact_id: stale, po_number: 'PO-2' }, context()))
      .resolves.toMatchObject({ po_number: 'PO-2' });
  });

  it('needs billing:update for every write, with or without a billing setting, and stores nothing without it', async () => {
    const { billing_profile_id: id } = await service().createBillingProfile(clientId, { name: 'North' }, context());
    const stored = () => rows('client_billing_profiles').where({ client_id: clientId }).orderBy('billing_profile_id');
    const before = await stored();
    granted.delete('billing:update');
    const refused = [
      () => service().createBillingProfile(clientId, { name: 'South' }, context()),
      () => service().createBillingProfile(clientId, { name: 'South', po_number: null }, context()),
      () => service().updateBillingProfile(clientId, id, { name: 'Renamed' }, context()),
      () => service().updateBillingProfile(clientId, id, { is_default: true }, context()),
      () => service().updateBillingProfile(clientId, id, { is_active: false }, context()),
      () => service().updateBillingProfile(clientId, id, { bills_separately: true }, context()),
      () => service().deleteBillingProfile(clientId, id, context()),
    ];
    for (const write of refused) await expect(write()).rejects.toMatchObject({ statusCode: 403 });
    expect(await stored()).toEqual(before);

    granted.add('billing:update');
    await expect(service().updateBillingProfile(clientId, id, { name: 'Renamed' }, context()))
      .resolves.toMatchObject({ name: 'Renamed' });
    await expect(service().updateBillingProfile(clientId, id, { is_active: false }, context()))
      .resolves.toMatchObject({ is_active: false });
    await service().deleteBillingProfile(clientId, id, context());
    expect(await stored()).toHaveLength(before.length - 1);
  });

  it('leaves the billing settings out of every answer without billing:read', async () => {
    granted.delete('billing:read');
    const created = await service().createBillingProfile(clientId, { name: 'North', billing_email: 'ap@north.test' }, context());
    const read = await service().getBillingProfile(clientId, created.billing_profile_id, context());
    const listed = (await service().listBillingProfiles(clientId, context()))
      .find((profile) => profile.billing_profile_id === created.billing_profile_id);
    for (const profile of [created, read, listed]) {
      expect(Object.keys(profile!).sort()).toEqual([
        'billing_profile_id', 'bills_separately', 'client_id', 'created_at', 'is_active', 'is_default',
        'is_system_managed_default', 'name', 'updated_at',
      ]);
    }
  });
});
