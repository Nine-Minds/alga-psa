import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const state = vi.hoisted(() => ({ decision: { allowed: true, redactedFields: [] as string[] }, items: [] as Record<string, any>[], versions: [] as Record<string, any>[] }));
const authorizeResource = vi.hoisted(() => vi.fn(async () => state.decision));
vi.mock('@alga-psa/authorization/quoteActionAuthorization', () => ({
  createQuoteActionAuthorizer: () => (action: string) => authorizeResource({ resource: { type: 'billing', action } }),
}));
vi.mock('@/lib/api/middleware/apiContextPermission', () => ({ hasApiContextPermission: async () => true }));
vi.mock('@alga-psa/authorization/subject', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/authorization/subject')>()),
  resolveAuthorizationSubject: vi.fn(async (_knex: unknown, input: any) => ({
    tenant: input.tenant, userId: input.user?.user_id ?? '', userType: 'internal',
    roleIds: [], teamIds: [], managedUserIds: [], portfolioClientIds: [],
    ...(input.apiKeyId ? { apiKeyId: input.apiKeyId } : {}),
  })),
}));
vi.mock('@/lib/db', () => ({ runWithTenant: vi.fn(async (_tenant: string, callback: () => Promise<any>) => callback()) }));
vi.mock('@/lib/db/db', () => ({ getConnection: vi.fn(async () => ({})) }));
vi.mock('@/lib/api/services/QuoteService', () => ({ QuoteService: class {} }));

import { ApiQuoteController } from '@/lib/api/controllers/ApiQuoteController';
const request = () => new NextRequest('http://localhost/api/v1/quotes/q1/items');
function controller() {
  const instance = new ApiQuoteController() as any;
  instance.authenticate = async () => ({ context: { tenant: 'tenant-1', user: { user_id: 'u1' }, apiKeyId: 'key' } });
  instance.checkPermission = async () => undefined;
  instance.extractIdFromPath = async () => 'q1';
  instance.quoteService = {
    getById: async () => ({ quote_id: 'q1', quote_number: 'Q-1', client_id: 'c1', client_name: 'Secret client' }),
    listItems: async () => state.items,
    listVersions: async () => state.versions,
    getConversionPreview: async () => ({
      quote_id: 'q1',
      available_actions: ['contract'],
      contract_items: [{ description: 'Confidential service', unit_price: 500 }],
      contract_discounts: [{ amount: 10 }],
      contract_monthly_before_discounts: 500,
      contract_monthly_total: 490,
      contract_blocked_item_description: 'Confidential service',
      invoice_items: [],
      sales_order_items: [],
      excluded_items: [],
    }),
  };
  return instance;
}
beforeEach(() => {
  state.decision = { allowed: true, redactedFields: ['quotes.client_name'] };
  state.items = [{ quote_id: 'q1', item_id: 'i1', description: 'Line', client_name: 'Secret client' }];
  state.versions = [{ quote_id: 'q1', version: 2, quote_number: 'Q-1', client_name: 'Secret client' }];
});

describe('quote child read responses', () => {
  it('projects list items and versions through the parent quote decision', async () => {
    const instance = controller();
    for (const response of [await instance.listItems()(request()), await instance.listVersions()(request())]) {
      const body = await response.json();
      expect(body.data[0].client_name).toBeNull();
      expect(body.data[0]).toHaveProperty('quote_id', 'q1');
    }
  });

  it('suppresses item output when the parent hides quote items or its identifier', async () => {
    state.decision = { allowed: true, redactedFields: ['quotes.quote_items'] };
    const items = await controller().listItems()(request());
    expect((await items.json()).data).toEqual([]);
    state.decision = { allowed: true, redactedFields: ['values.quote_id'] };
    const versions = await controller().listVersions()(request());
    expect(versions.status).toBe(404);
  });

  it('suppresses quote-derived preview lines when the quote item resource is hidden', async () => {
    state.decision = { allowed: true, redactedFields: ['quote_items'] };
    const response = await controller().conversionPreview()(request());
    expect(response.status).toBe(200);
    const data = (await response.json()).data;
    expect(data.contract_items).toEqual([]);
    expect(data.contract_discounts).toEqual([]);
    expect(data.contract_monthly_total).toBeNull();
    expect(JSON.stringify(data)).not.toContain('Confidential service');
  });

  it('projects alternate preview lines under quote_items.description redactions', async () => {
    state.decision = { allowed: true, redactedFields: ['quotes.quote_items.description'] };
    const response = await controller().conversionPreview()(request());
    expect(response.status).toBe(200);
    const data = (await response.json()).data;
    expect(data.contract_items[0]).not.toHaveProperty('description');
    expect(data.contract_blocked_item_description).toBeNull();
    expect(data.contract_monthly_total).toBe(490);
    expect(JSON.stringify(data)).not.toContain('Confidential service');
  });

  it('nulls preview calculations that depend on hidden unit prices', async () => {
    state.decision = { allowed: true, redactedFields: ['values.unit_price'] };
    const response = await controller().conversionPreview()(request());
    expect(response.status).toBe(200);
    const data = (await response.json()).data;
    expect(data.contract_items[0]).not.toHaveProperty('unit_price');
    expect(data.contract_discounts[0].amount).toBeNull();
    expect(data.contract_monthly_before_discounts).toBeNull();
    expect(data.contract_monthly_total).toBeNull();
  });

  it('preserves unrestricted conversion previews', async () => {
    state.decision = { allowed: true, redactedFields: [] };
    const response = await controller().conversionPreview()(request());
    expect(response.status).toBe(200);
    expect((await response.json()).data).toMatchObject({
      contract_items: [{ description: 'Confidential service', unit_price: 500 }],
      contract_monthly_total: 490,
    });
  });
});

describe('quote create response', () => {
  const createRequest = (body: Record<string, unknown>) =>
    new NextRequest('http://localhost/api/v1/quotes', { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } });
  const createdQuote = { quote_id: 'q-new', quote_number: 'Q-9', client_id: 'c1', client_name: 'Secret client', status: 'draft', created_by: 'u1' };
  function creatingController(onCreate: (data: any) => void = () => undefined) {
    const instance = controller();
    instance.runWithApiKeyContext = async (_req: unknown, callback: () => Promise<any>) => callback();
    instance.quoteService.create = async (data: any) => { onCreate(data); return { ...createdQuote }; };
    return instance;
  }

  it('projects the created quote through the caller\'s read decision', async () => {
    authorizeResource.mockClear();
    let persisted: any;
    const response = await creatingController((data) => { persisted = data; })
      .create()(createRequest({ client_id: '00000000-0000-4000-8000-000000000001', title: 'New', quote_date: '2026-11-14', valid_until: '2026-12-14', notes: 'n', terms: 't' }));
    expect(response.status).toBe(201);
    const data = (await response.json()).data;
    expect(data).toHaveProperty('quote_id', 'q-new');
    expect(data.client_name).toBeNull();
    expect(authorizeResource).toHaveBeenCalledWith(expect.objectContaining({ resource: { type: 'billing', action: 'read' } }));
    expect(persisted).toMatchObject({ internal_notes: 'n', terms_and_conditions: 't' });
  });

  it('answers 201 with no record when the read decision denies the created quote', async () => {
    state.decision = { allowed: false, redactedFields: [] };
    const response = await creatingController()
      .create()(createRequest({ client_id: '00000000-0000-4000-8000-000000000001', title: 'New', quote_date: '2026-11-14', valid_until: '2026-12-14' }));
    expect(response.status).toBe(201);
    const body = await response.json();
    expect(body.data).toBeNull();
    expect(JSON.stringify(body)).not.toContain('Secret client');
  });
});

describe('ordered quote import response', () => {
  const body = {
    source: { system: 'salesbuildr', external_quote_id: 'x-1' },
    client_id: '11111111-1111-4111-8111-111111111111',
    currency_code: 'USD',
    title: 'Import',
    accepted_at: '2026-12-10T15:00:00Z',
    accepted_by: { name: 'Dana' },
    lines: [{ service_id: '22222222-2222-4222-8222-222222222222', description: 'Item', quantity: 1, unit_price: 500 }],
  };
  const imported = {
    outcome: 'imported', complete: true, content_differs: false, options_differ: false,
    source: { system: 'salesbuildr', external_quote_id: 'x-1', external_number: null, url: null },
    quote: { quote_id: 'q1', quote_number: 'Q-1', status: 'accepted', currency_code: 'USD', subtotal: 500, discount_total: 0, tax: 0, total_amount: 500 },
    products_created: [{ line: 0, service_id: 's1', name: 'Item', sku: null, needs: 'catalog_price', quoted_unit_price: 500, currency_code: 'USD' }],
    materials: [{ material_id: 'm1', quote_item_id: 'i1', service_id: 's1', quantity: 1, rate: 500, parent_type: 'ticket', parent_id: 't1' }],
    contract: null, sales_order: null, opportunity: null, steps: {},
    not_converted: [{ line: 0, quote_item_id: 'i1', description: 'Confidential', code: 'not_requested', reason: 'Not asked for' }],
    warnings: [],
  };
  async function importAs(result: Record<string, unknown> = imported) {
    const instance = controller();
    instance.runWithApiKeyContext = async (_req: unknown, callback: () => Promise<any>) => callback();
    instance.quoteService.importOrdered = async () => result;
    const response = await instance.importOrdered()(new NextRequest('http://localhost/api/v1/quotes/import-ordered', {
      method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' },
    }));
    return { status: response.status, data: (await response.json()).data };
  }

  it('returns the full result to an unrestricted caller, 201 first and 200 on a repeat', async () => {
    state.decision = { allowed: true, redactedFields: [] };
    expect(await importAs()).toEqual({ status: 201, data: imported });
    expect((await importAs({ ...imported, outcome: 'already_imported' })).status).toBe(200);
  });

  it('hides line prices and descriptions the caller may not see on the quote', async () => {
    state.decision = { allowed: true, redactedFields: ['quote_items.unit_price', 'quote_items.description'] };
    const { data } = await importAs();
    expect(data.products_created[0]).toMatchObject({ service_id: 's1', quoted_unit_price: null });
    expect(data.materials[0]).toMatchObject({ material_id: 'm1', rate: null });
    expect(data.not_converted[0]).toMatchObject({ code: 'not_requested', description: null });
    expect(JSON.stringify(data)).not.toContain('Confidential');
  });

  it('says only that the import happened when the caller may not read the quote, so it is not retried', async () => {
    state.decision = { allowed: false, redactedFields: [] };
    expect(await importAs()).toEqual({
      status: 201,
      data: { outcome: 'imported', complete: true, content_differs: false, options_differ: false, quote: null },
    });
  });
});

describe('T006 quote mutation projections', () => {
  const id = '00000000-0000-4000-8000-000000000001';
  const quote = {
    quote_id: id, client_id: 'c1', internal_notes: 'Private quote note',
    quote_items: [{ quote_item_id: id, description: 'Visible line', cost: 50 }],
    converted_contract_id: id,
  };
  const line = { quote_item_id: id, description: 'Visible line', cost: 50 };
  const cases = [
    { route: 'update', service: 'update', method: 'PUT', body: { title: 'Updated' }, result: quote },
    { route: 'approve', service: 'approve', method: 'POST', result: quote },
    { route: 'send', service: 'send', method: 'POST', result: quote },
    { route: 'resend', service: 'resend', method: 'POST', result: quote },
    { route: 'remind', service: 'sendReminder', method: 'POST', result: quote },
    { route: 'archive', service: 'archive', method: 'POST', result: quote },
    { route: 'cancel', service: 'cancel', method: 'POST', result: quote },
    { route: 'submitForApproval', service: 'submitForApproval', method: 'POST', result: quote },
    { route: 'requestChanges', service: 'requestChanges', method: 'POST', body: { reason: 'Revise' }, result: quote },
    { route: 'createRevision', service: 'createRevision', method: 'POST', result: quote },
    { route: 'addItem', service: 'addItem', method: 'POST', body: { description: 'Added', quantity: 1, unit_price: 50 }, result: line },
    { route: 'updateItem', service: 'updateItem', method: 'PUT', body: { description: 'Updated' }, result: line },
    { route: 'reorderItems', service: 'reorderItems', method: 'POST', body: { item_ids: [id] }, result: [line] },
    { route: 'convert', service: 'convert', method: 'POST', body: { conversion_type: 'contract' }, result: { contract_id: id } },
  ];

  it.each(cases)('projects the $route response from a fresh read decision', async ({ route, service, method, body, result }) => {
    const instance = controller();
    const request = () => new NextRequest(`http://localhost/api/v1/quotes/${id}`, {
      method,
      ...(body && { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
    });
    instance.authenticate = async (req: any) => {
      req.context = { tenant: 'tenant-1', user: { user_id: 'u1' }, apiKeyId: 'key' };
      req.params = Promise.resolve({ id, itemId: id });
      return req;
    };
    instance.quoteService.getById = vi.fn(async () => quote);
    instance.quoteService[service] = vi.fn(async () => result);
    instance.service[service] = instance.quoteService[service];
    state.decision = { allowed: true, redactedFields: ['internal_notes', 'internal_cost', 'converted_contract_id'] };
    const allowed = await instance[route]()(request());
    expect(allowed.status).toBeLessThan(300);
    const projected = (await allowed.json()).data;
    expect(JSON.stringify(projected)).not.toMatch(/Private quote note|"cost":50/);
    if (route === 'convert') expect(projected).toEqual({ contract_id: null });

    state.decision = { allowed: false, redactedFields: [] };
    const denied = await instance[route]()(request());
    expect(denied.status).toBeLessThan(300);
    expect((await denied.json()).data).toBeNull();
    expect(instance.quoteService[service]).toHaveBeenCalledTimes(2);
  });
});

describe('tax area changes on a client change (alga-2026-0003921)', () => {
  const changes = {
    changed: [{ quote_item_id: 'i1', from: 'US-NY', to: 'US-CA' }],
    kept: [{ quote_item_id: 'i2', tax_region: 'US-TX' }],
  };
  const activity = {
    activity_id: 'a1',
    description: 'Tax areas matched to the new client',
    metadata: { tax_area_changes: changes, cleared_locations: [{ quote_item_id: 'i1', location_id: 'loc-old' }] },
  };

  async function updated(redactedFields: string[]) {
    state.decision = { allowed: true, redactedFields };
    const instance = controller();
    instance.validateData = async () => ({});
    instance.service = {
      update: async () => ({ quote_id: 'q1', quote_number: 'Q-1', tax_area_changes: changes, quote_activities: [activity] }),
    };
    const response = await instance.update()(new NextRequest('http://localhost/api/v1/quotes/q1', { method: 'PUT' }));
    expect(response.status).toBe(200);
    return (await response.json()).data;
  }

  it('returns the report to a caller with nothing hidden', async () => {
    const data = await updated([]);
    expect(data.tax_area_changes).toEqual(changes);
    expect(data.quote_activities).toEqual([activity]);
  });

  it('nulls the areas when the line tax region is hidden, in the report and in the audit row', async () => {
    const data = await updated(['quote_items.tax_region']);
    expect(data.tax_area_changes).toEqual({
      changed: [{ quote_item_id: 'i1', from: null, to: null }],
      kept: [{ quote_item_id: 'i2', tax_region: null }],
    });
    expect(JSON.stringify(data)).not.toMatch(/US-(NY|CA|TX)/);
    expect(JSON.stringify(data)).toContain('loc-old');
  });

  it('names no line when the quote lines are hidden', async () => {
    const data = await updated(['quotes.quote_items']);
    expect(data.tax_area_changes).toEqual({ changed: [], kept: [] });
    expect(JSON.stringify(data)).not.toMatch(/US-(NY|CA|TX)|loc-old/);
  });
});
