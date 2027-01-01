/**
 * @vitest-environment jsdom
 */
import React from 'react';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  tierAllowed: true,
  settings: {} as Record<string, unknown>,
  update: vi.fn(),
  handleError: vi.fn(),
}));

vi.mock('@alga-psa/ui/lib/i18n/client', () => {
  const t = (key: string, options?: Record<string, unknown>) => (options?.defaultValue as string) ?? key;
  return {
    useTranslation: () => ({ t }),
    useFormatters: () => ({ formatCalendarDate: (date: string) => date }),
  };
});
vi.mock('@/context/TierContext', () => ({ useTier: () => ({ hasFeature: () => state.tierAllowed }) }));
vi.mock('react-hot-toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@alga-psa/ui/lib/errorHandling', () => ({
  handleError: state.handleError,
  isActionPermissionError: (value: object) => 'permissionError' in value,
}));
vi.mock('@alga-psa/client-portal/actions/client-portal-actions/clientPortalFeatureSettingsActions', () => ({
  getClientPortalFeatureSettings: async () => state.settings,
  updateClientPortalFeatureSettings: state.update,
}));

vi.mock('@alga-psa/ui/hooks', () => ({ useActionPolling: () => undefined }));
vi.mock('@alga-psa/ui/components/LanguageHierarchyTable', () => ({ LanguageHierarchyTable: () => null }));
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({ default: () => null }));
vi.mock('@alga-psa/ui/components/EntityImageUpload', () => ({ default: () => null }));
vi.mock('@alga-psa/ui/components/ColorPicker', () => ({ default: () => null }));
vi.mock('@alga-psa/documents/components/DocumentSelector', () => ({ default: () => null }));
vi.mock('@/components/settings/general/ClientPortalDomainSettings', () => ({ default: () => null }));
vi.mock('@/components/settings/general/CopyClientPortalLinkButton', () => ({ CopyClientPortalLinkButton: () => null }));
vi.mock('@/components/settings/general/SignInPagePreview', () => ({ default: () => null }));
vi.mock('@alga-psa/tenancy/components/providers/BrandingProvider', () => ({ useBranding: () => ({ branding: null }) }));
vi.mock('@alga-psa/user-composition/actions/userQueryActions', () => ({ getCurrentUser: async () => null }));
vi.mock('@alga-psa/tenancy/actions/tenant-actions/tenantBrandingActions', () => ({
  getTenantBrandingAction: async () => null,
  updateTenantBrandingAction: vi.fn(),
}));
vi.mock('@alga-psa/tenancy/actions/tenant-actions/tenantLocaleActions', () => ({
  getTenantLocaleSettingsAction: async () => null,
}));
vi.mock('@alga-psa/tenancy/actions/tenant-actions/tenantClientPortalLocaleActions', () => ({
  getTenantClientPortalLocaleAction: async () => null,
  updateTenantClientPortalLocaleAction: vi.fn(),
}));
vi.mock('@alga-psa/tenancy/actions/tenant-actions/tenantLogoActions', () => ({
  deleteTenantLogo: vi.fn(),
  getTenantLogoInfoAction: async () => null,
  linkDocumentAsTenantLogo: vi.fn(),
  recropTenantLogo: vi.fn(),
  uploadTenantLogo: vi.fn(),
}));
vi.mock('@alga-psa/tenancy/actions/tenant-actions/tenantThemeActions', () => ({ getTenantThemeAction: async () => null }));
vi.mock('@alga-psa/tenancy/actions/tenant-actions/portalDomainActions', () => ({ getPortalDomainStatusAction: async () => null }));

import ClientPortalSettings from '@/components/settings/general/ClientPortalSettings';

const SECTION = 'client-portal-reports-enabled';
const WARRANTY = 'client-portal-warranty-report-enabled';
const AUDITS = 'client-portal-audit-report-enabled';
const SUMMARY = 'client-portal-service-summary-enabled';
const SLA = 'client-portal-service-summary-sla-enabled';
const HOURS = 'client-portal-service-summary-hours-enabled';

const control = (id: string) => document.getElementById(id) as HTMLInputElement;
const disabled = () => [WARRANTY, AUDITS, SUMMARY, SLA, HOURS].filter((id) => control(id).disabled);

async function renderSettings(overrides: Record<string, unknown> = {}) {
  state.settings = {
    appointmentsEnabled: true,
    invitationValidityDays: 7,
    reportsEnabled: true,
    warrantyReportEnabled: true,
    auditReportEnabled: true,
    serviceSummaryEnabled: true,
    serviceSummarySlaEnabled: true,
    serviceSummaryHoursEnabled: true,
    ...overrides,
  };
  state.update.mockImplementation(async (patch: object) => ({ ...state.settings, ...patch }));
  render(<ClientPortalSettings />);
  await waitFor(() => expect(control(SECTION).hasAttribute('disabled')).toBe(false));
}

describe('client portal Reports settings', () => {
  beforeEach(() => {
    state.tierAllowed = true;
    state.update.mockReset();
    state.handleError.mockReset();
  });
  afterEach(cleanup);

  it('offers one section switch with a checkbox per report under it', async () => {
    await renderSettings({ serviceSummaryEnabled: false });

    expect(control(SECTION).getAttribute('role')).toBe('switch');
    expect([WARRANTY, AUDITS, SUMMARY, SLA, HOURS].map((id) => control(id).type)).toEqual(Array(5).fill('checkbox'));
    expect([WARRANTY, AUDITS, SUMMARY].map((id) => control(id).checked)).toEqual([true, true, false]);
    // The summary's own sections mean nothing until the summary is on.
    expect(disabled()).toEqual([SLA, HOURS]);
  });

  it('locks every report choice when the section is switched off, and keeps the choices', async () => {
    await renderSettings();
    fireEvent.click(control(SECTION));

    await waitFor(() => expect(control(SECTION).hasAttribute('disabled')).toBe(false));
    expect(state.update).toHaveBeenCalledExactlyOnceWith({ reportsEnabled: false });
    expect(disabled()).toEqual([WARRANTY, AUDITS, SUMMARY, SLA, HOURS]);
    expect(control(WARRANTY).checked).toBe(true);
  });

  it.each([
    [WARRANTY, 'warrantyReportEnabled'],
    [AUDITS, 'auditReportEnabled'],
    [SUMMARY, 'serviceSummaryEnabled'],
    [SLA, 'serviceSummarySlaEnabled'],
    [HOURS, 'serviceSummaryHoursEnabled'],
  ])('saves only its own key from %s', async (id, key) => {
    await renderSettings();
    fireEvent.click(control(id));

    await waitFor(() => expect(control(id).checked).toBe(false));
    expect(state.update).toHaveBeenCalledExactlyOnceWith({ [key]: false });
  });

  it('puts the checkbox back when the save is refused', async () => {
    await renderSettings();
    state.update.mockResolvedValue({ permissionError: 'no' });
    fireEvent.click(control(WARRANTY));

    await waitFor(() => expect(state.handleError).toHaveBeenCalled());
    await waitFor(() => expect(control(WARRANTY).checked).toBe(true));
  });

  it('locks only the service summary below its plan', async () => {
    state.tierAllowed = false;
    await renderSettings();

    expect(disabled()).toEqual([SUMMARY, SLA, HOURS]);
  });
});
