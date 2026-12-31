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
  // Branding reads are open to every session in the tenant, so who is asking
  // decides whether the admin-only fields come back.
  userType: 'internal' as 'internal' | 'client',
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
  withOptionalAuth: (fn: any) => (...args: any[]) =>
    fn({ user_id: 'user-a', user_type: state.userType }, { tenant: 'tenant-a' }, ...args),
  withAuth: (fn: any) => (...args: any[]) =>
    fn({ user_id: 'user-a', user_type: state.userType }, { tenant: 'tenant-a' }, ...args),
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
    state.tenantCompanyRow = undefined;
    state.userType = 'internal';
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

  it('hands the settings form the company contact a blank line would fall back to', async () => {
    state.tenantCompanyRow = {
      phone: '+1 206 555 0100',
      email: 'office@example.test',
      address_line1: '1 Main Street',
      city: 'Seattle',
    };
    // Nothing published yet: the form still needs the fallback so its portal
    // preview can show what ticking a box would print.
    state.settings.supportContactDisplay = { phone: false, email: false, address: false };

    const branding = await getTenantBrandingAction();
    expect(branding).not.toHaveProperty('supportContact');
    expect(branding).toMatchObject({
      supportContactFallback: {
        phone: '+1 206 555 0100',
        email: 'office@example.test',
        address: expect.stringContaining('1 Main Street'),
      },
    });

    // Unauthenticated read keeps the branding allow-list only.
    await expect(getTenantBrandingByIdAction('tenant-a')).resolves.not.toHaveProperty('supportContactFallback');
  });

  it('serves the settings form even when the tenant never saved branding', async () => {
    // First run: no settings.branding key at all. The form still needs the ticks
    // and the company fallback, or its portal preview cannot answer what ticking
    // Address would print.
    (state.settings as { branding?: unknown }).branding = undefined;
    state.settings.supportContactDisplay = { phone: false, email: false, address: false };
    state.tenantCompanyRow = {
      phone: '+1 206 555 0100',
      email: 'office@example.test',
      address_line1: '1 Main Street',
      city: 'Seattle',
    };

    await expect(getTenantBrandingAction()).resolves.toMatchObject({
      supportContactDisplay: { phone: false, email: false, address: false },
      supportContactFallback: {
        phone: '+1 206 555 0100',
        email: 'office@example.test',
        address: expect.stringContaining('1 Main Street'),
      },
    });

    // A portal session in that same tenant still has nothing to render.
    state.userType = 'client';
    await expect(getTenantBrandingAction()).resolves.toBeNull();
  });

  it('withholds the ticks, the fallback and the raw fields from a client portal session', async () => {
    state.tenantCompanyRow = {
      phone: '+1 206 555 0100',
      email: 'office@example.test',
      address_line1: '1 Main Street',
      city: 'Seattle',
    };
    // This action is granted to any session in the tenant, so a portal contact
    // may call it: they get the lines the admin published and nothing else.
    state.userType = 'client';
    state.settings.supportContactDisplay = { phone: true, email: false, address: false };

    const portalRead = await getTenantBrandingAction();
    expect(portalRead).toMatchObject({
      supportContact: { phone: '+15551234567', email: null, address: null },
    });
    expect(portalRead).not.toHaveProperty('supportContactFallback');
    expect(portalRead).not.toHaveProperty('supportContactDisplay');
    // The admin may have typed an email and left it unticked; the published
    // lines are the only contact a portal session is told about.
    expect(portalRead).not.toHaveProperty('supportEmail');
    expect(portalRead).not.toHaveProperty('supportPhone');
  });
});
