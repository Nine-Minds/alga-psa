import { afterEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Knex } from 'knex';
import { AmpPackageBuilder, sampleManifest } from '@alga-psa/migration-sdk';
import { AMP_COMPATIBILITY } from '@alga-psa/migration-spec';
import '@alga-psa/co-managed/seatRole';
import { preflightWorkspaceTransfer } from '@alga-psa/jobs/lib/migrations/workspaceTransferPreflight';
import { assertWorkspacePackageBinding, workspacePackageDigest } from '@alga-psa/jobs/lib/migrations/workspaceProvenance';
import { exactMinorUnits } from '@alga-psa/jobs/lib/migrations/workspaceExport';
import { MigrationStager } from '@alga-psa/jobs/lib/migrations/MigrationStager';
import { reconcileWorkspaceReferences } from '@alga-psa/jobs/lib/migrations/workspaceExport';

const mocks = vi.hoisted(() => ({ tenantDb: vi.fn() }));
vi.mock('@alga-psa/db', async original => ({ ...await original<typeof import('@alga-psa/db')>(), tenantDb: mocks.tenantDb,
  withTransaction: async (_db: unknown, work: (trx: unknown) => Promise<unknown>) => work({}),
}));
const directories: string[] = [];
afterEach(async () => { for (const dir of directories.splice(0)) await rm(dir, { recursive: true, force: true }); });
const policies = { createTargetTenant: true, deactivateImportedUsers: true, requireReauthForConnections: true, pauseDispatch: true };
async function pkg(overrides = {}, rows = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'amp-preflight-mc4-')); directories.push(dir);
  const path = join(dir, 'downloaded.amp');
  new AmpPackageBuilder(path).write(sampleManifest({ source_system: 'alga-psa', ...overrides }), rows);
  return path;
}
function database(existing?: Record<string, unknown>, job?: Record<string, unknown>, columns: Record<string, unknown> = {}) {
  const reads = vi.fn((table: string) => ({ where: vi.fn().mockReturnThis(), first: vi.fn().mockResolvedValue(table === 'tenants' ? existing : job) }));
  mocks.tenantDb.mockReturnValue({ table: reads });
  const db = Object.assign(vi.fn(() => ({ columnInfo: vi.fn().mockResolvedValue(columns) })), { schema: { hasTable: vi.fn().mockResolvedValue(true) } });
  return { db: db as unknown as Knex, reads };
}

describe('read-only full-transfer preflight', () => {
  it('reports exact package identity, reader limits, exclusions and the missing full-transfer capability', async () => {
    const path = await pkg({ format_version: '2.3.0' }, { exclusions: [{ package_record_id: 'files-not-requested', reason: 'deferred', detail: 'File bytes omitted' }] });
    const { db, reads } = database();
    const target = randomUUID();
    const result = await preflightWorkspaceTransfer(db, path, target);
    expect(result.state).toBe('blocked');
    expect(result.package.sha256).toBe(await workspacePackageDigest(path));
    expect(result.package.bytes).toBeGreaterThan(0);
    expect(result.destination).toEqual({ targetTenant: target, reader: AMP_COMPATIBILITY });
    expect(result.issues.map(issue => issue.code)).toEqual(['TRANSFER_EXCLUSIONS', 'TRANSFER_CAPABILITY_MISSING']);
    expect(result.exclusions).toMatchObject({ count: 1, sample: [{ package_record_id: 'files-not-requested' }] });
    expect(reads.mock.calls.map(([table]) => table)).toEqual(['tenants']);
  });

  it('never treats uploaded flags as authority or empty billing tables as zero balances', async () => {
    const path = await pkg({ capabilities_json: JSON.stringify({ fullBillingRestore: true, createTargetTenant: true, pauseDispatch: true }) });
    const { db } = database();
    const result = await preflightWorkspaceTransfer(db, path, randomUUID());
    expect(result.declaredCapabilities).toMatchObject({ fullBillingRestore: true });
    expect(result.capabilities.fullBillingRestore).toBe(false);
    expect(result.issues).toContainEqual(expect.objectContaining({ code: 'TRANSFER_CAPABILITY_MISSING' }));
  });

  it('reports a missing destination domain and unsupported financial entities separately', async () => {
    const path = await pkg({}, { financial_transactions: [{ package_record_id: 'tx', source_record_id: 'tx', external_identifier_namespace: 'alga:source', amount_minor: -500, currency_code: 'USD', kind: 'refund_partial' }] });
    const { db } = database();
    vi.mocked(db.schema.hasTable).mockResolvedValue(false);
    const result = await preflightWorkspaceTransfer(db, path, randomUUID());
    expect(result.issues).toContainEqual(expect.objectContaining({ code: 'TRANSFER_DOMAIN_MISSING', entity: 'financial_transactions' }));
    expect(result.issues).toContainEqual(expect.objectContaining({ code: 'TRANSFER_BILLING_NOT_APPLIED', entity: 'financial_transactions' }));
  });

  it('reports absent destination fields before target provisioning', async () => {
    const path = await pkg({}, { billing_contracts: [{ package_record_id: 'c', source_record_id: 'c', external_identifier_namespace: 'alga:source', name: 'Support' }] });
    const { db } = database();
    const result = await preflightWorkspaceTransfer(db, path, randomUUID());
    expect(result.issues).toContainEqual(expect.objectContaining({ code: 'TRANSFER_FIELDS_MISSING', fields: expect.arrayContaining(['tenant', 'contract_id', 'contract_name']) }));
  });

  it('counts the clocks that arrive paused, and asks an older package for none of what 2.10 added', async () => {
    const record = (package_record_id: string, more = {}) => ({ package_record_id, source_record_id: package_record_id, external_identifier_namespace: 'alga:source', ...more });
    const ticket = (id: string, more = {}) => record(id, { organization_package_record_id: 'o', title: id, ...more });
    const organizations = [record('o', { name: 'Acme' })], service_policies = [record('p', { name: 'Gold' })];
    const { db } = database();
    const running = await pkg({}, { organizations, service_policies, tickets: [ticket('running', { policy_package_record_id: 'p' }), ticket('finished', { policy_package_record_id: 'p', sla_resolution_at: '2026-11-03T10:00:00Z' }), ticket('none')] });
    expect((await preflightWorkspaceTransfer(db, running, randomUUID())).unfinishedClocks).toBe(1);
    const older = await preflightWorkspaceTransfer(db, await pkg({ format_version: '2.9.0' }, { organizations, tickets: [ticket('none')] }), randomUUID());
    expect(older.unfinishedClocks).toBe(0);
    expect(older.issues.map(({ code }) => code)).not.toContain('TRANSFER_PACKAGE_INVALID');
    expect(JSON.stringify(older.issues)).not.toMatch(/tag_links|attribute_definitions|requires AMP 2\.10/);
  });

  it('asks a 2.10 package for no contract templates', async () => {
    const record = (package_record_id: string, more = {}) => ({ package_record_id, source_record_id: package_record_id, external_identifier_namespace: 'alga:source', ...more });
    const manifest = { format_version: '2.10.0', producer_name: 'alga-export', producer_version: '1.0.0', source_instance_id: 'source' };
    const everyColumn = new Proxy({}, { get: () => ({}) });
    const report = await preflightWorkspaceTransfer(database(undefined, undefined, everyColumn).db, await pkg(manifest, {
      workspaces: [record('source', { name: 'MSP', extension_json: JSON.stringify({ profile: 'tenant_owner', files: true, currency: 'USD', numbering: [] }) })],
    }), randomUUID());
    expect(report.issues.map(({ code }) => code)).not.toContain('TRANSFER_CAPABILITY_MISSING');
    expect(JSON.stringify(report.issues)).not.toMatch(/contract_template|contract_line_preset|requires AMP 2\.11/);
  });

  it('leaves the records of a missing optional domain in the package, and asks for the domain only when it is required', async () => {
    const record = (package_record_id: string, more = {}) => ({ package_record_id, source_record_id: package_record_id, external_identifier_namespace: 'alga:source', ...more });
    const now = '2026-12-01T00:00:00.000Z';
    const marketplace_pricing_policies = ['one', 'two'].map(id => record(id, { key: id, name: id, state: 'active', metadata: '{}', created_at: now, updated_at: now }));
    const service_policies = [record('gold', { name: 'Gold' })];
    // The same installation twice: it has neither the marketplace nor the SLA tables.
    const preflight = async (rows: object) => {
      const { db } = database();
      vi.mocked(db.schema.hasTable).mockImplementation(async table => !/^(marketplace_|sla_policies)/.test(table));
      return preflightWorkspaceTransfer(db, await pkg({}, rows), randomUUID());
    };
    const missing = (report: Awaited<ReturnType<typeof preflight>>) => report.issues.filter(({ code }) => code === 'TRANSFER_DOMAIN_MISSING').map(issue => issue.entity);

    const without = await preflight({});
    expect([missing(without), without.gaps, without.notCarried]).toEqual([[], [], []]);

    const withRows = await preflight({ marketplace_pricing_policies });
    expect(missing(withRows)).toEqual([]);
    expect(withRows.gaps.map(({ code, entity, count }) => [code, entity, count])).toEqual([['DOMAIN_NOT_PROVISIONED', 'marketplace_pricing_policies', 2]]);
    expect(withRows.stagedCounts.marketplace_pricing_policies).toBe(0);
    expect(withRows.notCarried).toEqual([expect.stringContaining('marketplace_pricing_policies: 2 record(s) stay in the package')]);

    expect(missing(await preflight({ marketplace_pricing_policies, service_policies }))).toEqual(['service_policies']);
  });

  it('refuses an unrelated existing target but recognizes a server-admitted same-package resume', async () => {
    const target = randomUUID();
    const path = await pkg();
    const { db } = database({ tenant: target });
    expect((await preflightWorkspaceTransfer(db, path, target)).issues).toContainEqual(expect.objectContaining({ code: 'TRANSFER_TARGET_NOT_FRESH' }));
    const digest = await workspacePackageDigest(path);
    const packageId = (await preflightWorkspaceTransfer(db, path, target)).package.manifest!.package_id;
    database({ tenant: target, suspended_reason: 'amp_workspace_review', suspended_at: new Date() },
      { migration_job_id: 'admitted-job', package_sha256: digest, created_target: true,
        target_policies: { ...policies, transfer: { digest, packageId, target } } });
    const result = await preflightWorkspaceTransfer(db, path, target);
    expect(result.destination.resumeJobId).toBe('admitted-job');
    expect(result.issues.some(issue => issue.code === 'TRANSFER_TARGET_NOT_FRESH')).toBe(false);
    expect(result.state).toBe('blocked');
  });

  it('rejects an unreadable container without reading destination state', async () => {
    const path = await pkg(); await writeFile(path, 'not an AMP package');
    const { db, reads } = database();
    const result = await preflightWorkspaceTransfer(db, path, randomUUID());
    expect(result.state).toBe('blocked');
    expect(result.issues.length).toBeGreaterThan(0);
    expect(reads).not.toHaveBeenCalled();
  });

  it('keeps 2.3 readable without certifying transfer coverage', async () => {
    const path = await pkg({ format_version: '2.3.0' });
    const result = await preflightWorkspaceTransfer(database().db, path, randomUUID());
    expect(result.state).toBe('blocked');
    expect(result.issues.map(issue => issue.code)).toEqual(['TRANSFER_CAPABILITY_MISSING']);
  });

  it('accepts only the reserved product exclusion and still blocks business omissions', async () => {
    const artifact = { package_record_id: 'product-artifacts-excluded', reason: 'deferred', detail: 'Earlier package' };
    for (const [row, blocked] of [[artifact, false], [{ ...artifact, package_record_id: 'managed-roles-excluded' }, false], [{ ...artifact, reason: 'commercial' }, true],
      [{ ...artifact, package_record_id: 'missing-business-record' }, true]] as const) {
      const path = await pkg({}, { exclusions: [row] });
      const report = await preflightWorkspaceTransfer(database().db, path, randomUUID());
      expect(report.issues.some(issue => issue.code === 'TRANSFER_EXCLUSIONS')).toBe(blocked);
    }
  });

  it('lists what an operator may accept losing, by its own list and not the package\'s word', async () => {
    const row = (package_record_id: string) => ({ package_record_id, reason: 'deferred', detail: 'Tags: these records are not part of this export.' });
    const listed = await preflightWorkspaceTransfer(database().db, await pkg({}, { exclusions: [row('not-carried:records:tags'), { ...row('not-carried:details:tickets'), detail: 'due date' }] }), randomUUID());
    expect([...listed.notCarried].sort()).toEqual(['Tags: these records are not part of this export.', 'due date']);
    expect(listed.issues.some(issue => issue.code === 'TRANSFER_EXCLUSIONS')).toBe(false);
    for (const invented of ['not-carried:records:invoices', 'not-carried:records:discounts', 'not-carried:details:financial_transactions']) {
      const refused = await preflightWorkspaceTransfer(database().db, await pkg({}, { exclusions: [row(invented)] }), randomUUID());
      expect(refused.issues.some(issue => issue.code === 'TRANSFER_EXCLUSIONS'), invented).toBe(true);
    }
    // Who assigned the invoice number stays behind by this build's own list (alga-2026-0002746).
    const numbering = await preflightWorkspaceTransfer(database().db, await pkg({}, { exclusions: [row('not-carried:details:invoices')] }), randomUUID());
    expect(numbering.issues.some(issue => issue.code === 'TRANSFER_EXCLUSIONS')).toBe(false);
  });

  it('still accepts a package from before document folders named their record', async () => {
    const report = await preflightWorkspaceTransfer(database().db, await pkg({}, { exclusions: [{ package_record_id: 'not-carried:details:document_folders', reason: 'deferred',
      detail: 'document_folders: the records travel without additional fields.' }] }), randomUUID());
    expect(report.notCarried).toEqual(['document_folders: the records travel without additional fields.']);
    expect(report.issues.some(issue => issue.code === 'TRANSFER_EXCLUSIONS')).toBe(false);
  });

  it('refuses a role whose name the destination reserves, and nothing that only resembles it', async () => {
    const role = { package_record_id: 'r', source_record_id: 'r', external_identifier_namespace: 'alga:source', name: ' seat technician ', internal: 1, external: 0 };
    for (const [row, blocked] of [[role, true], [{ ...role, name: 'Technician' }, false], [{ ...role, internal: 0, external: 1 }, false]] as const) {
      const report = await preflightWorkspaceTransfer(database().db, await pkg({}, { roles: [row] }), randomUUID());
      expect(report.issues.some(issue => issue.code === 'TRANSFER_ROLE_RESERVED')).toBe(blocked);
    }
  });

  it('does not ask for a client on a contact, which Alga does not require', async () => {
    const base = { package_record_id: 'x', source_record_id: 'x', external_identifier_namespace: 'alga:source' };
    const path = await pkg({}, { contacts: [{ ...base, first_name: 'Independent' }], tickets: [{ ...base, title: 'Orphan' }] });
    const report = await preflightWorkspaceTransfer(database().db, path, randomUUID());
    expect(report.issues.filter(issue => issue.code === 'TRANSFER_OWNER_MISSING').map(issue => issue.entity)).toEqual(['tickets']);
  });

  it('refuses newer formats before any destination lookup', async () => {
    // One minor past what this build reads, so the case stays "newer" as the format grows.
    const path = await pkg({ format_version: `${AMP_COMPATIBILITY.supportedMajor}.${AMP_COMPATIBILITY.supportedMinor + 1}.0` });
    const { db, reads } = database();
    const result = await preflightWorkspaceTransfer(db, path, randomUUID());
    expect(result.issues).toContainEqual(expect.objectContaining({ code: 'AMP_UNSUPPORTED_VERSION' }));
    expect(reads).not.toHaveBeenCalled();
  });
});

describe('server-owned package binding', () => {
  it('refuses replacement bytes in the real stager before deleting prior staging', async () => {
    const path = await pkg();
    const { db, reads } = database(undefined, { created_target: true, target_policies: policies, package_sha256: '0'.repeat(64) });
    await expect(new MigrationStager(db, randomUUID()).stage(randomUUID(), path)).rejects.toThrow('original downloaded AMP package');
    expect(reads.mock.calls.map(([table]) => table)).toEqual(['migration_jobs']);
  });

  it('requires exact bytes for every fresh-target preparation, staging and resume', async () => {
    const path = await pkg(); const different = await pkg({ package_id: 'other-package' });
    const manifest = { ...sampleManifest(), content_sha256: '0'.repeat(64) };
    const job = { created_target: true, target_policies: policies, package_sha256: await workspacePackageDigest(path) };
    const target = randomUUID();
    expect(() => assertWorkspacePackageBinding(job, target, job.package_sha256, manifest)).not.toThrow();
    const otherDigest = await workspacePackageDigest(different);
    expect(() => assertWorkspacePackageBinding(job, target, otherDigest, manifest)).toThrow('original downloaded AMP package');
    expect(() => assertWorkspacePackageBinding({ ...job, package_sha256: null }, target, otherDigest, manifest)).toThrow('original downloaded AMP package');
    expect(() => assertWorkspacePackageBinding({ ...job, target_policies: {} }, target, job.package_sha256, manifest)).toThrow('safety policies');
    expect(() => assertWorkspacePackageBinding({ ...job, manifest: { package_id: 'wrong' } }, target, job.package_sha256, manifest)).toThrow('package ID');
    expect(() => assertWorkspacePackageBinding(job, target, job.package_sha256, { ...manifest, source_instance_id: target.toUpperCase() })).toThrow('must differ');
    expect(() => assertWorkspacePackageBinding({ created_target: false }, target, otherDigest, manifest)).not.toThrow();
  });
});

it('discloses an unavailable optional financial owner instead of silently detaching its balance', () => {
  const rows = { financial_transactions: [{ package_record_id: 'tx', source_record_id: 'tx', external_identifier_namespace: 'source',
    billing_profile_package_record_id: 'missing-profile', amount_minor: 500, currency_code: 'USD', kind: 'payment' }] };
  const exclude = vi.fn();
  reconcileWorkspaceReferences(rows, exclude);
  // A cleared optional link is not a dropped record, and does not say it is.
  expect(exclude).toHaveBeenCalledWith('deferred', expect.stringContaining('financial reference was cleared'),
    { code: 'REFERENCE_CLEARED', entity: 'financial_transactions', fields: 'billing_profile_package_record_id' });
  expect(rows.financial_transactions[0].billing_profile_package_record_id).toBeNull();
});

describe('minor-unit export precision', () => {
  it.each([['1000.00', 1000], ['-1000', -1000], [0, 0], [9007199254740991n, Number.MAX_SAFE_INTEGER]])('preserves %s exactly', (input, expected) => {
    expect(exactMinorUnits(input, 'credits', 'remaining_minor')).toBe(expected);
  });
  it.each(['1000.25', '9007199254740992', '-9007199254740992', NaN, Infinity, {}, '', '1e3'])('rejects %s without rounding', input => {
    expect(() => exactMinorUnits(input, 'credits', 'remaining_minor')).toThrow(/minor units: credits.remaining_minor/);
  });
});
