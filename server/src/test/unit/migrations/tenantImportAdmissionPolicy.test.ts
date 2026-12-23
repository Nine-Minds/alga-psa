import { describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import type { AmpManifest } from '@alga-psa/migration-spec';
import { migrationTargetPolicies, tenantImportScope } from '@alga-psa/jobs/lib/migrations/types';
import { assertWorkspacePackageBinding } from '@alga-psa/jobs/lib/migrations/workspaceProvenance';
import { admittedApplyDelivery, admittedTenantImportDelivery, admittedTransferDelivery } from '@alga-psa/jobs/lib/migrations/transferDispatch';

const rows = vi.hoisted(() => ({ tenant: undefined as Record<string, unknown> | undefined, job: undefined as Record<string, unknown> | undefined }));
vi.mock('@alga-psa/db', async original => ({ ...await original<typeof import('@alga-psa/db')>(), tenantDb: () => ({ table: (name: string) => ({
  where: (criteria: Record<string, unknown>) => ({ first: async () => {
    const row = name === 'tenants' ? rows.tenant : rows.job;
    return row && Object.entries(criteria).every(([column, value]) => row[column] === value) ? row : undefined;
  } }),
}) }) }));

const digest = 'a'.repeat(64), target = 'tenant-b';
const safety = { deactivateImportedUsers: true, requireReauthForConnections: true, pauseDispatch: true };
const scope = { target, digest, packageId: 'package', counts: {} };
const operator = { created_target: true, target_policies: { ...safety, createTargetTenant: true, transfer: scope } };
const admin = { created_target: false, target_policies: { ...safety, existingTarget: true, transfer: { ...scope, admission: 'tenant_admin', gaps: [], admittedBy: 'user', admittedAt: '2026-12-21T00:00:00.000Z' } } };
const manifest = { package_id: 'package', source_instance_id: 'tenant-a' } as AmpManifest;

describe('two admissions that never pass for each other', () => {
  it('reads each kind only from the row its own writer makes', () => {
    expect(migrationTargetPolicies(operator)).toBeDefined();
    expect(tenantImportScope(migrationTargetPolicies(operator))).toBeUndefined();
    expect(tenantImportScope(migrationTargetPolicies(admin))?.target).toBe(target);
    // Crossed over: the admin's policy on a created tenant, and the operator's on one that was there.
    expect(migrationTargetPolicies({ ...admin, created_target: true })).toBeUndefined();
    expect(migrationTargetPolicies({ ...operator, created_target: false })).toBeUndefined();
  });

  it('needs every safety flag and the whole binding', () => {
    for (const flag of [...Object.keys(safety), 'existingTarget']) {
      expect(migrationTargetPolicies({ created_target: false, target_policies: { ...admin.target_policies, [flag]: false } }), flag).toBeUndefined();
    }
    for (const field of ['admission', 'target', 'digest', 'packageId']) {
      expect(migrationTargetPolicies({ created_target: false, target_policies: { ...admin.target_policies, transfer: { ...admin.target_policies.transfer, [field]: undefined } } }), field).toBeUndefined();
    }
  });

  it('is never read from an editable configuration', () => {
    expect(migrationTargetPolicies({ created_target: false, target_policies: {}, configuration: admin.target_policies } as never)).toBeUndefined();
  });

  it('binds the admitted bytes, package and tenant', () => {
    expect(() => assertWorkspacePackageBinding(admin, target, digest, manifest)).not.toThrow();
    expect(() => assertWorkspacePackageBinding(admin, target, 'b'.repeat(64), manifest)).toThrow();
    expect(() => assertWorkspacePackageBinding(admin, 'tenant-c', digest, manifest)).toThrow();
    expect(() => assertWorkspacePackageBinding(admin, target, digest, { ...manifest, package_id: 'other' })).toThrow();
    // The digest of the admission counts, whatever the row's own column was changed to.
    expect(() => assertWorkspacePackageBinding({ ...admin, package_sha256: 'b'.repeat(64) }, target, 'b'.repeat(64), manifest)).toThrow();
  });

  it('lets each apply through its own suspension only, for the attempt that was queued', async () => {
    const delivery = { migrationJobId: 'job', userId: 'user', migrationQueuedAt: 'now' };
    const row = { migration_job_id: 'job', owner_user_id: 'user', queued_at: 'now', state: 'queued', package_sha256: digest, package_id: 'package' };
    const db = {} as Knex;
    rows.tenant = { suspended_reason: 'amp_tenant_import', suspended_at: new Date() };
    rows.job = { ...row, ...admin };
    expect(await admittedTenantImportDelivery(db, target, delivery)).toBe(true);
    expect(await admittedTransferDelivery(db, target, delivery)).toBe(false);
    expect(await admittedApplyDelivery(db, target, { ...delivery, migrationQueuedAt: 'earlier' })).toBe(false);
    expect(await admittedApplyDelivery(db, 'tenant-c', delivery)).toBe(false);
    rows.job = { ...row, ...admin, state: 'completed' };
    expect(await admittedApplyDelivery(db, target, delivery)).toBe(false);
    rows.job = { ...row, ...operator };
    expect(await admittedApplyDelivery(db, target, delivery)).toBe(false);
    rows.tenant = { suspended_reason: 'amp_workspace_review', suspended_at: new Date() };
    expect(await admittedTransferDelivery(db, target, delivery)).toBe(true);
    rows.job = { ...row, ...admin };
    expect(await admittedApplyDelivery(db, target, delivery)).toBe(false);
  });
});
