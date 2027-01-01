import { beforeEach, describe, expect, it, vi } from 'vitest';

const createTenantKnex = vi.fn();
const withTransactionSpy = vi.fn();
const hasPermission = vi.fn();
const hasCommercialReadPermission = vi.fn();
const serviceModel = vi.hoisted(() => ({
  getPrices: vi.fn(),
  getPrice: vi.fn(),
  validateCurrencyPrices: vi.fn(),
}));

class ListQuery {
  private readonly selected: string[] = [];
  constructor(private readonly rows: Array<Record<string, unknown>>) {}
  clone() { return new ListQuery(this.rows); }
  where() { return this; }
  andWhere(arg?: unknown) { if (typeof arg === 'function') arg(this); return this; }
  whereIn() { return this; }
  whereILike() { return this; }
  orWhereILike() { return this; }
  leftJoin() { return this; }
  modify() { return this; }
  distinct() { return this; }
  select(...fields: string[]) {
    this.selected.push(...fields.flat().map((field) => field.replace(/^sc\./, '').replace(/^.* as /, '')));
    return this;
  }
  orderBy() { return this; }
  limit() { return this; }
  offset() { return this; }
  count() { return this; }
  first() { return Promise.resolve({ count: String(this.rows.length) }); }
  then<T1 = unknown, T2 = never>(
    onfulfilled?: ((value: Array<Record<string, unknown>>) => T1 | PromiseLike<T1>) | null,
    onrejected?: ((reason: unknown) => T2 | PromiseLike<T2>) | null,
  ) {
    const rows = this.selected.length && !this.selected.includes('*')
      ? this.rows.map((row) => Object.fromEntries(Object.entries(row).filter(([column]) => this.selected.includes(column))))
      : this.rows;
    return Promise.resolve(rows).then(onfulfilled, onrejected);
  }
}

let listRows: Array<Record<string, unknown>>;
let trx: any;

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));

vi.mock('@alga-psa/db', () => ({
  createTenantKnex: (...args: unknown[]) => createTenantKnex(...args),
  withTransaction: async (_knex: unknown, fn: (t: unknown) => unknown) => {
    withTransactionSpy();
    return fn(trx);
  },
  tenantDb: () => ({
    table: (name: string) => new ListQuery(name === 'service_catalog as sc' ? listRows : []),
    tenantJoin: (query: unknown) => query,
  }),
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth:
    (fn: (...args: any[]) => unknown) =>
    (...args: any[]) =>
      fn({ user_id: 'user-1', user_type: 'internal' }, { tenant: 'tenant-1' }, ...args),
}));

vi.mock('@alga-psa/auth/rbac', () => ({
  hasPermission: (...args: unknown[]) => hasPermission(...args),
}));

vi.mock('@alga-psa/authorization/rbac', () => ({
  hasPermission: (...args: unknown[]) => hasPermission(...args),
}));

vi.mock('@alga-psa/auth/lib/commercialAccess', () => ({
  hasCommercialReadPermission: (...args: unknown[]) => hasCommercialReadPermission(...args),
  COMMERCIAL_READ_DENIED_MESSAGE: 'Permission denied: commercial read',
}));

vi.mock('../src/models/service', () => ({
  default: serviceModel,
  parseServiceReadRows: (rows: Array<Record<string, unknown>>) => rows,
  serviceSchema: { parse: (value: unknown) => value },
  splitServicePricesByEffectiveDate: () => ({ current: [], scheduled: [] }),
}));

vi.mock('../src/lib/catalog/priceBooks', () => ({
  activateDuePriceBookItems: vi.fn(async () => 0),
  onlyPublishedPriceBookRows: (builder: unknown) => builder,
}));

vi.mock('../src/lib/catalog/publishedPriceBookRows', () => ({
  latestEffectivePriceRowsIncludingRetiredByCurrency: () => new Map(),
  priceBookCreatedCatalogItemIds: async () => new Set(),
  primaryCurrencyFromEffectiveRows: () => null,
  publishedServicePriceRows: () => new ListQuery([]),
}));

vi.mock('../src/lib/catalog/tenantDefaultCurrency', () => ({
  getEffectiveTenantDefaultCurrency: async () => 'USD',
}));

const row = () => ({ service_id: 'product-1', service_name: 'Router', cost: 900, cost_currency: 'USD' });

const denyUpdateOnly = () =>
  hasPermission.mockImplementation(async (_user: unknown, resource: string, action: string) =>
    !(resource === 'service' && action === 'update'));

describe('sibling service catalog readers: authorization and cost masking', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    listRows = [row()];
    trx = { raw: (sql: string) => sql };
    createTenantKnex.mockResolvedValue({ knex: {} });
    hasCommercialReadPermission.mockResolvedValue(true);
    hasPermission.mockResolvedValue(true);
    serviceModel.getPrices.mockResolvedValue([{ service_id: 'product-1', currency_code: 'USD', rate: 100 }]);
    serviceModel.getPrice.mockResolvedValue({ service_id: 'product-1', currency_code: 'USD', rate: 100 });
  });

  const denied: Array<[string, (m: any) => Promise<unknown>]> = [
    ['getServiceById', (m) => m.getServiceById('product-1')],
    ['getServicesByCategory', (m) => m.getServicesByCategory('cat-1')],
    ['getServiceCatalogRatesForCurrency', (m) => m.getServiceCatalogRatesForCurrency(['product-1'], 'USD')],
    ['getServicePrices', (m) => m.getServicePrices('product-1')],
    ['getServicePrice', (m) => m.getServicePrice('product-1', 'USD')],
    ['getServiceCatalogCostInfo', (m) => m.getServiceCatalogCostInfo(['product-1'])],
    ['getServiceCatalogCostInfo with no ids', (m) => m.getServiceCatalogCostInfo([])],
    ['validateServiceCurrencyPrices', (m) => m.validateServiceCurrencyPrices(['product-1'], 'EUR')],
  ];

  it.each(denied)('%s returns a permission error and runs no query when commercial read is denied', async (_name, call) => {
    hasCommercialReadPermission.mockResolvedValue(false);
    const mod = await import('../src/actions/serviceActions');

    const result = await call(mod);

    expect(result).toMatchObject({ permissionError: 'Permission denied: commercial read' });
    expect(createTenantKnex).not.toHaveBeenCalled();
    expect(withTransactionSpy).not.toHaveBeenCalled();
    expect(serviceModel.getPrices).not.toHaveBeenCalled();
    expect(serviceModel.getPrice).not.toHaveBeenCalled();
    expect(serviceModel.validateCurrencyPrices).not.toHaveBeenCalled();
  });

  it('refuses the detail selector to a billing-only principal before reading the catalog', async () => {
    hasPermission.mockImplementation(async (_user, resource, action) => resource === 'billing' && action === 'read');
    const { getServices } = await import('../src/actions/serviceActions');
    expect(await getServices(1, 10)).toMatchObject({ permissionError: 'Permission denied: service read required' });
  });

  const readers: Array<[string, (m: any) => Promise<any>]> = [
    ['getServices', async (m) => (await m.getServices(1, 10)).services[0]],
    ['getServiceById', (m) => m.getServiceById('product-1')],
    ['getServicesByCategory', async (m) => (await m.getServicesByCategory('cat-1'))[0]],
  ];

  it.each(readers)('%s omits cost and cost_currency without service:update', async (_name, read) => {
    denyUpdateOnly();
    const mod = await import('../src/actions/serviceActions');

    const service = await read(mod);

    expect(service.service_name).toBe('Router');
    expect(service).not.toHaveProperty('cost');
    expect(service).not.toHaveProperty('cost_currency');
    expect(hasPermission).toHaveBeenCalledWith(expect.anything(), 'service', 'update', trx);
  });

  it.each(readers)('%s returns real cost and cost_currency with service:update', async (_name, read) => {
    const mod = await import('../src/actions/serviceActions');

    const service = await read(mod);

    expect(service.cost).toBe(900);
    expect(service.cost_currency).toBe('USD');
  });
});
