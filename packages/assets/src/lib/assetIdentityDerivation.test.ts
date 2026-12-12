import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockCreateAssetReadContext = vi.fn();
const mockIsAssetReadAllowed = vi.fn();

vi.mock('@alga-psa/authorization/assetReadAuthorization', () => ({
  createAssetReadContext: (...args: unknown[]) => mockCreateAssetReadContext(...args),
  isAssetReadAllowed: (...args: unknown[]) => mockIsAssetReadAllowed(...args),
}));

vi.mock('@alga-psa/db', () => ({
  tenantDb: (conn: any, tenant: string) => ({
    table: (t: string) => conn(t).where({ tenant }),
    tenantJoin: (q: any, tableExpr: string, leftCol: string, rightCol: string, opts?: { type?: string }) =>
      q.__addJoin(tableExpr, leftCol, rightCol, opts?.type ?? 'inner'),
  }),
}));

import {
  deriveAssetOwner,
  deriveAssetPhysicalLocation,
  hydrateAssetIdentityDetails,
  resolveAssetHolderRef,
} from './assetIdentityDerivation';

const TENANT = 'a0000000-0000-4000-8000-000000000001';
const CLIENT_ID = 'b0000000-0000-4000-8000-000000000001';
const MSP_CLIENT_ID = 'b0000000-0000-4000-8000-000000000002';
const BORROWER_CLIENT_ID = 'b0000000-0000-4000-8000-000000000003';
const ASSET_ID = 'c0000000-0000-4000-8000-000000000001';
const HOLDER_ASSET_ID = 'c0000000-0000-4000-8000-000000000002';
const CONTACT_ID = 'd0000000-0000-4000-8000-000000000001';
const USER_ID = 'e0000000-0000-4000-8000-000000000001';
const LOCATION_ID = 'f0000000-0000-4000-8000-000000000001';
const STOCK_LOC_ID = 'f1000000-0000-4000-8000-000000000001';
const CUSTODY_ID = 'f2000000-0000-4000-8000-000000000001';

describe('deriveAssetOwner', () => {
  it('defaults to client ownership when ownership is absent or client', () => {
    expect(deriveAssetOwner({ client_id: CLIENT_ID, client_name: 'Acme Corp' })).toEqual({
      kind: 'client',
      client_id: CLIENT_ID,
      name: 'Acme Corp',
    });
    expect(deriveAssetOwner({ ownership: 'client', client_id: CLIENT_ID, client_name: '  Acme Corp  ' })).toEqual({
      kind: 'client',
      client_id: CLIENT_ID,
      name: 'Acme Corp',
    });
  });

  it('derives msp ownership using the tenant default company when available and falls back to asset client otherwise', () => {
    expect(deriveAssetOwner({
      ownership: 'msp',
      client_id: BORROWER_CLIENT_ID,
      client_name: 'Borrower Co',
      mspDefaultClient: { client_id: MSP_CLIENT_ID, client_name: 'Nine Minds MSP' },
    })).toEqual({
      kind: 'msp',
      client_id: MSP_CLIENT_ID,
      name: 'Nine Minds MSP',
    });

    expect(deriveAssetOwner({
      ownership: 'msp',
      client_id: MSP_CLIENT_ID,
      client_name: 'Fallback MSP',
      mspDefaultClient: null,
    })).toEqual({
      kind: 'msp',
      client_id: MSP_CLIENT_ID,
      name: 'Fallback MSP',
    });
  });

  it('returns null when client_id is missing', () => {
    expect(deriveAssetOwner({ ownership: 'client', client_id: null, client_name: 'Orphan' })).toBeNull();
  });
});

describe('deriveAssetPhysicalLocation', () => {
  it('uses open in_office custody stock location and bin over asset location', () => {
    expect(deriveAssetPhysicalLocation({
      openCustody: {
        custody_id: CUSTODY_ID,
        state: 'in_office',
        location_id: STOCK_LOC_ID,
        location_name: 'Main Office',
        bin: 'Shelf B3',
      },
      location_id: LOCATION_ID,
      clientLocation: { location_id: LOCATION_ID, location_name: 'Client HQ' },
      location: 'Client HQ',
    })).toEqual({
      source: 'custody',
      custody_id: CUSTODY_ID,
      custody_state: 'in_office',
      stock_location_id: STOCK_LOC_ID,
      stock_location_name: 'Main Office',
      bin: 'Shelf B3',
      location_id: null,
      location_name: null,
      label: 'Main Office / Shelf B3',
    });
  });

  it('uses open in_office custody stock location without bin', () => {
    expect(deriveAssetPhysicalLocation({
      openCustody: {
        custody_id: CUSTODY_ID,
        state: 'in_office',
        location_id: STOCK_LOC_ID,
        location_name: 'Main Office',
        bin: null,
      },
      location_id: LOCATION_ID,
      clientLocation: { location_id: LOCATION_ID, location_name: 'Client HQ' },
    })).toEqual({
      source: 'custody',
      custody_id: CUSTODY_ID,
      custody_state: 'in_office',
      stock_location_id: STOCK_LOC_ID,
      stock_location_name: 'Main Office',
      bin: null,
      location_id: null,
      location_name: null,
      label: 'Main Office',
    });
  });

  it('reports with_vendor custody and never falls back to assets.location_id or assets.location', () => {
    expect(deriveAssetPhysicalLocation({
      openCustody: {
        custody_id: CUSTODY_ID,
        state: 'with_vendor',
        location_id: null,
        location_name: null,
        bin: null,
      },
      location_id: LOCATION_ID,
      clientLocation: { location_id: LOCATION_ID, location_name: 'Client HQ' },
      location: 'Client HQ',
    })).toEqual({
      source: 'custody',
      custody_id: CUSTODY_ID,
      custody_state: 'with_vendor',
      stock_location_id: null,
      stock_location_name: null,
      bin: null,
      location_id: null,
      location_name: null,
      label: 'With vendor',
    });
  });

  it('falls back to client_locations via location_id when no open custody exists', () => {
    expect(deriveAssetPhysicalLocation({
      openCustody: null,
      location_id: LOCATION_ID,
      clientLocation: {
        location_id: LOCATION_ID,
        location_name: 'Austin HQ',
        city: 'Austin',
        state_province: 'TX',
      },
      location: 'Stale text',
    })).toEqual({
      source: 'asset',
      custody_id: null,
      custody_state: null,
      stock_location_id: null,
      stock_location_name: null,
      bin: null,
      location_id: LOCATION_ID,
      location_name: 'Austin HQ',
      label: 'Austin HQ, Austin, TX',
    });
  });

  it('falls back to trimmed assets.location when client_locations row is missing or location_id is null', () => {
    expect(deriveAssetPhysicalLocation({
      openCustody: null,
      location_id: LOCATION_ID,
      clientLocation: null,
      location: '  Server Closet 2  ',
    })).toEqual({
      source: 'asset',
      custody_id: null,
      custody_state: null,
      stock_location_id: null,
      stock_location_name: null,
      bin: null,
      location_id: LOCATION_ID,
      location_name: 'Server Closet 2',
      label: 'Server Closet 2',
    });

    expect(deriveAssetPhysicalLocation({
      openCustody: null,
      location_id: null,
      location: '  Remote Office  ',
    })).toEqual({
      source: 'asset',
      custody_id: null,
      custody_state: null,
      stock_location_id: null,
      stock_location_name: null,
      bin: null,
      location_id: null,
      location_name: 'Remote Office',
      label: 'Remote Office',
    });
  });

  it('returns null when neither custody nor asset location is set', () => {
    expect(deriveAssetPhysicalLocation({ openCustody: null, location_id: null, location: '   ' })).toBeNull();
    expect(deriveAssetPhysicalLocation({})).toBeNull();
  });
});

describe('resolveAssetHolderRef', () => {
  it('prefers holder_kind/holder_id and falls back to contact_name_id only when holder_kind is absent', () => {
    expect(resolveAssetHolderRef({ holder_kind: 'user', holder_id: USER_ID, contact_name_id: CONTACT_ID })).toEqual({
      kind: 'user',
      id: USER_ID,
    });
    expect(resolveAssetHolderRef({ holder_kind: null, holder_id: null, contact_name_id: CONTACT_ID })).toEqual({
      kind: 'contact',
      id: CONTACT_ID,
    });
    expect(resolveAssetHolderRef({ holder_kind: null, holder_id: null, contact_name_id: null })).toBeNull();
  });
});

describe('hydrateAssetIdentityDetails (batch DB derivation)', () => {
  type Row = Record<string, any>;
  let tables: Record<string, Row[]>;
  let queriedTables: string[];

  const stripPrefix = (col: string) => (col.includes('.') ? col.split('.').pop()! : col);

  function makeKnex() {
    class MockQuery {
      private tableName: string;
      private joins: Array<{ table: string; leftCol: string; rightCol: string }> = [];
      private wheres: Array<Record<string, unknown>> = [];
      private ins: Array<{ col: string; vals: unknown[] }> = [];
      private nulls: string[] = [];

      constructor(tableExpr: string) {
        this.tableName = tableExpr.split(/\s+as\s+/i)[0];
        queriedTables.push(this.tableName);
      }

      __addJoin(tableExpr: string, leftCol: string, rightCol: string) {
        this.joins.push({
          table: tableExpr.split(/\s+as\s+/i)[0],
          leftCol: stripPrefix(leftCol),
          rightCol: stripPrefix(rightCol),
        });
        return this;
      }

      where(arg: Record<string, unknown>) {
        const normalized: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(arg)) normalized[stripPrefix(k)] = v;
        this.wheres.push(normalized);
        return this;
      }

      whereIn(col: string, vals: unknown[]) {
        this.ins.push({ col: stripPrefix(col), vals });
        return this;
      }

      whereNull(col: string) {
        this.nulls.push(stripPrefix(col));
        return this;
      }

      select() {
        return this;
      }

      private execute(): Row[] {
        let rows = (tables[this.tableName] ?? []).map((r) => ({ ...r }));
        for (const where of this.wheres) {
          rows = rows.filter((row) => Object.entries(where).every(([k, v]) => row[k] === v));
        }
        for (const { col, vals } of this.ins) {
          rows = rows.filter((row) => vals.includes(row[col]));
        }
        for (const col of this.nulls) {
          rows = rows.filter((row) => row[col] === null || row[col] === undefined);
        }
        for (const join of this.joins) {
          const rightRows = tables[join.table] ?? [];
          rows = rows.map((row) => {
            const match = rightRows.find(
              (r) => r.tenant === row.tenant && r[join.leftCol] === row[join.rightCol]
            );
            if (!match) return row;
            if (join.table === 'stock_locations') {
              return { ...row, location_name: match.name ?? null };
            }
            if (join.table === 'clients') {
              return { ...row, client_name: match.client_name ?? null };
            }
            return { ...match, ...row };
          });
        }
        return rows;
      }

      first() {
        return Promise.resolve(this.execute()[0]);
      }

      then(resolve: (val: Row[]) => void, reject?: (err: unknown) => void) {
        return Promise.resolve(this.execute()).then(resolve, reject);
      }
    }

    return ((tableExpr: string) => new MockQuery(tableExpr)) as any;
  }

  beforeEach(() => {
    mockCreateAssetReadContext.mockReset();
    mockIsAssetReadAllowed.mockReset();
    mockCreateAssetReadContext.mockResolvedValue({ subject: {} });
    mockIsAssetReadAllowed.mockResolvedValue(true);
    queriedTables = [];
    tables = {
      asset_custody: [],
      stock_locations: [],
      tenant_companies: [{ tenant: TENANT, client_id: MSP_CLIENT_ID, is_default: true, deleted_at: null }],
      clients: [
        { tenant: TENANT, client_id: CLIENT_ID, client_name: 'Acme Client' },
        { tenant: TENANT, client_id: MSP_CLIENT_ID, client_name: 'Nine Minds MSP' },
        { tenant: TENANT, client_id: BORROWER_CLIENT_ID, client_name: 'Borrower Corp' },
      ],
      contacts: [{ tenant: TENANT, contact_name_id: CONTACT_ID, full_name: 'Jane Doe', client_id: BORROWER_CLIENT_ID }],
      users: [{ tenant: TENANT, user_id: USER_ID, first_name: 'Alex', last_name: 'Tech', username: 'atech' }],
      client_locations: [
        { tenant: TENANT, location_id: LOCATION_ID, client_id: CLIENT_ID, location_name: 'Board Room' },
      ],
      assets: [
        { tenant: TENANT, asset_id: HOLDER_ASSET_ID, name: 'MacBook Pro 16', asset_tag: 'AST-002', client_id: CLIENT_ID },
      ],
    };
  });

  it('resolves all 5 holder kinds, MSP vs client owner, and open custody vs client location in one batch', async () => {
    tables.stock_locations.push({ tenant: TENANT, location_id: STOCK_LOC_ID, name: 'Main Bench' });
    tables.asset_custody.push({
      tenant: TENANT,
      custody_id: CUSTODY_ID,
      asset_id: 'a-contact',
      state: 'in_office',
      location_id: STOCK_LOC_ID,
      bin: 'Bin 4',
      closed_at: null,
    });

    const result = await hydrateAssetIdentityDetails(
      makeKnex(),
      TENANT,
      [
        { asset_id: 'a-contact', ownership: 'msp', client_id: MSP_CLIENT_ID, holder_kind: 'contact', holder_id: CONTACT_ID, location_id: LOCATION_ID },
        { asset_id: 'a-user', ownership: 'client', client_id: CLIENT_ID, client_name: 'Acme Client', holder_kind: 'user', holder_id: USER_ID, location_id: LOCATION_ID },
        { asset_id: 'a-location', ownership: 'client', client_id: CLIENT_ID, client_name: 'Acme Client', holder_kind: 'location', holder_id: LOCATION_ID },
        { asset_id: 'a-asset', ownership: 'client', client_id: CLIENT_ID, client_name: 'Acme Client', holder_kind: 'asset', holder_id: HOLDER_ASSET_ID },
        { asset_id: 'a-client', ownership: 'msp', client_id: MSP_CLIENT_ID, holder_kind: 'client', holder_id: BORROWER_CLIENT_ID },
      ],
      { authUser: { user_id: USER_ID, user_type: 'internal' } }
    );

    expect(result.get('a-contact')).toEqual({
      owner: { kind: 'msp', client_id: MSP_CLIENT_ID, name: 'Nine Minds MSP' },
      holder: { kind: 'contact', id: CONTACT_ID, name: 'Jane Doe', client_id: BORROWER_CLIENT_ID },
      physical_location: {
        source: 'custody',
        custody_id: CUSTODY_ID,
        custody_state: 'in_office',
        stock_location_id: STOCK_LOC_ID,
        stock_location_name: 'Main Bench',
        bin: 'Bin 4',
        location_id: null,
        location_name: null,
        label: 'Main Bench / Bin 4',
      },
    });

    expect(result.get('a-user')).toEqual({
      owner: { kind: 'client', client_id: CLIENT_ID, name: 'Acme Client' },
      holder: { kind: 'user', id: USER_ID, name: 'Alex Tech', client_id: null },
      physical_location: {
        source: 'asset',
        custody_id: null,
        custody_state: null,
        stock_location_id: null,
        stock_location_name: null,
        bin: null,
        location_id: LOCATION_ID,
        location_name: 'Board Room',
        label: 'Board Room',
      },
    });

    expect(result.get('a-location')?.holder).toEqual({
      kind: 'location',
      id: LOCATION_ID,
      name: 'Board Room',
      client_id: CLIENT_ID,
    });
    expect(result.get('a-asset')?.holder).toEqual({
      kind: 'asset',
      id: HOLDER_ASSET_ID,
      name: 'MacBook Pro 16',
      client_id: CLIENT_ID,
    });
    expect(result.get('a-client')?.holder).toEqual({
      kind: 'client',
      id: BORROWER_CLIENT_ID,
      name: 'Borrower Corp',
      client_id: BORROWER_CLIENT_ID,
    });
  });

  it('redacts unauthorized holding asset display name and client_id when isAssetReadAllowed returns false', async () => {
    mockIsAssetReadAllowed.mockResolvedValue(false);

    const result = await hydrateAssetIdentityDetails(
      makeKnex(),
      TENANT,
      [{ asset_id: ASSET_ID, ownership: 'client', client_id: CLIENT_ID, client_name: 'Acme Client', holder_kind: 'asset', holder_id: HOLDER_ASSET_ID }],
      { authUser: { user_id: USER_ID, user_type: 'internal' } }
    );

    expect(mockIsAssetReadAllowed).toHaveBeenCalledTimes(1);
    expect(result.get(ASSET_ID)?.holder).toEqual({
      kind: 'asset',
      id: HOLDER_ASSET_ID,
      name: null,
      client_id: null,
    });
  });

  it('fails closed for holding asset name when authUser is omitted and trustedAssetHolderRead is not set', async () => {
    const result = await hydrateAssetIdentityDetails(
      makeKnex(),
      TENANT,
      [{ asset_id: ASSET_ID, ownership: 'client', client_id: CLIENT_ID, client_name: 'Acme Client', holder_kind: 'asset', holder_id: HOLDER_ASSET_ID }]
    );

    expect(result.get(ASSET_ID)?.holder).toEqual({
      kind: 'asset',
      id: HOLDER_ASSET_ID,
      name: null,
      client_id: null,
    });
  });

  it('skips querying and omits derived fields whose underlying columns are closed', async () => {
    const result = await hydrateAssetIdentityDetails(
      makeKnex(),
      TENANT,
      [{
        asset_id: ASSET_ID,
        ownership: 'msp',
        client_id: MSP_CLIENT_ID,
        holder_kind: 'contact',
        holder_id: CONTACT_ID,
        location_id: LOCATION_ID,
      }],
      { closedFields: ['ownership', 'holder_id', 'location_id'] }
    );

    expect(result.get(ASSET_ID)).toEqual({});
    expect(queriedTables).toEqual([]);
  });
});
