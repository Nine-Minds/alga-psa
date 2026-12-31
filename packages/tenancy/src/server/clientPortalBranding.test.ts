import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  settings: {} as Record<string, unknown>,
  tenantCompanyRow: undefined as Record<string, unknown> | undefined,
}));

const tableQuery = (name: string) => {
  const query: any = {};
  for (const method of ['select', 'where', 'whereNull', 'orderByRaw']) {
    query[method] = () => query;
  }
  query.first = async () =>
    (name.split(' ')[0] === 'tenant_settings' ? { settings: state.settings } : state.tenantCompanyRow);
  return query;
};

vi.mock('server-only', () => ({}));
vi.mock('@alga-psa/db', () => ({
  createTenantKnex: async () => ({ knex: { raw: (value: string) => value } }),
  getConnection: async () => ({ raw: (value: string) => value }),
  tenantDb: () => ({ table: tableQuery, tenantJoin: () => {} }),
}));
vi.mock('@alga-psa/core/features', () => ({ isEnterprise: true }));

import { getClientPortalBrandingByTenantId } from './clientPortalBranding';

describe('client portal branding', () => {
  beforeEach(() => {
    state.settings = {};
    state.tenantCompanyRow = undefined;
  });

  it('carries the resolved support contact alongside the branding allow-list', async () => {
    state.settings = {
      branding: { clientName: 'Example', primaryColor: '#123456', nested: { credential: 'private' } },
      supportEmail: 'help@example.test',
      supportPhone: '+15551234567',
      supportContactDisplay: { phone: true, email: true, address: true },
    };
    state.tenantCompanyRow = { phone: '+15559999999', email: 'office@example.test', city: 'Toronto' };

    const branding = await getClientPortalBrandingByTenantId('tenant-a');

    expect(branding).toMatchObject({ clientName: 'Example' });
    expect(branding).not.toHaveProperty('nested');
    // Only the resolved lines reach the portal: the raw settings values and the
    // admin's ticks stay server-side, so an unticked field is never serialized.
    expect(branding).not.toHaveProperty('supportEmail');
    expect(branding).not.toHaveProperty('supportPhone');
    expect(branding).not.toHaveProperty('supportContactDisplay');
    expect(branding).not.toHaveProperty('supportContactFallback');
    // Typed values win per field; the address only ever comes from the location.
    expect(branding?.supportContact).toEqual({
      phone: '+15551234567',
      email: 'help@example.test',
      address: 'Toronto',
    });
  });

  it('prints only the lines the admin ticked', async () => {
    state.settings = {
      branding: { clientName: 'Example' },
      supportEmail: 'help@example.test',
      supportPhone: '+15551234567',
      supportContactDisplay: { phone: false, email: true, address: false },
    };
    state.tenantCompanyRow = { phone: '+15559999999', email: 'office@example.test', city: 'Toronto' };

    const branding = await getClientPortalBrandingByTenantId('tenant-a');

    expect(branding?.supportContact).toEqual({
      phone: null,
      email: 'help@example.test',
      address: null,
    });
  });

  it('still returns the contact for a tenant that never saved branding', async () => {
    state.settings = { supportContactDisplay: { phone: true, email: true, address: false } };
    state.tenantCompanyRow = { phone: '+15559999999', email: 'office@example.test' };

    const branding = await getClientPortalBrandingByTenantId('tenant-a');

    expect(branding?.supportContact).toEqual({
      phone: '+15559999999',
      email: 'office@example.test',
      address: null,
    });
  });

  it('publishes nothing for a tenant that never opted in', async () => {
    state.settings = { supportEmail: 'help@example.test' };
    state.tenantCompanyRow = { phone: '+15559999999', email: 'office@example.test', city: 'Toronto' };

    await expect(getClientPortalBrandingByTenantId('tenant-a')).resolves.toBeNull();
  });

  it('returns null when there is neither branding nor a contact', async () => {
    await expect(getClientPortalBrandingByTenantId('tenant-a')).resolves.toBeNull();
  });
});
