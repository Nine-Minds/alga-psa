import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  permittedClientIds: new Set<string>(['client-1']),
  clientRows: [] as any[],
  client: null as any,
  contacts: [] as any[],
  locations: [] as any[],
  filterLocations: [] as any[],
  savedContact: null as any,
  contactFields: [] as string[],
  lastClientNarrowing: false,
  lastContactNarrowing: false,
  redactedFieldsOverride: null as string[] | null,
}));
const permissionMock = vi.fn(async () => true);
const permissionsMock = vi.fn(async () => [{ granted: true }, { granted: false }]);
const clientModelMock = vi.fn(async () => state.client);
const contactsByClientMock = vi.fn(async (_trx: any, _tenant: any, _id: any, _status: any, _sort: any, _direction: any, scope: any) => {
  scope?.narrowQuery?.({ where: () => { state.lastContactNarrowing = true; return {} as any; } });
  return state.contacts;
});
const searchClientsMock = vi.fn(async (_trx: any, _tenant: any, _user: any, params: any = {}, scope: any) => {
  scope?.narrowQuery?.({ where: () => { state.lastClientNarrowing = true; return {} as any; } });
  const term = (params.search ?? '').trim();
  const nameMatches = new Set(state.clientRows.filter(client => client.client_name.includes(term)).map(client => client.client_id));
  let clients = state.clientRows.filter((client) => state.permittedClientIds.has(client.client_id)
    && (nameMatches.has(client.client_id) || client.notes?.includes(term)));
  if (scope?.filterClientIds) {
    const ids = await scope.filterClientIds(clients.map(client => client.client_id), {}, scope.includeNameMatches && term ? nameMatches : undefined);
    clients = clients.filter(client => ids.has(client.client_id));
  }
  const size = params.pageSize ?? 25;
  const offset = (params.page ?? 0) * size;
  return { clients: clients.slice(offset, offset + size), total: clients.length };
});

vi.mock('@alga-psa/auth', () => ({
  withAuth: (handler: any) => (...args: any[]) => Reflect.apply(handler, null, [{ user_id: 'user-1', user_type: 'internal', roles: [] }, { tenant: 'tenant-1' }, ...args]),
  hasPermission: (...args: any[]) => Reflect.apply(permissionMock, null, args),
  checkMultiplePermissions: () => permissionsMock(),
}));
vi.mock('@alga-psa/db', () => ({
  createTenantKnex: async () => ({ knex: {} }),
  withTransaction: async (_db: any, callback: any) => callback({}),
  tenantDb: () => ({ tenantJoin: vi.fn(), table: (table: string) => {
    const rows = table === 'client_locations as loc' ? state.filterLocations : [];
    const query: any = { where: () => query, whereRaw: () => query, select: () => query, orderBy: () => query,
      first: async () => table === 'contacts' ? state.savedContact : undefined,
      then: (resolve: (value: any[]) => unknown, reject: (error: unknown) => unknown) => Promise.resolve(rows).then(resolve, reject) };
    return query;
  } }),
}));
vi.mock('@alga-psa/authorization/clientScopeAuthorization', () => ({
  createClientScopeContext: async () => ({
    narrowing: async (resource: string) => ({ apply: (query: any) => {
      if (resource === 'client') state.lastClientNarrowing = true;
      query.where?.(() => {});
      return query;
    } }),
    permits: async (_resource: string, id: string) => state.permittedClientIds.has(id),
  }),
}));
vi.mock('@alga-psa/authorization/clientReadAuthorization', () => ({
  createContactReadDecider: async () => async () => ({ allowed: true, redactedFields: state.contactFields }),
  createClientAccessDecider: async () => async (row: any) => row.client_id === 'client-denied'
    ? { allowed: false, redactedFields: [] }
    : state.redactedFieldsOverride
    ? { allowed: true, redactedFields: state.redactedFieldsOverride }
    : row.client_id === 'client-location-redacted'
      ? { allowed: true, redactedFields: ['location_address'] }
      : row.client_id === 'client-location-id-hidden'
        ? { allowed: true, redactedFields: ['client_id'] }
      : row.client_id === 'client-redacted'
      ? { allowed: true, redactedFields: ['client_name', 'billing_email', 'clients.lifecycle_status', 'clients.default_currency_code'] }
      : { allowed: true, redactedFields: [] },
}));
vi.mock('@alga-psa/shared/ticketClients/clients', () => ({ getClientById: (...args: any[]) => Reflect.apply(clientModelMock, null, args) }));
vi.mock('@alga-psa/shared/ticketClients/contacts', () => ({
  getContactByContactNameId: vi.fn(), getAllActiveContacts: vi.fn(), getContactsByClient: (...args: any[]) => Reflect.apply(contactsByClientMock, null, args),
}));
vi.mock('@alga-psa/shared/ticketClients/clientPicker', () => ({ searchClientsForPicker: (...args: any[]) => Reflect.apply(searchClientsMock, null, args) }));
vi.mock('@alga-psa/shared/ticketClients/locations', () => ({ getClientLocations: async () => state.locations }));
vi.mock('@alga-psa/shared/models/contactLocation', () => ({ getContactLocations: vi.fn(), resolveContactLocationId: vi.fn() }));
vi.mock('@alga-psa/shared/billingClients/billingProfiles', () => ({ listClientBillingProfiles: vi.fn() }));
vi.mock('@alga-psa/tags/lib/displayTags', () => ({ attachDisplayTags: async (_db: any, _tenant: any, _user: any, _type: any, rows: any[]) => rows.map((row) => ({ ...row, displayTags: [] })) }));
vi.mock('@alga-psa/formatting/avatarUtils', () => ({ getClientLogoUrl: vi.fn(async () => 'https://logo.invalid/client.png') }));

import { getClientById, getClientLocations, getContactsByClient, searchClientsForPicker, listTicketFilterLocations } from './clientLookupActions';

describe('ticket client lookup authorization integration', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.permittedClientIds = new Set(['client-1']);
    state.clientRows = [];
    state.client = null;
    state.contacts = [];
    state.locations = [];
    state.filterLocations = [];
    state.savedContact = null;
    state.contactFields = [];
    permissionMock.mockResolvedValue(true);
    state.lastClientNarrowing = false;
    state.lastContactNarrowing = false;
    state.redactedFieldsOverride = null;
    permissionsMock.mockResolvedValue([{ granted: true }, { granted: false }]);
  });

  it('refuses contacts for an out-of-scope client and applies contact narrowing to allowed reads', async () => {
    await expect(getContactsByClient('client-denied')).rejects.toThrow('VALIDATION_ERROR');
    expect(contactsByClientMock).not.toHaveBeenCalled();

    state.contacts = [{ contact_name_id: 'contact-1', full_name: 'Visible contact' }];
    await expect(getContactsByClient('client-1')).resolves.toEqual(state.contacts);
    expect(state.lastContactNarrowing).toBe(true);
  });

  it('preserves billing projection on client detail reads', async () => {
    state.client = { client_id: 'client-1', client_name: 'Visible client', billing_email: 'billing-canary@example.test', billing_contact_id: 'contact-billing' };
    const result = await getClientById('client-1');
    expect(result).toMatchObject({ client_id: 'client-1', client_name: 'Visible client' });
    expect(result).not.toHaveProperty('billing_email');
    expect(result).not.toHaveProperty('billing_contact_id');
  });

  it('masks nested client properties and the website aliases on detail reads', async () => {
    state.client = {
      client_id: 'client-1', client_name: 'Visible client', url: 'https://private.example',
      properties: { website: 'https://private.example', industry: 'Private industry', status: 'Active' },
    };
    state.redactedFieldsOverride = ['properties.industry', 'url'];

    const result = await getClientById('client-1');

    expect(result).not.toHaveProperty('url');
    expect(result?.properties).toEqual({ status: 'Active' });
  });

  it('keeps ticket location reads scoped and masks address fields before returning them', async () => {
    state.locations = [{ location_id: 'location-1', client_id: 'client-location-redacted', location_name: 'Office', address_line1: 'Hidden street' }];
    state.permittedClientIds.add('client-location-redacted');
    const result = await getClientLocations('client-location-redacted');
    expect(result).toEqual([{ location_id: 'location-1', client_id: 'client-location-redacted', location_name: 'Office', address_line1: null }]);
    await expect(getClientLocations('client-denied')).resolves.toEqual([]);

    state.permittedClientIds.add('client-location-id-hidden');
    await expect(getClientLocations('client-location-id-hidden')).resolves.toEqual([]);
  });

  it('does not use a redacted street address as a ticket filter fallback label', async () => {
    state.permittedClientIds.add('client-location-redacted');
    state.filterLocations = [
      { location_id: 'location-hidden-address', location_name: null, address_line1: 'Hidden street canary', client_id: 'client-location-redacted', client_name: 'Client' },
      { location_id: 'location-named', location_name: 'Permitted Office', address_line1: 'Visible street', client_id: 'client-1', client_name: 'Client' },
    ];
    const options = await listTicketFilterLocations();
    expect(options).toEqual([
      { location_id: 'location-hidden-address', location_name: 'location-hidden-address', client_id: 'client-location-redacted', client_name: 'Client' },
      { location_id: 'location-named', location_name: 'Permitted Office', client_id: 'client-1', client_name: 'Client' },
    ]);
    expect(JSON.stringify(options)).not.toContain('Hidden street canary');
  });

  it('filters record-denied clients and masks record-redacted picker identity', async () => {
    state.permittedClientIds = new Set(['client-1', 'client-denied', 'client-redacted']);
    state.clientRows = [
      { client_id: 'client-1', client_name: 'Visible client', client_type: 'company', is_inactive: false, lifecycle_status: 'active', default_currency_code: 'CAD', notes: 'private' },
      { client_id: 'client-denied', client_name: 'Denied client', client_type: 'company', is_inactive: false },
      { client_id: 'client-redacted', client_name: 'Hidden name', client_type: 'company', is_inactive: false, lifecycle_status: 'prospect', default_currency_code: 'JPY' },
      { client_id: 'client-out-of-scope', client_name: 'Out of scope', client_type: 'company', is_inactive: false },
    ];
    const result = await searchClientsForPicker();
    expect(result.clients).toEqual([
      { client_id: 'client-1', client_name: 'Visible client', client_type: 'company', is_inactive: false, logoUrl: null, displayTags: [], lifecycle_status: 'active', default_currency_code: 'CAD' },
      { client_id: 'client-redacted', client_name: null, client_type: 'company', is_inactive: false, logoUrl: null, displayTags: [], lifecycle_status: null, default_currency_code: null },
    ]);
    expect(result.total).toBe(2);
    expect(state.lastClientNarrowing).toBe(true);
  });
  it.each(['no coarse permission', 'out of scope', 'hidden field', 'authorized'])(
    'projects saved contact into the ticket preload for %s', async (mode) => {
      state.client = { client_id: 'client-1', properties: {
        primary_contact_id: 'contact-canary', primary_contact_name: 'Saved name canary', industry: 'Visible',
      } };
      if (mode !== 'out of scope') state.savedContact = { contact_name_id: 'contact-canary', full_name: 'Authorized name', client_id: 'client-1' };
      if (mode === 'no coarse permission') permissionMock.mockResolvedValue(false);
      if (mode === 'hidden field') state.contactFields = ['contacts.contact_name_id'];
      const response = await getClientById('client-1');
      expect(JSON.stringify(response)).not.toContain('Saved name canary');
      if (mode === 'authorized') {
        expect(response?.properties).toMatchObject({ primary_contact_id: 'contact-canary', primary_contact_name: 'Authorized name' });
      } else {
        expect(response?.properties).toEqual({ industry: 'Visible' });
        expect(JSON.stringify(response)).not.toContain('contact-canary');
      }
    },
  );

  it('counts search hits only when the matching field is visible', async () => {
    permissionsMock.mockResolvedValue([{ granted: true }, { granted: true }]);
    state.clientRows = [
      { client_id: 'client-1', client_name: 'Alpha', notes: 'Office' },
      { client_id: 'client-2', client_name: 'Office West' },
      { client_id: 'client-3', client_name: 'Office East' },
      { client_id: 'client-denied', client_name: 'Office North' },
      { client_id: 'client-out-of-scope', client_name: 'Office South' },
    ];
    state.permittedClientIds = new Set(['client-1', 'client-2', 'client-3', 'client-denied']);
    state.redactedFieldsOverride = ['notes'];

    const first = await searchClientsForPicker({ search: 'Office', pageSize: 1 });
    const next = await searchClientsForPicker({ search: 'Office', pageSize: 1, page: 1 });
    const empty = await searchClientsForPicker({ search: 'Office', pageSize: 1, page: 2 });
    expect(first).toMatchObject({ total: 2, clients: [{ client_id: 'client-2' }] });
    expect(next).toMatchObject({ total: 2, clients: [{ client_id: 'client-3' }] });
    expect(empty).toEqual({ total: 2, clients: [] });

    state.redactedFieldsOverride = ['client_name'];
    await expect(searchClientsForPicker({ search: 'Office' })).resolves.toEqual({ total: 0, clients: [] });

    state.redactedFieldsOverride = null;
    const unrestricted = await searchClientsForPicker({ search: 'Office' });
    expect(unrestricted.total).toBe(3);
    expect(unrestricted.clients.map(client => client.client_id)).toEqual(['client-1', 'client-2', 'client-3']);

    permissionsMock.mockResolvedValue([{ granted: true }, { granted: false }]);
    await expect(searchClientsForPicker({ search: 'Office' })).resolves.toMatchObject({ total: 2 });
    await expect(searchClientsForPicker({ search: 'Alpha' })).resolves.toMatchObject({ total: 1 });
  });

  it('counts and pages authorized matches even when the first unrestricted page is denied', async () => {
    state.clientRows = [
      { client_id: 'client-denied', client_name: 'Match A private', notes: 'Private metadata' },
      { client_id: 'client-location-id-hidden', client_name: 'Match B private' },
      { client_id: 'client-1', client_name: 'Match C' },
      { client_id: 'client-2', client_name: 'Match D' },
      { client_id: 'client-3', client_name: 'Match E' },
      { client_id: 'client-out-of-scope', client_name: 'Match F private' },
    ];
    state.permittedClientIds = new Set(state.clientRows.slice(0, 5).map(client => client.client_id));
    const first = await searchClientsForPicker({ search: 'Match', pageSize: 2 });
    const next = await searchClientsForPicker({ search: 'Match', pageSize: 2, page: 1 });
    expect(first.clients.map(client => client.client_id)).toEqual(['client-1', 'client-2']);
    expect(next.clients.map(client => client.client_id)).toEqual(['client-3']);
    expect([first.total, next.total]).toEqual([3, 3]);
    expect(JSON.stringify([first, next])).not.toMatch(/private|denied|id-hidden|out-of-scope/i);
    await expect(searchClientsForPicker({ search: 'Missing' })).resolves.toEqual({ clients: [], total: 0 });
    await expect(searchClientsForPicker({ search: 'Match A' })).resolves.toEqual({ clients: [], total: 0 });
    const unrestricted = await searchClientsForPicker({ search: 'Match C' });
    expect(unrestricted).toMatchObject({ total: 1, clients: [{ client_id: 'client-1', client_name: 'Match C' }] });
  });

});
