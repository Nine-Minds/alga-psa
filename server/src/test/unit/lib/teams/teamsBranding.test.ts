import { describe, expect, it } from 'vitest';
import {
  TEAMS_DEFAULT_BRAND,
  applyTeamsBrandingToManifest,
  buildTeamsBrandingPrefill,
  computeTeamsPackageVersion,
  nextTeamsBrandingRevision,
  parseSavedTeamsBranding,
  resolveEffectiveTeamsBranding,
  resolveTeamsBrandName,
  validateTeamsBrandingInput,
} from '@alga-psa/ee-microsoft-teams/lib/teams/teamsBranding';
import unbrandedManifest from '../../../../../../packages/integrations/src/actions/integrations/__fixtures__/teamsUnbrandedManifest.json';

const saved = {
  appName: 'Contoso IT Desk',
  accentColor: '#123ABC',
  iconOrigin: 'upload',
  iconFileId: 'file-1',
  iconHash: 'hash-1',
};

describe('Teams branding rules', () => {
  describe('prefill', () => {
    it('copies the tenant branding', () => {
      expect(
        buildTeamsBrandingPrefill({ clientName: ' Contoso ', primaryColor: '#8a4dea' }, true)
      ).toEqual({ appName: 'Contoso', accentColor: '#8A4DEA', iconOrigin: 'tenant_logo' });
    });

    it.each([[null], [{}], [{ clientName: '  ', primaryColor: 'purple' }]])(
      'uses the AlgaPSA defaults for what is not set: %j',
      (branding) => {
        expect(buildTeamsBrandingPrefill(branding, false)).toEqual({
          appName: 'AlgaPSA',
          accentColor: '#0F766E',
          iconOrigin: 'default',
        });
      }
    );

    it('does not shorten a long name', () => {
      const clientName = 'Northwind Managed Information Services';
      expect(buildTeamsBrandingPrefill({ clientName }, false).appName).toBe(clientName);
    });
  });

  describe('validation', () => {
    it('accepts exactly 30 characters and rejects 31', () => {
      expect(validateTeamsBrandingInput({ appName: 'x'.repeat(30), accentColor: '#123456' }).ok).toBe(true);
      expect(validateTeamsBrandingInput({ appName: 'x'.repeat(31), accentColor: '#123456' })).toEqual({
        ok: false,
        errors: { appName: 'too_long' },
      });
    });

    it('reports every wrong field', () => {
      expect(validateTeamsBrandingInput({ appName: '   ', accentColor: 'red' })).toEqual({
        ok: false,
        errors: { appName: 'required', accentColor: 'invalid_color' },
      });
      expect(validateTeamsBrandingInput({ appName: null, accentColor: '#12345' }).ok).toBe(false);
    });

    it('normalizes the values', () => {
      expect(validateTeamsBrandingInput({ appName: ' Contoso   IT ', accentColor: '#abc' })).toEqual({
        ok: true,
        value: { appName: 'Contoso IT', accentColor: '#AABBCC' },
      });
    });
  });

  describe('branding in force', () => {
    it('is AlgaPSA without a row, without values and while off', () => {
      for (const row of [
        null,
        {},
        { branding_enabled: true, branding: null },
        { branding_enabled: true, branding: 'not json' },
        { branding_enabled: false, branding: saved },
      ]) {
        expect(resolveEffectiveTeamsBranding(row)).toMatchObject({ ...TEAMS_DEFAULT_BRAND, iconFileId: null });
        expect(resolveTeamsBrandName(row)).toBe('AlgaPSA');
      }
    });

    it('is the saved document while on, as an object or as text', () => {
      expect(resolveEffectiveTeamsBranding({ branding_enabled: true, branding: saved })).toEqual(saved);
      expect(resolveTeamsBrandName({ branding_enabled: true, branding: JSON.stringify(saved) })).toBe('Contoso IT Desk');
    });

    it('ignores a saved document it cannot use', () => {
      expect(parseSavedTeamsBranding({ ...saved, accentColor: 'red' })).toBeNull();
      expect(parseSavedTeamsBranding({ ...saved, appName: '' })).toBeNull();
    });
  });

  describe('revision', () => {
    const on = (branding: object, revision = 4) => ({
      branding_enabled: true,
      branding: { ...saved, ...branding },
      branding_revision: revision,
    });

    it.each([
      ['the name', { appName: 'Other' }],
      ['the color', { accentColor: '#000000' }],
      ['the icon', { iconFileId: 'file-2', iconHash: 'hash-2' }],
    ])('goes up when %s changes', (_label, change) => {
      expect(nextTeamsBrandingRevision(on({}), on(change))).toBe(5);
    });

    it('stays when nothing visible changes', () => {
      expect(nextTeamsBrandingRevision(on({}), on({ iconOrigin: 'tenant_logo' }))).toBe(4);
    });

    it('goes up on turning off and on again, never back', () => {
      const off = { ...on({}), branding_enabled: false };
      expect(nextTeamsBrandingRevision(on({}), off)).toBe(5);
      expect(nextTeamsBrandingRevision({ ...off, branding_revision: 5 }, on({}))).toBe(6);
    });

    it('stays when what is saved while off changes, or when the defaults are turned on', () => {
      const off = { ...on({}), branding_enabled: false };
      expect(nextTeamsBrandingRevision(off, { ...off, branding: { ...saved, appName: 'Other' } })).toBe(4);
      expect(
        nextTeamsBrandingRevision(null, {
          branding_enabled: true,
          branding: { ...TEAMS_DEFAULT_BRAND, iconOrigin: 'default' },
        })
      ).toBe(0);
    });

    it('gives a higher semver version each time', () => {
      expect(computeTeamsPackageVersion('1.2.0', 0)).toBe('1.2.0');
      expect(computeTeamsPackageVersion('1.2.0', 1)).toBe('1.2.1');
      expect(computeTeamsPackageVersion('1.2.0', 12)).toBe('1.2.12');
    });
  });

  describe('manifest', () => {
    const context = { tenant: 'tenant-1', revision: 0 };

    it('comes back unchanged with the defaults', () => {
      expect(applyTeamsBrandingToManifest(unbrandedManifest as any, resolveEffectiveTeamsBranding(null), context)).toEqual(
        unbrandedManifest
      );
    });

    it('changes only the visible branding', () => {
      const branded = applyTeamsBrandingToManifest(
        unbrandedManifest as any,
        resolveEffectiveTeamsBranding({ branding_enabled: true, branding: { ...saved, appName: 'Tools $& More' } }),
        { ...context, revision: 3 }
      );

      expect(branded).toEqual({
        ...unbrandedManifest,
        version: '1.2.3',
        name: { short: 'Tools $& More', full: 'Tools $& More for Microsoft Teams' },
        description: {
          short: unbrandedManifest.description.short,
          full: unbrandedManifest.description.full.replace('AlgaPSA', () => 'Tools $& More'),
        },
        accentColor: '#123ABC',
        staticTabs: [
          {
            ...unbrandedManifest.staticTabs[0],
            name: 'Tools $& More',
            contentUrl: `${unbrandedManifest.staticTabs[0].contentUrl}?tenantId=tenant-1`,
          },
        ],
      });
      expect(branded.developer.name).toBe('AlgaPSA');
      expect(branded.description.full.length).toBeLessThanOrEqual(4000);
      expect(branded.name.full.length).toBeLessThanOrEqual(100);
    });
  });
});
