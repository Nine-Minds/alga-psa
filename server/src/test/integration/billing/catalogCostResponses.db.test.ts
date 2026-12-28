/** @vitest-environment node */
import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { IProjectMaterial, ITicketMaterial, IUserWithRoles } from '@alga-psa/types';
import { runWithTenant, tenantDb } from '@alga-psa/db';
import { createAuthorizationBundle, createBundleAssignment, publishBundleRevision, upsertBundleRule } from '@alga-psa/authorization/bundles/service';
import { createTestDbConnection } from '../../../../test-utils/dbConfig';
import { createTestApiKey } from '../../e2e/utils/apiTestHelpers';
import { createContact, createTenant, createUser } from '../../../../test-utils/testDataFactory';
import * as billing from '@alga-psa/billing/actions/serviceActions';
import {
  getContractLineServicesWithConfigurations,
  getTemplateLineServicesWithConfigurations,
} from '@alga-psa/billing/actions/contractLineServiceActions';
import { getServices as integrationServices } from '@alga-psa/integrations/actions/serviceCatalogActions';
import { getServices as projectServices } from '@alga-psa/projects/actions/serviceCatalogActions';
import { getServices as schedulingServices } from '@alga-psa/scheduling/actions/serviceCatalogActions';
import { listProjectMaterials, searchServiceCatalogForPicker as projectPicker } from '@alga-psa/projects/actions/materialCatalogActions';
import { listTicketMaterials, searchServiceCatalogForPicker as ticketPicker } from '@alga-psa/tickets/actions/materialCatalogActions';
import { getCurrentUsage } from '@alga-psa/client-portal/actions/client-portal-actions/client-billing';
import * as serviceList from '@/app/api/v1/services/route';
import * as serviceDetail from '@/app/api/v1/services/[id]/route';
import * as productList from '@/app/api/v1/products/route';
import * as productDetail from '@/app/api/v1/products/[id]/route';
import { ProductCatalogService } from '@/lib/api/services/ProductCatalogService';

let db: Knex;
let tenant: string;
let reader: IUserWithRoles;
let editor: IUserWithRoles;
let creator: IUserWithRoles;
let portal: IUserWithRoles;
let scopedPrincipal: IUserWithRoles;

// Provide the verified identity at the session boundary. Role evaluation, tenant
// scoping, API-key authentication, catalog queries and serializers remain real.
const session = vi.hoisted(() => ({ user: undefined as IUserWithRoles | undefined }));
vi.unmock('@alga-psa/auth');
vi.mock('@alga-psa/auth/getCurrentUser', () => ({
  getCurrentUser: async () => session.user,
  getCurrentUserWithRevocationCheck: async () => session.user,
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/lib/api/rateLimit/enforce', () => ({ enforceApiRateLimit: async () => null }));
vi.mock('@alga-psa/event-bus/publishers', async (importOriginal) => ({
  ...await importOriginal<typeof import('@alga-psa/event-bus/publishers')>(),
  publishEvent: vi.fn(async () => undefined),
}));

const productId = randomUUID();
const serviceId = randomUUID();
const categoryId = randomUUID();
const serviceTypeId = randomUUID();
const lineId = randomUUID();
const projectId = randomUUID();
const ticketId = randomUUID();
const templateLineId = randomUUID();
const cost = 1234;
const sellingRate = 8900;
const costCurrency = 'CAD';
const sellingCurrency = 'USD';
const name = 'Catalog cost response fixture';
const table = (name: string) => tenantDb(db, tenant).table(name);
const serialize = <T,>(value: T): T => JSON.parse(JSON.stringify(value));
const restricted = { cost: null, cost_currency: null };
const allowed = { cost, cost_currency: costCurrency };

async function grant(userId: string, permissions: string[], client = false) {
  const roleId = randomUUID();
  const roleType = { msp: !client, client };
  await table('roles').insert({ tenant, role_id: roleId, role_name: roleId, ...roleType });
  await table('user_roles').insert({ tenant, user_id: userId, role_id: roleId });
  for (const permission of permissions) {
    const [resource, action] = permission.split(':');
    const existing = await table('permissions').where({ resource, action, ...roleType }).first('permission_id');
    const permissionId = existing?.permission_id ?? randomUUID();
    if (!existing) {
      await table('permissions').insert({ tenant, permission_id: permissionId, resource, action, ...roleType });
    }
    await table('role_permissions').insert({ tenant, role_id: roleId, permission_id: permissionId });
  }
}

async function actor(permissions: string[], contactId?: string): Promise<IUserWithRoles> {
  const userId = await createUser(db, tenant, contactId ? { user_type: 'client', contact_id: contactId } : {});
  await grant(userId, permissions, Boolean(contactId));
  const user = await table('users').where({ user_id: userId }).first();
  return { ...user, roles: [] };
}

async function apiKey(user: IUserWithRoles) {
  const key = await createTestApiKey(db, user.user_id, tenant);
  return { token: key.api_key, id: key.api_key_id };
}

type ApiKey = Awaited<ReturnType<typeof apiKey>>;
let readerKey: ApiKey;
let editorKey: ApiKey;
let creatorKey: ApiKey;
let scopedKey: ApiKey;

async function seedCatalog() {
  await table('service_types').insert({ tenant, id: serviceTypeId, name });
  await table('service_categories').insert({ tenant, category_id: categoryId, category_name: name });
  for (const [id, kind] of [[productId, 'product'], [serviceId, 'service']] as const) {
    await table('service_catalog').insert({
      tenant, service_id: id, service_name: name, item_kind: kind, cost, cost_currency: costCurrency,
      default_rate: sellingRate, billing_method: kind === 'product' ? 'usage' : 'fixed',
      custom_service_type_id: serviceTypeId, category_id: categoryId, unit_of_measure: 'each', is_active: true,
    });
    await table('service_prices').insert({ tenant, service_id: id, currency_code: sellingCurrency, rate: sellingRate });
  }
}

async function seedContract(clientId: string) {
  const contractId = randomUUID();
  const templateId = randomUUID();
  await table('contracts').insert({
    tenant, contract_id: contractId, contract_name: name, billing_frequency: 'monthly', currency_code: sellingCurrency,
  });
  await table('contract_lines').insert({
    tenant, contract_line_id: lineId, contract_id: contractId, contract_line_name: name,
    contract_line_type: 'Fixed', billing_frequency: 'monthly',
  });
  await table('client_contracts').insert({
    tenant, contract_id: contractId, client_id: clientId, start_date: '2020-01-01', is_active: true,
  });
  await table('contract_line_services').insert({ tenant, contract_line_id: lineId, service_id: productId, custom_rate: sellingRate });
  const configId = randomUUID();
  await table('contract_line_service_configuration').insert({
    tenant, config_id: configId, contract_line_id: lineId, service_id: productId, configuration_type: 'Fixed', quantity: 1,
  });
  await table('contract_line_service_fixed_config').insert({ tenant, config_id: configId, base_rate: sellingRate, base_rate_basis: 'per_unit' });
  await table('contract_templates').insert({
    tenant, template_id: templateId, template_name: name, default_billing_frequency: 'monthly',
    template_status: 'published', currency_code: sellingCurrency,
  });
  await table('contract_template_lines').insert({
    tenant, template_id: templateId, template_line_id: templateLineId, template_line_name: name,
    line_type: 'Fixed', billing_frequency: 'monthly',
  });
  await table('contract_template_line_services').insert({
    tenant, template_line_id: templateLineId, service_id: productId, quantity: 1, custom_rate: sellingRate,
  });
  const templateConfigId = randomUUID();
  await table('contract_template_line_service_configuration').insert({
    tenant, config_id: templateConfigId, template_line_id: templateLineId, service_id: productId,
    configuration_type: 'Fixed', quantity: 1,
  });
  await table('contract_template_line_service_fixed_config').insert({
    tenant, config_id: templateConfigId, base_rate: sellingRate,
  });
}

type CatalogResponseRow = { service_id: string; default_rate: unknown };

function assertRow(row: CatalogResponseRow | undefined | null, id: string, costs: typeof allowed | typeof restricted) {
  expect(row).toMatchObject({ service_id: id, ...costs });
  expect(Number(row?.default_rate)).toBe(sellingRate);
}

/** The shared catalog projections leave the cost columns out of the response for uncleared callers. */
function assertProjectedRow(row: CatalogResponseRow | undefined | null, id: string, canViewCost: boolean) {
  expect(row).toMatchObject({ service_id: id, ...(canViewCost ? allowed : {}) });
  expect(Number(row?.default_rate)).toBe(sellingRate);
  if (!canViewCost) {
    expect(row).not.toHaveProperty('cost');
    expect(row).not.toHaveProperty('cost_currency');
  }
}

function findRow<T extends { service_id: string }>(rows: T[], id = productId) {
  expect(Array.isArray(rows)).toBe(true);
  return rows.find((row) => row.service_id === id);
}


function request(path: string, key: ApiKey, method = 'GET', body?: object) {
  return new NextRequest(`http://localhost/api/v1/${path}`, {
    method,
    headers: { 'x-api-key': key.token, 'x-tenant-id': tenant, 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
}

async function responseData(response: Response, status = 200) {
  const json = await response.json();
  expect(response.status, JSON.stringify(json)).toBe(status);
  return json.data;
}

describe('serialized catalog costs on a migrated database', () => {
  beforeAll(async () => {
    db = await createTestDbConnection({ recreate: false, runSeeds: false });
    tenant = await createTenant(db, name);
    const clientId = randomUUID();
    await table('clients').insert({ tenant, client_id: clientId, client_name: name });
    const contactId = await createContact(db, tenant, clientId);
    const readGrants = ['billing:read', 'service:read', 'project:read', 'inventory:read', 'ticket:read'];
    reader = await actor(readGrants);
    editor = await actor([...readGrants, 'service:update']);
    creator = await actor(['service:create']);
    scopedPrincipal = await actor([...readGrants, 'service:update']);
    portal = await actor(['billing:read', 'service:update'], contactId);
    readerKey = await apiKey(reader);
    editorKey = await apiKey(editor);
    creatorKey = await apiKey(creator);
    scopedKey = await apiKey(editor);
    const bundle = await createAuthorizationBundle(db, { tenant, name: 'Restrict this key' });
    await upsertBundleRule(db, { tenant, ...bundle, resourceType: 'client', action: 'read', templateKey: 'client_portfolio' });
    await publishBundleRevision(db, { tenant, ...bundle, baseline: 'closed' });
    await createBundleAssignment(db, { tenant, bundleId: bundle.bundleId, targetType: 'api_key', targetId: scopedKey.id });
    await createBundleAssignment(db, {
      tenant, bundleId: bundle.bundleId, targetType: 'user', targetId: scopedPrincipal.user_id,
    });
    await seedCatalog();
    await seedContract(clientId);

    const statusId = randomUUID();
    await table('statuses').insert({ tenant, status_id: statusId, status_type: 'project', name: 'Active', order_number: 1 });
    await table('projects').insert({
      tenant, project_id: projectId, project_name: name, client_id: clientId,
      status: statusId, wbs_code: 'CATALOG-1', project_number: 'CATALOG-1',
    });
    await table('tickets').insert({ tenant, ticket_id: ticketId, ticket_number: 'CATALOG-1', title: name, client_id: clientId });
    const material = { tenant, client_id: clientId, service_id: productId, quantity: 1, rate: sellingRate, currency_code: sellingCurrency };
    await table('project_materials').insert({ ...material, project_id: projectId, billing_destination: 'next_project_invoice' });
    await table('ticket_materials').insert({ ...material, ticket_id: ticketId });
  }, 300_000);

  afterAll(async () => {
    await db?.destroy();
  });

  it('projects the live, auto-template and template-specific responses for each successive identity', async () => {
    for (const principal of [reader, editor, reader]) {
      session.user = principal;
      const expected = principal === editor ? allowed : restricted;
      for (const [response, id] of [
        [await getContractLineServicesWithConfigurations(lineId, 'live'), lineId],
        [await getContractLineServicesWithConfigurations(templateLineId), templateLineId],
        [await getTemplateLineServicesWithConfigurations(templateLineId), templateLineId],
      ] as const) {
        expect(Array.isArray(response)).toBe(true);
        if (!Array.isArray(response)) throw new Error(JSON.stringify(response));
        const fixture = serialize(response).find((entry) => entry.service.service_id === productId);
        expect(fixture?.configuration).toMatchObject({ contract_line_id: id, configuration_type: 'Fixed' });
        const rawCost = (await table('service_catalog').where({ service_id: productId }).first('cost')).cost;
        assertRow(fixture?.service, productId, principal === editor ? { ...allowed, cost: rawCost } : expected);
        expect(Number(fixture?.typeConfig && 'base_rate' in fixture.typeConfig && fixture.typeConfig.base_rate)).toBe(sellingRate);
      }
      expect(serialize(await billing.getServiceCatalogCostInfo([productId]))).toEqual({
        canViewCost: principal === editor,
        items: { [productId]: { default_rate: sellingRate, ...(principal === editor ? allowed : {}) } },
      });
      expect(serialize(await billing.getServiceCatalogRatesForCurrency([productId], sellingCurrency)))
        .toEqual({ [productId]: sellingRate });
    }
  });

  it('protects catalog lists, details and pickers while preserving selling-rate data', async () => {
    for (const principal of [editor, reader]) {
      session.user = principal;
      const canViewCost = principal === editor;
      const list = await billing.getServices(1, 25, { item_kind: 'product', search: name });
      const recoverable = await billing.getServicesRecoverable(1, 25, { item_kind: 'product', search: name });
      for (const result of [list, recoverable]) {
        expect(result).toMatchObject({ page: 1, pageSize: 25, totalCount: 1 });
        if (!('services' in result)) throw new Error(JSON.stringify(result));
        assertProjectedRow(findRow(serialize(result.services)), productId, canViewCost);
      }
      const detail = await billing.getServiceById(productId);
      if (!detail || !('service_id' in detail)) throw new Error(JSON.stringify(detail));
      assertProjectedRow(serialize(detail), productId, canViewCost);
      const category = await billing.getServicesByCategory(categoryId);
      if (!Array.isArray(category)) throw new Error(JSON.stringify(category));
      assertProjectedRow(findRow(serialize(category)), productId, canViewCost);

      for (const action of [integrationServices, projectServices, schedulingServices]) {
        const response = await action();
        const row = findRow(serialize(response.services), serviceId);
        expect(row).toMatchObject({ service_id: serviceId, service_name: name });
        for (const field of ['cost', 'cost_currency', 'default_rate']) expect(row).not.toHaveProperty(field);
      }
      for (const [result, field] of [
        [await billing.searchServiceCatalogForPicker({ currency_code: sellingCurrency }), 'currency_rate'],
        [await projectPicker(), 'default_rate'],
        [await ticketPicker(), 'default_rate'],
      ] as const) {
        if (!('items' in result)) throw new Error(JSON.stringify(result));
        const fixture = findRow(serialize(result.items));
        assertProjectedRow(fixture, productId, canViewCost);
        expect(fixture).toHaveProperty(field, sellingRate);
      }
    }
  });

  it('projects the live catalog cost aliases on project and ticket materials', async () => {
    for (const principal of [reader, editor]) {
      session.user = principal;
      for (const result of [await listProjectMaterials(projectId), await listTicketMaterials(ticketId)]) {
        if (!Array.isArray(result)) throw new Error(JSON.stringify(result));
        const fixture = findRow<IProjectMaterial | ITicketMaterial>(serialize(result));
        expect(fixture).toMatchObject({ service_id: productId });
        if (principal === editor) {
          expect(fixture).toMatchObject({ catalog_unit_cost: String(cost), catalog_cost_currency: costCurrency });
        } else {
          expect(fixture).not.toHaveProperty('catalog_unit_cost');
          expect(fixture).not.toHaveProperty('catalog_cost_currency');
        }
        expect(Number(fixture?.rate)).toBe(sellingRate);
      }
    }
  });

  it('allows create-only writes while redacting both action responses', async () => {
    session.user = creator;
    const input = {
      service_name: 'New catalog item', custom_service_type_id: serviceTypeId, item_kind: 'product' as const,
      billing_method: 'usage' as const, category_id: null, unit_of_measure: 'each', cost, cost_currency: costCurrency, default_rate: sellingRate,
    };
    for (const response of [
      await billing.createService(input),
      await billing.createServiceWithPricing(input, [{ currency_code: sellingCurrency, rate: sellingRate }]),
    ]) {
      if (!('service_id' in response)) throw new Error(JSON.stringify(response));
      assertRow(serialize(response), response.service_id, restricted);
      const stored = await table('service_catalog').where({ service_id: response.service_id }).first();
      expect(Number(stored?.cost)).toBe(cost);
      expect(stored?.cost_currency).toBe(costCurrency);
    }
  });

  it('protects REST lists and details even when cost fields are requested explicitly', async () => {
    for (const [key, expected] of [[editorKey, allowed], [readerKey, restricted], [scopedKey, restricted], [editorKey, allowed]] as const) {
      for (const [resource, id] of [['services', serviceId], ['products', productId]] as const) {
        const product = resource === 'products';
        const query = 'fields=service_id,default_rate,cost,cost_currency,prices';
        const results = await responseData(await (product ? productList : serviceList).GET(request(`${resource}?${query}`, key)));
        assertRow(findRow<CatalogResponseRow>(results, id), id, expected);
        const req = request(`${resource}/${id}?${query}`, key);
        const response = product ? await productDetail.GET(req, { params: Promise.resolve({ id }) }) : await serviceDetail.GET(req);
        const detail = await responseData(response);
        assertRow(detail, id, expected);
        expect(detail.prices).toEqual([expect.objectContaining({ currency_code: sellingCurrency })]);
        expect(Number(detail.prices[0].rate)).toBe(sellingRate);
        expect(detail).not.toHaveProperty('service_name');
      }
    }
  });

  it('intersects delegated permissions and preserves an authorized zero-cost update', async () => {
    const delegated = new ProductCatalogService();
    const context = { tenant, userId: editor.user_id, user: editor, viaPrincipalUserId: reader.user_id };
    assertRow(serialize(await runWithTenant(tenant, () => delegated.getById(productId, context))), productId, restricted);
    const inverse = { tenant, userId: reader.user_id, user: reader, viaPrincipalUserId: editor.user_id };
    assertRow(serialize(await runWithTenant(tenant, () => delegated.getById(productId, inverse))), productId, restricted);
    const scopedDelegation = { ...context, viaPrincipalUserId: scopedPrincipal.user_id };
    assertRow(serialize(await runWithTenant(tenant, () => delegated.getById(productId, scopedDelegation))), productId, restricted);

    const newId = randomUUID();
    for (const [resource, routes] of [['services', serviceList], ['products', productList]] as const) {
      const body = {
        service_name: `Created item ${newId}`, custom_service_type_id: serviceTypeId,
        item_kind: resource === 'products' ? 'product' : 'service',
        billing_method: 'usage', unit_of_measure: 'each', cost, cost_currency: costCurrency,
        prices: [{ currency_code: sellingCurrency, rate: sellingRate }],
      };
      const created = await responseData(await routes.POST(request(resource, creatorKey, 'POST', body)), 201);
      assertRow(created, created.service_id, restricted);
      const isProduct = resource === 'products';
      const id = isProduct ? created.service_id : serviceId;
      const update = request(`${resource}/${id}`, editorKey, 'PUT',
        isProduct ? { cost: 0, cost_currency: costCurrency } : { description: 'Updated service description' },
      );
      const response = resource === 'products'
        ? await productDetail.PUT(update, { params: Promise.resolve({ id }) })
        : await serviceDetail.PUT(update);
      assertRow(await responseData(response), id, isProduct ? { cost: 0, cost_currency: costCurrency } : allowed);
    }
  });

  it('omits the cost pair in portal usage and closes the shared catalog actions to portal principals', async () => {
    session.user = portal;
    const usage = serialize(await getCurrentUsage());
    if (!('services' in usage)) throw new Error(JSON.stringify(usage));
    const row = findRow(usage.services);
    expect(row).toMatchObject({ service_id: productId, service_name: name });
    expect(row).not.toHaveProperty('cost');
    expect(row).not.toHaveProperty('cost_currency');
    expect(serialize(await billing.getServiceCatalogCostInfo([productId]))).toEqual({ canViewCost: false, items: {} });
    expect(await projectPicker()).toEqual({ items: [], totalCount: 0 });
    expect(await ticketPicker()).toEqual({ items: [], totalCount: 0 });
  });
});
