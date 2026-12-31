/**
 * createExternalEntityMappings (bulk) — unit tests with an in-memory fake of
 * the tenant DB layer. They prove the properties that do not need Postgres:
 * permission and realm are checked once, rows are isolated, and the per-row
 * logic is the single-create logic (same duplicate rejection, same kind
 * handling). The DB-backed counterpart lives in externalMappingActions.db.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AUTOMATIC_DISCOUNT_MAPPING_ID, DISCOUNT_MAPPING_ENTITY_TYPE } from '@alga-psa/types';

type Row = Record<string, any>;
const store = vi.hoisted(() => ({ mappings: [] as Row[], terms: [] as Row[] }));
const mocks = vi.hoisted(() => ({
  hasPermission: vi.fn(),
  getStoredXeroConnections: vi.fn(),
  getStoredQboCredentialsMap: vi.fn(),
  qboCreate: vi.fn(),
  qboRead: vi.fn(),
  qboQuery: vi.fn(),
  qboAstEnabled: vi.fn(),
  xeroCreate: vi.fn(),
  listItems: vi.fn(),
  listAccounts: vi.fn(),
  withTransaction: vi.fn(),
  lockQboItemTargets: vi.fn(async () => undefined),
}));

vi.mock('@alga-psa/auth', () => ({
  localizeActionError: async (error: Row) => error.messageKey === 'features/billing:namedTerms.incompatible'
    ? { ...error, actionError: 'La règle associée est différente ou inconnue.' } : error,
  withAuth: (fn: (...args: any[]) => any) => async (...args: any[]) => fn(...args),
}));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: mocks.hasPermission }));
vi.mock('@alga-psa/event-bus/publishers', () => ({ publishWorkflowEvent: vi.fn(async () => undefined), publishEvent: vi.fn(async () => undefined), publishNonCatalogWorkflowEvent: vi.fn(async () => undefined), publishStoredWorkflowEvent: vi.fn(async () => undefined), publishBuiltWorkflowPayload: vi.fn(async () => undefined), publishNonCatalogEventByName: vi.fn(async () => undefined), publishUnregisteredEventType: vi.fn(async () => undefined) }));
vi.mock('../lib/qbo/qboClientService', () => ({
  getStoredQboCredentialsMap: mocks.getStoredQboCredentialsMap,
  QboClientService: { create: mocks.qboCreate },
}));
vi.mock('../lib/qbo/qboTaxSettings', () => ({ isQboAutomatedSalesTaxEnabled: mocks.qboAstEnabled }));
vi.mock('../lib/xero/xeroClientService', () => ({
  getStoredXeroConnections: mocks.getStoredXeroConnections,
  XeroClientService: {
    create: mocks.xeroCreate,
  },
}));

vi.mock('@alga-psa/db', () => {
  function table(name: string) {
    const filters: Row[] = [];
    const excluded: Row[] = [];
    const nullCols: string[] = [];
    const raws: Array<{ sql: string; bindings: unknown[] }> = [];
    const flags = { notNull: false };
    const matchesAll = (m: Row, f: Row) => Object.entries(f).every(([k, v]) => m[k] === v);
    // The create path's raw predicates are the two the partial unique indexes
    // are keyed/filtered on: the realm COALESCE group, and the Xero exclusion
    // that lets an account target be shared by many entities.
    const matchesRaw = (m: Row, { sql, bindings }: { sql: string; bindings: unknown[] }) => {
      if (sql.includes('external_realm_id')) return (m.external_realm_id ?? '') === bindings[0];
      if (sql.includes('xeroTargetKind')) return (m.metadata?.xeroTargetKind ?? 'item') !== 'account';
      throw new Error(`fake tenantDb: unsupported raw predicate ${sql}`);
    };
    const builder: any = {
      where(f: Row) { filters.push(f); return builder; },
      whereNot(f: Row) { excluded.push(f); return builder; },
      whereNull(col: string) { nullCols.push(col); return builder; },
      whereNotNull() { flags.notNull = true; return builder; },
      whereIn() { return builder; },
      whereRaw(sql: string, bindings: unknown[] = []) { raws.push({ sql, bindings }); return builder; },
      async first() {
        if (name === 'service_catalog') {
          return filters.some((f) => f.service_id === 'svc-unknown') ? undefined : { service_id: 'exists' };
        }
        if (name === 'tax_regions') return { region_code: 'exists' };
        if (name === 'tenant_payment_terms') return store.terms.find(term => filters.every(f => matchesAll(term, f)));
        if (flags.notNull) return undefined; // no tombstones in this fake
        return store.mappings.find((m) =>
          filters.every((f) => matchesAll(m, f)) &&
          excluded.every((f) => !matchesAll(m, f)) &&
          nullCols.every((col) => m[col] === null || m[col] === undefined) &&
          raws.every((raw) => matchesRaw(m, raw))
        );
      },
      insert(row: Row) {
        return {
          async returning() {
            if (row.alga_entity_id === 'svc-explode') throw new Error('boom');
            const saved = { ...row, id: `id-${store.mappings.length + 1}` };
            store.mappings.push(saved);
            return [saved];
          },
        };
      },
    };
    return builder;
  }
  return {
    auditLog: vi.fn(async () => undefined),
    ACCOUNTING_EXPORT_INVOICE_CANCELLED: 'cancelled',
    ACCOUNTING_EXPORT_INVOICE_NOT_FOUND: 'not_found',
    createTenantKnex: vi.fn(async () => ({ knex: {} })),
    lockInvoiceForExternalSync: vi.fn(),
    lockInvoicesForExternalSync: vi.fn(),
    lockQboItemTargets: mocks.lockQboItemTargets,
    tenantDb: () => ({ table }),
    withTransaction: mocks.withTransaction,
    writeAccountingAudit: vi.fn(async () => undefined),
  };
});

import { createExternalEntityMappings, getMappingPaymentTerms } from './externalMappingActions';

const realm = 'xero-org-1';
const row = (id: string, external: string, kind: 'item' | 'account') => ({
  integration_type: 'xero',
  alga_entity_type: 'service',
  alga_entity_id: id,
  external_entity_id: external,
  external_realm_id: realm,
  metadata: { xeroTargetKind: kind },
});
const call = (rows: any[]) =>
  (createExternalEntityMappings as any)({ user_id: 'u' }, { tenant: 't1' }, rows);

/** A numeric item id the fake company does not have. */
const MISSING_ITEM = '999';
const queriedIds = (query: string) => Array.from(query.matchAll(/'(\d+)'/g), (match) => match[1]);
const qboRow = (id: string, external: string, entityType = 'service') => ({
  integration_type: 'quickbooks_online',
  alga_entity_type: entityType,
  alga_entity_id: id,
  external_entity_id: external,
  external_realm_id: 'qbo-realm',
  metadata: null,
});
const itemReads = () => mocks.qboRead.mock.calls.filter(([type]) => type === 'Item');
const SAVE_FAILED = 'Unable to save mapping. Please try again.';

beforeEach(() => {
  vi.clearAllMocks();
  store.mappings = [];
  store.terms = [];
  mocks.hasPermission.mockResolvedValue(true);
  mocks.getStoredXeroConnections.mockResolvedValue({
    'conn-1': { connectionId: 'conn-1', xeroTenantId: realm },
  });
  mocks.listItems.mockResolvedValue([
    { itemId: 'i1', code: '200', name: 'Item 200', status: 'ACTIVE' },
    { itemId: 'i2', code: 'B', name: 'Item B', status: 'ACTIVE' },
  ]);
  mocks.listAccounts.mockResolvedValue([
    { accountId: 'a1', code: '200', name: 'Sales', type: 'REVENUE', status: 'ACTIVE' },
  ]);
  mocks.xeroCreate.mockImplementation(async () => ({
    listItems: mocks.listItems,
    listAccounts: mocks.listAccounts,
    listTaxRates: vi.fn(async () => []),
  }));
  mocks.getStoredQboCredentialsMap.mockResolvedValue({ 'qbo-realm': {} });
  mocks.qboRead.mockImplementation(async (_type: string, id: string) =>
    id === MISSING_ITEM ? null : { Id: id }
  );
  mocks.qboQuery.mockImplementation(async (query: string) => queriedIds(query)
    .filter((id) => id !== MISSING_ITEM)
    .map((id) => ({ Id: id })));
  mocks.qboAstEnabled.mockResolvedValue(true);
  mocks.qboCreate.mockImplementation(async () => ({ read: mocks.qboRead, query: mocks.qboQuery }));
  // Each call gets its own "transaction": the callback's throw is isolated to it.
  mocks.withTransaction.mockImplementation(async (_knex: unknown, cb: any) =>
    cb({ raw: vi.fn(async () => undefined) })
  );
});

it('returns the localized mapping permission key when the term catalog is denied', async () => {
  mocks.hasPermission.mockResolvedValue(false);
  const result = await (getMappingPaymentTerms as any)({ user_id: 'u' }, { tenant: 't1' });
  expect(mocks.hasPermission).toHaveBeenCalledWith({ user_id: 'u' }, 'accounting_integrations', 'catalog_read', expect.anything());
  expect(result).toMatchObject({
    permissionError: expect.any(String),
    messageKey: 'msp/integrations:errors.mappings.viewPermission',
  });
});

describe('createExternalEntityMappings', () => {
  it('isolates rows: a duplicate and a thrown insert do not block the others', async () => {
    store.mappings.push({
      id: 'existing', tenant: 't1', integration_type: 'xero', alga_entity_type: 'service',
      alga_entity_id: 'svc-dup', external_realm_id: realm, deleted_at: null,
    });
    const results = await call([
      row('svc-a', '200', 'item'),
      row('svc-dup', 'B', 'item'),
      row('svc-explode', 'B', 'item'),
      row('svc-b', '200', 'account'),
    ]);

    expect(results.map((r: any) => [r.alga_entity_id, r.ok])).toEqual([
      ['svc-a', true],
      ['svc-dup', false],
      ['svc-explode', false],
      ['svc-b', true],
    ]);
    expect(results[1].error).toMatch(/already exists for the connected Xero organisation/);
    expect(results[2].error).toBeTruthy();
    // item:200 and account:200 were validated against their own catalogs and
    // persisted with their own kinds.
    const saved = store.mappings.filter((m) => m.id !== 'existing');
    expect(saved.map((m) => [m.alga_entity_id, m.external_entity_id, m.metadata.xeroTargetKind])).toEqual([
      ['svc-a', '200', 'item'],
      ['svc-b', '200', 'account'],
    ]);
  });

  it('checks permission once for the whole batch', async () => {
    await call([row('svc-a', '200', 'item'), row('svc-b', 'B', 'item'), row('svc-c', '200', 'account')]);
    expect(mocks.hasPermission).toHaveBeenCalledTimes(1);
    expect(mocks.hasPermission).toHaveBeenCalledWith(
      expect.anything(), 'accounting_integrations', 'mappings_manage', expect.anything()
    );
  });

  it('returns a top-level permission error and touches no rows when denied', async () => {
    mocks.hasPermission.mockResolvedValue(false);
    const result = await call([row('svc-a', '200', 'item')]);
    expect(result).toMatchObject({ permissionError: expect.stringContaining('Permission denied') });
    expect(mocks.withTransaction).not.toHaveBeenCalled();
    expect(store.mappings).toHaveLength(0);
  });

  it('validates the realm once and fails every row without running per-row logic when it is not connected', async () => {
    const rows = [row('svc-a', '200', 'item'), row('svc-b', 'B', 'item')].map((r) => ({
      ...r,
      external_realm_id: 'someone-elses-org',
    }));
    const results = await call(rows);
    expect(results.every((r: any) => !r.ok)).toBe(true);
    expect(results[0].error).toMatch(/not a connected Xero organisation/);
    // One realm check; the per-row path (which also reads connections) never ran.
    expect(mocks.getStoredXeroConnections).toHaveBeenCalledTimes(1);
    expect(mocks.withTransaction).not.toHaveBeenCalled();
  });

  it('never persists a Xero service row without an explicit kind; only that row fails', async () => {
    const results = await call([
      { ...row('svc-a', '200', 'item'), metadata: null },
      { ...row('svc-c', '200', 'item'), metadata: { xeroTargetKind: 'bogus' } },
      row('svc-b', 'B', 'item'),
    ]);
    expect(results.map((r: any) => r.ok)).toEqual([false, false, true]);
    expect(results[0].error).toMatch(/xeroTargetKind/);
    expect(store.mappings.map((m) => m.alga_entity_id)).toEqual(['svc-b']);
  });

  it('fetches each Xero catalog at most once per batch, however many rows', async () => {
    const results = await call([
      row('svc-1', '200', 'item'),
      row('svc-2', 'B', 'item'),
      row('svc-3', 'nope', 'item'),
      row('svc-4', '200', 'account'),
      row('svc-5', '200', 'account'),
      row('svc-6', 'nope', 'account'),
    ]);
    expect(results.map((r: any) => r.ok)).toEqual([true, true, false, true, true, false]);
    // Per-row messages are preserved.
    expect(results[2].error).toMatch(/Xero item nope does not exist/);
    expect(results[5].error).toMatch(/Xero account code nope does not exist/);
    expect(mocks.listItems).toHaveBeenCalledTimes(1);
    expect(mocks.listAccounts).toHaveBeenCalledTimes(1);
    expect(mocks.xeroCreate).toHaveBeenCalledTimes(2); // one client per catalog, not per row
  });

  it('single create keeps a fresh fetch per call', async () => {
    const { createExternalEntityMapping } = await import('./externalMappingActions');
    const single = (id: string) =>
      (createExternalEntityMapping as any)({ user_id: 'u' }, { tenant: 't1' }, row(id, 'B', 'item'));
    await single('svc-x');
    await single('svc-y');
    expect(mocks.listItems).toHaveBeenCalledTimes(2);
  });

  it('keeps a localized payment term conflict and continues with compatible rows', async () => {
    mocks.qboRead.mockResolvedValue({ Type: 'STANDARD', DueDays: 30 });
    const results = await call(['net_14', 'net_30'].map(id => ({
      integration_type: 'quickbooks_online', alga_entity_type: 'payment_term',
      alga_entity_id: id, external_entity_id: '30', external_realm_id: 'qbo-realm',
    })));
    expect(results).toMatchObject([
      { alga_entity_id: 'net_14', ok: false, messageKey: 'features/billing:namedTerms.incompatible',
        error: 'La règle associée est différente ou inconnue.' },
      { alga_entity_id: 'net_30', ok: true, mapping: { metadata: { paymentTermRule: { kind: 'days', days: 30 } } } },
    ]);
    expect(store.mappings).toHaveLength(1);
  });

  it('maps a built-in and a custom term with the same rule to one QuickBooks term', async () => {
    const id = '5af55ee8-717a-466d-a1e6-d9be5f712fd6';
    store.terms.push({ payment_term_id: id, name: 'Thirty days', is_active: true, kind: 'days', days: 30 });
    mocks.qboRead.mockResolvedValue({ Type: 'STANDARD', DueDays: 30 });
    const results = await call(['net_30', id].map(alga_entity_id => ({
      integration_type: 'quickbooks_online', alga_entity_type: 'payment_term',
      alga_entity_id, external_entity_id: '30', external_realm_id: 'qbo-realm',
    })));
    expect(results).toMatchObject([{ ok: true }, { ok: true }]);
    expect(store.mappings.map(m => m.external_entity_id)).toEqual(['30', '30']);
  });

  it('saves the following-month rule only for the same QuickBooks day with zero cutoff', async () => {
    const id = '5af55ee8-717a-466d-a1e6-d9be5f712fd6';
    const rule = { kind: 'next_month_day', days: 1 };
    store.terms.push({ payment_term_id: id, name: 'First of next month', is_active: true, ...rule });
    const mapping = {
      integration_type: 'quickbooks_online', alga_entity_type: 'payment_term',
      alga_entity_id: id, external_entity_id: '43', external_realm_id: 'qbo-realm',
    };
    const dateDriven = { Type: 'DATE_DRIVEN', DayOfMonthDue: 1, DueNextMonthDays: 0 };
    const conflict = { ok: false, messageKey: 'features/billing:namedTerms.incompatible' };
    mocks.qboRead.mockResolvedValue({ Type: 'STANDARD', DueDays: 15 });
    expect(await call([{ ...mapping, alga_entity_id: 'net_30' }])).toMatchObject([conflict]);
    mocks.qboRead.mockResolvedValue({ ...dateDriven, DueNextMonthDays: 3 });
    expect(await call([mapping])).toMatchObject([conflict]);
    mocks.qboRead.mockResolvedValue({ ...dateDriven, DayOfMonthDue: 2 });
    expect(await call([mapping])).toMatchObject([conflict]);
    mocks.qboRead.mockResolvedValue(dateDriven);
    expect(await call([mapping])).toMatchObject([{ ok: true }]);
    expect(store.mappings).toMatchObject([{ ...mapping, metadata: { paymentTermRule: rule } }]);
  });

  it('creates the QBO client once per batch and keeps per-row existence errors', async () => {
    const results = await call([qboRow('s1', '10'), qboRow('s2', MISSING_ITEM), qboRow('s3', '12')]);
    expect(results.map((r: any) => r.ok)).toEqual([true, false, true]);
    expect(results[1].error).toBe('QuickBooks Item 999 does not exist in the connected company.');
    expect(mocks.qboCreate).toHaveBeenCalledTimes(1);
    expect(mocks.qboQuery).toHaveBeenCalledTimes(1);
    expect(itemReads()).toHaveLength(0);
    // Each QBO service row serializes on its own item target before the
    // existence check, so item import never decides over a stale set.
    expect(mocks.lockQboItemTargets.mock.calls.map((c: any[]) => [c[1], c[2]])).toEqual([
      ['t1', [{ realm: 'qbo-realm', itemId: '10' }]],
      ['t1', [{ realm: 'qbo-realm', itemId: MISSING_ITEM }]],
      ['t1', [{ realm: 'qbo-realm', itemId: '12' }]],
    ]);
  });

  describe('batched QuickBooks item checks', () => {
    const rows = (count: number) =>
      Array.from({ length: count }, (_, index) => qboRow(`s${index}`, String(1000 + index)));

    it('checks 63 rows with one query that includes inactive items and a result cap', async () => {
      const results = await call(rows(63));
      expect(results.every((r: any) => r.ok)).toBe(true);
      expect(mocks.qboQuery).toHaveBeenCalledTimes(1);
      const [query] = mocks.qboQuery.mock.calls[0];
      expect(query).toMatch(/^SELECT Id FROM Item WHERE Id IN \('1000', '1001', /);
      expect(query).toMatch(/\) AND Active IN \(true, false\) MAXRESULTS 1000$/);
      expect(queriedIds(query)).toHaveLength(63);
      expect(itemReads()).toHaveLength(0);
    });

    it('creates the client and queries before any transaction or lock', async () => {
      let openTransactions = 0;
      mocks.withTransaction.mockImplementation(async (_knex: unknown, cb: any) => {
        openTransactions += 1;
        try {
          return await cb({ raw: vi.fn(async () => undefined) });
        } finally {
          openTransactions -= 1;
        }
      });
      const seen: Array<[string, number, number, number]> = [];
      const observe = (call: string) => seen.push([
        call, openTransactions, mocks.withTransaction.mock.calls.length, mocks.lockQboItemTargets.mock.calls.length,
      ]);
      mocks.qboCreate.mockImplementation(async () => {
        observe('create');
        return {
          read: mocks.qboRead,
          query: async (query: string) => {
            observe('query');
            return queriedIds(query).map((Id) => ({ Id }));
          },
        };
      });

      const results = await call(rows(3));

      expect(results.every((r: any) => r.ok)).toBe(true);
      expect(seen).toEqual([['create', 0, 0, 0], ['query', 0, 0, 0]]);
      expect(mocks.lockQboItemTargets).toHaveBeenCalledTimes(3);
    });

    it('splits 201 distinct ids into two queries and sends repeated ids once', async () => {
      const distinct = rows(201);
      const results = await call([...distinct, qboRow('again-1', '1000'), qboRow('again-2', '1200')]);
      expect(results.every((r: any) => r.ok)).toBe(true);
      const sent = mocks.qboQuery.mock.calls.map(([query]) => queriedIds(query));
      expect(sent.map((ids) => ids.length)).toEqual([200, 1]);
      expect(sent.flat()).toEqual(distinct.map((r) => r.external_entity_id));
    });

    it('fails only the rows naming a missing or non-numeric item, never sending the latter', async () => {
      const hostile = "1') OR Active IN (true";
      const results = await call([
        qboRow('s1', '10'), qboRow('s2', MISSING_ITEM), qboRow('s3', 'abc'), qboRow('s4', hostile), qboRow('s5', '12'),
      ]);
      expect(results.map((r: any) => r.ok)).toEqual([true, false, false, false, true]);
      expect(results[1].error).toBe('QuickBooks Item 999 does not exist in the connected company.');
      expect(results[2].error).toBe('QuickBooks Item abc does not exist in the connected company.');
      expect(results[3].error).toBe(`QuickBooks Item ${hostile} does not exist in the connected company.`);
      expect(queriedIds(mocks.qboQuery.mock.calls[0][0])).toEqual(['10', MISSING_ITEM, '12']);
      expect(mocks.qboQuery.mock.calls[0][0]).not.toMatch(/abc|OR/);
      expect(itemReads()).toHaveLength(0);
    });

    it.each(['query', 'client creation'])('fails the rows once, writing nothing, when the %s fails', async (failing) => {
      if (failing === 'query') mocks.qboQuery.mockRejectedValue(new Error('429 Too Many Requests'));
      else mocks.qboCreate.mockRejectedValue(new Error('token refresh failed'));

      const results = await call(rows(201));

      expect(results).toHaveLength(201);
      expect(results.every((r: any) => !r.ok && r.error === SAVE_FAILED)).toBe(true);
      expect(mocks.qboCreate).toHaveBeenCalledTimes(1);
      expect(mocks.qboQuery).toHaveBeenCalledTimes(failing === 'query' ? 1 : 0);
      expect(itemReads()).toHaveLength(0);
      expect(store.mappings).toHaveLength(0);
    });

    it('reports an unknown local service ahead of its missing item', async () => {
      const results = await call([qboRow('svc-unknown', MISSING_ITEM)]);
      expect(results[0].error).toBe('Cannot map service svc-unknown: it does not exist for this tenant.');
    });

    it('batches discount rows and leaves tax codes and payment terms reading one by one', async () => {
      mocks.qboRead.mockImplementation(async (type: string, id: string) =>
        type === 'Term' ? { Type: 'STANDARD', DueDays: 30 } : { Id: id });

      const results = await call([
        qboRow(AUTOMATIC_DISCOUNT_MAPPING_ID, '50', DISCOUNT_MAPPING_ENTITY_TYPE),
        qboRow('region-a', '4', 'tax_code'),
        qboRow('region-b', 'NON', 'tax_code'),
        qboRow('net_30', '30', 'payment_term'),
      ]);

      expect(results.map((r: any) => r.ok)).toEqual([true, true, true, true]);
      expect(mocks.qboQuery).toHaveBeenCalledTimes(1);
      expect(queriedIds(mocks.qboQuery.mock.calls[0][0])).toEqual(['50']);
      expect(mocks.qboRead.mock.calls).toEqual([['TaxCode', '4'], ['Term', '30']]);
      expect(mocks.qboAstEnabled).toHaveBeenCalledTimes(1);
    });

    it('keeps single create on one live read and no query', async () => {
      const { createExternalEntityMapping } = await import('./externalMappingActions');
      const result = await (createExternalEntityMapping as any)({ user_id: 'u' }, { tenant: 't1' }, qboRow('s1', '10'));
      expect(result).toMatchObject({ external_entity_id: '10' });
      expect(mocks.qboRead.mock.calls).toEqual([['Item', '10']]);
      expect(mocks.qboQuery).not.toHaveBeenCalled();
    });
  });

  it('does not take the QBO item-target lock for Xero rows', async () => {
    const results = await call([row('svc-a', 'B', 'item'), row('svc-b', '200', 'account')]);
    expect(results.map((r: any) => r.ok)).toEqual([true, true]);
    expect(mocks.lockQboItemTargets).not.toHaveBeenCalled();
  });

  it('returns an empty result for an empty batch', async () => {
    expect(await call([])).toEqual([]);
  });
});
