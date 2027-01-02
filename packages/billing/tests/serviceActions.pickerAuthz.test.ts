import { beforeEach, describe, expect, it, vi } from 'vitest';

type Search = { column: string; value: string };

class PickerQuery {
  private countMode = false;
  private selected: string[] = [];

  constructor(
    private readonly state: {
      rows: Array<Record<string, unknown>>;
      searches: Search[];
      selected: string[];
    },
  ) {}

  clone() {
    return new PickerQuery(this.state);
  }

  andWhere(columnOrCallback: string | ((query: PickerQuery) => void), _value?: unknown) {
    if (typeof columnOrCallback === 'function') columnOrCallback(this);
    return this;
  }

  whereIn() { return this; }
  where(columnOrCallback: unknown) {
    if (typeof columnOrCallback === 'function') columnOrCallback(this);
    return this;
  }
  modify() { return this; }
  distinct() { return this; }
  pluck(column: string) { return Promise.resolve(this.state.rows.map((row) => row[column])); }

  whereILike(column: string, value: string) {
    this.state.searches.push({ column, value });
    return this;
  }

  orWhereILike(column: string, value: string) {
    this.state.searches.push({ column, value });
    return this;
  }

  count() {
    this.countMode = true;
    return this;
  }

  first() {
    return Promise.resolve(
      this.countMode ? { count: String(this.state.rows.length) } : this.state.rows[0],
    );
  }

  select(...args: unknown[]) {
    for (const arg of args.flat()) {
      if (typeof arg !== 'string') continue;
      this.state.selected.push(arg);
      this.selected.push(arg.replace(/^sc\./, '').replace(/^.* as /, ''));
    }
    return this;
  }

  orderBy() { return this; }
  limit() { return this; }
  offset() { return this; }

  then<TResult1 = Array<Record<string, unknown>>, TResult2 = never>(
    onfulfilled?: ((value: Array<Record<string, unknown>>) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): Promise<TResult1 | TResult2> {
    const rows = this.selected.length ? this.state.rows.map((row) =>
      Object.fromEntries(Object.entries(row).filter(([key]) => this.selected.includes(key)))) : this.state.rows;
    return Promise.resolve(rows).then(onfulfilled, onrejected);
  }
}

const createTenantKnex = vi.fn();
const withTransactionSpy = vi.fn();
const hasPermission = vi.fn();
const hasCommercialReadPermission = vi.fn();
let currentTrx: unknown;
let currentUserType: 'internal' | 'client';
let currentState: {
  rows: Array<Record<string, unknown>>;
  searches: Search[];
  selected: string[];
};

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));

vi.mock('@alga-psa/db', () => ({
  createTenantKnex: (...args: unknown[]) => createTenantKnex(...args),
  withTransaction: async (_knex: unknown, fn: (trx: unknown) => unknown) => {
    withTransactionSpy();
    return fn(currentTrx);
  },
  tenantDb: () => ({
    table: (table: string) => new PickerQuery(
      ['service_prices', 'product_inventory_settings'].includes(table) ? { ...currentState, rows: [] } : currentState,
    ),
    tenantJoin: (query: unknown) => query,
  }),
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth:
    (fn: (...args: any[]) => unknown) =>
    (...args: any[]) =>
      fn({ user_id: 'user-1', user_type: currentUserType }, { tenant: 'tenant-1' }, ...args),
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

vi.mock('../src/lib/catalog/priceBooks', () => ({
  activateDuePriceBookItems: vi.fn(async () => 0),
}));

vi.mock('../src/lib/catalog/publishedPriceBookRows', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/lib/catalog/publishedPriceBookRows')>(),
  priceBookCreatedCatalogItemIds: async () => new Set(),
}));

vi.mock('../src/lib/catalog/tenantDefaultCurrency', () => ({
  getEffectiveTenantDefaultCurrency: async () => 'USD',
}));

describe('searchServiceCatalogForPicker authorization and cost masking', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    currentUserType = 'internal';
    currentState = {
      rows: [
        {
          service_id: 'product-1',
          service_name: 'Router',
          default_rate: 1500,
          cost: 900,
          cost_currency: 'USD',
          item_kind: 'product',
        },
      ],
      searches: [],
      selected: [],
    };
    currentTrx = { raw: (sql: string) => sql };
    createTenantKnex.mockResolvedValue({ knex: {} });
    hasCommercialReadPermission.mockResolvedValue(true);
    hasPermission.mockResolvedValue(true);
  });

  it('returns a permission error and runs no query when the caller lacks service:read', async () => {
    hasCommercialReadPermission.mockResolvedValue(false);
    const { searchServiceCatalogForPicker } = await import('../src/actions/serviceActions');

    const result = await searchServiceCatalogForPicker({});

    expect(result).toMatchObject({ permissionError: 'Permission denied: commercial read' });
    expect(result).not.toHaveProperty('items');
    expect(createTenantKnex).not.toHaveBeenCalled();
    expect(withTransactionSpy).not.toHaveBeenCalled();
  });

  it('omits cost and cost_currency from SQL and the result but keeps default_rate for read-only callers', async () => {
    hasPermission.mockImplementation(async (_user, _resource, action) => action === 'read');
    const { searchServiceCatalogForPicker } = await import('../src/actions/serviceActions');

    for (const options of [{}, { currency_code: 'USD' }]) {
      currentState.rows = [{ ...currentState.rows[0] }];
      const result = await searchServiceCatalogForPicker(options) as { items: Array<Record<string, unknown>> };
      expect(result.items).toHaveLength(1);
      expect(result.items[0]).not.toHaveProperty('cost');
      expect(result.items[0]).not.toHaveProperty('cost_currency');
      expect(result.items[0].default_rate).toBe(1500);
      if (options.currency_code) expect(result.items[0].currency_rate).toBe(1500);
    }
    expect(hasPermission).toHaveBeenCalledWith(expect.anything(), 'service', 'update', currentTrx);
    expect(currentState.selected.filter((column) => /sc\.cost/.test(column))).toEqual([]);
  });

  it('refuses a client principal even when commercial access permits the read', async () => {
    currentUserType = 'client';
    const { searchServiceCatalogForPicker } = await import('../src/actions/serviceActions');

    const result = await searchServiceCatalogForPicker({});

    expect(result).toMatchObject({ permissionError: 'Permission denied: commercial read' });
    expect(result).not.toHaveProperty('items');
    expect(currentState.selected).toEqual([]);
    expect(hasPermission).not.toHaveBeenCalled();
  });

  it('returns cost and cost_currency for callers with service:update', async () => {
    const { searchServiceCatalogForPicker } = await import('../src/actions/serviceActions');

    const result = await searchServiceCatalogForPicker({}) as { items: Array<Record<string, unknown>> };

    expect(result.items[0].cost).toBe(900);
    expect(result.items[0].cost_currency).toBe('USD');
    expect(result.items[0].default_rate).toBe(1500);
  });
});
