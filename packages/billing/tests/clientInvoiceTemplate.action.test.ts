/**
 * The contract simulator asks which layout a client is invoiced with. The action
 * takes an arbitrary client id, so it must apply the production precedence for
 * MSP users, refuse client-portal users before any lookup, and hide clients outside
 * the caller's read scope.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  currentUser: { user_id: 'u', user_type: 'internal', tenant: 'tenant-1' } as any,
  hasPermission: vi.fn(async (..._args: unknown[]) => true),
  createTenantKnex: vi.fn(async () => ({ knex: {} })),
  assignments: {} as Record<string, string | null>,
  clientWhere: vi.fn(),
  getAllTemplates: vi.fn(),
  permits: vi.fn(async (..._args: unknown[]) => true),
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth:
    (fn: (...args: any[]) => unknown) =>
    async (...args: unknown[]) => fn(mocks.currentUser, { tenant: 'tenant-1' }, ...args),
  AuthenticationError: class AuthenticationError extends Error {},
}));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: mocks.hasPermission }));
vi.mock('@alga-psa/authorization/clientScopeAuthorization', () => ({
  createClientScopeContext: async () => ({ permits: mocks.permits }),
}));
vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/db')>()),
  createTenantKnex: mocks.createTenantKnex,
  tenantDb: (_knex: unknown, tenant: string) => ({
    table: () => ({
      select: () => ({
        where: (where: { client_id: string; tenant: string }) => {
          mocks.clientWhere(tenant, where);
          return { first: async () => ({ invoice_template_id: mocks.assignments[where.client_id] ?? null }) };
        },
      }),
    }),
  }),
}));
vi.mock('@alga-psa/billing/models/invoice', () => ({
  default: { getAllTemplates: mocks.getAllTemplates },
}));

import { getClientInvoiceTemplate, getInvoiceTemplates } from '../src/actions/invoiceTemplates';

const templates = [
  { template_id: 'first', name: 'First' },
  { template_id: 'default', name: 'Tenant default', is_default: true },
  { template_id: 'by-location', name: 'By location' },
];

describe('getClientInvoiceTemplate', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.currentUser = { user_id: 'u', user_type: 'internal', tenant: 'tenant-1' };
    mocks.hasPermission.mockResolvedValue(true);
    mocks.permits.mockResolvedValue(true);
    mocks.assignments = { 'client-override': 'by-location' };
    mocks.getAllTemplates.mockResolvedValue(templates);
  });

  it("returns the client's own layout, looked up within the tenant", async () => {
    await expect(getClientInvoiceTemplate('client-override')).resolves.toMatchObject({ template_id: 'by-location' });
    expect(mocks.clientWhere).toHaveBeenCalledWith('tenant-1', { client_id: 'client-override', tenant: 'tenant-1' });
  });

  it('returns the tenant default for a client without one', async () => {
    await expect(getClientInvoiceTemplate('client-plain')).resolves.toMatchObject({ template_id: 'default' });
  });

  it('returns the tenant default for a hypothetical client without a client lookup', async () => {
    await expect(getClientInvoiceTemplate(null)).resolves.toMatchObject({ template_id: 'default' });
    expect(mocks.clientWhere).not.toHaveBeenCalled();
  });

  it('falls back to the first template, or null when there are none', async () => {
    mocks.getAllTemplates.mockResolvedValue([templates[0], templates[2]]);
    await expect(getClientInvoiceTemplate(null)).resolves.toMatchObject({ template_id: 'first' });
    mocks.getAllTemplates.mockResolvedValue([]);
    await expect(getClientInvoiceTemplate(null)).resolves.toBeNull();
  });

  it('refuses client-portal users, even with billing:read, before touching data', async () => {
    mocks.currentUser = { user_id: 'u', user_type: 'client', tenant: 'tenant-1' };
    await expect(getClientInvoiceTemplate('client-override')).resolves.toHaveProperty('permissionError');
    expect(mocks.createTenantKnex).not.toHaveBeenCalled();
    expect(mocks.getAllTemplates).not.toHaveBeenCalled();
  });

  it('refuses a user of another tenant before touching data', async () => {
    mocks.currentUser = { user_id: 'u', user_type: 'internal', tenant: 'tenant-2' };
    await expect(getClientInvoiceTemplate('client-override')).resolves.toHaveProperty('permissionError');
    expect(mocks.createTenantKnex).not.toHaveBeenCalled();
  });

  it("returns nothing for a client outside the caller's read scope, without looking it up", async () => {
    mocks.permits.mockResolvedValue(false);
    await expect(getClientInvoiceTemplate('client-override')).resolves.toBeNull();
    expect(mocks.permits).toHaveBeenCalledWith('client', 'client-override');
    expect(mocks.clientWhere).not.toHaveBeenCalled();
    expect(mocks.getAllTemplates).not.toHaveBeenCalled();
  });

  it('requires billing:read', async () => {
    mocks.hasPermission.mockResolvedValue(false);
    await expect(getClientInvoiceTemplate(null)).resolves.toHaveProperty('permissionError');
    expect(mocks.hasPermission).toHaveBeenCalledWith(mocks.currentUser, 'billing', 'read', undefined);
    expect(mocks.createTenantKnex).not.toHaveBeenCalled();
  });
});

describe('getInvoiceTemplates', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.currentUser = { user_id: 'u', user_type: 'internal', tenant: 'tenant-1' };
    mocks.hasPermission.mockResolvedValue(false);
  });

  it('checks billing:read for the contracts billing area', async () => {
    await expect(getInvoiceTemplates()).resolves.toHaveProperty('permissionError');
    expect(mocks.hasPermission).toHaveBeenCalledWith(
      mocks.currentUser, 'billing', 'read', undefined, { billingAreas: ['contracts'] },
    );
    expect(mocks.createTenantKnex).not.toHaveBeenCalled();
  });

  it('refuses client-portal users before the area check', async () => {
    mocks.currentUser = { user_id: 'u', user_type: 'client', tenant: 'tenant-1' };
    mocks.hasPermission.mockResolvedValue(true);
    await expect(getInvoiceTemplates()).resolves.toHaveProperty('permissionError');
    expect(mocks.hasPermission).not.toHaveBeenCalled();
    expect(mocks.createTenantKnex).not.toHaveBeenCalled();
  });
});
