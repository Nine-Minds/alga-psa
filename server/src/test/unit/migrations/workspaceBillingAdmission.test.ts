import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { AmpPackageBuilder, sampleManifest } from '@alga-psa/migration-sdk';
import { AmpWorkspaceImportService } from '@/lib/migrations/AmpWorkspaceImportService';
import { assertWorkspaceBillingSupported } from '@alga-psa/jobs/lib/migrations/workspaceBillingSupport';
import { carriedNotAppliedIssues, carryBillingEntity } from '@/lib/migrations/MigrationPlanner';
import { MigrationDomainApplier } from '@/lib/migrations/appliers/MigrationDomainApplier';

const mocks = vi.hoisted(() => ({ tenantDb: vi.fn() }));
vi.mock('@alga-psa/db', async importOriginal => ({
  ...await importOriginal<typeof import('@alga-psa/db')>(), tenantDb: mocks.tenantDb,
}));

afterEach(() => vi.unstubAllEnvs());

describe('workspace billing admission', () => {
  it('rejects a real billing package before acquiring a target lock or writing tenant data', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'billing-admission-mc4-'));
    try {
      const path = join(directory, 'tenant.amp');
      new AmpPackageBuilder(path).write(sampleManifest(), {
        billing_contracts: [{ package_record_id: 'contract', source_record_id: 'contract', external_identifier_namespace: 'alga:test', name: 'Annual support' }],
      });
      const db = {
        raw: vi.fn().mockResolvedValue({ rows: [{ allowed: true }] }),
        transaction: vi.fn(),
        client: { acquireConnection: vi.fn() },
      };
      vi.stubEnv('FORCE_CAPABILITIES', 'co-managed:off');
      await expect(new AmpWorkspaceImportService(db as unknown as Knex).importPackage({
        packagePath: path, targetTenant: randomUUID(), name: 'Fresh destination', email: 'owner@example.invalid',
      })).rejects.toThrow('Workspace restore cannot apply billing entities: billing_contracts');
      expect(db.raw).toHaveBeenCalledOnce();
      expect(db.transaction).not.toHaveBeenCalled();
      expect(db.client.acquireConnection).not.toHaveBeenCalled();
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  it('still requires installation database-owner authority before reading a package', async () => {
    const db = { raw: vi.fn().mockResolvedValue({ rows: [{ allowed: false }] }), transaction: vi.fn() };
    await expect(new AmpWorkspaceImportService(db as unknown as Knex).importPackage({
      packagePath: '/not-read.amp', targetTenant: randomUUID(), name: 'Destination', email: 'owner@example.invalid',
    })).rejects.toThrow('installation database-owner authority');
    expect(db.transaction).not.toHaveBeenCalled();
  });

  it('allows a non-financial workspace and names every unsupported populated billing entity', () => {
    expect(() => assertWorkspaceBillingSupported({ billing_contracts: 0, tickets: 3 })).not.toThrow();
    expect(() => assertWorkspaceBillingSupported({ billing_contracts: 1, invoices: 2, quotes: 0 })).toThrow('billing_contracts, invoices');
  });

  it('blocks fresh workspace preflight while keeping ordinary partial-import warnings', () => {
    const plan = [carryBillingEntity({ entityType: 'invoices', stagedCount: 2, toCreate: 2,
      matched: 0, toSkipIdentityMapped: 0, conflicts: 0, blocked: 0 })];
    expect(carriedNotAppliedIssues(plan)).toEqual([expect.objectContaining({ severity: 'warning', recordCount: 2 })]);
    expect(carriedNotAppliedIssues(plan, true)).toEqual([expect.objectContaining({ severity: 'blocking', recordCount: 2 })]);
    expect(carriedNotAppliedIssues(plan, true)[0].message).toContain('balance reconciliation');
  });

  it('refuses a resumed workspace job with staged billing before any ledger or native write', async () => {
    const job = { created_target: true, target_policies: {
      createTargetTenant: true, deactivateImportedUsers: true, requireReauthForConnections: true, pauseDispatch: true,
    } };
    const query = {
      where: vi.fn().mockReturnThis(), whereIn: vi.fn().mockReturnThis(),
      first: vi.fn().mockResolvedValueOnce(job).mockResolvedValueOnce({ entity_type: 'invoices' }),
      distinct: vi.fn().mockResolvedValue([{ entity_type: 'invoices' }]),
    };
    const table = vi.fn().mockReturnValue(query);
    mocks.tenantDb.mockReturnValue({ table });
    const db = { transaction: vi.fn() };
    await expect(new MigrationDomainApplier(db as unknown as Knex, randomUUID()).applyJob(randomUUID(), randomUUID()))
      .rejects.toThrow('Workspace restore cannot apply billing entities: invoices');
    expect(table.mock.calls.map(([name]) => name)).toEqual(['migration_jobs', 'migration_staged_records', 'migration_staged_records']);
    expect(db.transaction).not.toHaveBeenCalled();
  });
});
