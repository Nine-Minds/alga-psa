/**
 * The portal nav's Reports gate.
 *
 * `hasServiceSummaryReportAccess` draws the link and gates the route, and the action refuses
 * on the same three facts. They have to agree: a tenant that is below the
 * feature's tier would otherwise be shown a link to a page that does not exist.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

let currentUser: any;
let granted: Set<string>;
let tierAllowed: boolean;
let featureSettings: Record<string, unknown>;
const tierProbe = vi.fn();

let productAllowed = true;
vi.mock('@shared/services/productAccessGuard', () => ({
  assertPsaOnlyTenantAccess: async () => { if (!productAllowed) throw new Error('Product unavailable'); },
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth: (action: any) => (...args: any[]) =>
    action(currentUser, { tenant: currentUser.tenant }, ...args),
  hasPermission: async (_user: any, resource: string, action: string) =>
    granted.has(`${resource}:${action}`),
}));

vi.mock('@alga-psa/auth/actions/policyActions', () => ({
  getRoles: vi.fn(),
  assignRoleToUser: vi.fn(),
  removeRoleFromUser: vi.fn(),
}));

function buildQuery(firstResult: any) {
  const query: any = {};
  query.select = vi.fn(() => query);
  query.where = vi.fn(() => query);
  query.first = vi.fn(async () => firstResult);
  return query;
}

vi.mock('@alga-psa/db', () => ({
  createTenantKnex: async () => ({ knex: {} as any, tenant: currentUser.tenant }),
  getTenantSlugForTenant: async () => 'tenant-slug',
  withTransaction: async (_knex: any, callback: (trx: any) => unknown) => callback({}),
  tenantDb: () => ({
    table: (name: string) => buildQuery(
      name === 'contacts' ? { is_client_admin: false } : undefined,
    ),
  }),
}));

vi.mock('@alga-psa/storage', () => ({
  uploadEntityImage: vi.fn(),
  deleteEntityImage: vi.fn(),
}));

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));

vi.mock('@alga-psa/licensing', () => ({
  assertTenantTierAccess: async (tenant: string, feature: string) => {
    tierProbe(tenant, feature);
    if (!tierAllowed) {
      const error: any = new Error('This feature requires the Professional plan or higher.');
      error.name = 'TierAccessError';
      throw error;
    }
  },
}));

vi.mock('../../lib/clientPortalFeatureSettingsDb', () => ({
  getClientPortalFeatureSettingsForTenant: async () => featureSettings,
}));

async function permissions() {
  const { checkClientPortalPermissions } = await import('./clientUserActions');
  return checkClientPortalPermissions();
}

async function reportAccess(): Promise<boolean> {
  return (await permissions()).hasServiceSummaryReportAccess;
}

describe('client portal Reports navigation gate', () => {
  beforeEach(() => {
    productAllowed = true;
    vi.clearAllMocks();
    vi.resetModules();
    currentUser = {
      user_id: 'portal-user-1',
      user_type: 'client',
      contact_id: 'contact-1',
      tenant: 'tenant-1',
    };
    granted = new Set(['service_summary_report:read']);
    tierAllowed = true;
    featureSettings = {
      reportsEnabled: true,
      warrantyReportEnabled: true,
      auditReportEnabled: true,
      serviceSummaryEnabled: true,
    };
  });

  it('shows Reports when the grant, the switch and the tier all line up', async () => {
    await expect(reportAccess()).resolves.toBe(true);
    expect(tierProbe).toHaveBeenCalledWith('tenant-1', 'CLIENT_SERVICE_SUMMARY');
  });

  it('hides Reports outside PSA', async () => {
    productAllowed = false;
    await expect(reportAccess()).resolves.toBe(false);
  });

  it('hides Reports without the portal grant', async () => {
    granted.delete('service_summary_report:read');
    await expect(reportAccess()).resolves.toBe(false);
  });

  it('hides Reports while the MSP has the report switched off', async () => {
    featureSettings.serviceSummaryEnabled = false;
    await expect(reportAccess()).resolves.toBe(false);
    // No point asking the licence a question the switch already answered.
    expect(tierProbe).not.toHaveBeenCalled();
  });

  it('hides every report while the Reports section is switched off', async () => {
    granted = new Set(['warranty_report:read', 'audit_report:read', 'service_summary_report:read']);
    featureSettings.reportsEnabled = false;
    await expect(permissions()).resolves.toMatchObject({
      hasWarrantyReportAccess: false,
      hasAuditReportAccess: false,
      hasServiceSummaryReportAccess: false,
    });
  });

  it('hides only the report whose own switch is off', async () => {
    granted = new Set(['warranty_report:read', 'audit_report:read', 'service_summary_report:read']);
    featureSettings.warrantyReportEnabled = false;
    await expect(permissions()).resolves.toMatchObject({
      hasWarrantyReportAccess: false,
      hasAuditReportAccess: true,
      hasServiceSummaryReportAccess: true,
    });
  });

  it('does not open a report on its switch alone', async () => {
    granted = new Set();
    await expect(permissions()).resolves.toMatchObject({
      hasWarrantyReportAccess: false,
      hasAuditReportAccess: false,
      hasServiceSummaryReportAccess: false,
    });
  });

  it('hides Reports on a tenant below the feature tier', async () => {
    tierAllowed = false;
    await expect(reportAccess()).resolves.toBe(false);
  });
});
