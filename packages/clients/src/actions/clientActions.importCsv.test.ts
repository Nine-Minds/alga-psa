import { beforeEach, describe, expect, it, vi } from 'vitest';
// Load during collection: a cold transform inside a timed test can outlive that
// test and write into the next test's reset database state. vi.mock is hoisted.
import { importClientsFromCSV } from './clientActions';

const createTenantKnexMock = vi.hoisted(() => vi.fn());
const tenantDbMock = vi.hoisted(() => vi.fn((conn: any) => ({
  table: (table: string) => conn(table),
})));
const withTransactionMock = vi.hoisted(() => vi.fn());
const hasPermissionAsyncMock = vi.hoisted(() => vi.fn());
const createTagMock = vi.hoisted(() => vi.fn());
const findTagsByEntityIdMock = vi.hoisted(() => vi.fn());
const isEnterpriseRef = vi.hoisted(() => ({ value: false }));
const authUserRef = vi.hoisted(() => ({
  value: {
    user_id: 'user-1',
    user_type: 'internal' as 'internal' | 'client',
    clientId: undefined as string | undefined,
    contact_id: undefined as string | undefined,
  },
}));

type ServerAction = (...args: unknown[]) => unknown;

vi.mock('@alga-psa/auth', () => ({
  preCheckDeletion: vi.fn(),
  localizeActionError: async (error: { messageKey?: string }) =>
    error.messageKey === 'msp/clients:errors.billingProfile.invalidPaymentTerms'
      ? { actionError: 'Choisissez l’une des conditions de paiement proposées.' } : error,
  withAuth: (fn: ServerAction) => (...args: unknown[]) =>
    fn(authUserRef.value, { tenant: 'tenant-1' }, ...args),
  withOptionalAuth: (fn: ServerAction) => (...args: unknown[]) =>
    fn(authUserRef.value, { tenant: 'tenant-1' }, ...args),
}));

vi.mock('@alga-psa/core', () => ({
  deleteEntityWithValidation: vi.fn(),
  unparseCSV: vi.fn(),
  get isEnterprise() {
    return isEnterpriseRef.value;
  },
}));

vi.mock('@alga-psa/db', () => ({
  createTenantKnex: createTenantKnexMock,
  tenantDb: tenantDbMock,
  withTransaction: withTransactionMock,
  registerAfterCommit: vi.fn(),
}));

// The shared client-creation seam imports tenantDb from this subpath, not the
// barrel above, so the client insert it does needs the same fake table too.
vi.mock('@alga-psa/db/tenantDb', () => ({
  tenantDb: tenantDbMock,
}));

vi.mock('../lib/authHelpers', () => ({
  hasPermissionAsync: hasPermissionAsyncMock,
  isClientPortalUser: (user: any) => user?.user_type === 'client',
  hasMspPermission: async (user: any, resource: string, action: string, db?: any) =>
    user?.user_type === 'internal' && await hasPermissionAsyncMock(user, resource, action, db),
  assertMspPermission: async (user: any, resource: string, action: string, message: string, db?: any) => {
    if (!(user?.user_type === 'internal' && await hasPermissionAsyncMock(user, resource, action, db))) {
      throw new Error(message);
    }
  },
  hasMspOrClientPortalOwnClientPermission: async (user: any, _tenant: string, clientId: string, resource: string, action: string, db?: any) =>
    (user?.user_type === 'internal' || (user?.user_type === 'client' && user?.clientId === clientId))
      && await hasPermissionAsyncMock(user, resource, action, db),
  assertMspOrClientPortalOwnClientPermission: async (user: any, _tenant: string, clientId: string, resource: string, action: string, message: string, db?: any) => {
    if (!((user?.user_type === 'internal' || (user?.user_type === 'client' && user?.clientId === clientId))
      && await hasPermissionAsyncMock(user, resource, action, db))) {
      throw new Error(message);
    }
  },
}));

vi.mock('../lib/billingHelpers', () => ({
  createDefaultTaxSettingsAsync: vi.fn(),
}));

vi.mock('../lib/documentsHelpers', () => ({
  getClientLogoUrlAsync: vi.fn(),
  getClientLogoUrlsBatchAsync: vi.fn(),
}));

vi.mock('@alga-psa/storage', () => ({
  uploadEntityImage: vi.fn(),
  deleteEntityImage: vi.fn(),
}));

vi.mock('@alga-psa/tags/actions/tagActions', () => ({
  createTag: createTagMock,
  findTagsByEntityId: findTagsByEntityIdMock,
}));

vi.mock('@alga-psa/tags/actions/tagActions', () => ({
  createTag: createTagMock,
  findTagsByEntityId: findTagsByEntityIdMock,
}));

vi.mock('@alga-psa/tags/lib/tagCleanup', () => ({
  deleteEntityTags: vi.fn(),
}));

vi.mock('@alga-psa/shared/models/clientModel', () => ({
  ClientModel: {},
}));

vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishWorkflowEvent: vi.fn(),
  publishEvent: vi.fn(async () => undefined),
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
  publishStoredWorkflowEvent: vi.fn(async () => undefined),
  publishBuiltWorkflowPayload: vi.fn(async () => undefined),
  publishNonCatalogEventByName: vi.fn(async () => undefined),
  publishUnregisteredEventType: vi.fn(async () => undefined),
}));

vi.mock('@alga-psa/workflow-streams', async (importOriginal) => ({
  ...((await importOriginal()) as any),
  buildClientArchivedPayload: vi.fn(),
  buildClientCreatedPayload: vi.fn(),
  buildClientOwnerAssignedPayload: vi.fn(),
  buildClientStatusChangedPayload: vi.fn(),
  buildClientUpdatedPayload: vi.fn(() => ({ updatedFields: [], changes: {} })),
  buildContactPrimarySetPayload: vi.fn(),
}));

vi.mock('@alga-psa/shared/billingClients/defaultContract', () => ({
  ensureDefaultContractForClientIfBillingConfigured: vi.fn(),
}));

// Every client-creation path provisions the default billing profile that charge
// attribution terminates at; the fake DB here models only the client tables.
vi.mock('@alga-psa/shared/billingClients/billingProfiles', () => ({
  ensureClientDefaultBillingProfile: vi.fn(async () => 'billing-profile-1'),
}));

// Tax initialization reaches tables the fake DB here does not model.
vi.mock('@alga-psa/shared/billingClients/defaultTaxRate', () => ({
  initializeClientDefaultTax: vi.fn(async () => ({})),
}));

vi.mock('next/cache', () => ({
  revalidatePath: vi.fn(),
}));

// Real column lists (from the production schema). The fake DB rejects unknown
// columns exactly like Postgres so schema drift in the import fails these tests.
const TABLE_COLUMNS: Record<string, Set<string>> = {
  clients: new Set([
    'tenant', 'client_id', 'client_name', 'url', 'properties', 'billing_type',
    'payment_terms', 'credit_limit', 'preferred_payment_method', 'auto_invoice',
    'invoice_delivery_method', 'created_at', 'updated_at', 'is_inactive',
    'client_type', 'is_tax_exempt', 'tax_exemption_certificate', 'tax_id_number',
    'notes', 'credit_balance', 'billing_cycle', 'timezone', 'notes_document_id',
    'invoice_template_id', 'billing_contact_id', 'billing_email', 'region_code',
    'account_manager_id', 'default_currency_code', 'sla_policy_id',
    'entra_tenant_id', 'entra_primary_domain', 'inbound_ticket_defaults_id',
    'client_since',
  ]),
  client_locations: new Set([
    'location_id', 'tenant', 'client_id', 'location_name', 'address_line1',
    'address_line2', 'address_line3', 'city', 'state_province', 'postal_code',
    'country_code', 'country_name', 'region_code', 'is_billing_address',
    'is_shipping_address', 'is_default', 'phone', 'fax', 'email', 'notes',
    'phone_extension', 'fax_extension', 'is_active', 'created_at', 'updated_at',
  ]),
  tenant_payment_terms: new Set(['payment_term_id', 'name', 'is_active', 'kind', 'days', 'sort_order']),
  default_billing_settings: new Set(['tenant', 'default_currency_code']),
  tenants: new Set(['tenant', 'product_code']),
  countries: new Set(['code', 'name', 'is_active', 'created_at', 'updated_at']),
  tenant_companies: new Set(['tenant', 'client_id', 'is_default', 'deleted_at', 'created_at', 'updated_at']),
};

type FakeTable = 'tenant_payment_terms' | 'clients' | 'client_locations' | 'default_billing_settings' | 'countries' | 'tenant_companies' | 'tenants';

interface FakeState {
  tenant_payment_terms: Record<string, any>[];
  clients: Record<string, any>[];
  client_locations: Record<string, any>[];
  default_billing_settings: Record<string, any>[];
  tenants: Record<string, any>[];
  countries: Record<string, any>[];
  tenant_companies: Record<string, any>[];
  updates: Array<{ table: string; data: Record<string, any> }>;
  failClientInsertNamed: string | null;
}

let state: FakeState;
let idCounter: number;

function assertRealColumns(table: string, data: Record<string, any>) {
  for (const key of Object.keys(data)) {
    if (!TABLE_COLUMNS[table].has(key)) {
      throw new Error(`column "${key}" of relation "${table}" does not exist`);
    }
  }
}

function resolveRow(table: string, data: Record<string, any>): Record<string, any> {
  const row = { ...data };
  for (const [key, value] of Object.entries(row)) {
    if (value && typeof value === 'object' && '__raw' in value) {
      row[key] = `${table}-generated-${++idCounter}`;
    }
  }
  return row;
}

function fakeConn(table: string) {
  if (!TABLE_COLUMNS[table]) {
    throw new Error(`Unexpected table ${table}`);
  }
  const rows = () => state[table as FakeTable];
  const matching = (criteria: Record<string, any>) =>
    rows().filter(row => Object.entries(criteria).every(([key, value]) => (row[key] ?? null) === value));

  let filters = {};
  const listQuery = () => {
    const chain: any = {
      orderBy: () => chain,
      orderByRaw: () => chain,
      then: (resolve: (value: any) => any, reject?: (reason: any) => any) =>
        Promise.resolve(matching(filters)).then(resolve, reject),
    };
    return chain;
  };
  return {
    orderBy: () => listQuery(),
    orderByRaw: () => listQuery(),
    where(criteria: Record<string, any>) {
      filters = criteria;
      const orderings: Array<{ column: string; direction: 'asc' | 'desc' }> = [];
      // Every ordered column reached through this fake is a boolean flag.
      const ordered = () => matching(criteria).sort((left, right) => {
        for (const { column, direction } of orderings) {
          const a = Number(Boolean(left[column]));
          const b = Number(Boolean(right[column]));
          if (a !== b) return direction === 'desc' ? b - a : a - b;
        }
        return 0;
      });

      const builder = {
        orderBy(column: string, direction: 'asc' | 'desc' = 'asc') {
          orderings.push({ column, direction });
          return builder;
        },
        first: async () => {
          const match = ordered()[0];
          return match ? { ...match } : undefined;
        },
        select: async (...columns: string[]) => matching(criteria).map((row) =>
          Object.fromEntries(columns.map((column) => [column, row[column]]))
        ),
        update(data: Record<string, any>) {
          assertRealColumns(table, data);
          state.updates.push({ table, data: { ...data } });
          const updated: Record<string, any>[] = [];
          for (const row of matching(criteria)) {
            Object.assign(row, resolveRow(table, data));
            updated.push({ ...row });
          }
          return Object.assign(Promise.resolve(updated.length), {
            returning: async () => updated,
          });
        },
      };

      return builder;
    },
    insert(data: Record<string, any>) {
      assertRealColumns(table, data);
      if (table === 'clients' && data.client_name === state.failClientInsertNamed) {
        throw new Error('simulated insert failure');
      }
      const row = resolveRow(table, data);
      if (table === 'clients' && !row.client_id) {
        row.client_id = `client-generated-${++idCounter}`;
      }
      rows().push(row);
      return Object.assign(Promise.resolve([{ ...row }]), {
        returning: async () => [{ ...row }],
      });
    },
    select(..._columns: string[]) {
      return {
        first: async () => {
          const row = rows()[0];
          return row ? { ...row } : undefined;
        },
      };
    },
    async first(..._columns: string[]) {
      const row = rows()[0];
      return row ? { ...row } : undefined;
    },
  };
}

const trxFn = Object.assign((table: string) => fakeConn(table), {
  raw: (sql: string) => ({ __raw: sql }),
});

function csvRow(overrides: Record<string, any> = {}): Record<string, any> {
  // Shape produced by ClientsImportDialog for a template CSV: every mappable
  // field present, location data included.
  return {
    client_name: 'Harborview Dental Group',
    website: 'https://harborviewdental.com',
    client_type: 'company',
    is_inactive: false,
    is_tax_exempt: false,
    auto_invoice: false,
    credit_limit: undefined,
    notes: 'Imported from CSV',
    tags: '',
    location_name: 'Main Office',
    email: 'frontdesk@harborviewdental.com',
    phone_number: '(206) 555-0177',
    address_line1: '1201 Alaskan Way',
    address_line2: '',
    city: 'Seattle',
    state_province: 'Washington',
    postal_code: '98101',
    country: 'United States',
    ...overrides,
  };
}

async function importClients(rows: Record<string, any>[], updateExisting = false) {
  return importClientsFromCSV(rows, updateExisting) as Promise<Array<{
    success: boolean;
    message: string;
    client?: Record<string, any>;
    originalData: Record<string, any>;
    skipped?: boolean;
    warnings?: string[];
  }>>;
}

describe('importClientsFromCSV', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    idCounter = 0;
    state = {
      tenant_payment_terms: [],
      clients: [],
      client_locations: [],
      default_billing_settings: [],
      // The shared creation seam reads product_code to decide the tax skip.
      tenants: [{ tenant: 'tenant-1', product_code: 'psa' }],
      countries: [
        { code: 'US', name: 'United States', is_active: true },
        { code: 'CO', name: 'Colombia', is_active: true },
        { code: 'GB', name: 'United Kingdom', is_active: true },
      ],
      tenant_companies: [],
      updates: [],
      failClientInsertNamed: null,
    };
    authUserRef.value = {
      user_id: 'user-1',
      user_type: 'internal',
      clientId: undefined,
      contact_id: undefined,
    };
    hasPermissionAsyncMock.mockResolvedValue(true);
    findTagsByEntityIdMock.mockResolvedValue([]);
    createTagMock.mockResolvedValue({});
    createTenantKnexMock.mockResolvedValue({ knex: trxFn });
    withTransactionMock.mockImplementation(async (_db: unknown, callback: (trx: any) => Promise<unknown>) => {
      const snapshotClients = structuredClone(state.clients);
      const snapshotLocations = structuredClone(state.client_locations);
      try {
        return await callback(trxFn);
      } catch (error) {
        state.clients = snapshotClients;
        state.client_locations = snapshotLocations;
        throw error;
      }
    });
  });

  it('creates clients with url mapped from website and location data in client_locations', async () => {
    const results = await importClients([csvRow()]);

    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ success: true, message: 'Client created' });
    expect(state.clients).toHaveLength(1);
    expect(state.clients[0]).toMatchObject({
      client_name: 'Harborview Dental Group',
      url: 'https://harborviewdental.com',
      tenant: 'tenant-1',
    });
    expect(state.clients[0]).not.toHaveProperty('website');
    expect(state.client_locations).toHaveLength(1);
    expect(state.client_locations[0]).toMatchObject({
      client_id: state.clients[0].client_id,
      location_name: 'Main Office',
      address_line1: '1201 Alaskan Way',
      city: 'Seattle',
      phone: '+12065550177',
      phone_extension: '',
      country_code: 'US',
      country_name: 'United States',
      email: 'frontdesk@harborviewdental.com',
      is_default: true,
    });
  });

  it('uses the CSV country to normalize a national phone number', async () => {
    const results = await importClients([csvRow({
      client_name: 'Bogota Support',
      phone_number: '300 700 1234',
      country: 'colombia',
    })]);

    expect(results[0]).toMatchObject({ success: true });
    expect(state.clients).toHaveLength(1);
    expect(state.clients[0]).toMatchObject({ client_name: 'Bogota Support' });
    expect(state.client_locations).toHaveLength(1);
    expect(state.client_locations[0]).toMatchObject({
      client_id: state.clients[0].client_id,
      phone: '+573007001234',
      phone_extension: '',
      country_code: 'CO',
      country_name: 'Colombia',
    });
  });

  it('moves a packed CSV extension into the extension column', async () => {
    const results = await importClients([csvRow({
      phone_number: '(206) 555-0177 ext. 400',
    })]);

    expect(results[0]).toMatchObject({ success: true });
    expect(state.client_locations[0]).toMatchObject({
      phone: '+12065550177',
      phone_extension: '400',
    });
  });

  it('rejects spreadsheet scientific notation instead of storing it', async () => {
    const results = await importClients([csvRow({
      client_name: 'Scientific Notation Co',
      phone_number: '5.73007E+11',
      country: 'Colombia',
    })]);

    expect(results[0]).toMatchObject({ success: false });
    expect(results[0].message).toContain('valid phone number');
    expect(state.clients).toHaveLength(0);
    expect(state.client_locations).toHaveLength(0);
  });

  it("gives a row with no country the tenant's own country instead of US", async () => {
    state.tenant_companies = [
      { tenant: 'tenant-1', client_id: 'msp-client', is_default: true, deleted_at: null },
    ];
    state.client_locations.push({
      client_id: 'msp-client',
      country_code: 'GB',
      is_default: true,
      is_billing_address: true,
      is_active: true,
    });

    const results = await importClients([csvRow({
      client_name: 'Bloomsbury Chambers',
      country: '',
      phone_number: '020 7946 0958',
    })]);

    expect(results[0]).toMatchObject({ success: true });
    const imported = state.client_locations.find((location) => location.client_id === state.clients[0].client_id);
    expect(imported).toMatchObject({
      country_code: 'GB',
      country_name: 'United Kingdom',
      phone: '+442079460958',
    });
  });

  it("keeps the US fallback when the tenant's own country is still the placeholder", async () => {
    state.tenant_companies = [
      { tenant: 'tenant-1', client_id: 'msp-client', is_default: true, deleted_at: null },
    ];
    state.client_locations.push({
      client_id: 'msp-client',
      country_code: 'XX',
      is_default: true,
      is_billing_address: true,
      is_active: true,
    });

    const results = await importClients([csvRow({
      client_name: 'Placeholder Tenant Co',
      country: '',
    })]);

    expect(results[0]).toMatchObject({ success: true });
    const imported = state.client_locations.find((location) => location.client_id === state.clients[0].client_id);
    expect(imported).toMatchObject({ country_code: 'US', country_name: 'United States' });
  });

  it('rejects an unknown nonblank country instead of pairing it with US', async () => {
    const results = await importClients([csvRow({
      client_name: 'Unknown Country Co',
      country: 'Wonderland',
    })]);

    expect(results[0]).toMatchObject({ success: false, message: 'Unknown country: Wonderland' });
    expect(state.clients).toHaveLength(0);
  });

  it('does not create a location when the row has no location data', async () => {
    const results = await importClients([csvRow({
      client_name: 'Summit Peak Consulting',
      website: '',
      location_name: '',
      email: '',
      phone_number: '',
      address_line1: '',
      address_line2: '',
      city: '',
      state_province: '',
      postal_code: '',
      country: '',
    })]);

    expect(results[0]).toMatchObject({ success: true, message: 'Client created' });
    expect(state.client_locations).toHaveLength(0);
  });

  it('updates an existing client from a template-shaped row without touching non-columns (prod regression)', async () => {
    state.clients.push({
      tenant: 'tenant-1',
      client_id: 'client-existing',
      client_name: 'Harborview Dental Group',
      url: 'https://old-url.example',
      is_inactive: false,
      notes: 'old notes',
    });

    const results = await importClients([csvRow({ notes: 'refreshed notes' })], true);

    expect(results[0]).toMatchObject({ success: true, message: 'Client updated' });
    expect(state.clients).toHaveLength(1);
    expect(state.clients[0]).toMatchObject({
      client_id: 'client-existing',
      url: 'https://harborviewdental.com',
      notes: 'refreshed notes',
    });

    const clientUpdate = state.updates.find(u => u.table === 'clients');
    expect(clientUpdate).toBeDefined();
    expect(clientUpdate!.data).not.toHaveProperty('tenant');
    expect(clientUpdate!.data).not.toHaveProperty('website');
    expect(clientUpdate!.data).not.toHaveProperty('location_name');
    expect(clientUpdate!.data).not.toHaveProperty('address_line1');
    expect(clientUpdate!.data).not.toHaveProperty('tags');

    expect(state.client_locations).toHaveLength(1);
    expect(state.client_locations[0]).toMatchObject({
      client_id: 'client-existing',
      address_line1: '1201 Alaskan Way',
      is_default: true,
    });
  });

  it('matches built-in and active custom terms by key, id or name', async () => {
    const id = '5af55ee8-717a-466d-a1e6-d9be5f712fd6';
    state.tenant_payment_terms.push({
      payment_term_id: id, name: 'Next First', is_active: true, kind: 'next_month_day', days: 1,
    });
    const results = await importClients(
      ['Net 30', '  due ON receipt ', 'NET_7', ' next FIRST ', id.toUpperCase()].map((payment_terms, index) =>
        csvRow({ client_name: `Client ${index}`, payment_terms })),
    );
    expect(results.every(row => row.success && !row.warnings)).toBe(true);
    expect(state.clients.map(client => client.payment_terms)).toEqual(['net_30', 'due_on_receipt', 'net_7', id, id]);
  });

  it.each(['Net 45', 'Archived'])('creates the client and warns about ignored term %s', async payment_terms => {
    state.tenant_payment_terms.push({
      payment_term_id: '5af55ee8-717a-466d-a1e6-d9be5f712fd6', name: 'Archived', is_active: false, kind: 'days', days: 10,
    });
    const [result] = await importClients([csvRow({ payment_terms })]);
    expect(result).toMatchObject({ success: true, warnings: [expect.stringContaining(payment_terms)] });
    expect(state.clients[0].payment_terms).toBe('');
  });

  it.each([
    ['', 'net_14'], ['net_7', 'net_7'], ['Net 45', 'net_14'],
  ])('only replaces an existing assignment for a recognized CSV term (%s)', async (payment_terms, expected) => {
    state.clients.push({
      tenant: 'tenant-1', client_id: 'client-existing', client_name: 'Harborview Dental Group', payment_terms: 'net_14',
    });
    const [result] = await importClients([csvRow({ payment_terms })], true);
    expect(result.success).toBe(true);
    if (payment_terms === 'Net 45') expect(result.warnings).toEqual([expect.stringContaining('Net 45')]);
    expect(state.clients[0]).toMatchObject({ payment_terms: expected, notes: 'Imported from CSV' });
  });

  it('normalizes case-variant client types on create and update', async () => {
    const createResults = await importClients([
      csvRow({ client_name: 'Case Folded Co', client_type: ' Company ' }),
    ]);

    expect(createResults[0]).toMatchObject({ success: true, message: 'Client created' });
    expect(state.clients[0].client_type).toBe('company');

    const updateResults = await importClients([
      csvRow({ client_name: 'Case Folded Co', client_type: 'INDIVIDUAL' }),
    ], true);

    expect(updateResults[0]).toMatchObject({ success: true, message: 'Client updated' });
    expect(state.clients[0].client_type).toBe('individual');
  });

  it('rejects an unsupported client type without aborting sibling rows', async () => {
    const results = await importClients([
      csvRow({ client_name: 'Valid Before Co', client_type: 'Company' }),
      csvRow({ client_name: 'Invalid Vendor Co', client_type: 'Vendor' }),
      csvRow({ client_name: 'Valid After Person', client_type: 'Individual' }),
    ]);

    expect(results.map((result) => result.success)).toEqual([true, false, true]);
    expect(results[1].message).toContain("client_type must be 'company' or 'individual'");
    expect(state.clients.map((client) => client.client_name)).toEqual([
      'Valid Before Co',
      'Valid After Person',
    ]);
    expect(state.clients.map((client) => client.client_type)).toEqual(['company', 'individual']);
  });

  // Bulk migration is the path tenure actually arrives on: a client whose
  // relationship started years before the AlgaPSA row was written.
  it('stores a mapped client_since on create', async () => {
    const results = await importClients([csvRow({ client_since: '2015-06-01' })]);

    expect(results[0]).toMatchObject({ success: true, message: 'Client created' });
    expect(state.clients[0].client_since).toBe('2015-06-01');
  });

  it('overwrites client_since on update and clears it when the cell is empty', async () => {
    state.clients.push({
      tenant: 'tenant-1',
      client_id: 'client-existing',
      client_name: 'Harborview Dental Group',
      url: '',
      client_since: '2015-06-01',
    });

    const updated = await importClients([csvRow({ client_since: '2011-03-14' })], true);
    expect(updated[0]).toMatchObject({ success: true, message: 'Client updated' });
    expect(state.clients[0].client_since).toBe('2011-03-14');

    const cleared = await importClients([csvRow({ client_since: '' })], true);
    expect(cleared[0]).toMatchObject({ success: true, message: 'Client updated' });
    expect(state.clients[0].client_since).toBeNull();

    // An unmapped column must leave the stored date alone.
    state.clients[0].client_since = '2011-03-14';
    await importClients([csvRow()], true);
    expect(state.clients[0].client_since).toBe('2011-03-14');
  });

  it('fails only the row whose client_since is not a date', async () => {
    const results = await importClients([
      csvRow({ client_name: 'Valid Before Co', client_since: '2015-06-01' }),
      csvRow({ client_name: 'Garbled Date Co', client_since: 'June 2015' }),
      csvRow({ client_name: 'Impossible Date Co', client_since: '2015-02-30' }),
      csvRow({ client_name: 'Valid After Co', client_since: '2020-12-31' }),
    ]);

    expect(results.map((result) => result.success)).toEqual([true, false, false, true]);
    expect(results[1].message).toContain('Client since must be a date');
    expect(state.clients.map((client) => client.client_name)).toEqual([
      'Valid Before Co',
      'Valid After Co',
    ]);
    expect(state.clients.map((client) => client.client_since)).toEqual(['2015-06-01', '2020-12-31']);
  });

  it('updates the existing default location instead of inserting a second one', async () => {
    state.clients.push({
      tenant: 'tenant-1',
      client_id: 'client-existing',
      client_name: 'Harborview Dental Group',
      url: '',
    });
    state.client_locations.push({
      tenant: 'tenant-1',
      location_id: 'loc-1',
      client_id: 'client-existing',
      location_name: 'Old Office',
      address_line1: '1 Old St',
      is_default: true,
    });

    await importClients([csvRow()], true);

    expect(state.client_locations).toHaveLength(1);
    expect(state.client_locations[0]).toMatchObject({
      location_id: 'loc-1',
      location_name: 'Main Office',
      address_line1: '1201 Alaskan Way',
    });
  });

  it('skips existing clients when updateExisting is off and leaves them unchanged', async () => {
    state.clients.push({
      tenant: 'tenant-1',
      client_id: 'client-existing',
      client_name: 'Harborview Dental Group',
      url: 'https://old-url.example',
    });

    const results = await importClients([csvRow()], false);

    expect(results[0]).toMatchObject({
      success: false,
      skipped: true,
      message: 'Client with name Harborview Dental Group already exists',
    });
    expect(state.clients[0].url).toBe('https://old-url.example');
    expect(state.client_locations).toHaveLength(0);
  });

  it('isolates row failures: one bad row rolls back alone and later rows still import', async () => {
    state.failClientInsertNamed = 'Poison Pill LLC';

    const results = await importClients([
      csvRow({ client_name: 'First Fine Co' }),
      csvRow({ client_name: 'Poison Pill LLC' }),
      csvRow({ client_name: 'Third Fine Co' }),
    ]);

    expect(results.map(r => r.success)).toEqual([true, false, true]);
    expect(results[1].message).toBe('simulated insert failure');
    expect(state.clients.map(c => c.client_name)).toEqual(['First Fine Co', 'Third Fine Co']);
    expect(state.client_locations).toHaveLength(2);
  });

  it('reports rows without a client name as failed without aborting the batch', async () => {
    const results = await importClients([
      csvRow({ client_name: '' }),
      csvRow({ client_name: 'Valid Co' }),
    ]);

    expect(results[0]).toMatchObject({ success: false, message: 'Client name is required' });
    expect(results[1]).toMatchObject({ success: true, message: 'Client created' });
    expect(state.clients).toHaveLength(1);
  });

  it('creates tags on create and only missing tags on update', async () => {
    const createResults = await importClients([
      csvRow({ client_name: 'Tagged Co', tags: 'Legal,VIP' }),
    ]);
    expect(createResults[0].success).toBe(true);
    expect(createTagMock).toHaveBeenCalledTimes(2);

    createTagMock.mockClear();
    findTagsByEntityIdMock.mockResolvedValue([{ tag_text: 'legal' }]);

    const updateResults = await importClients([
      csvRow({ client_name: 'Tagged Co', tags: 'Legal,VIP' }),
    ], true);
    expect(updateResults[0].success).toBe(true);
    expect(createTagMock).toHaveBeenCalledTimes(1);
    expect(createTagMock).toHaveBeenCalledWith(expect.objectContaining({ tag_text: 'VIP' }));
  });

  it('applies the tenant default currency to created clients', async () => {
    state.default_billing_settings.push({ tenant: 'tenant-1', default_currency_code: 'EUR' });

    await importClients([csvRow()]);

    expect(state.clients[0].default_currency_code).toBe('EUR');
  });

  it('returns row failures without create permission', async () => {
    hasPermissionAsyncMock.mockResolvedValue(false);

    await expect(importClients([csvRow()])).resolves.toEqual([
      expect.objectContaining({
        success: false,
        message: 'Permission denied: Cannot create clients',
      }),
    ]);
    expect(state.clients).toHaveLength(0);
  });

  it('returns row failures when updateExisting lacks update permission', async () => {
    hasPermissionAsyncMock.mockImplementation(async (_user: any, _resource: string, action: string) => action !== 'update');

    await expect(importClients([csvRow()], true)).resolves.toEqual([
      expect.objectContaining({
        success: false,
        message: 'Permission denied: Cannot update clients',
      }),
    ]);
  });
});
