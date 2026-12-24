import { beforeEach, describe, expect, it, vi } from 'vitest';

let currentUser: any;
let storedSettings: unknown;

const hasPermissionMock = vi.fn();
const mergeMock = vi.fn();

vi.mock('@alga-psa/auth', () => ({
  withAuth: (action: any) => async (...args: any[]) =>
    action(currentUser, { tenant: currentUser.tenant }, ...args),
  hasPermission: (...args: any[]) => hasPermissionMock(...args),
}));

vi.mock('@alga-psa/db', () => ({
  createTenantKnex: vi.fn().mockResolvedValue({ knex: {} }),
  tenantDb: vi.fn(() => ({
    table: vi.fn(() => ({
      select: vi.fn(() => ({
        first: vi.fn().mockImplementation(async () => ({ settings: storedSettings })),
      })),
      insert: vi.fn((value: { settings: string }) => ({
        onConflict: vi.fn(() => ({
          merge: vi.fn(async (merged: { settings: string }) => {
            storedSettings = JSON.parse(merged.settings);
            mergeMock(value, merged);
          }),
        })),
      })),
    })),
  })),
}));

describe('client portal feature settings actions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    currentUser = {
      user_id: 'internal-user-1',
      user_type: 'internal',
      tenant: 'tenant-1',
    };
    storedSettings = {};
    hasPermissionMock.mockResolvedValue(true);
  });

  it('defaults appointments to enabled for existing tenants', async () => {
    const { getClientPortalFeatureSettings } = await import(
      './clientPortalFeatureSettingsActions'
    );

    await expect(getClientPortalFeatureSettings()).resolves.toEqual({
      appointmentsEnabled: true,
      invitationValidityDays: 7,
      reportsEnabled: true,
      warrantyReportEnabled: true,
      auditReportEnabled: true,
      // The portal service summary is opt-in; its section switches default on.
      serviceSummaryEnabled: false,
      serviceSummarySlaEnabled: true,
      serviceSummaryHoursEnabled: true,
    });
  });

  it('updates the appointment flag without replacing other tenant settings', async () => {
    storedSettings = {
      branding: { clientName: 'Example MSP' },
      clientPortal: { defaultLocale: 'en' },
    };
    const { updateClientPortalFeatureSettings } = await import(
      './clientPortalFeatureSettingsActions'
    );

    await expect(updateClientPortalFeatureSettings({
      appointmentsEnabled: false,
    })).resolves.toEqual({
      appointmentsEnabled: false,
      invitationValidityDays: 7,
      reportsEnabled: true,
      warrantyReportEnabled: true,
      auditReportEnabled: true,
      serviceSummaryEnabled: false,
      serviceSummarySlaEnabled: true,
      serviceSummaryHoursEnabled: true,
    });

    expect(storedSettings).toEqual({
      branding: { clientName: 'Example MSP' },
      clientPortal: {
        defaultLocale: 'en',
        appointmentsEnabled: false,
      },
    });
    expect(mergeMock).toHaveBeenCalledOnce();
  });

  it('stores the invitation validity clamped to the allowed range', async () => {
    const { updateClientPortalFeatureSettings } = await import(
      './clientPortalFeatureSettingsActions'
    );

    await expect(updateClientPortalFeatureSettings({
      invitationValidityDays: 14,
    })).resolves.toEqual({
      appointmentsEnabled: true,
      invitationValidityDays: 14,
      reportsEnabled: true,
      warrantyReportEnabled: true,
      auditReportEnabled: true,
      serviceSummaryEnabled: false,
      serviceSummarySlaEnabled: true,
      serviceSummaryHoursEnabled: true,
    });
    expect(storedSettings).toEqual({ clientPortal: { invitationValidityDays: 14 } });

    await expect(updateClientPortalFeatureSettings({
      invitationValidityDays: 400,
    })).resolves.toEqual({
      appointmentsEnabled: true,
      invitationValidityDays: 30,
      reportsEnabled: true,
      warrantyReportEnabled: true,
      auditReportEnabled: true,
      serviceSummaryEnabled: false,
      serviceSummarySlaEnabled: true,
      serviceSummaryHoursEnabled: true,
    });
    expect(storedSettings).toEqual({ clientPortal: { invitationValidityDays: 30 } });
  });

  it.each([
    'reportsEnabled',
    'warrantyReportEnabled',
    'auditReportEnabled',
    'serviceSummaryEnabled',
  ] as const)('stores %s without moving any other report switch', async (key) => {
    const { getClientPortalFeatureSettings, updateClientPortalFeatureSettings } = await import(
      './clientPortalFeatureSettingsActions'
    );
    const before = await getClientPortalFeatureSettings();
    const next = !before[key];

    await expect(updateClientPortalFeatureSettings({ [key]: next }))
      .resolves.toEqual({ ...before, [key]: next });
    expect(storedSettings).toEqual({ clientPortal: { [key]: next } });
  });

  it('refuses a client portal admin, who holds settings:update by default', async () => {
    // The portal report switches are the MSP's decision: a client:Admin must
    // not be able to turn the report, or a section the MSP suppressed, back on.
    currentUser = {
      user_id: 'portal-admin-1',
      user_type: 'client',
      tenant: 'tenant-1',
      contact_id: 'contact-1',
    };
    const { updateClientPortalFeatureSettings } = await import(
      './clientPortalFeatureSettingsActions'
    );

    await expect(updateClientPortalFeatureSettings({
      serviceSummaryEnabled: true,
      serviceSummarySlaEnabled: true,
      serviceSummaryHoursEnabled: true,
    })).resolves.toEqual({
      permissionError: 'Permission denied: client portal settings are managed by the MSP',
      messageKey: 'client-portal:errors.access.settingsUpdate',
    });
    expect(mergeMock).not.toHaveBeenCalled();
    expect(storedSettings).toEqual({});
  });

  it('requires settings:update permission', async () => {
    hasPermissionMock.mockResolvedValue(false);
    const { updateClientPortalFeatureSettings } = await import(
      './clientPortalFeatureSettingsActions'
    );

    await expect(updateClientPortalFeatureSettings({
      appointmentsEnabled: false,
    })).resolves.toEqual({
      permissionError: 'Permission denied: settings:update required',
      messageKey: 'client-portal:errors.access.settingsUpdate',
    });
    expect(mergeMock).not.toHaveBeenCalled();
  });
});
