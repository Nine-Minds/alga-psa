/**
 * Client REST surface billing authorization.
 *
 * Three leaks are covered here:
 *  - `update` wrote billing columns without `billing:update` and echoed the stored billing columns
 *    without `billing:read`.
 *  - `list` accepted billing filters/sorts without `billing:read`, turning the result set and total
 *    into an oracle over values the caller may not read.
 *  - `getClientStats` returned billing aggregates to a caller that only held `client:read`.
 *
 * The permission seam is mocked so each test states exactly which permissions the caller holds; the
 * service, SQL, projection and error paths are the real ones, against the real test database.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';

const { grantedPermissions } = vi.hoisted(() => ({
  grantedPermissions: new Set<string>(),
}));

vi.mock('@/lib/api/middleware/apiContextPermission', () => ({
  hasApiContextPermission: vi.fn(
    async (_context: unknown, resource: string, action: string) =>
      grantedPermissions.has(`${resource}:${action}`),
  ),
}));

vi.mock('server/src/lib/eventBus/publishers', () => ({
  publishEvent: vi.fn(async () => undefined),
  publishWorkflowEvent: vi.fn(async () => undefined),
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
  publishStoredWorkflowEvent: vi.fn(async () => undefined),
  publishBuiltWorkflowPayload: vi.fn(async () => undefined),
  publishNonCatalogEventByName: vi.fn(async () => undefined),
  publishUnregisteredEventType: vi.fn(async () => undefined),
}));

import { tenantDb } from '@alga-psa/db';
import { createTestDbConnection } from '../../../../test-utils/dbConfig';
import { ClientService } from '@/lib/api/services/ClientService';
import { ForbiddenError } from '@/lib/api/middleware/apiMiddleware';

const HOOK_TIMEOUT = 300_000;
const FILTER_DENIED = 'Permission denied: Cannot filter clients by billing fields without billing:read';
const SORT_DENIED = 'Permission denied: Cannot sort clients by billing fields without billing:read';
const WRITE_DENIED = 'Permission denied: Cannot update client billing fields without billing:update';

type ColumnInfoMap = Record<string, unknown>;

interface ClientOverrides {
  client_id?: string;
  client_name?: string;
  billing_cycle?: string;
  credit_limit?: number | null;
  payment_terms?: string | null;
  billing_email?: string | null;
  client_type?: 'company' | 'individual' | null;
  is_inactive?: boolean;
}

let db: Knex;
const tenantsToCleanup = new Set<string>();
let tenantColumns: ColumnInfoMap;
let clientColumns: ColumnInfoMap;

function hasColumn(columns: ColumnInfoMap, columnName: string): boolean {
  return Object.prototype.hasOwnProperty.call(columns, columnName);
}

function tenantTable(tenantId: string, table: string) {
  return tenantDb(db, tenantId).table(table);
}

function tenantRows() {
  return tenantDb(db, '__test_tenant_fixture__')
    .unscoped('tenants', 'test fixture creates and removes tenant rows');
}

function schemaTable(table: string) {
  return tenantDb(db, '__test_schema__')
    .unscoped(table, 'columnInfo reads schema metadata, not tenant rows');
}

async function cleanupTenant(tenantId: string): Promise<void> {
  await tenantTable(tenantId, 'contacts').del();
  await tenantTable(tenantId, 'client_contracts').del();
  await tenantTable(tenantId, 'contract_lines').del();
  await tenantTable(tenantId, 'contracts').del();
  await tenantTable(tenantId, 'client_billing_profiles').del();
  await tenantTable(tenantId, 'clients').del();
  await tenantRows().where({ tenant: tenantId }).del();
}

async function createTenant(): Promise<string> {
  const tenantId = uuidv4();
  tenantsToCleanup.add(tenantId);

  await tenantRows().insert({
    tenant: tenantId,
    client_name: `Billing Projection Tenant ${tenantId.slice(0, 8)}`,
    email: `tenant-${tenantId.slice(0, 8)}@example.com`,
    ...(hasColumn(tenantColumns, 'created_at') ? { created_at: db.fn.now() } : {}),
    ...(hasColumn(tenantColumns, 'updated_at') ? { updated_at: db.fn.now() } : {}),
  });

  return tenantId;
}

async function seedClient(tenantId: string, overrides: ClientOverrides = {}): Promise<string> {
  const clientId = overrides.client_id ?? uuidv4();
  const row: Record<string, unknown> = {
    tenant: tenantId,
    client_id: clientId,
    client_name: overrides.client_name ?? `Client ${clientId.slice(0, 8)}`,
    ...(hasColumn(clientColumns, 'billing_cycle') ? { billing_cycle: overrides.billing_cycle ?? 'monthly' } : {}),
    ...(hasColumn(clientColumns, 'credit_limit') ? { credit_limit: overrides.credit_limit ?? 5000 } : {}),
    ...(hasColumn(clientColumns, 'payment_terms') ? { payment_terms: overrides.payment_terms ?? 'net_30' } : {}),
    ...(hasColumn(clientColumns, 'billing_email') ? { billing_email: overrides.billing_email ?? 'billing@example.test' } : {}),
    ...(hasColumn(clientColumns, 'client_type') ? { client_type: overrides.client_type ?? 'company' } : {}),
    ...(hasColumn(clientColumns, 'is_inactive') ? { is_inactive: overrides.is_inactive ?? false } : {}),
    ...(hasColumn(clientColumns, 'is_tax_exempt') ? { is_tax_exempt: false } : {}),
    ...(hasColumn(clientColumns, 'created_at') ? { created_at: db.fn.now() } : {}),
    ...(hasColumn(clientColumns, 'updated_at') ? { updated_at: db.fn.now() } : {}),
  };

  await tenantTable(tenantId, 'clients').insert(row);
  return clientId;
}

function serviceFor(tenantId: string): ClientService {
  const service = new ClientService();
  vi.spyOn(service as any, 'getKnex').mockResolvedValue({ knex: db, tenant: tenantId });
  return service;
}

function contextFor(tenantId: string) {
  return { tenant: tenantId, userId: uuidv4() } as any;
}

function grant(...permissions: string[]) {
  for (const permission of permissions) grantedPermissions.add(permission);
}

const HIDDEN_BILLING_KEYS = [
  'billing_type',
  'payment_terms',
  'billing_cycle',
  'credit_limit',
  'credit_balance',
  'preferred_payment_method',
  'auto_invoice',
  'invoice_delivery_method',
  'invoice_template_id',
  'billing_contact_id',
  'billing_email',
] as const;

function expectBillingHidden(row: Record<string, unknown>) {
  for (const key of HIDDEN_BILLING_KEYS) {
    expect(row, `expected billing field ${key} to be projected away`).not.toHaveProperty(key);
  }
}

async function persistedClient(tenantId: string, clientId: string) {
  return tenantTable(tenantId, 'clients').where({ client_id: clientId }).first();
}

async function expectForbidden(promise: Promise<unknown>, message: string) {
  await expect(promise).rejects.toBeInstanceOf(ForbiddenError);
  await expect(promise).rejects.toThrow(message);
}

describe('ClientService billing projection and authorization', () => {
  beforeAll(async () => {
    db = await createTestDbConnection();
    tenantColumns = await schemaTable('tenants').columnInfo();
    clientColumns = await schemaTable('clients').columnInfo();
  }, HOOK_TIMEOUT);

  beforeEach(() => {
    grantedPermissions.clear();
  });

  afterEach(async () => {
    for (const tenantId of tenantsToCleanup) {
      await cleanupTenant(tenantId);
    }
    tenantsToCleanup.clear();
  });

  afterAll(async () => {
    if (db) {
      await db.destroy();
    }
  });

  describe('update', () => {
    it('updates a non-billing field without billing:read and projects the response', async () => {
      const tenantId = await createTenant();
      const clientId = await seedClient(tenantId, { client_name: 'Safe Update Client' });
      grant('client:update', 'client:read');

      const updated = await serviceFor(tenantId).update(
        clientId,
        { client_name: 'Safe Update Renamed' } as any,
        contextFor(tenantId),
      );

      expect(updated.client_name).toBe('Safe Update Renamed');
      expectBillingHidden(updated as unknown as Record<string, unknown>);

      const persisted = await persistedClient(tenantId, clientId);
      expect(persisted.billing_cycle).toBe('monthly');
      expect(Number(persisted.credit_limit)).toBe(5000);
      expect(persisted.payment_terms).toBe('net_30');
      expect(persisted.billing_email).toBe('billing@example.test');
    });

    it('rejects a billing write without billing:update and leaves the row unchanged', async () => {
      const tenantId = await createTenant();
      const clientId = await seedClient(tenantId, { client_name: 'Gated Billing Client' });
      grant('client:update', 'client:read');

      await expectForbidden(
        serviceFor(tenantId).update(clientId, { billing_cycle: 'annually' } as any, contextFor(tenantId)),
        WRITE_DENIED,
      );

      const persisted = await persistedClient(tenantId, clientId);
      expect(persisted.billing_cycle).toBe('monthly');
    });

    it('rejects a billing write when the caller can read billing but not update it', async () => {
      const tenantId = await createTenant();
      const clientId = await seedClient(tenantId, { client_name: 'Read Only Billing Client' });
      grant('client:read', 'billing:read');

      await expectForbidden(
        serviceFor(tenantId).update(clientId, { credit_limit: 999 } as any, contextFor(tenantId)),
        WRITE_DENIED,
      );

      const persisted = await persistedClient(tenantId, clientId);
      expect(Number(persisted.credit_limit)).toBe(5000);
    });

    it('lets billing:update write a billing field even without billing:read, and still projects the echo', async () => {
      const tenantId = await createTenant();
      const clientId = await seedClient(tenantId, { client_name: 'Writer Without Reader' });
      grant('client:update', 'billing:update');

      const updated = await serviceFor(tenantId).update(
        clientId,
        { billing_cycle: 'annually' } as any,
        contextFor(tenantId),
      );

      expectBillingHidden(updated as unknown as Record<string, unknown>);
      expect((await persistedClient(tenantId, clientId)).billing_cycle).toBe('annually');
    });

    it('returns billing columns when the caller holds both billing:read and billing:update', async () => {
      const tenantId = await createTenant();
      const clientId = await seedClient(tenantId, { client_name: 'Reader Writer' });
      grant('client:update', 'billing:read', 'billing:update');

      const updated = await serviceFor(tenantId).update(
        clientId,
        { credit_limit: 12345 } as any,
        contextFor(tenantId),
      );

      expect(Number(updated.credit_limit)).toBe(12345);
      expect(updated).toHaveProperty('billing_cycle');
      expect(updated).toHaveProperty('payment_terms');
    });

    it('projects a non-billing update for a billing writer without billing:read', async () => {
      const tenantId = await createTenant();
      const clientId = await seedClient(tenantId, { client_name: 'Non Billing Writer' });
      grant('client:update', 'billing:update');

      const updated = await serviceFor(tenantId).update(
        clientId,
        { client_name: 'Renamed Without Read' } as any,
        contextFor(tenantId),
      );

      expect(updated.client_name).toBe('Renamed Without Read');
      expectBillingHidden(updated as unknown as Record<string, unknown>);
    });
  });

  describe('create', () => {
    it('projects the create echo for a creator without billing:read', async () => {
      const tenantId = await createTenant();
      grant('client:read', 'billing:update');

      const created = await serviceFor(tenantId).create(
        {
          client_name: 'Created Without Billing Read',
          billing_cycle: 'monthly',
          credit_limit: 1234,
          payment_terms: 'net_15',
          billing_email: 'create@example.test',
        } as any,
        contextFor(tenantId),
      );

      expect(created.client_name).toBe('Created Without Billing Read');
      expectBillingHidden(created as unknown as Record<string, unknown>);

      const persisted = await persistedClient(tenantId, created.client_id);
      expect(persisted.billing_cycle).toBe('monthly');
      expect(Number(persisted.credit_limit)).toBe(1234);
      expect(persisted.billing_email).toBe('create@example.test');
    });
  });

  describe('list', () => {
    const billingFilters = [
      { label: 'billing_cycle', filters: { billing_cycle: 'monthly' } },
      { label: 'credit_balance_min', filters: { credit_balance_min: 1 } },
      { label: 'credit_balance_max', filters: { credit_balance_max: 1_000_000 } },
      { label: 'has_credit_limit', filters: { has_credit_limit: true } },
    ];

    for (const { label, filters } of billingFilters) {
      it(`rejects the ${label} filter without billing:read for an otherwise readable client`, async () => {
        const tenantId = await createTenant();
        const clientId = await seedClient(tenantId, { client_name: 'Oracle Client' });
        grant('client:read');

        const readable = await serviceFor(tenantId).list(
          { filters: { client_name: 'Oracle Client' } as any },
          contextFor(tenantId),
        );
        expect(readable.data.map((client) => client.client_id)).toContain(clientId);

        await expectForbidden(
          serviceFor(tenantId).list({ filters: filters as any }, contextFor(tenantId)),
          FILTER_DENIED,
        );
      });
    }

    for (const sort of ['billing_cycle', 'credit_limit'] as const) {
      it(`rejects the ${sort} sort without billing:read for an otherwise readable client`, async () => {
        const tenantId = await createTenant();
        const clientId = await seedClient(tenantId, { client_name: 'Sorted Oracle Client' });
        grant('client:read');

        const readable = await serviceFor(tenantId).list(
          { filters: { client_name: 'Sorted Oracle Client' } as any },
          contextFor(tenantId),
        );
        expect(readable.data.map((client) => client.client_id)).toContain(clientId);

        await expectForbidden(
          serviceFor(tenantId).list({ sort } as any, contextFor(tenantId)),
          SORT_DENIED,
        );
      });
    }

    it('keeps non-billing filters and sorts working and hides billing columns', async () => {
      const tenantId = await createTenant();
      const clientId = await seedClient(tenantId, { client_name: 'Plain Filter Client' });
      grant('client:read');

      const result = await serviceFor(tenantId).list(
        { sort: 'client_name', filters: { client_name: 'Plain Filter' } as any },
        contextFor(tenantId),
      );

      expect(result.total).toBe(1);
      expect(result.data[0].client_id).toBe(clientId);
      expectBillingHidden(result.data[0] as unknown as Record<string, unknown>);
    });

    it('applies a billing filter and returns billing columns when billing:read is held', async () => {
      const tenantId = await createTenant();
      const clientId = await seedClient(tenantId, { client_name: 'Billing Reader Client', billing_cycle: 'quarterly' });
      grant('client:read', 'billing:read');

      const result = await serviceFor(tenantId).list(
        { filters: { billing_cycle: 'quarterly' } as any },
        contextFor(tenantId),
      );

      const row = result.data.find((client) => client.client_id === clientId);
      expect(row).toBeDefined();
      expect(row).toHaveProperty('billing_cycle', 'quarterly');
      expect(row).toHaveProperty('credit_limit');
      expect(row).toHaveProperty('payment_terms');
    });
  });

  describe('getClientStats', () => {
    it('returns ordinary counts and omits billing aggregates without billing:read', async () => {
      const tenantId = await createTenant();
      await seedClient(tenantId, { client_name: 'Stats Active Monthly', billing_cycle: 'monthly', is_inactive: false });
      await seedClient(tenantId, { client_name: 'Stats Inactive Quarterly', billing_cycle: 'quarterly', is_inactive: true });
      grant('client:read');

      const stats = await serviceFor(tenantId).getClientStats(contextFor(tenantId));

      expect(stats.total_clients).toBe(2);
      expect(stats.active_clients).toBe(1);
      expect(stats.inactive_clients).toBe(1);
      expect(stats.clients_by_client_type).toEqual({ company: 2 });
      expect(stats).not.toHaveProperty('clients_by_billing_cycle');
      expect(stats).not.toHaveProperty('total_credit_balance');
      expect(stats).not.toHaveProperty('average_credit_balance');
    });

    it('returns billing aggregates with correct values when billing:read is held', async () => {
      const tenantId = await createTenant();
      await seedClient(tenantId, { client_name: 'Stats Monthly A', billing_cycle: 'monthly', is_inactive: false });
      await seedClient(tenantId, { client_name: 'Stats Monthly B', billing_cycle: 'monthly', is_inactive: false });
      await seedClient(tenantId, { client_name: 'Stats Quarterly C', billing_cycle: 'quarterly', is_inactive: true });
      grant('client:read', 'billing:read');

      const stats = await serviceFor(tenantId).getClientStats(contextFor(tenantId));

      expect(stats.total_clients).toBe(3);
      expect(stats.clients_by_billing_cycle).toMatchObject({ monthly: 2, quarterly: 1 });
      expect(stats.total_credit_balance).toBe(0);
      expect(stats.average_credit_balance).toBe(0);
    });
  });
});
