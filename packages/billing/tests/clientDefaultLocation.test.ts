import { describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import type { WasmInvoiceLineItemLocation } from '@alga-psa/types';

vi.mock('@alga-psa/db', () => ({
  tenantDb: (conn: any, tenant: string) => ({
    table: (table: string) => conn(table, tenant),
  }),
}));

import {
  normalizeExplicitLocationId,
  resolveDefaultClientLocationId,
  resolveDefaultLocationIdForContract,
} from '../src/lib/billing/clientDefaultLocation';
import {
  applyInvoiceLocations,
  buildInvoiceLocationGroups,
  mapDbInvoiceToWasmViewModel,
} from '../src/lib/adapters/invoiceAdapters';

type Row = Record<string, any>;

interface TableData {
  client_locations?: Row[];
  contracts?: Row[];
  client_contracts?: Row[];
}

function createInMemoryKnex(tables: TableData) {
  const queries: Array<{
    table: string;
    tenant: string;
    where: Record<string, unknown>;
    orderBy: Array<{ column: string; direction: string }>;
  }> = [];

  const knex = vi.fn((table: string, tenant: string) => {
    const state = {
      table,
      tenant,
      where: {} as Record<string, unknown>,
      orderBy: [] as Array<{ column: string; direction: string }>,
    };
    queries.push(state);

    const applyQuery = () => {
      const source = ((tables as Record<string, Row[] | undefined>)[table] ?? []).filter(
        (row) => row.tenant === tenant,
      );
      const filtered = source.filter((row) =>
        Object.entries(state.where).every(([key, value]) => row[key] === value),
      );
      const sorted = [...filtered].sort((left, right) => {
        for (const { column, direction } of state.orderBy) {
          const dir = direction.toLowerCase() === 'desc' ? -1 : 1;
          const a = left[column];
          const b = right[column];
          if (a === b) continue;
          if (a === null || a === undefined) return 1;
          if (b === null || b === undefined) return -1;
          if (typeof a === 'boolean' && typeof b === 'boolean') {
            return (Number(a) - Number(b)) * dir;
          }
          return String(a).localeCompare(String(b)) * dir;
        }
        return 0;
      });
      return sorted;
    };

    const builder: any = {
      where(clause: Record<string, unknown>) {
        Object.assign(state.where, clause);
        return builder;
      },
      orderBy(column: string, direction = 'asc') {
        state.orderBy.push({ column, direction });
        return builder;
      },
      select() {
        return builder;
      },
      async first(...columns: string[]) {
        const row = applyQuery()[0];
        if (!row) return undefined;
        if (columns.length === 0) return { ...row };
        const picked: Row = {};
        for (const col of columns) {
          picked[col] = row[col];
        }
        return picked;
      },
    };

    return builder;
  }) as unknown as Knex & { mock: { calls: unknown[][] } };

  return { knex, queries };
}

describe('clientDefaultLocation', () => {
  const tenant = 'tenant-1';

  describe('normalizeExplicitLocationId', () => {
    it('trims non-empty strings and turns blank/nullish values into null', () => {
      expect(normalizeExplicitLocationId('loc-1')).toBe('loc-1');
      expect(normalizeExplicitLocationId('  loc-2  ')).toBe('loc-2');
      expect(normalizeExplicitLocationId('')).toBeNull();
      expect(normalizeExplicitLocationId('   ')).toBeNull();
      expect(normalizeExplicitLocationId(null)).toBeNull();
      expect(normalizeExplicitLocationId(undefined)).toBeNull();
    });
  });

  describe('resolveDefaultClientLocationId', () => {
    it('returns null immediately without querying when clientId is missing or blank', async () => {
      const { knex, queries } = createInMemoryKnex({
        client_locations: [
          { tenant, client_id: 'client-1', location_id: 'loc-1', is_active: true, is_default: true },
        ],
      });

      expect(await resolveDefaultClientLocationId(knex, tenant, null)).toBeNull();
      expect(await resolveDefaultClientLocationId(knex, tenant, undefined)).toBeNull();
      expect(await resolveDefaultClientLocationId(knex, tenant, '   ')).toBeNull();
      expect(queries).toHaveLength(0);
    });

    it('prefers is_default over is_billing_address and alphabetically earlier location_name', async () => {
      const { knex, queries } = createInMemoryKnex({
        client_locations: [
          {
            tenant,
            client_id: 'client-1',
            location_id: 'loc-alpha',
            location_name: 'Alpha Office',
            is_active: true,
            is_default: false,
            is_billing_address: false,
          },
          {
            tenant,
            client_id: 'client-1',
            location_id: 'loc-billing',
            location_name: 'Billing HQ',
            is_active: true,
            is_default: false,
            is_billing_address: true,
          },
          {
            tenant,
            client_id: 'client-1',
            location_id: 'loc-default',
            location_name: 'Zeta Default',
            is_active: true,
            is_default: true,
            is_billing_address: false,
          },
        ],
      });

      const resolved = await resolveDefaultClientLocationId(knex, tenant, 'client-1');
      expect(resolved).toBe('loc-default');
      expect(queries[0]).toEqual({
        table: 'client_locations',
        tenant,
        where: { client_id: 'client-1', is_active: true },
        orderBy: [
          { column: 'is_default', direction: 'desc' },
          { column: 'is_billing_address', direction: 'desc' },
          { column: 'location_name', direction: 'asc' },
        ],
      });
    });

    it('prefers is_billing_address over location_name ASC when no active location is marked is_default', async () => {
      const { knex } = createInMemoryKnex({
        client_locations: [
          {
            tenant,
            client_id: 'client-1',
            location_id: 'loc-alpha',
            location_name: 'Alpha Branch',
            is_active: true,
            is_default: false,
            is_billing_address: false,
          },
          {
            tenant,
            client_id: 'client-1',
            location_id: 'loc-billing',
            location_name: 'Zeta Billing',
            is_active: true,
            is_default: false,
            is_billing_address: true,
          },
        ],
      });

      expect(await resolveDefaultClientLocationId(knex, tenant, 'client-1')).toBe('loc-billing');
    });

    it('falls back to location_name ASC when neither is_default nor is_billing_address is set', async () => {
      const { knex } = createInMemoryKnex({
        client_locations: [
          {
            tenant,
            client_id: 'client-1',
            location_id: 'loc-west',
            location_name: 'West Office',
            is_active: true,
            is_default: false,
            is_billing_address: false,
          },
          {
            tenant,
            client_id: 'client-1',
            location_id: 'loc-east',
            location_name: 'East Office',
            is_active: true,
            is_default: false,
            is_billing_address: false,
          },
        ],
      });

      expect(await resolveDefaultClientLocationId(knex, tenant, 'client-1')).toBe('loc-east');
    });

    it('ignores inactive locations even when marked is_default or is_billing_address', async () => {
      const { knex } = createInMemoryKnex({
        client_locations: [
          {
            tenant,
            client_id: 'client-1',
            location_id: 'loc-inactive-default',
            location_name: 'AAA Closed HQ',
            is_active: false,
            is_default: true,
            is_billing_address: true,
          },
          {
            tenant,
            client_id: 'client-1',
            location_id: 'loc-active',
            location_name: 'Zeta Active Branch',
            is_active: true,
            is_default: false,
            is_billing_address: false,
          },
        ],
      });

      expect(await resolveDefaultClientLocationId(knex, tenant, 'client-1')).toBe('loc-active');
    });

    it('returns null when the client has zero active locations (or only other tenants/clients have locations)', async () => {
      const { knex } = createInMemoryKnex({
        client_locations: [
          {
            tenant,
            client_id: 'client-1',
            location_id: 'loc-inactive',
            location_name: 'Closed',
            is_active: false,
            is_default: true,
            is_billing_address: true,
          },
          {
            tenant: 'other-tenant',
            client_id: 'client-1',
            location_id: 'loc-other-tenant',
            location_name: 'Other Tenant',
            is_active: true,
            is_default: true,
            is_billing_address: true,
          },
          {
            tenant,
            client_id: 'client-2',
            location_id: 'loc-other-client',
            location_name: 'Other Client',
            is_active: true,
            is_default: true,
            is_billing_address: true,
          },
        ],
      });

      expect(await resolveDefaultClientLocationId(knex, tenant, 'client-1')).toBeNull();
    });
  });

  describe('resolveDefaultLocationIdForContract', () => {
    it('returns null immediately without querying when contractId is missing or blank', async () => {
      const { knex, queries } = createInMemoryKnex({});
      expect(await resolveDefaultLocationIdForContract(knex, tenant, null)).toBeNull();
      expect(await resolveDefaultLocationIdForContract(knex, tenant, undefined)).toBeNull();
      expect(await resolveDefaultLocationIdForContract(knex, tenant, '   ')).toBeNull();
      expect(queries).toHaveLength(0);
    });

    it('returns null for template contracts (is_template = true) without querying assignments or locations', async () => {
      const { knex, queries } = createInMemoryKnex({
        contracts: [
          { tenant, contract_id: 'tpl-1', is_template: true, owner_client_id: 'client-1' },
        ],
        client_contracts: [
          { tenant, client_contract_id: 'cc-1', contract_id: 'tpl-1', client_id: 'client-1', is_active: true },
        ],
        client_locations: [
          { tenant, client_id: 'client-1', location_id: 'loc-1', location_name: 'HQ', is_active: true, is_default: true },
        ],
      });

      expect(await resolveDefaultLocationIdForContract(knex, tenant, 'tpl-1')).toBeNull();
      expect(queries.map((q) => q.table)).toEqual(['contracts']);
    });

    it('checks client_contracts first (preferring active assignments deterministically) before contracts.owner_client_id', async () => {
      const { knex } = createInMemoryKnex({
        contracts: [
          { tenant, contract_id: 'contract-1', is_template: false, owner_client_id: 'owner-client' },
        ],
        client_contracts: [
          {
            tenant,
            client_contract_id: 'cc-old',
            contract_id: 'contract-1',
            client_id: 'inactive-client',
            is_active: false,
            created_at: '2026-05-01T00:00:00Z',
          },
          {
            tenant,
            client_contract_id: 'cc-active',
            contract_id: 'contract-1',
            client_id: 'active-client',
            is_active: true,
            created_at: '2026-04-01T00:00:00Z',
          },
        ],
        client_locations: [
          { tenant, client_id: 'owner-client', location_id: 'loc-owner', location_name: 'Owner HQ', is_active: true, is_default: true },
          { tenant, client_id: 'inactive-client', location_id: 'loc-inactive', location_name: 'Old HQ', is_active: true, is_default: true },
          { tenant, client_id: 'active-client', location_id: 'loc-active', location_name: 'Assigned HQ', is_active: true, is_default: true },
        ],
      });

      expect(await resolveDefaultLocationIdForContract(knex, tenant, 'contract-1')).toBe('loc-active');
    });

    it('falls back to contracts.owner_client_id when client_contracts has not been inserted yet', async () => {
      const { knex } = createInMemoryKnex({
        contracts: [
          { tenant, contract_id: 'contract-wizard', is_template: false, owner_client_id: 'client-wizard' },
        ],
        client_contracts: [],
        client_locations: [
          {
            tenant,
            client_id: 'client-wizard',
            location_id: 'loc-wizard-hq',
            location_name: 'Main Campus',
            is_active: true,
            is_default: true,
          },
        ],
      });

      expect(await resolveDefaultLocationIdForContract(knex, tenant, 'contract-wizard')).toBe('loc-wizard-hq');
    });
  });

  describe('location-grouped invoice verification', () => {
    it('groups charges from defaulted contract lines under the client default location instead of unassigned', async () => {
      const { knex } = createInMemoryKnex({
        client_locations: [
          {
            tenant,
            client_id: 'client-1',
            location_id: 'loc-hq',
            location_name: 'Downtown HQ',
            is_active: true,
            is_default: true,
            is_billing_address: false,
          },
        ],
      });

      const defaultLocationId = await resolveDefaultClientLocationId(knex, tenant, 'client-1');
      expect(defaultLocationId).toBe('loc-hq');

      const viewModel = mapDbInvoiceToWasmViewModel({
        invoice_number: 'INV-2026-0042',
        invoice_date: '2026-05-01',
        due_date: '2026-05-31',
        client: { name: 'Acme Corp', address: '100 Main St' },
        subtotal: 25000,
        tax: 0,
        total: 25000,
        currency_code: 'USD',
        invoice_charges: [
          {
            item_id: 'charge-1',
            description: 'Managed Services',
            quantity: 1,
            unit_price: 25000,
            total_price: 25000,
            net_amount: 25000,
            tax_amount: 0,
            location_id: defaultLocationId,
          },
        ],
      });

      expect(viewModel).not.toBeNull();
      const locationsById = new Map<string, WasmInvoiceLineItemLocation>([
        [
          'loc-hq',
          {
            id: 'loc-hq',
            location_name: 'Downtown HQ',
            address_line1: '100 Main St',
            address_line2: 'Suite 400',
            address_line3: null,
            city: 'Austin',
            state_province: 'TX',
            postal_code: '78701',
            country_code: 'US',
            country_name: 'United States',
          },
        ],
      ]);

      applyInvoiceLocations(viewModel!, locationsById);
      const groups = viewModel!.groupsByLocation ?? buildInvoiceLocationGroups(viewModel!.items);

      expect(groups).toHaveLength(1);
      expect(groups[0]).toMatchObject({
        location_id: 'loc-hq',
        name: 'Downtown HQ',
        subtotal: 25000,
        total: 25000,
      });
      expect(groups[0].address).toContain('100 Main St');
      expect(groups[0].address).toContain('Austin');
      expect(groups.some((group) => group.location_id === null)).toBe(false);
    });
  });
});
