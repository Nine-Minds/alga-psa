import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  rows: {} as Record<string, Record<string, unknown> | undefined>,
  orderByRaw: [] as string[],
  wheres: [] as unknown[],
  whereNulls: [] as string[],
  joins: [] as string[],
}));

vi.mock('@alga-psa/db', () => ({
  tenantDb: vi.fn(() => ({
    table: vi.fn((name: string) => {
      const query: any = {};
      query.select = vi.fn(() => query);
      query.where = vi.fn((clause: unknown) => { state.wheres.push(clause); return query; });
      query.whereNull = vi.fn((column: string) => { state.whereNulls.push(column); return query; });
      query.orderByRaw = vi.fn((sql: string) => { state.orderByRaw.push(sql); return query; });
      query.first = vi.fn(async () => state.rows[name.split(' ')[0]]);
      return query;
    }),
    tenantJoin: vi.fn((_query: unknown, table: string) => { state.joins.push(table); }),
  })),
}));

import { fetchTenantDefaultCompanyLocationRow, resolveTenantSupportContact } from './tenantSupportContact';

const knex: any = { raw: vi.fn((value: string) => value) };

const office = {
  client_id: 'tenant-client',
  client_name: 'Managed Nerds',
  phone: '+1 206 555 0100',
  email: 'office@managednerds.test',
  address_line1: '1 Main Street',
  city: 'Seattle',
  state_province: 'WA',
  postal_code: '98101',
  country_name: 'United States',
};

describe('fetchTenantDefaultCompanyLocationRow', () => {
  beforeEach(() => {
    state.rows = { tenant_companies: { ...office } };
    state.orderByRaw = [];
  });

  it('keeps the billing-address-first order documents have always used', async () => {
    await fetchTenantDefaultCompanyLocationRow(knex, 'tenant-1', 'billing');

    expect(state.orderByRaw).toEqual([
      'cl.is_billing_address DESC NULLS LAST, cl.is_default DESC NULLS LAST',
    ]);
  });

  it('puts the main office first when asked for the default location', async () => {
    await fetchTenantDefaultCompanyLocationRow(knex, 'tenant-1', 'default');

    expect(state.orderByRaw).toEqual([
      'cl.is_default DESC NULLS LAST, cl.is_billing_address DESC NULLS LAST',
    ]);
  });
});

describe('resolveTenantSupportContact', () => {
  beforeEach(() => {
    state.rows = { tenant_companies: { ...office } };
    state.orderByRaw = [];
    state.wheres = [];
    state.whereNulls = [];
    state.joins = [];
  });

  it('prefers what the admin typed, field by field', async () => {
    const contact = await resolveTenantSupportContact(knex, 'tenant-1', {
      supportEmail: 'help@managednerds.test',
      supportPhone: '+1 800 555 0199',
    });

    expect(contact).toEqual({
      phone: '+1 800 555 0199',
      email: 'help@managednerds.test',
      address: expect.stringContaining('1 Main Street'),
    });
  });

  it('falls back per field, so a typed phone keeps the location email', async () => {
    const contact = await resolveTenantSupportContact(knex, 'tenant-1', {
      supportPhone: '+1 800 555 0199',
      supportEmail: '   ',
    });

    expect(contact).toMatchObject({
      phone: '+1 800 555 0199',
      email: 'office@managednerds.test',
    });
  });

  it('falls back to the location for both fields when nothing was typed', async () => {
    const contact = await resolveTenantSupportContact(knex, 'tenant-1', {});

    expect(contact).toMatchObject({
      phone: '+1 206 555 0100',
      email: 'office@managednerds.test',
    });
    expect(contact?.address).toContain('Seattle');
    expect(contact?.address).toContain('United States');
  });

  it('asks for the default location first, unlike the billing-address order', async () => {
    await resolveTenantSupportContact(knex, 'tenant-1', {});

    expect(state.orderByRaw).toEqual([
      'cl.is_default DESC NULLS LAST, cl.is_billing_address DESC NULLS LAST',
    ]);
  });

  it('only looks at the tenant\'s own company, and never a deleted one', async () => {
    await resolveTenantSupportContact(knex, 'tenant-1', {});

    expect(state.wheres).toEqual([{ 'tc.is_default': true }]);
    expect(state.whereNulls).toEqual(['tc.deleted_at']);
    expect(state.joins).toEqual(['clients as c', 'client_locations as cl']);
  });

  it('keeps the typed values when there is no default company at all', async () => {
    state.rows = {};

    await expect(
      resolveTenantSupportContact(knex, 'tenant-1', { supportEmail: 'help@managednerds.test' }),
    ).resolves.toEqual({
      phone: null,
      email: 'help@managednerds.test',
      address: null,
    });
  });

  it('survives a default company with no locations', async () => {
    state.rows = { tenant_companies: { client_id: 'tenant-client', client_name: 'Managed Nerds' } };

    await expect(resolveTenantSupportContact(knex, 'tenant-1', {})).resolves.toBeNull();
  });

  it('returns null when neither branding nor a location says anything', async () => {
    state.rows = {};

    await expect(resolveTenantSupportContact(knex, 'tenant-1', {})).resolves.toBeNull();
    await expect(
      resolveTenantSupportContact(knex, 'tenant-1', { supportEmail: '', supportPhone: '  ' }),
    ).resolves.toBeNull();
  });
});
