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

import {
  fetchTenantCompanyContact,
  fetchTenantDefaultCompanyLocationRow,
  parseSupportContactDisplay,
  resolveTenantSupportContact,
  selectPublishedSupportLines,
  SUPPORT_CONTACT_DISPLAY_NONE,
} from './tenantSupportContact';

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
      '(cl.is_active IS NOT FALSE) DESC, cl.is_default DESC NULLS LAST, cl.is_billing_address DESC NULLS LAST',
    ]);
  });
});

// The panel publishes nothing by default, so every resolution case has to say
// which lines the admin ticked.
const everyLine = { phone: true, email: true, address: true };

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
      supportContactDisplay: everyLine,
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
      supportContactDisplay: everyLine,
    });

    expect(contact).toMatchObject({
      phone: '+1 800 555 0199',
      email: 'office@managednerds.test',
    });
  });

  it('falls back to the location for both fields when nothing was typed', async () => {
    const contact = await resolveTenantSupportContact(knex, 'tenant-1', {
      supportContactDisplay: everyLine,
    });

    expect(contact).toMatchObject({
      phone: '+1 206 555 0100',
      email: 'office@managednerds.test',
    });
    expect(contact?.address).toContain('Seattle');
    expect(contact?.address).toContain('United States');
  });

  it('asks for the default location first, unlike the billing-address order', async () => {
    await resolveTenantSupportContact(knex, 'tenant-1', { supportContactDisplay: everyLine });

    expect(state.orderByRaw).toEqual([
      '(cl.is_active IS NOT FALSE) DESC, cl.is_default DESC NULLS LAST, cl.is_billing_address DESC NULLS LAST',
    ]);
  });

  it('only looks at the tenant\'s own company, and never a deleted one', async () => {
    await resolveTenantSupportContact(knex, 'tenant-1', { supportContactDisplay: everyLine });

    expect(state.wheres).toEqual([{ 'tc.is_default': true }]);
    expect(state.whereNulls).toEqual(['tc.deleted_at']);
    expect(state.joins).toEqual(['clients as c', 'client_locations as cl']);
  });

  it('keeps the typed values when there is no default company at all', async () => {
    state.rows = {};

    await expect(
      resolveTenantSupportContact(knex, 'tenant-1', {
        supportEmail: 'help@managednerds.test',
        supportContactDisplay: everyLine,
      }),
    ).resolves.toEqual({
      phone: null,
      email: 'help@managednerds.test',
      address: null,
    });
  });

  it('survives a default company with no locations', async () => {
    state.rows = { tenant_companies: { client_id: 'tenant-client', client_name: 'Managed Nerds' } };

    await expect(
      resolveTenantSupportContact(knex, 'tenant-1', { supportContactDisplay: everyLine }),
    ).resolves.toBeNull();
  });

  it('returns null when neither branding nor a location says anything', async () => {
    state.rows = {};

    await expect(
      resolveTenantSupportContact(knex, 'tenant-1', { supportContactDisplay: everyLine }),
    ).resolves.toBeNull();
    await expect(
      resolveTenantSupportContact(knex, 'tenant-1', {
        supportEmail: '',
        supportPhone: '  ',
        supportContactDisplay: everyLine,
      }),
    ).resolves.toBeNull();
  });

  it('publishes nothing until a line is ticked, and skips the lookup', async () => {
    for (const display of [undefined, {}, { phone: false, email: false, address: false }, 'yes']) {
      await expect(
        resolveTenantSupportContact(knex, 'tenant-1', {
          supportEmail: 'help@managednerds.test',
          supportPhone: '+1 800 555 0199',
          supportContactDisplay: display,
        }),
      ).resolves.toBeNull();
    }

    // Nothing to publish means nothing to look up.
    expect(state.orderByRaw).toEqual([]);
  });

  it('leaves out the lines the admin did not tick', async () => {
    await expect(
      resolveTenantSupportContact(knex, 'tenant-1', {
        supportEmail: 'help@managednerds.test',
        supportPhone: '+1 800 555 0199',
        supportContactDisplay: { phone: true, email: false, address: false },
      }),
    ).resolves.toEqual({ phone: '+1 800 555 0199', email: null, address: null });

    await expect(
      resolveTenantSupportContact(knex, 'tenant-1', {
        supportContactDisplay: { phone: false, email: false, address: true },
      }),
    ).resolves.toEqual({
      phone: null,
      email: null,
      address: expect.stringContaining('Seattle'),
    });
  });

  // The settings form's portal preview has to show what a box would publish
  // before it is ticked and saved, so the company lookup and the per-line
  // choice are separable.
  it('reads the company contact whatever the ticks say, for the settings preview', async () => {
    await expect(fetchTenantCompanyContact(knex, 'tenant-1')).resolves.toEqual({
      phone: '+1 206 555 0100',
      email: 'office@managednerds.test',
      address: expect.stringContaining('1 Main Street'),
    });

    expect(state.orderByRaw).toEqual([
      '(cl.is_active IS NOT FALSE) DESC, cl.is_default DESC NULLS LAST, cl.is_billing_address DESC NULLS LAST',
    ]);
  });

  it('has no company contact when the tenant never named its own company', async () => {
    state.rows = {};

    await expect(fetchTenantCompanyContact(knex, 'tenant-1')).resolves.toBeNull();
  });

  // Clients are told to call this number, so a retired office is no answer:
  // active locations sort first, and a deactivated one on its own publishes
  // nothing. Invoices keep printing whatever location they find.
  it('never publishes a location the admin deactivated', async () => {
    state.rows = { tenant_companies: { ...office, is_active: false } };

    await expect(fetchTenantCompanyContact(knex, 'tenant-1')).resolves.toBeNull();
    await expect(
      resolveTenantSupportContact(knex, 'tenant-1', {
        supportPhone: '+1 800 555 0199',
        supportContactDisplay: everyLine,
      }),
    ).resolves.toEqual({ phone: '+1 800 555 0199', email: null, address: null });

    expect(state.orderByRaw[0]).toMatch(/^\(cl\.is_active IS NOT FALSE\) DESC/);
  });

  it('keeps a location that never said whether it is active', async () => {
    state.rows = { tenant_companies: { ...office, is_active: null } };

    await expect(fetchTenantCompanyContact(knex, 'tenant-1')).resolves.toMatchObject({
      phone: '+1 206 555 0100',
      email: 'office@managednerds.test',
    });
  });

  it('picks the published lines from a company contact without touching the database', async () => {
    const company = {
      phone: '+1 206 555 0100',
      email: 'office@managednerds.test',
      address: '1 Main Street, Seattle',
    };

    expect(selectPublishedSupportLines(
      { supportPhone: '+1 800 555 0199', supportContactDisplay: everyLine },
      company,
    )).toEqual({
      phone: '+1 800 555 0199',
      email: 'office@managednerds.test',
      address: '1 Main Street, Seattle',
    });

    expect(selectPublishedSupportLines(
      { supportPhone: '+1 800 555 0199', supportContactDisplay: { phone: true, email: false, address: false } },
      company,
    )).toEqual({ phone: '+1 800 555 0199', email: null, address: null });

    expect(selectPublishedSupportLines({ supportContactDisplay: everyLine }, null)).toBeNull();
    expect(selectPublishedSupportLines({ supportPhone: '+1 800 555 0199' }, company)).toBeNull();
    expect(state.orderByRaw).toEqual([]);
  });

  it('only accepts a literal true from the stored settings bag', async () => {
    expect(parseSupportContactDisplay({ phone: 'true', email: 1, address: true })).toEqual({
      phone: false,
      email: false,
      address: true,
    });
    expect(parseSupportContactDisplay(null)).toEqual(SUPPORT_CONTACT_DISPLAY_NONE);
    expect(parseSupportContactDisplay([true])).toEqual(SUPPORT_CONTACT_DISPLAY_NONE);
  });
});
