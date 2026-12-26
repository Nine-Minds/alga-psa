import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import knexFactory from 'knex';

const createTenantKnexMock = vi.hoisted(() => vi.fn());
const runWithTenantMock = vi.hoisted(() => vi.fn());

vi.mock('@/lib/db', () => ({
  createTenantKnex: createTenantKnexMock,
  runWithTenant: runWithTenantMock,
}));

import {
  excludeForeignOwnedEntraIdentities,
  excludeForeignOwnedEntraIdentitiesWithDb,
  excludeSharedMailboxEntraIdentities,
  selectDeactivatableExcludedEntraIdentities,
  selectLinkedEntraIdentities,
} from '@ee/lib/integrations/entra/sync/disableHandler';

const sqlKnex = knexFactory({ client: 'pg' });

afterAll(async () => {
  await sqlKnex.destroy();
});

interface CapturedQuery {
  sql: string;
  bindings: readonly unknown[];
}

/**
 * Hand the handler a real pg builder that records its SQL instead of connecting.
 *
 * The defect these cover is invisible from the returned rows: joining `contacts`
 * to `entra_contact_links` without the tenant makes Citus plan a re-partition
 * join that ships intermediate results over loopback connections, which dies
 * with "cannot connect to /var/run/postgresql:5432 to fetch intermediate
 * results" whenever the coordinator is out of connection slots. Only the
 * generated SQL shows it.
 */
function recordingKnex(captured: CapturedQuery[]) {
  return Object.assign(
    vi.fn((table: string) => {
      const builder: any = sqlKnex(table);
      builder.then = function recordingThen(onFulfilled?: any, onRejected?: any) {
        const compiled = builder.toSQL();
        captured.push({ sql: compiled.sql, bindings: compiled.bindings });
        return Promise.resolve([]).then(onFulfilled, onRejected);
      };
      return builder;
    }),
    { raw: (sql: string, bindings?: unknown) => sqlKnex.raw(sql, bindings as any) }
  ) as any;
}

const identity = { entraTenantId: 'entra-tenant-1', entraObjectId: 'entra-object-1' };

describe('disableHandler Citus-safe query shapes', () => {
  beforeEach(() => {
    createTenantKnexMock.mockReset();
    runWithTenantMock.mockReset();
    runWithTenantMock.mockImplementation(async (_tenant: string, fn: () => Promise<unknown>) => fn());
  });

  function run(
    handler: (tenantId: string, clientId: string, identities: typeof identity[]) => Promise<unknown>
  ) {
    const captured: CapturedQuery[] = [];
    createTenantKnexMock.mockResolvedValue({ knex: recordingKnex(captured), tenant: 'tenant-1' });
    return handler('tenant-1', 'client-1', [identity]).then(() => captured);
  }

  it('scopes the deactivatable-exclusion contact join by tenant and client_id', async () => {
    const [query, ...rest] = await run(selectDeactivatableExcludedEntraIdentities);

    expect(rest).toEqual([]);
    expect(query.sql).toMatch(
      /inner join "contacts" as "contact" on "link"\."contact_name_id" = "contact"\."contact_name_id" and "contact"\."tenant" = "link"\."tenant"/i
    );
    // Exactly one contacts join, and it carries the tenant conjunct.
    expect(query.sql.match(/join "contacts"/gi)).toHaveLength(1);
    expect(query.sql.match(/"contact"\."tenant" = "link"\."tenant"/g)).toHaveLength(1);

    // Root tenant scope, client scoping on both tables, and eligibility predicates.
    expect(query.sql).toMatch(/where "link"\."tenant" = \?/i);
    expect(query.sql).toMatch(/"link"\."client_id" = \?/i);
    expect(query.sql).toMatch(/"contact"\."client_id" = \?/i);
    expect(query.bindings[0]).toBe('tenant-1');
    expect(query.sql).toMatch(/"link"\."is_active" = \?/i);
    expect(query.sql).toMatch(/"contact"\."is_inactive" = \?/i);
    expect(query.sql).toMatch(/"contact"\."entra_sync_status_reason" is null/i);
    expect(query.sql).toMatch(/select "link"\."contact_name_id"/i);
    expect(query.bindings).toEqual([
      'tenant-1',
      'client-1',
      'client-1',
      identity.entraTenantId,
      identity.entraObjectId,
      true,
      false,
    ]);
  });

  it.each([
    ['selectLinkedEntraIdentities', selectLinkedEntraIdentities],
    ['excludeSharedMailboxEntraIdentities', excludeSharedMailboxEntraIdentities],
    ['selectDeactivatableExcludedEntraIdentities', selectDeactivatableExcludedEntraIdentities],
  ] as const)('%s joins contacts through the tenant facade and filters both tables by client_id', async (_name, handler) => {
    const captured = await run(handler as any);

    expect(captured).not.toHaveLength(0);
    for (const query of captured) {
      expect(query.sql).toMatch(/join "contacts" as "contact" on /i);
      expect(query.sql).toMatch(/and "contact"\."tenant" = "link"\."tenant"/i);
      expect(query.sql).toMatch(/"link"\."client_id" = \?/i);
      expect(query.sql).toMatch(/"contact"\."client_id" = \?/i);
      expect(query.bindings).toContain('client-1');
    }
  });

  it('excludeForeignOwnedEntraIdentities queries canonical entra_contact_links tenant-scoped without row locks and filters only foreign-owned identities', async () => {
    const captured = await run(excludeForeignOwnedEntraIdentities as any);
    expect(captured).toHaveLength(1);
    expect(captured[0].sql).toMatch(/from "entra_contact_links"/i);
    expect(captured[0].sql).toMatch(/where "entra_contact_links"\."tenant" = \?/i);
    expect(captured[0].sql).toMatch(/"entra_tenant_id" = \?/i);
    expect(captured[0].sql).toMatch(/"entra_object_id" in \(\?\)/i);
    expect(captured[0].sql).not.toMatch(/for update|for share/i);
    expect(captured[0].bindings).toEqual(['tenant-1', identity.entraTenantId, identity.entraObjectId]);

    const rows = [
      {
        entra_tenant_id: 'entra-tenant-1',
        entra_object_id: 'obj-foreign-b',
        link_id: 'link-b',
        client_id: 'client-b',
      },
      {
        entra_tenant_id: 'entra-tenant-1',
        entra_object_id: 'obj-same-a',
        link_id: 'link-a',
        client_id: 'client-a',
      },
    ];
    const knexDouble = vi.fn((table: string) => {
      expect(table).toBe('entra_contact_links');
      const builder: any = sqlKnex(table);
      builder.then = (resolve: (v: unknown) => unknown) => Promise.resolve(rows).then(resolve);
      return builder;
    }) as any;

    const filtered = await excludeForeignOwnedEntraIdentitiesWithDb(
      knexDouble,
      'tenant-1',
      'client-a',
      [
        { entraTenantId: 'entra-tenant-1', entraObjectId: 'obj-foreign-b' },
        { entraTenantId: 'entra-tenant-1', entraObjectId: 'obj-same-a' },
        { entraTenantId: 'entra-tenant-1', entraObjectId: 'obj-unlinked' },
      ]
    );
    expect(filtered.map((item) => item.entraObjectId)).toEqual(['obj-same-a', 'obj-unlinked']);
  });

  it('excludeForeignOwnedEntraIdentitiesWithDb matches exact case-sensitive IDs regardless of batch composition', async () => {
    interface SeededLinkRow {
      tenant: string;
      entra_tenant_id: string;
      entra_object_id: string;
      link_id: string;
      client_id: string;
    }

    const seededRows: SeededLinkRow[] = [
      {
        tenant: 'tenant-1',
        entra_tenant_id: 'entra-tenant-1',
        entra_object_id: 'object-id',
        link_id: 'link-foreign-b',
        client_id: 'client-b',
      },
    ];

    const normalizeColumn = (col: string): keyof SeededLinkRow => {
      const bare = col.includes('.') ? col.slice(col.lastIndexOf('.') + 1) : col;
      return bare as keyof SeededLinkRow;
    };

    const exactFilteringKnex = vi.fn((table: string) => {
      expect(table).toBe('entra_contact_links');
      const builder: any = sqlKnex(table);
      const eqFilters: Array<{ column: keyof SeededLinkRow; value: unknown }> = [];
      const inFilters: Array<{ column: keyof SeededLinkRow; values: readonly unknown[] }> = [];

      const origWhere = builder.where.bind(builder);
      builder.where = (...args: unknown[]) => {
        if (args.length === 1 && args[0] && typeof args[0] === 'object') {
          for (const [key, value] of Object.entries(args[0] as Record<string, unknown>)) {
            eqFilters.push({ column: normalizeColumn(key), value });
          }
        } else if (args.length === 2 && typeof args[0] === 'string') {
          eqFilters.push({ column: normalizeColumn(args[0]), value: args[1] });
        } else if (args.length === 3 && typeof args[0] === 'string' && args[1] === '=') {
          eqFilters.push({ column: normalizeColumn(args[0]), value: args[2] });
        }
        return origWhere(...args);
      };
      builder.andWhere = builder.where;

      const origWhereIn = builder.whereIn.bind(builder);
      builder.whereIn = (column: string, values: readonly unknown[]) => {
        inFilters.push({ column: normalizeColumn(column), values: Array.from(values) });
        return origWhereIn(column, values);
      };
      builder.andWhereIn = builder.whereIn;

      builder.then = (onFulfilled?: any, onRejected?: any) => {
        // Force compilation to ensure valid SQL and mirror Postgres case-sensitive predicates.
        builder.toSQL();
        const matched = seededRows.filter(
          (row) =>
            eqFilters.every((filter) => row[filter.column] === filter.value) &&
            inFilters.every((filter) => filter.values.includes(row[filter.column]))
        );
        return Promise.resolve(matched).then(onFulfilled, onRejected);
      };

      return builder;
    }) as any;

    const upperObjectIdentity = {
      entraTenantId: 'entra-tenant-1',
      entraObjectId: 'OBJECT-ID',
    };
    const exactForeignIdentity = {
      entraTenantId: 'entra-tenant-1',
      entraObjectId: 'object-id',
    };
    const upperTenantIdentity = {
      entraTenantId: 'ENTRA-TENANT-1',
      entraObjectId: 'object-id',
    };

    // Solo: uppercase object ID does not match the exact lowercase Postgres row, so it is retained.
    const soloUpperObject = await excludeForeignOwnedEntraIdentitiesWithDb(
      exactFilteringKnex,
      'tenant-1',
      'client-a',
      [upperObjectIdentity]
    );
    expect(soloUpperObject).toEqual([upperObjectIdentity]);

    // Solo: exact-case foreign-owned object ID is excluded.
    const soloExactForeign = await excludeForeignOwnedEntraIdentitiesWithDb(
      exactFilteringKnex,
      'tenant-1',
      'client-a',
      [exactForeignIdentity]
    );
    expect(soloExactForeign).toEqual([]);

    // Batched: sibling-owned lowercase `object-id` is excluded, while `OBJECT-ID` is still retained.
    const batchedMixedCaseObject = await excludeForeignOwnedEntraIdentitiesWithDb(
      exactFilteringKnex,
      'tenant-1',
      'client-a',
      [upperObjectIdentity, exactForeignIdentity]
    );
    expect(batchedMixedCaseObject).toEqual([upperObjectIdentity]);

    // Mixed-case directory ID behaves consistently with exact matching both alone and batched.
    const soloUpperTenant = await excludeForeignOwnedEntraIdentitiesWithDb(
      exactFilteringKnex,
      'tenant-1',
      'client-a',
      [upperTenantIdentity]
    );
    expect(soloUpperTenant).toEqual([upperTenantIdentity]);

    const batchedMixedCaseTenant = await excludeForeignOwnedEntraIdentitiesWithDb(
      exactFilteringKnex,
      'tenant-1',
      'client-a',
      [upperTenantIdentity, exactForeignIdentity]
    );
    expect(batchedMixedCaseTenant).toEqual([upperTenantIdentity]);
  });
});
