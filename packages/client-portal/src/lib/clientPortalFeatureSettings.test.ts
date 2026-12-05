import { describe, expect, it } from 'vitest';
import {
  DEFAULT_CLIENT_PORTAL_FEATURE_SETTINGS,
  normalizeTenantSettings,
  resolveClientPortalFeatureSettings,
} from './clientPortalFeatureSettings';

describe('client portal feature settings', () => {
  it('keeps appointments enabled when the setting has not been configured', () => {
    expect(resolveClientPortalFeatureSettings(undefined)).toEqual(
      DEFAULT_CLIENT_PORTAL_FEATURE_SETTINGS,
    );
    expect(resolveClientPortalFeatureSettings({ clientPortal: {} })).toEqual(
      DEFAULT_CLIENT_PORTAL_FEATURE_SETTINGS,
    );
  });

  it('disables appointments only when explicitly configured as false', () => {
    expect(resolveClientPortalFeatureSettings({
      clientPortal: { appointmentsEnabled: false },
    })).toEqual({ ...DEFAULT_CLIENT_PORTAL_FEATURE_SETTINGS, appointmentsEnabled: false });
    expect(resolveClientPortalFeatureSettings({
      clientPortal: { appointmentsEnabled: true },
    })).toEqual({ ...DEFAULT_CLIENT_PORTAL_FEATURE_SETTINGS, appointmentsEnabled: true });
  });

  it('reports the tenant\'s invitation validity, clamped to the allowed range', () => {
    expect(resolveClientPortalFeatureSettings({
      clientPortal: { invitationValidityDays: 14 },
    }).invitationValidityDays).toBe(14);
    expect(resolveClientPortalFeatureSettings({
      clientPortal: { invitationValidityDays: 90 },
    }).invitationValidityDays).toBe(30);
    expect(resolveClientPortalFeatureSettings({
      clientPortal: { invitationValidityDays: 'nonsense' },
    }).invitationValidityDays).toBe(7);
  });

  it('leaves the service summary off until the MSP turns it on', () => {
    // Opt-in per report: the role grant opens the Reports section, each report
    // still has to be switched on, and its sections are opt-out from there.
    expect(resolveClientPortalFeatureSettings({ clientPortal: {} }).serviceSummaryEnabled).toBe(false);
    expect(resolveClientPortalFeatureSettings({
      clientPortal: { serviceSummaryEnabled: 'yes' },
    }).serviceSummaryEnabled).toBe(false);
    expect(resolveClientPortalFeatureSettings({
      clientPortal: { serviceSummaryEnabled: true },
    }).serviceSummaryEnabled).toBe(true);
    expect(resolveClientPortalFeatureSettings({
      clientPortal: { serviceSummarySlaEnabled: false, serviceSummaryHoursEnabled: false },
    })).toMatchObject({ serviceSummarySlaEnabled: false, serviceSummaryHoursEnabled: false });
  });

  it('normalizes JSON strings and ignores malformed settings', () => {
    expect(resolveClientPortalFeatureSettings(
      JSON.stringify({ clientPortal: { appointmentsEnabled: false, invitationValidityDays: 3 } }),
    )).toEqual({
      ...DEFAULT_CLIENT_PORTAL_FEATURE_SETTINGS,
      appointmentsEnabled: false,
      invitationValidityDays: 3,
    });
    expect(normalizeTenantSettings('{not-json')).toEqual({});
  });
});
