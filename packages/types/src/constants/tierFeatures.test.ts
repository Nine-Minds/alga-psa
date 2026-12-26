import { describe, expect, it } from 'vitest';
import {
  TIER_FEATURES,
  TIER_FEATURE_MAP,
  tierHasFeature,
  FEATURE_MINIMUM_TIER,
} from './tierFeatures';

describe('tierFeatures', () => {
  it('requires Pro for paid integrations', () => {
    expect(FEATURE_MINIMUM_TIER[TIER_FEATURES.INTEGRATIONS]).toBe('pro');
    expect(tierHasFeature('essentials', TIER_FEATURES.INTEGRATIONS)).toBe(false);
    expect(tierHasFeature('solo', TIER_FEATURES.INTEGRATIONS)).toBe(false);
    expect(tierHasFeature('pro', TIER_FEATURES.INTEGRATIONS)).toBe(true);
  });
  describe('TIER_FEATURES enum', () => {
    it('contains all tier-gated feature keys', () => {
      expect(TIER_FEATURES.INTEGRATIONS).toBe('INTEGRATIONS');
      expect(TIER_FEATURES.EXTENSIONS).toBe('EXTENSIONS');
      expect(TIER_FEATURES.SSO).toBe('SSO');
      expect(TIER_FEATURES.ADVANCED_ASSETS).toBe('ADVANCED_ASSETS');
      expect(TIER_FEATURES.CLIENT_PORTAL_ADMIN).toBe('CLIENT_PORTAL_ADMIN');
      expect(TIER_FEATURES.WORKFLOW_DESIGNER).toBe('WORKFLOW_DESIGNER');
      expect(TIER_FEATURES.MOBILE_ACCESS).toBe('MOBILE_ACCESS');
      expect(TIER_FEATURES.TEAMS_INTEGRATION).toBe('TEAMS_INTEGRATION');
      expect(TIER_FEATURES.ENTRA_SYNC).toBe('ENTRA_SYNC');
      expect(TIER_FEATURES.CIPP).toBe('CIPP');
      expect(TIER_FEATURES.SCIM_PROVISIONING).toBe('SCIM_PROVISIONING');
      expect(TIER_FEATURES.ADVANCED_AUTHORIZATION_BUNDLES).toBe('ADVANCED_AUTHORIZATION_BUNDLES');
      expect(TIER_FEATURES.PBX_TELEPHONY).toBe('PBX_TELEPHONY');
    });
  });

  describe('TIER_FEATURE_MAP', () => {
    it('solo tier has access to all solo-minimum features', () => {
      expect(TIER_FEATURE_MAP.solo).toEqual([
        TIER_FEATURES.EXTENSIONS,
        TIER_FEATURES.SSO,
        TIER_FEATURES.ADVANCED_ASSETS,
        TIER_FEATURES.CLIENT_PORTAL_ADMIN,
        TIER_FEATURES.WORKFLOW_DESIGNER,
        TIER_FEATURES.MOBILE_ACCESS,
      ]);
    });

    it('pro tier includes every paid feature', () => {
      expect(TIER_FEATURE_MAP.pro).toEqual([
        TIER_FEATURES.INTEGRATIONS,
        TIER_FEATURES.EXTENSIONS,
        TIER_FEATURES.SSO,
        TIER_FEATURES.ADVANCED_ASSETS,
        TIER_FEATURES.CLIENT_PORTAL_ADMIN,
        TIER_FEATURES.WORKFLOW_DESIGNER,
        TIER_FEATURES.MOBILE_ACCESS,
        TIER_FEATURES.ENTRA_SYNC,
        TIER_FEATURES.CIPP,
        TIER_FEATURES.TEAMS_INTEGRATION,
        TIER_FEATURES.SCIM_PROVISIONING,
        TIER_FEATURES.ADVANCED_AUTHORIZATION_BUNDLES,
        TIER_FEATURES.PBX_TELEPHONY,
        TIER_FEATURES.OPPORTUNITY_MANAGEMENT,
        TIER_FEATURES.CONTRACT_SIMULATOR,
        TIER_FEATURES.CREDENTIALS,
        TIER_FEATURES.SERVICE_PRINCIPALS,
        TIER_FEATURES.CLIENT_SERVICE_SUMMARY,
        TIER_FEATURES.TICKET_CONVERSATIONS_PRO,
      ]);
    });
  });

  describe('tierHasFeature', () => {
    it('solo has access to the newly unlocked features', () => {
      expect(tierHasFeature('solo', TIER_FEATURES.INTEGRATIONS)).toBe(false);
      expect(tierHasFeature('solo', TIER_FEATURES.EXTENSIONS)).toBe(true);
      expect(tierHasFeature('solo', TIER_FEATURES.SSO)).toBe(true);
      expect(tierHasFeature('solo', TIER_FEATURES.ADVANCED_ASSETS)).toBe(true);
      expect(tierHasFeature('solo', TIER_FEATURES.CLIENT_PORTAL_ADMIN)).toBe(true);
      expect(tierHasFeature('solo', TIER_FEATURES.WORKFLOW_DESIGNER)).toBe(true);
      expect(tierHasFeature('solo', TIER_FEATURES.MOBILE_ACCESS)).toBe(true);
    });

    it('solo cannot access Teams integration', () => {
      expect(tierHasFeature('solo', TIER_FEATURES.TEAMS_INTEGRATION)).toBe(false);
    });

    it('pro can access Teams integration by tier now the add-on is gone', () => {
      expect(tierHasFeature('pro', TIER_FEATURES.TEAMS_INTEGRATION)).toBe(true);
    });

    it('PBX telephony requires pro; essentials and solo are locked out', () => {
      expect(tierHasFeature('essentials', TIER_FEATURES.PBX_TELEPHONY)).toBe(false);
      expect(tierHasFeature('solo', TIER_FEATURES.PBX_TELEPHONY)).toBe(false);
      expect(tierHasFeature('pro', TIER_FEATURES.PBX_TELEPHONY)).toBe(true);
    });

    it('contract simulator requires pro; essentials and solo are locked out', () => {
      expect(tierHasFeature('essentials', TIER_FEATURES.CONTRACT_SIMULATOR)).toBe(false);
      expect(tierHasFeature('solo', TIER_FEATURES.CONTRACT_SIMULATOR)).toBe(false);
      expect(tierHasFeature('pro', TIER_FEATURES.CONTRACT_SIMULATOR)).toBe(true);
    });

    it('pro can access the complete paid feature set', () => {
      expect(tierHasFeature('pro', TIER_FEATURES.ENTRA_SYNC)).toBe(true);
      expect(tierHasFeature('pro', TIER_FEATURES.CIPP)).toBe(true);
      expect(tierHasFeature('pro', TIER_FEATURES.SCIM_PROVISIONING)).toBe(true);
      expect(tierHasFeature('pro', TIER_FEATURES.ADVANCED_AUTHORIZATION_BUNDLES)).toBe(true);
      expect(tierHasFeature('pro', TIER_FEATURES.OPPORTUNITY_MANAGEMENT)).toBe(true);
    });

    it('credentials requires pro; essentials and solo are locked out', () => {
      expect(tierHasFeature('essentials', TIER_FEATURES.CREDENTIALS)).toBe(false);
      expect(tierHasFeature('solo', TIER_FEATURES.CREDENTIALS)).toBe(false);
      expect(tierHasFeature('pro', TIER_FEATURES.CREDENTIALS)).toBe(true);
    });

    it('service principals require pro; essentials and solo are locked out', () => {
      expect(tierHasFeature('essentials', TIER_FEATURES.SERVICE_PRINCIPALS)).toBe(false);
      expect(tierHasFeature('solo', TIER_FEATURES.SERVICE_PRINCIPALS)).toBe(false);
      expect(tierHasFeature('pro', TIER_FEATURES.SERVICE_PRINCIPALS)).toBe(true);
    });
  });

  describe('ticket conversations Pro parts', () => {
    it('require pro; essentials and solo are locked out', () => {
      expect(FEATURE_MINIMUM_TIER[TIER_FEATURES.TICKET_CONVERSATIONS_PRO]).toBe('pro');
      expect(tierHasFeature('essentials', TIER_FEATURES.TICKET_CONVERSATIONS_PRO)).toBe(false);
      expect(tierHasFeature('solo', TIER_FEATURES.TICKET_CONVERSATIONS_PRO)).toBe(false);
      expect(tierHasFeature('pro', TIER_FEATURES.TICKET_CONVERSATIONS_PRO)).toBe(true);
    });
  });

  describe('FEATURE_MINIMUM_TIER', () => {
    it('maps previously-Pro-only features to solo', () => {
      expect(FEATURE_MINIMUM_TIER[TIER_FEATURES.INTEGRATIONS]).toBe('pro');
      expect(FEATURE_MINIMUM_TIER[TIER_FEATURES.EXTENSIONS]).toBe('solo');
      expect(FEATURE_MINIMUM_TIER[TIER_FEATURES.SSO]).toBe('solo');
      expect(FEATURE_MINIMUM_TIER[TIER_FEATURES.ADVANCED_ASSETS]).toBe('solo');
      expect(FEATURE_MINIMUM_TIER[TIER_FEATURES.CLIENT_PORTAL_ADMIN]).toBe('solo');
      expect(FEATURE_MINIMUM_TIER[TIER_FEATURES.WORKFLOW_DESIGNER]).toBe('solo');
      expect(FEATURE_MINIMUM_TIER[TIER_FEATURES.MOBILE_ACCESS]).toBe('solo');
    });

    it('keeps Teams integration at the Pro minimum tier', () => {
      expect(FEATURE_MINIMUM_TIER[TIER_FEATURES.TEAMS_INTEGRATION]).toBe('pro');
    });

    it('maps PBX telephony to Pro', () => {
      expect(FEATURE_MINIMUM_TIER[TIER_FEATURES.PBX_TELEPHONY]).toBe('pro');
    });

    it('maps every paid feature to Pro', () => {
      expect(FEATURE_MINIMUM_TIER[TIER_FEATURES.ENTRA_SYNC]).toBe('pro');
      expect(FEATURE_MINIMUM_TIER[TIER_FEATURES.CIPP]).toBe('pro');
      expect(FEATURE_MINIMUM_TIER[TIER_FEATURES.SCIM_PROVISIONING]).toBe('pro');
      expect(FEATURE_MINIMUM_TIER[TIER_FEATURES.ADVANCED_AUTHORIZATION_BUNDLES]).toBe('pro');
      expect(FEATURE_MINIMUM_TIER[TIER_FEATURES.OPPORTUNITY_MANAGEMENT]).toBe('pro');
      expect(FEATURE_MINIMUM_TIER[TIER_FEATURES.CONTRACT_SIMULATOR]).toBe('pro');
      expect(FEATURE_MINIMUM_TIER[TIER_FEATURES.CREDENTIALS]).toBe('pro');
      expect(FEATURE_MINIMUM_TIER[TIER_FEATURES.SERVICE_PRINCIPALS]).toBe('pro');
    });
  });
});
