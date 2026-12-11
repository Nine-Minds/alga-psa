import { describe, expect, it, vi } from 'vitest';
import {
  ASSET_MSP_CLIENT_MISMATCH_MESSAGE,
  ASSET_MSP_DEFAULT_COMPANY_MISSING_MESSAGE,
} from './assetValidationMessages';

type Row = Record<string, unknown>;

const state = vi.hoisted(() => ({
  tables: {
    tenant_companies: [] as Row[],
    clients: [] as Row[],
  } as Record<string, Row[]>,
  queriedTables: [] as string[],
}));

vi.mock('@alga-psa/db', () => ({
  tenantDb: () => ({
    table: (name: string) => {
      state.queriedTables.push(name);
      const predicates: Array<(row: Row) => boolean> = [];
      const builder: any = {
        where(obj: Record<string, unknown>) {
          predicates.push((row) => Object.entries(obj).every(([k, v]) => row[k] === v));
          return builder;
        },
        whereNull(col: string) {
          predicates.push((row) => row[col] == null);
          return builder;
        },
        first() {
          const rows = (state.tables[name] ?? []).filter((r) => predicates.every((p) => p(r)));
          return Promise.resolve(rows[0]);
        },
      };
      return builder;
    },
  }),
}));

import {
  resolveEffectiveAssetClientIdForWrite,
  resolveTenantOwnClient,
  resolveTenantOwnClientId,
} from './tenantOwnClient';

const OWN_CLIENT_ID = '11111111-1111-4111-8111-111111111111';
const CUSTOMER_CLIENT_ID = '22222222-2222-4222-8222-222222222222';
const fakeConn = {} as any;

describe('tenantOwnClient (Citus-safe F087 invariants)', () => {
  it('resolves tenant own client via two separate queries (tenant_companies then clients)', async () => {
    state.queriedTables = [];
    state.tables.tenant_companies = [
      { client_id: OWN_CLIENT_ID, is_default: true, deleted_at: null },
      { client_id: CUSTOMER_CLIENT_ID, is_default: false, deleted_at: null },
    ];
    state.tables.clients = [
      { client_id: OWN_CLIENT_ID, client_name: 'Nine Minds MSP' },
      { client_id: CUSTOMER_CLIENT_ID, client_name: 'Acme Customer' },
    ];

    expect(await resolveTenantOwnClientId(fakeConn, 'tenant-1')).toBe(OWN_CLIENT_ID);
    const resolved = await resolveTenantOwnClient(fakeConn, 'tenant-1');
    expect(resolved).toEqual({ client_id: OWN_CLIENT_ID, client_name: 'Nine Minds MSP' });
    expect(state.queriedTables).toEqual(['tenant_companies', 'tenant_companies', 'clients']);
  });

  it('ignores soft-deleted default tenant_companies rows', async () => {
    state.tables.tenant_companies = [
      { client_id: OWN_CLIENT_ID, is_default: true, deleted_at: '2026-01-01T00:00:00Z' },
    ];
    state.tables.clients = [{ client_id: OWN_CLIENT_ID, client_name: 'Deleted MSP' }];

    expect(await resolveTenantOwnClient(fakeConn, 'tenant-1')).toBeNull();
  });

  it('resolves MSP-owned effective client when client_id is omitted or matches own company', async () => {
    state.tables.tenant_companies = [
      { client_id: OWN_CLIENT_ID, is_default: true, deleted_at: null },
    ];
    state.tables.clients = [{ client_id: OWN_CLIENT_ID, client_name: 'Nine Minds MSP' }];

    await expect(
      resolveEffectiveAssetClientIdForWrite(fakeConn, 'tenant-1', 'msp', undefined)
    ).resolves.toBe(OWN_CLIENT_ID);

    await expect(
      resolveEffectiveAssetClientIdForWrite(fakeConn, 'tenant-1', 'msp', OWN_CLIENT_ID)
    ).resolves.toBe(OWN_CLIENT_ID);
  });

  it('rejects MSP-owned writes targeting a customer client_id', async () => {
    state.tables.tenant_companies = [
      { client_id: OWN_CLIENT_ID, is_default: true, deleted_at: null },
    ];
    state.tables.clients = [
      { client_id: OWN_CLIENT_ID, client_name: 'Nine Minds MSP' },
      { client_id: CUSTOMER_CLIENT_ID, client_name: 'Acme Customer' },
    ];

    await expect(
      resolveEffectiveAssetClientIdForWrite(fakeConn, 'tenant-1', 'msp', CUSTOMER_CLIENT_ID)
    ).rejects.toThrow(ASSET_MSP_CLIENT_MISMATCH_MESSAGE);
  });

  it('fails cleanly when no active default tenant company exists for MSP-owned writes', async () => {
    state.tables.tenant_companies = [];
    state.tables.clients = [{ client_id: CUSTOMER_CLIENT_ID, client_name: 'Acme Customer' }];

    await expect(
      resolveEffectiveAssetClientIdForWrite(fakeConn, 'tenant-1', 'msp', undefined)
    ).rejects.toThrow(ASSET_MSP_DEFAULT_COMPANY_MISSING_MESSAGE);
  });

  it('requires client_id for client-owned writes and returns it unchanged', async () => {
    await expect(
      resolveEffectiveAssetClientIdForWrite(fakeConn, 'tenant-1', 'client', CUSTOMER_CLIENT_ID)
    ).resolves.toBe(CUSTOMER_CLIENT_ID);

    await expect(
      resolveEffectiveAssetClientIdForWrite(fakeConn, 'tenant-1', 'client', '')
    ).rejects.toThrow('Client is required for client-owned assets');
  });
});
