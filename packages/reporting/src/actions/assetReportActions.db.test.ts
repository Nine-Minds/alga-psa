import { insertTestAssets } from '../../../../shared/test-utils/assetFixtures';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { randomUUID } from 'node:crypto';
import { WARRANTY_AGING_MINIMUM_TIER, type TenantTier } from '@alga-psa/types';
import { createWorkspaceTestDbConnection } from '../../../db/test-utils/workspaceConnection';

/**
 * The MSP warranty aging report against a real database.
 *
 * The catalogued gate and one grouping: internal users only, `reports:read` and
 * `asset:read` together, the tier the entry declares — all four through the real
 * `assertReportAccess`, with only the product probe stubbed because it reads
 * through the admin connection and could not see this suite's open transaction —
 * and then the caller's client scope: a client-restricted internal user reads
 * their clients' devices and no others, and asking about a client outside that
 * scope is refused rather than answered empty.
 *
 * The bundle machinery that decides whether a subject is narrowed is covered by
 * the authorization package; here the resolved answer is supplied and the
 * layers under test — the table's ownership mapping, the narrowed handle, the
 * action's gates — stay real.
 */

const holder: {
  knex: Knex;
  tenant: string;
  user: Record<string, unknown>;
  permissions: Set<string>;
  tier: TenantTier;
  /** null = nothing narrows this subject. */
  scopedClientIds: string[] | null;
} = {
  knex: undefined as never,
  tenant: '',
  user: {},
  permissions: new Set(),
  tier: 'pro',
  scopedClientIds: null,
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

// Take the Enterprise path in every case, so the tier gate is the thing being
// measured; the CE skip is a one-line guard asserted in the wiring test.
vi.mock('@alga-psa/core/features', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  isEnterprise: true,
}));

vi.mock('@alga-psa/licensing', () => ({
  resolveTenantTier: async () => holder.tier,
}));

// The gate's product probe goes through the admin connection, which cannot see the tenant this suite
// inserts inside its transaction; every catalog entry declares `psa`, which is this tenant's product.
vi.mock('@shared/services/productPrincipal', () => ({
  loadProductPrincipal: async () => ({ rawProductCode: 'psa' }),
}));

const deny = (builder: Knex.QueryBuilder) => void builder.whereRaw('1 = 0');

vi.mock('@alga-psa/authorization/clientReadScope', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    resolveClientReadScope: async () => {
      const ids = holder.scopedClientIds;
      if (!ids) {
        return { narrowed: false, apply: () => undefined, applyWith: () => undefined, subject: null };
      }
      // The physical mapping still comes from the table's own ownership
      // declaration, which is what the report layer builds; only "which
      // clients" is supplied here.
      const applyWith = (builder: Knex.QueryBuilder, adapter: any) => {
        if (adapter?.clientColumn) builder.whereIn(adapter.clientColumn, ids);
        else if (adapter?.applyClients) adapter.applyClients(builder, ids);
        else deny(builder);
      };
      return {
        narrowed: true,
        subject: { userId: holder.user.user_id },
        apply: (builder: Knex.QueryBuilder) => applyWith(builder, { applyAssignedUsers: deny }),
        applyWith,
      };
    },
  };
});

import { getWarrantyAgingReport } from './assetReportActions';

let db: Knex;
let trx: Knex.Transaction;
let tenant: string;
let clientA: string;
let clientB: string;

/** Midnight UTC `days` from today — how the asset form writes a warranty date. */
function warrantyDate(days: number): string {
  const base = new Date();
  const utcMidnight = Date.UTC(base.getUTCFullYear(), base.getUTCMonth(), base.getUTCDate());
  return new Date(utcMidnight + days * 86_400_000).toISOString();
}

async function addAsset(clientId: string, name: string, warrantyDays: number | null): Promise<string> {
  const assetId = randomUUID();
  const now = new Date().toISOString();
  await insertTestAssets(trx, {
    tenant,
    asset_id: assetId,
    asset_type: 'workstation',
    client_id: clientId,
    asset_tag: `WA-${assetId.slice(0, 8)}`,
    name,
    serial_number: `SER-${assetId.slice(0, 8)}`,
    status: 'active',
    location: 'Throne Room',
    warranty_end_date: warrantyDays === null ? null : warrantyDate(warrantyDays),
    created_at: now,
    updated_at: now,
  });
  return assetId;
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
  holder.tenant = tenant;
  holder.user = { user_id: randomUUID(), user_type: 'internal', tenant, roles: [] };
  holder.permissions = new Set(['reports:read', 'asset:read']);
  holder.tier = 'pro';
  holder.scopedClientIds = null;

  await trx('tenants').insert({
    tenant,
    client_name: `Warranty aging ${tenant}`,
    email: `warranty-aging-${tenant}@example.invalid`,
    product_code: 'psa',
  });
  await trx('clients').insert([
    { tenant, client_id: clientA, client_name: 'Emerald City', billing_cycle: 'monthly', billing_email: `a-${tenant}@example.invalid` },
    { tenant, client_id: clientB, client_name: 'Winkie Country', billing_cycle: 'monthly', billing_email: `b-${tenant}@example.invalid` },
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

describe('warranty aging report', () => {
  it('groups devices on the shared bucket boundaries and counts every one of them', async () => {
    await addAsset(clientA, 'Expired laptop', -1);
    await addAsset(clientA, 'Edge of 30', 30);
    await addAsset(clientA, 'Just past 30', 31);
    await addAsset(clientA, 'Edge of 90', 90);
    await addAsset(clientA, 'Edge of a year', 365);
    await addAsset(clientA, 'Just past a year', 366);
    await addAsset(clientA, 'Far future', 549);
    await addAsset(clientA, 'No warranty on file', null);

    const report = unwrap(await getWarrantyAgingReport());

    const counts = Object.fromEntries(report.buckets.map((bucket) => [bucket.bucket, bucket.count]));
    expect(counts).toEqual({ expired: 1, d30: 1, d60: 1, d90: 1, y1: 1, m18: 1, later: 1 });
    expect(report.summary.withWarranty).toBe(7);
    expect(report.summary.expired).toBe(1);
    // Expired plus everything inside 90 days.
    expect(report.summary.within90Days).toBe(4);
    expect(report.rows.map((row) => row.name)).toContain('Expired laptop');
    expect(report.truncated).toBe(false);
  });

  it('reads every client in scope, and narrows to one when asked', async () => {
    await addAsset(clientA, 'Emerald device', 10);
    await addAsset(clientB, 'Winkie device', 10);

    const all = unwrap(await getWarrantyAgingReport());
    expect(all.rows.map((row) => row.name).sort()).toEqual(['Emerald device', 'Winkie device']);
    expect(all.summary.clients).toBe(2);

    const narrowed = unwrap(await getWarrantyAgingReport({ clientId: clientB }));
    expect(narrowed.rows.map((row) => row.name)).toEqual(['Winkie device']);
    expect(narrowed.summary.withWarranty).toBe(1);
  });

  it('gives a client-restricted user their own clients only', async () => {
    await addAsset(clientA, 'Emerald device', 10);
    await addAsset(clientB, 'Winkie device', 10);
    holder.scopedClientIds = [clientA];

    const report = unwrap(await getWarrantyAgingReport());

    expect(report.rows.map((row) => row.name)).toEqual(['Emerald device']);
    expect(report.summary.withWarranty).toBe(1);
    expect(report.summary.clients).toBe(1);
    expect(report.buckets.find((bucket) => bucket.bucket === 'd30')?.count).toBe(1);
  });

  it('refuses a client filter outside the caller\'s scope instead of answering it empty', async () => {
    await addAsset(clientB, 'Winkie device', 10);
    holder.scopedClientIds = [clientA];

    const result = await getWarrantyAgingReport({ clientId: clientB }) as { permissionError?: string };

    expect(result.permissionError).toBe('You do not have access to this client.');
  });

  it('refuses a client-type user: the portal has its own warranty report', async () => {
    holder.user = { user_id: randomUUID(), user_type: 'client', tenant, roles: [] };

    const result = await getWarrantyAgingReport() as { permissionError?: string };

    expect(result.permissionError).toContain('internal users only');
  });

  it('refuses a user without reports:read', async () => {
    holder.permissions = new Set(['asset:read']);

    const result = await getWarrantyAgingReport() as { permissionError?: string };

    expect(result.permissionError).toContain('Cannot read reports');
  });

  it('refuses a user who may read reports but not assets', async () => {
    holder.permissions = new Set(['reports:read']);

    const result = await getWarrantyAgingReport() as { permissionError?: string };

    // The catalogued `asset:read`, named by its resource the way the gate words every refusal.
    expect(result.permissionError).toContain('Cannot read asset');
  });

  it('refuses a tenant below the tier the hub card declares, and admits one at it', async () => {
    await addAsset(clientA, 'Emerald device', 10);

    holder.tier = 'essentials';
    const refused = await getWarrantyAgingReport() as { permissionError?: string };
    expect(refused.permissionError).toContain('plan or higher');

    // The floor is the lowest tier actually sold, so retired `solo` is below it.
    holder.tier = 'solo';
    const refusedSolo = await getWarrantyAgingReport() as { permissionError?: string };
    expect(refusedSolo.permissionError).toContain('plan or higher');

    holder.tier = WARRANTY_AGING_MINIMUM_TIER;
    expect(unwrap(await getWarrantyAgingReport()).summary.withWarranty).toBe(1);
  });
});
