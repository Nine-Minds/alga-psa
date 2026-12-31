import { describe, expect, it } from 'vitest';
import {
  coerceClientPortalSettingsTab,
  resolveClientPortalSettingsSurfaces as resolve,
  type ClientPortalSettingsPermissions,
} from './clientPortalSettingsSurfaces';

const none: ClientPortalSettingsPermissions = {
  hasBillingAccess: false,
  hasClientReadAccess: false,
  hasUserManagementAccess: false,
  hasVisibilityGroupAccess: false,
};
const p = (o: Partial<ClientPortalSettingsPermissions>) => ({ ...none, ...o });

describe('resolveClientPortalSettingsSurfaces', () => {
  it('no permissions -> nothing', () => {
    expect(resolve(none)).toEqual({ tabs: [], showPlanCard: false, showInvoicesCard: false, canOpenSettings: false });
    expect(resolve(p({})).canOpenSettings).toBe(false);
  });

  it('default User (client:read only): Client Details only, no billing cards', () => {
    const s = resolve(p({ hasClientReadAccess: true }));
    expect(s.tabs).toEqual(['client-details']);
    expect(s.showPlanCard).toBe(false);
    expect(s.showInvoicesCard).toBe(false);
    expect(s.canOpenSettings).toBe(true);
  });

  it('Finance/Admin with billing:read get Account + Client Details', () => {
    const s = resolve(p({ hasClientReadAccess: true, hasBillingAccess: true }));
    expect(s.tabs).toEqual(['account', 'client-details']);
    expect(s.showPlanCard && s.showInvoicesCard).toBe(true);
  });

  it('billing:read alone is enough for Account (no hosting requirement)', () => {
    expect(resolve(p({ hasBillingAccess: true })).tabs).toEqual(['account']);
  });

  it('default User without billing:read gets no Account tab', () => {
    expect(resolve(p({ hasClientReadAccess: true })).tabs).not.toContain('account');
  });

  it('client-admin contact adds Contact groups', () => {
    const s = resolve(p({ hasClientReadAccess: true, hasVisibilityGroupAccess: true }));
    expect(s.tabs).toEqual(['client-details', 'contact-groups']);
  });

  it('Admin with everything: all four tabs in canonical order', () => {
    const s = resolve({
      hasBillingAccess: true,
      hasClientReadAccess: true,
      hasUserManagementAccess: true,
      hasVisibilityGroupAccess: true,
      });
    expect(s.tabs).toEqual(['account', 'client-details', 'user-management', 'contact-groups']);
  });

  it('user:read alone opens settings via User Management', () => {
    const s = resolve(p({ hasUserManagementAccess: true }));
    expect(s.tabs).toEqual(['user-management']);
    expect(s.canOpenSettings).toBe(true);
  });
});

describe('coerceClientPortalSettingsTab', () => {
  const user = resolve(p({ hasClientReadAccess: true }));
  it('?tab=account for a User lands on client-details', () => {
    expect(coerceClientPortalSettingsTab('account', user)).toBe('client-details');
  });
  it('?tab=user-management for a non-admin is coerced', () => {
    expect(coerceClientPortalSettingsTab('user-management', user)).toBe('client-details');
  });
  it('accepts permitted tabs case-insensitively; defaults when absent', () => {
    const admin = resolve({ ...none, hasBillingAccess: true, hasClientReadAccess: true, hasUserManagementAccess: true });
    expect(coerceClientPortalSettingsTab('User-Management', admin)).toBe('user-management');
    expect(coerceClientPortalSettingsTab(null, admin)).toBe('account');
  });
  it('the former visibility-groups value opens Contact groups, only when permitted', () => {
    const clientAdmin = resolve(p({ hasClientReadAccess: true, hasVisibilityGroupAccess: true }));
    expect(coerceClientPortalSettingsTab('contact-groups', clientAdmin)).toBe('contact-groups');
    expect(coerceClientPortalSettingsTab('visibility-groups', clientAdmin)).toBe('contact-groups');
    expect(coerceClientPortalSettingsTab('visibility-groups', user)).toBe('client-details');
  });
  it('undefined when nothing is permitted', () => {
    expect(coerceClientPortalSettingsTab('account', resolve(none))).toBeUndefined();
  });
});
