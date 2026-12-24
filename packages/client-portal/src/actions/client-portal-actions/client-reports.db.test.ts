import { insertTestAssets } from '../../../../../shared/test-utils/assetFixtures';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { createWorkspaceTestDbConnection } from '../../../../db/test-utils/workspaceConnection';

/**
 * The portal reports against a real database.
 *
 * What is being proved is access, not formatting: a portal user reads their own
 * client and nothing else, each report is invisible until its permission is
 * granted, an audit is invisible until the MSP shares it and visible no longer
 * once they stop, and no payload carries a cost, a supplier or the auditor's
 * notes.
 */

const holder: {
  knex: Knex;
  tenant: string;
  user: Record<string, unknown>;
  permissions: Set<string>;
} = {
  knex: undefined as never,
  tenant: '',
  user: {},
  permissions: new Set(),
};

vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: (...args: any[]) => unknown) => (...args: unknown[]) =>
    fn(holder.user, { tenant: holder.tenant }, ...args),
  hasPermission: async (_user: unknown, resource: string, action: string) =>
    holder.permissions.has(`${resource}:${action}`),
}));

vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return {
    ...actual,
    createTenantKnex: async () => ({ knex: holder.knex, tenant: holder.tenant }),
  };
});

import {
  getClientSharedAudit,
  getClientWarrantyReport,
  listClientSharedAudits,
} from './client-reports';

let db: Knex;
let trx: Knex.Transaction;
let tenant: string;
let clientA: string;
let clientB: string;
let contactA: string;
let contactB: string;

/** Midnight UTC `days` from today — how the asset form writes a warranty date. */
function warrantyDate(days: number): string {
  const base = new Date();
  const utcMidnight = Date.UTC(base.getUTCFullYear(), base.getUTCMonth(), base.getUTCDate());
  return new Date(utcMidnight + days * 86_400_000).toISOString();
}

async function addAsset(options: {
  clientId: string;
  name: string;
  warrantyDays?: number | null;
  location?: string;
}): Promise<string> {
  const assetId = randomUUID();
  const now = new Date().toISOString();
  await insertTestAssets(trx, {
    tenant,
    asset_id: assetId,
    asset_type: 'workstation',
    client_id: options.clientId,
    asset_tag: `PR-${assetId.slice(0, 8)}`,
    name: options.name,
    serial_number: `SER-${assetId.slice(0, 8)}`,
    status: 'active',
    location: options.location ?? 'Throne Room',
    warranty_end_date:
      options.warrantyDays === null || options.warrantyDays === undefined
        ? null
        : warrantyDate(options.warrantyDays),
    // A commercial column on the same row: the report must not carry it.
    purchase_cost: 4299,
    purchase_cost_currency: 'USD',
    created_at: now,
    updated_at: now,
  });
  return assetId;
}

async function addAudit(options: {
  clientId: string;
  status?: 'in_progress' | 'completed' | 'cancelled';
  shared?: boolean;
  items?: Array<{ assetId: string; result: 'present' | 'missing' | 'unexpected' }>;
  notes?: string;
}): Promise<string> {
  const auditId = randomUUID();
  const items = options.items ?? [];
  const count = (result: string) => items.filter((item) => item.result === result).length;
  const now = new Date().toISOString();
  await trx('asset_audits').insert({
    tenant,
    audit_id: auditId,
    client_id: options.clientId,
    location_id: null,
    status: options.status ?? 'completed',
    started_by: randomUUID(),
    started_at: now,
    completed_at: options.status === 'in_progress' ? null : now,
    expected_count: count('present') + count('missing'),
    present_count: count('present'),
    missing_count: count('missing'),
    unexpected_count: count('unexpected'),
    notes: options.notes ?? 'Internal auditor note: shelf behind the curtain',
    portal_shared_at: options.shared ? now : null,
    portal_shared_by: options.shared ? randomUUID() : null,
  });
  if (items.length > 0) {
    await trx('asset_audit_items').insert(
      items.map((item) => ({
        tenant,
        audit_id: auditId,
        asset_id: item.assetId,
        result: item.result,
        method: 'scan',
        marked_at: now,
        marked_by: randomUUID(),
      })),
    );
  }
  return auditId;
}

/** Narrow this contact to their own devices through a visibility group. */
async function narrowContactToOwnAssets(contactId: string, clientId: string): Promise<void> {
  const groupId = randomUUID();
  await trx('client_portal_visibility_groups').insert({
    tenant,
    group_id: groupId,
    client_id: clientId,
    name: `Own devices ${groupId.slice(0, 8)}`,
    ticket_scope: 'contact',
    asset_scope: 'contact',
    project_scope: 'contact',
  });
  await trx('contacts')
    .where({ tenant, contact_name_id: contactId })
    .update({ is_client_admin: false });
  await trx('client_portal_visibility_group_contacts').insert({ tenant, group_id: groupId, contact_name_id: contactId });
}

function asPortalUser(contactId: string, clientId: string): Record<string, unknown> {
  return {
    user_id: randomUUID(),
    user_type: 'client',
    tenant,
    contact_id: contactId,
    clientId,
    roles: [],
  };
}

async function setPortalSettings(clientPortal: Record<string, boolean>): Promise<void> {
  await trx('tenant_settings').insert({ tenant, settings: JSON.stringify({ clientPortal }) });
}

beforeAll(async () => {
  db = createWorkspaceTestDbConnection();
});

beforeEach(async () => {
  trx = await db.transaction();
  holder.knex = trx;
  tenant = randomUUID();
  clientA = randomUUID();
  clientB = randomUUID();
  contactA = randomUUID();
  contactB = randomUUID();
  holder.tenant = tenant;
  holder.user = asPortalUser(contactA, clientA);
  holder.permissions = new Set(['warranty_report:read', 'audit_report:read']);

  await trx('tenants').insert({
    tenant,
    client_name: `Portal reports ${tenant}`,
    email: `portal-reports-${tenant}@example.invalid`,
    product_code: 'psa',
  });
  await trx('clients').insert([
    { tenant, client_id: clientA, client_name: 'Emerald City', billing_cycle: 'monthly', billing_email: `a-${tenant}@example.invalid` },
    { tenant, client_id: clientB, client_name: 'Winkie Country', billing_cycle: 'monthly', billing_email: `b-${tenant}@example.invalid` },
  ]);
  await trx('contacts').insert([
    { tenant, contact_name_id: contactA, client_id: clientA, full_name: 'Dorothy Gale', email: `dorothy-${tenant}@example.invalid`, is_client_admin: true },
    { tenant, contact_name_id: contactB, client_id: clientB, full_name: 'Nikko Winged', email: `nikko-${tenant}@example.invalid`, is_client_admin: true },
  ]);
});

afterEach(async () => {
  await trx?.rollback().catch(() => undefined);
});

afterAll(async () => {
  await db?.destroy();
});

function unwrap<T>(value: T | { actionError?: string; permissionError?: string }): T {
  const candidate = value as { actionError?: string; permissionError?: string };
  if (candidate && (typeof candidate.actionError === 'string' || typeof candidate.permissionError === 'string')) {
    throw new Error(`Unexpected refusal: ${candidate.permissionError ?? candidate.actionError}`);
  }
  return value as T;
}

describe('client portal warranty report', () => {
  it('groups the client\'s devices on the shared bucket boundaries', async () => {
    await addAsset({ clientId: clientA, name: 'Expired laptop', warrantyDays: -1 });
    await addAsset({ clientId: clientA, name: 'Edge of 30', warrantyDays: 30 });
    await addAsset({ clientId: clientA, name: 'Just past 30', warrantyDays: 31 });
    await addAsset({ clientId: clientA, name: 'Edge of a year', warrantyDays: 365 });
    await addAsset({ clientId: clientA, name: 'Just past a year', warrantyDays: 366 });
    await addAsset({ clientId: clientA, name: 'Far future', warrantyDays: 549 });
    await addAsset({ clientId: clientA, name: 'No warranty on file', warrantyDays: null });

    const report = unwrap(await getClientWarrantyReport());

    const counts = Object.fromEntries(report.buckets.map((bucket) => [bucket.bucket, bucket.count]));
    expect(counts).toEqual({ expired: 1, d30: 1, d60: 1, d90: 0, y1: 1, m18: 1, later: 1 });
    expect(report.total).toBe(6);
    expect(report.without_warranty).toBe(1);
  });

  it('never reaches another client\'s devices, and takes no client to ask about', async () => {
    await addAsset({ clientId: clientA, name: 'Ours', warrantyDays: 10 });
    await addAsset({ clientId: clientB, name: 'Theirs', warrantyDays: 10 });

    const report = unwrap(await getClientWarrantyReport());
    const names = report.buckets.flatMap((bucket) => bucket.rows.map((row) => row.name));
    expect(names).toEqual(['Ours']);

    // There is no parameter with which to ask about client B: an extra argument
    // is ignored rather than honoured.
    const probed = unwrap(await (getClientWarrantyReport as unknown as (input: unknown) => Promise<typeof report>)({
      clientId: clientB,
    }));
    expect(probed.buckets.flatMap((bucket) => bucket.rows.map((row) => row.name))).toEqual(['Ours']);
  });

  it('carries the portal columns only — no cost, supplier or billing field', async () => {
    await addAsset({ clientId: clientA, name: 'Ours', warrantyDays: 10 });

    const report = unwrap(await getClientWarrantyReport());
    const [row] = report.buckets.flatMap((bucket) => bucket.rows);

    expect(Object.keys(row).sort()).toEqual([
      'asset_id',
      'asset_tag',
      'asset_type',
      'bucket',
      'days_remaining',
      'location',
      'name',
      'serial_number',
      'status',
      'warranty_end_date',
    ]);
    expect(Object.keys(row)).not.toContain('purchase_cost');
    expect(JSON.stringify(report)).not.toMatch(/purchase_cost|vendor|supplier|order_number|billing_profile/i);
  });

  it('is refused when the report permission is not granted to the portal role', async () => {
    holder.permissions = new Set(['audit_report:read']);
    await addAsset({ clientId: clientA, name: 'Ours', warrantyDays: 10 });

    const result = await getClientWarrantyReport() as { permissionError?: string; messageKey?: string };
    expect(result.permissionError).toContain('warranty report is not enabled');
    // Keyed, so a portal in German reads the refusal in German.
    expect(result.messageKey).toBe('client-portal:errors.access.warrantyReport');
  });

  it('is refused for an internal user, who has the MSP report instead', async () => {
    holder.user = { user_id: randomUUID(), user_type: 'internal', tenant, roles: [] };

    const result = await getClientWarrantyReport() as { permissionError?: string };
    expect(result.permissionError).toContain('Invalid user type for client portal');
  });
});

describe('client portal site audit report', () => {
  it('shows only completed audits of the viewer\'s client that the MSP shared', async () => {
    const own = await addAudit({ clientId: clientA, shared: true });
    await addAudit({ clientId: clientA, shared: false });
    await addAudit({ clientId: clientA, shared: true, status: 'in_progress' });
    const other = await addAudit({ clientId: clientB, shared: true });

    // A forged client filter cannot override the signed-in contact, even with a known audit ID.
    const params = { page: 1, clientId: clientB };
    const page = unwrap(await listClientSharedAudits(params));

    expect(page.audits.map((audit) => audit.audit_id)).toEqual([own]);
    expect(page.total).toBe(1);
    expect(unwrap(await getClientSharedAudit(other))).toBeNull();
  });

  it('stops showing an audit the moment the MSP un-shares it', async () => {
    const auditId = await addAudit({ clientId: clientA, shared: true });
    expect(unwrap(await listClientSharedAudits()).total).toBe(1);
    expect(unwrap(await getClientSharedAudit(auditId))).not.toBeNull();

    await trx('asset_audits')
      .where({ tenant, audit_id: auditId })
      .update({ portal_shared_at: null, portal_shared_by: null });

    expect(unwrap(await listClientSharedAudits()).total).toBe(0);
    expect(unwrap(await getClientSharedAudit(auditId))).toBeNull();
  });

  it('splits the run into present, missing and unexpected devices', async () => {
    const present = await addAsset({ clientId: clientA, name: 'Found tablet', warrantyDays: 100 });
    const missing = await addAsset({ clientId: clientA, name: 'Lost printer', warrantyDays: 100 });
    const stray = await addAsset({ clientId: clientA, name: 'Stray laptop', warrantyDays: 100 });
    const auditId = await addAudit({
      clientId: clientA,
      shared: true,
      items: [
        { assetId: present, result: 'present' },
        { assetId: missing, result: 'missing' },
        { assetId: stray, result: 'unexpected' },
      ],
    });

    const audit = unwrap(await getClientSharedAudit(auditId))!;

    expect(audit.present.map((item) => item.device?.name)).toEqual(['Found tablet']);
    expect(audit.missing.map((item) => item.device?.name)).toEqual(['Lost printer']);
    expect(audit.unexpected.map((item) => item.device?.name)).toEqual(['Stray laptop']);
    expect(audit.completed_at).toBeTruthy();
    expect(audit.truncated).toBe(false);
  });

  it('caps a very large walk but keeps the missing and unexpected devices', async () => {
    const missing = await addAsset({ clientId: clientA, name: 'Lost printer', warrantyDays: 100 });
    const stray = await addAsset({ clientId: clientA, name: 'Stray laptop', warrantyDays: 100 });
    // A site with more devices than the detail will render. The present rows are
    // the ones worth dropping: they are already accounted for.
    const auditId = await addAudit({
      clientId: clientA,
      shared: true,
      items: [
        { assetId: missing, result: 'missing' },
        { assetId: stray, result: 'unexpected' },
        ...Array.from({ length: 520 }, () => ({ assetId: randomUUID(), result: 'present' as const })),
      ],
    });

    const audit = unwrap(await getClientSharedAudit(auditId))!;

    expect(audit.truncated).toBe(true);
    expect(audit.present.length + audit.missing.length + audit.unexpected.length).toBe(500);
    // Whatever is dropped, it is never the reason the report exists.
    expect(audit.missing.map((item) => item.device?.name)).toEqual(['Lost printer']);
    expect(audit.unexpected.map((item) => item.device?.name)).toEqual(['Stray laptop']);
    // The tiles still describe the whole walk, not the capped lists.
    expect(audit.present_count).toBe(520);
    expect(audit.missing_count).toBe(1);
  });

  it('redacts an unexpected device that belongs to another client', async () => {
    const own = await addAsset({ clientId: clientA, name: 'Found tablet', warrantyDays: 100 });
    const foreign = await addAsset({ clientId: clientB, name: 'Winkie server', warrantyDays: 100 });
    const auditId = await addAudit({
      clientId: clientA,
      shared: true,
      items: [
        { assetId: own, result: 'present' },
        { assetId: foreign, result: 'unexpected' },
      ],
    });

    const audit = unwrap(await getClientSharedAudit(auditId))!;

    expect(audit.unexpected).toHaveLength(1);
    expect(audit.unexpected[0].device).toBeNull();
    expect(audit.unexpected[0].asset_id).toBeNull();
    expect(JSON.stringify(audit)).not.toContain('Winkie server');
    expect(JSON.stringify(audit)).not.toContain(foreign);
  });

  it('carries no auditor note and no identity of who walked the site', async () => {
    const own = await addAsset({ clientId: clientA, name: 'Found tablet', warrantyDays: 100 });
    const auditId = await addAudit({
      clientId: clientA,
      shared: true,
      notes: 'Internal auditor note: shelf behind the curtain',
      items: [{ assetId: own, result: 'present' }],
    });

    const audit = unwrap(await getClientSharedAudit(auditId))!;

    expect(Object.keys(audit).sort()).toEqual([
      'audit_id',
      'completed_at',
      'expected_count',
      'location',
      'missing_count',
      'missing',
      'present_count',
      'present',
      'shared_at',
      'started_at',
      'unexpected_count',
      'unexpected',
      // Whether the lists were capped: a boolean about the payload itself.
      'truncated',
    ].sort());
    const payload = JSON.stringify(audit);
    expect(payload).not.toContain('shelf behind the curtain');
    expect(payload).not.toContain('marked_by');
    expect(payload).not.toContain('started_by');
  });

  it('shows no audit at all to a contact narrowed to their own devices', async () => {
    const own = await addAsset({ clientId: clientA, name: 'Found tablet', warrantyDays: 100 });
    const auditId = await addAudit({
      clientId: clientA,
      shared: true,
      items: [{ assetId: own, result: 'present' }],
    });
    await narrowContactToOwnAssets(contactA, clientA);

    // A site audit is a statement about a whole site; a partial view of it
    // would misreport present and missing counts.
    const list = unwrap(await listClientSharedAudits());
    expect(list.audits).toEqual([]);
    expect(list.total).toBe(0);
    // ...and the empty list says why, rather than blaming the provider for not
    // having shared the audit that does in fact exist.
    expect(list.restrictedByAssetScope).toBe(true);
    expect(unwrap(await getClientSharedAudit(auditId))).toBeNull();
  });

  it('does not claim a scope restriction for a contact who simply has no shared audit', async () => {
    const list = unwrap(await listClientSharedAudits());

    expect(list.audits).toEqual([]);
    expect(list.restrictedByAssetScope).toBe(false);
  });

  it('is refused when the audit report permission is not granted', async () => {
    holder.permissions = new Set(['warranty_report:read']);
    const auditId = await addAudit({ clientId: clientA, shared: true });

    const list = await listClientSharedAudits() as { permissionError?: string; messageKey?: string };
    const detail = await getClientSharedAudit(auditId) as { permissionError?: string; messageKey?: string };
    expect(list.permissionError).toContain('site audit report is not enabled');
    expect(detail.permissionError).toContain('site audit report is not enabled');
    expect(list.messageKey).toBe('client-portal:errors.access.auditReport');
    expect(detail.messageKey).toBe('client-portal:errors.access.auditReport');
  });

  it('is refused for an internal user', async () => {
    const auditId = await addAudit({ clientId: clientA, shared: true });
    holder.user = { user_id: randomUUID(), user_type: 'internal', tenant, roles: [] };

    const result = await listClientSharedAudits() as { permissionError?: string };
    const detail = await getClientSharedAudit(auditId) as { permissionError?: string };
    expect(result.permissionError).toContain('Invalid user type for client portal');
    expect(detail.permissionError).toContain('Invalid user type for client portal');
  });
});

/** The MSP's portal switches refuse the action itself, not only the page, even for a granted role. */
describe('portal report switches', () => {
  const refusals = async () => {
    const auditId = await addAudit({ clientId: clientA, shared: true });
    const results = [
      await getClientWarrantyReport(),
      await listClientSharedAudits(),
      await getClientSharedAudit(auditId),
    ] as Array<{ messageKey?: string } | null>;
    return results.map((result) => result?.messageKey);
  };
  const WARRANTY = 'client-portal:errors.access.warrantyReport';
  const AUDIT = 'client-portal:errors.access.auditReport';

  it('refuses every report while the Reports section is off', async () => {
    await setPortalSettings({ reportsEnabled: false });
    expect(await refusals()).toEqual([WARRANTY, AUDIT, AUDIT]);
  });

  it('refuses only the report whose own switch is off', async () => {
    await setPortalSettings({ warrantyReportEnabled: false });
    expect(await refusals()).toEqual([WARRANTY, undefined, undefined]);
  });

  it('refuses shared audits, not warranty, when only audits are off', async () => {
    await setPortalSettings({ auditReportEnabled: false });
    expect(await refusals()).toEqual([undefined, AUDIT, AUDIT]);
  });
});

/**
 * The visibility switch, against a provisioned tenant: the catalog defines both
 * report permissions (so they appear in the Client Portal permissions matrix
 * and can be granted) and hands them to no role at all — not even the
 * client-portal Admin, which no tenant can be without. A default grant here
 * would publish both reports to every tenant's portal admins on deploy.
 */
describe('portal report permissions in a provisioned tenant', () => {
  it('provisions both permissions as client-only and grants them to nobody', async () => {
    // Other suites can recreate the workspace database without development seeds.
    // Provision this transaction's tenant with every PSA default grant target.
    const require = createRequire(import.meta.url);
    // Keep these test-only migration helpers out of Nx's portal-to-server dependency graph.
    const permissionsDir = '../../../../../server/migrations/utils/permissions';
    const roleGrantsPath = `${permissionsDir}/roleGrants.cjs`;
    const catalogPath = `${permissionsDir}/syncPermissionCatalog.cjs`;
    const { getDefaultRoles } = require(roleGrantsPath);
    const { syncPermissionCatalog } = require(catalogPath);
    const roles: Array<{ roleName: string; msp: boolean; client: boolean }> = getDefaultRoles('psa');
    await trx('roles').insert(roles.map(({ roleName, msp, client }) => ({
      tenant, role_name: roleName, msp, client,
    })));
    await syncPermissionCatalog(trx, tenant, 'psa');

    const { rows } = await trx.raw(
      `SELECT p.resource, p.action, p.msp, p.client, COUNT(rp.role_id)::int AS grants
         FROM permissions p
         LEFT JOIN role_permissions rp
           ON rp.permission_id = p.permission_id AND rp.tenant = p.tenant
        WHERE p.tenant = ? AND p.resource IN ('warranty_report', 'audit_report')
        GROUP BY p.resource, p.action, p.msp, p.client
        ORDER BY p.resource`,
      [tenant],
    );

    expect(rows).toEqual([
      { resource: 'audit_report', action: 'read', msp: false, client: true, grants: 0 },
      { resource: 'warranty_report', action: 'read', msp: false, client: true, grants: 0 },
    ]);
  });
});
