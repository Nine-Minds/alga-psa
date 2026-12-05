import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  settings: {
    branding: {
      logoUrl: 'https://cdn.example.test/logo.svg',
      primaryColor: '#123456',
      secondaryColor: '#654321',
      clientName: 'Example',
      logoMarkSource: { kind: 'square', documentId: 'private-document' },
      nested: { credential: 'private' },
      unexpected: ['private'],
    },
    supportEmail: 'help@example.test',
    supportPhone: '+15551234567',
    supportContactDisplay: { phone: true, email: true, address: true },
  },
  // The support contact lookup reads the tenant's own company, so the table
  // mock has to answer per table rather than hand back settings every time.
  tenantCompanyRow: undefined as Record<string, unknown> | undefined,
}));

vi.mock('next/cache', () => ({ revalidateTag: vi.fn() }));
vi.mock('@alga-psa/db', () => ({
  getConnection: async () => ({ raw: (value: string) => value }),
  tenantDb: () => ({
    table: (name: string) => {
      const query: any = {};
      for (const method of ['select', 'where', 'whereNull', 'orderByRaw']) {
        query[method] = () => query;
      }
      query.first = async () =>
        (name.split(' ')[0] === 'tenant_settings' ? { settings: state.settings } : state.tenantCompanyRow);
      return query;
    },
    tenantJoin: () => {},
  }),
}));
vi.mock('@alga-psa/core/features', () => ({ isEnterprise: true }));
vi.mock('@alga-psa/auth', () => ({
  withOptionalAuth: (fn: any) => (...args: any[]) => fn({ user_id: 'user-a' }, { tenant: 'tenant-a' }, ...args),
  withAuth: (fn: any) => (...args: any[]) => fn({ user_id: 'user-a' }, { tenant: 'tenant-a' }, ...args),
}));

import { getTenantBrandingAction, getTenantBrandingByIdAction } from './tenantBrandingActions';

describe('tenant branding response projection', () => {
  beforeEach(() => {
    state.settings.branding = {
      logoUrl: 'https://cdn.example.test/logo.svg',
      primaryColor: '#123456',
      secondaryColor: '#654321',
      clientName: 'Example',
      logoMarkSource: { kind: 'square', documentId: 'private-document' },
      nested: { credential: 'private' },
      unexpected: ['private'],
    };
    state.settings.supportContactDisplay = { phone: true, email: true, address: true };
  });

  it('projects authenticated and public branding responses using the same allow-list', async () => {
    for (const read of [getTenantBrandingAction(), getTenantBrandingByIdAction('tenant-a')]) {
      await expect(read).resolves.toMatchObject({
        logoUrl: 'https://cdn.example.test/logo.svg',
        primaryColor: '#123456',
        clientName: 'Example',
        supportEmail: 'help@example.test',
        supportPhone: '+15551234567',
      });
      const response = await read;
      expect(response).not.toHaveProperty('logoMarkSource');
      expect(response).not.toHaveProperty('nested');
      expect(response).not.toHaveProperty('unexpected');
    }
  });

  it('resolves the support contact for the session tenant and withholds it from the public read', async () => {
    // Resolved on read, never from the stored bag.
    await expect(getTenantBrandingAction()).resolves.toMatchObject({
      supportContact: {
        phone: '+15551234567',
        email: 'help@example.test',
        address: null,
      },
    });
    // Unauthenticated and caller-supplied tenant id: branding allow-list only.
    await expect(getTenantBrandingByIdAction('tenant-a')).resolves.not.toHaveProperty('supportContact');
  });

  it('returns the display choice to the settings form and withholds a contact nobody published', async () => {
    await expect(getTenantBrandingAction()).resolves.toMatchObject({
      supportContactDisplay: { phone: true, email: true, address: true },
    });

    state.settings.supportContactDisplay = { phone: false, email: false, address: false };

    const unpublished = await getTenantBrandingAction();
    expect(unpublished).not.toHaveProperty('supportContact');
    expect(unpublished).toMatchObject({
      supportContactDisplay: { phone: false, email: false, address: false },
    });
  });
});
