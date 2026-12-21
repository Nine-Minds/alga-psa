import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';

const repoRoot = path.resolve(__dirname, '../../../../..');
const require = createRequire(import.meta.url);
const permissionsDir = path.join(repoRoot, 'server/migrations/utils/permissions');
const catalog = require(path.join(permissionsDir, 'catalog.cjs'));
const { compileLegacyRoleGrants } = require(path.join(permissionsDir, 'roleGrants.cjs'));

function readRepoFile(...segments: string[]): string {
  return fs.readFileSync(path.join(repoRoot, ...segments), 'utf8');
}

/**
 * The client-portal report permissions are the visibility switch for the
 * portal reports (warranty expiry, site audit result, service summary): the MSP turns a report
 * on for a portal role, and until it does, the portal shows nothing.
 *
 * That only holds while the catalog grants them to NOBODY. A default grant —
 * client:Admin above all — would publish the reports to every tenant's portal
 * admins on deploy, which is exactly the opposite of "off by default". This
 * file is the regression guard: the permissions are defined (so they appear in
 * the Client Portal permissions matrix and can be granted), with no role behind
 * them anywhere, on a fresh install as much as on an upgrade.
 */
describe('client portal report permissions seed gap', () => {
  const PORTAL_REPORT_RESOURCES = ['warranty_report', 'audit_report', 'service_summary_report'];

  const reconcileMigration = readRepoFile(
    'server',
    'migrations',
    '20261204120100_add_portal_report_permissions.cjs',
  );
  const devPermissionSeed = readRepoFile('server', 'seeds', 'dev', '47_permissions.cjs');
  const onboardingPermissionSeed = readRepoFile(
    'ee',
    'server',
    'seeds',
    'onboarding',
    'psa',
    '02_permissions.cjs',
  );

  it('defines each report permission as client-only, in every product it ships to', () => {
    for (const resource of PORTAL_REPORT_RESOURCES) {
      const entries = catalog.ACTIVE_PERMISSIONS.filter((entry: any) => entry.resource === resource);
      expect(entries, `${resource} is missing from the catalog`).toHaveLength(1);
      const [entry] = entries;
      expect(entry.action).toBe('read');
      expect(entry.msp).toBe(false);
      expect(entry.client).toBe(true);
      expect(entry.products).toEqual(['psa']);
      expect(catalog.getProductPermissions('psa').some((candidate: any) =>
        candidate.resource === resource && candidate.action === 'read'
        && candidate.msp === false && candidate.client === true)).toBe(true);
    }
  });

  it('grants them to no role of any product, for every product membership', () => {
    for (const resource of PORTAL_REPORT_RESOURCES) {
      const entry = catalog.ACTIVE_PERMISSIONS.find((candidate: any) => candidate.resource === resource);
      expect(Object.keys(entry.defaultGrants ?? {}), `${resource} declares a default grant`).toEqual([]);
      for (const product of entry.products) {
        expect((entry.defaultGrants ?? {})[product] ?? []).toEqual([]);
      }
    }

    // And through the compiler the seeds actually run: no portal role — not
    // even the client-portal Admin, which cannot be deleted — picks them up.
    const psa = compileLegacyRoleGrants('psa');
    for (const scope of ['msp', 'client'] as const) {
      for (const grants of Object.values(psa[scope])) {
        if (!Array.isArray(grants)) continue; // the MSP Admin's ALL_MSP sentinel; both entries are client-scoped
        for (const resource of PORTAL_REPORT_RESOURCES) {
          expect(grants).not.toContain(`${resource}:read:${scope}`);
        }
      }
    }
  });

  it('provisions them on fresh installs through the seeds, and on existing tenants through the migration', () => {
    // Fresh installs run the seeds, which reconcile from this same catalog.
    expect(devPermissionSeed).toContain('reconcileAllTenants');
    expect(onboardingPermissionSeed).toContain('reconcileAllTenants');
    // Already-provisioned tenants get the rows from the reconcile migration,
    // and nothing else: no hand-written grant insert. Comments are stripped
    // first — the file explains in prose precisely what it refuses to do.
    const code = reconcileMigration.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    expect(code).toContain('reconcileAllTenants');
    expect(code).not.toContain('role_permissions');
    expect(code).not.toContain('role_name');
    expect(code).not.toContain('.insert(');
  });
});
