import { describe, expect, it, vi } from 'vitest';
import { withTenantScope } from '../utils/tenantScopedBuilderDouble';

const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/;
import {
  EntraContactLinkGuardError,
  upsertEntraContactLinkActive,
} from '@ee/lib/integrations/entra/sync/contactLinkRepository';
import {
  ENTRA_CONTACT_IDENTITY_ADVISORY_LOCK_SQL,
  buildEntraIdentityAdvisoryLockKey,
} from '@ee/lib/integrations/entra/sync/identityLock';

function buildUser(seed: string) {
  return {
    entraTenantId: `entra-tenant-${seed}`,
    entraObjectId: `entra-object-${seed}`,
    userPrincipalName: `user${seed}@example.com`,
    email: `user${seed}@example.com`,
    displayName: `User ${seed}`,
    givenName: 'User',
    surname: seed,
    accountEnabled: true,
    jobTitle: null,
    mobilePhone: null,
    businessPhones: [],
    raw: {},
  };
}

interface HarnessOptions {
  contacts?: Array<{ tenant: string; contact_name_id: string; client_id: string | null }>;
  mappings?: Array<{
    tenant: string;
    mapping_id: string;
    managed_tenant_id: string;
    client_id: string;
    entra_tenant_id: string;
    is_active: boolean;
    mapping_state: string;
    revision: number;
  }>;
  initialLinks?: Array<Record<string, unknown>>;
  simulateConcurrentInsertOwner?: Record<string, unknown> | null;
}

function createLinkRepoTrxHarness(options: HarnessOptions = {}) {
  const contacts = options.contacts ?? [];
  const mappings = options.mappings ?? [];
  const rowStore = new Map<string, Record<string, unknown>>();
  for (const row of options.initialLinks ?? []) {
    const key = [row.tenant, row.entra_tenant_id, row.entra_object_id].join('|');
    rowStore.set(key, { ...row });
  }

  let simulatedRacePending = options.simulateConcurrentInsertOwner ?? null;
  let linkCounter = 0;

  const insertSpy = vi.fn();
  const updateSpy = vi.fn();
  const onConflictSpy = vi.fn();
  const forUpdateSpy = vi.fn();
  const mappingForUpdateSpy = vi.fn();
  const managedTenantForUpdateSpy = vi.fn();
  const advisoryLockCalls: Array<{ sql: string; bindings: unknown[] }> = [];
  const lockOrder: string[] = [];

  const trxMock = Object.assign(
    vi.fn((table: string) => {
      if (table === 'contacts') {
        const scoped: any = withTenantScope({
          where: vi.fn((filter: Record<string, unknown>) => ({
            first: vi.fn(async () => {
              const match = contacts.find(
                (c) =>
                  c.tenant === scoped.scopedTenant &&
                  c.contact_name_id === filter.contact_name_id &&
                  c.client_id === filter.client_id
              );
              return match ?? undefined;
            }),
          })),
        });
        return scoped;
      }

      if (table === 'entra_managed_tenants') {
        let baseFilter: Record<string, unknown> = {};
        const extraFilters: Array<[string, unknown]> = [];
        const query: any = {
          andWhere: vi.fn((col: string, val: unknown) => {
            extraFilters.push([col, val]);
            return query;
          }),
          orderBy: vi.fn(() => query),
          forUpdate: vi.fn(() => {
            managedTenantForUpdateSpy();
            lockOrder.push('entra_managed_tenants');
            return query;
          }),
          select: vi.fn(async () => {
            const seen = new Map<string, { managed_tenant_id: string; entra_tenant_id: string }>();
            for (const m of mappings) {
              if (m.tenant !== scoped.scopedTenant) continue;
              if (
                baseFilter.entra_tenant_id !== undefined &&
                m.entra_tenant_id !== baseFilter.entra_tenant_id
              ) {
                continue;
              }
              if (
                baseFilter.managed_tenant_id !== undefined &&
                m.managed_tenant_id !== baseFilter.managed_tenant_id
              ) {
                continue;
              }
              let matched = true;
              for (const [col, val] of extraFilters) {
                if (col === 'managed_tenant_id' && m.managed_tenant_id !== val) {
                  matched = false;
                }
              }
              if (!matched) continue;
              if (!seen.has(m.managed_tenant_id)) {
                seen.set(m.managed_tenant_id, {
                  managed_tenant_id: m.managed_tenant_id,
                  entra_tenant_id: m.entra_tenant_id,
                });
              }
            }
            return [...seen.values()].sort((a, b) =>
              a.managed_tenant_id.localeCompare(b.managed_tenant_id)
            );
          }),
        };
        const scoped: any = withTenantScope({
          where: vi.fn((filter: Record<string, unknown>) => {
            baseFilter = filter;
            return query;
          }),
        });
        return scoped;
      }

      if (table.startsWith('entra_client_tenant_mappings')) {
        let baseFilter: Record<string, unknown> = {};
        const extraFilters: Array<[string, unknown]> = [];
        const whereInFilters: Array<[string, unknown[]]> = [];
        const filterMappings = () =>
          mappings.filter((m) => {
            if (m.tenant !== scoped.scopedTenant) return false;
            const managedTenantFilter =
              baseFilter['m.managed_tenant_id'] ?? baseFilter.managed_tenant_id;
            if (managedTenantFilter !== undefined && m.managed_tenant_id !== managedTenantFilter) {
              return false;
            }
            const clientIdFilter = baseFilter['m.client_id'] ?? baseFilter.client_id;
            if (clientIdFilter !== undefined && m.client_id !== clientIdFilter) {
              return false;
            }
            const isActiveFilter = baseFilter['m.is_active'] ?? baseFilter.is_active;
            if (isActiveFilter !== undefined && m.is_active !== isActiveFilter) {
              return false;
            }
            const stateFilter = baseFilter['m.mapping_state'] ?? baseFilter.mapping_state;
            if (stateFilter !== undefined && m.mapping_state !== stateFilter) {
              return false;
            }
            if (
              baseFilter['t.entra_tenant_id'] !== undefined &&
              m.entra_tenant_id !== baseFilter['t.entra_tenant_id']
            ) {
              return false;
            }
            for (const [col, val] of extraFilters) {
              if ((col === 'm.mapping_id' || col === 'mapping_id') && m.mapping_id !== val) {
                return false;
              }
              if (
                (col === 'm.managed_tenant_id' || col === 'managed_tenant_id') &&
                m.managed_tenant_id !== val
              ) {
                return false;
              }
            }
            for (const [col, vals] of whereInFilters) {
              if (col === 'managed_tenant_id' && !vals.includes(m.managed_tenant_id)) {
                return false;
              }
            }
            return true;
          });
        const query: any = {
          whereNotNull: vi.fn(() => query),
          select: vi.fn(async () => filterMappings().map((m) => ({ ...m }))),
          join: vi.fn(() => query),
          orderBy: vi.fn(() => query),
          forUpdate: vi.fn(() => {
            mappingForUpdateSpy();
            lockOrder.push('entra_client_tenant_mappings');
            return query;
          }),
          andWhere: vi.fn((col: string, val: unknown) => {
            extraFilters.push([col, val]);
            return query;
          }),
          whereIn: vi.fn((col: string, vals: unknown[]) => {
            whereInFilters.push([col, vals]);
            return query;
          }),
          first: vi.fn(async () => {
            const match = filterMappings()[0];
            return match ? { ...match } : undefined;
          }),
        };
        const scoped: any = withTenantScope({
          where: vi.fn((filter: Record<string, unknown>) => {
            baseFilter = filter;
            return query;
          }),
        });
        return scoped;
      }

      if (table === 'entra_contact_links') {
        const scoped: any = withTenantScope({
          where: vi.fn((filter: Record<string, unknown>) => {
            const lookup = () => {
              const key = [
                scoped.scopedTenant,
                filter.entra_tenant_id,
                filter.entra_object_id,
              ].join('|');
              const existing = rowStore.get(key);
              if (!existing) return undefined;
              if (filter.link_id !== undefined && existing.link_id !== filter.link_id) {
                return undefined;
              }
              return { ...existing };
            };
            const chain: any = {
              forUpdate: vi.fn(() => {
                forUpdateSpy();
                lockOrder.push('entra_contact_links');
                return chain;
              }),
              first: vi.fn(async () => lookup()),
              update: vi.fn(async (patch: Record<string, unknown>) => {
                updateSpy(patch, filter);
                const key = [
                  scoped.scopedTenant,
                  filter.entra_tenant_id,
                  filter.entra_object_id,
                ].join('|');
                const existing = rowStore.get(key);
                if (!existing) return 0;
                if (filter.link_id !== undefined && existing.link_id !== filter.link_id) {
                  return 0;
                }
                rowStore.set(key, { ...existing, ...patch });
                return 1;
              }),
            };
            return chain;
          }),
          insert: vi.fn((insertRow: Record<string, unknown>) => {
            insertSpy(insertRow);
            return {
              onConflict: vi.fn((columns: string[]) => {
                onConflictSpy(columns);
                return {
                  ignore: vi.fn(() => ({
                    returning: vi.fn(async () => {
                      const key = [
                        insertRow.tenant,
                        insertRow.entra_tenant_id,
                        insertRow.entra_object_id,
                      ].join('|');
                      if (simulatedRacePending) {
                        rowStore.set(key, { ...simulatedRacePending });
                        simulatedRacePending = null;
                        return [];
                      }
                      if (rowStore.has(key)) {
                        return [];
                      }
                      linkCounter += 1;
                      const linkId = `link-${linkCounter}`;
                      rowStore.set(key, { ...insertRow, link_id: linkId });
                      return [{ link_id: linkId }];
                    }),
                  })),
                };
              }),
            };
          }),
        });
        return scoped;
      }

      if (table === 'co_managed_seat_assignments as a') {
        const chain: any = {
          where: vi.fn(() => chain),
          whereNot: vi.fn(() => chain),
          whereNull: vi.fn(() => chain),
          whereNotNull: vi.fn(() => chain),
          whereIn: vi.fn(() => chain),
          andWhere: vi.fn(() => chain),
          whereRaw: vi.fn(() => chain),
          orWhereRaw: vi.fn(() => chain),
          join: vi.fn(() => chain),
          leftJoin: vi.fn(() => chain),
          select: vi.fn(() => chain),
          orderBy: vi.fn(() => chain),
          then: (resolve: (v: unknown) => unknown) => Promise.resolve([]).then(resolve),
        };
        return withTenantScope(chain);
      }

      throw new Error(`Unexpected table ${table}`);
    }),
    {
      fn: { now: vi.fn(() => 'db-now') },
      raw: vi.fn((sql: string, bindings: unknown[] = []) => {
        if (typeof sql === 'string' && sql.includes('pg_advisory_xact_lock')) {
          advisoryLockCalls.push({ sql, bindings });
          lockOrder.push('pg_advisory_xact_lock');
          return Promise.resolve({ rows: [] });
        }
        return 'raw-empty-json';
      }),
    }
  ) as any;

  return {
    trxMock,
    rowStore,
    insertSpy,
    updateSpy,
    onConflictSpy,
    forUpdateSpy,
    mappingForUpdateSpy,
    managedTenantForUpdateSpy,
    advisoryLockCalls,
    lockOrder,
  };
}

describe('upsertEntraContactLinkActive', () => {
  it('T107: refreshes last_seen_at and active link status on sync upsert', async () => {
    const harness = createLinkRepoTrxHarness({
      contacts: [{ tenant: 'tenant-107', contact_name_id: 'contact-107', client_id: 'client-107' }],
      mappings: [
        {
          tenant: 'tenant-107',
          mapping_id: 'map-107',
          managed_tenant_id: 'mt-107',
          client_id: 'client-107',
          entra_tenant_id: 'entra-tenant-107',
          is_active: true,
          mapping_state: 'mapped',
          revision: 1,
        },
      ],
    });

    await upsertEntraContactLinkActive(harness.trxMock, {
      tenantId: 'tenant-107',
      clientId: 'client-107',
      contactNameId: 'contact-107',
      user: buildUser('107'),
    });

    expect(harness.managedTenantForUpdateSpy).toHaveBeenCalled();
    expect(harness.mappingForUpdateSpy).toHaveBeenCalled();
    expect(harness.forUpdateSpy).toHaveBeenCalled();
    expect(harness.lockOrder).toEqual([
      'entra_managed_tenants',
      'entra_client_tenant_mappings',
      'pg_advisory_xact_lock',
      'entra_contact_links',
    ]);
    expect(harness.advisoryLockCalls).toEqual([
      {
        sql: ENTRA_CONTACT_IDENTITY_ADVISORY_LOCK_SQL,
        bindings: ['entra:contact_identity:tenant-107:entra-tenant-107:entra-object-107'],
      },
    ]);
    expect(harness.insertSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        tenant: 'tenant-107',
        client_id: 'client-107',
        contact_name_id: 'contact-107',
        link_status: 'active',
        is_active: true,
        last_seen_at: expect.stringMatching(ISO_TIMESTAMP),
        last_synced_at: expect.stringMatching(ISO_TIMESTAMP),
      })
    );
    expect(harness.onConflictSpy).toHaveBeenCalledWith([
      'tenant',
      'entra_tenant_id',
      'entra_object_id',
    ]);

    // Second same-client upsert updates timestamps in place.
    await upsertEntraContactLinkActive(harness.trxMock, {
      tenantId: 'tenant-107',
      clientId: 'client-107',
      contactNameId: 'contact-107',
      user: buildUser('107'),
    });

    expect(harness.updateSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        contact_name_id: 'contact-107',
        client_id: 'client-107',
        link_status: 'active',
        is_active: true,
        last_seen_at: expect.stringMatching(ISO_TIMESTAMP),
        last_synced_at: expect.stringMatching(ISO_TIMESTAMP),
      }),
      expect.objectContaining({
        entra_tenant_id: 'entra-tenant-107',
        entra_object_id: 'entra-object-107',
      })
    );
  });

  it('T113: same-client upserts keep one row while cross-client overwrite is rejected without mutating the row', async () => {
    const harness = createLinkRepoTrxHarness({
      contacts: [
        { tenant: 'tenant-113', contact_name_id: 'contact-original-113', client_id: 'client-original-113' },
        { tenant: 'tenant-113', contact_name_id: 'contact-updated-113', client_id: 'client-original-113' },
        { tenant: 'tenant-113', contact_name_id: 'contact-remapped-113', client_id: 'client-remapped-113' },
      ],
      mappings: [
        {
          tenant: 'tenant-113',
          mapping_id: 'map-original-113',
          managed_tenant_id: 'mt-113',
          client_id: 'client-original-113',
          entra_tenant_id: 'entra-tenant-113',
          is_active: true,
          mapping_state: 'mapped',
          revision: 1,
        },
        {
          tenant: 'tenant-113',
          mapping_id: 'map-remapped-113',
          managed_tenant_id: 'mt-113',
          client_id: 'client-remapped-113',
          entra_tenant_id: 'entra-tenant-113',
          is_active: true,
          mapping_state: 'mapped',
          revision: 1,
        },
      ],
    });

    await upsertEntraContactLinkActive(harness.trxMock, {
      tenantId: 'tenant-113',
      clientId: 'client-original-113',
      contactNameId: 'contact-original-113',
      user: buildUser('113'),
    });

    // Same-client re-link updates the single row in place.
    await upsertEntraContactLinkActive(harness.trxMock, {
      tenantId: 'tenant-113',
      clientId: 'client-original-113',
      contactNameId: 'contact-updated-113',
      user: buildUser('113'),
    });

    // Cross-client write must be refused with FOREIGN_OWNER and leave row unchanged.
    await expect(
      upsertEntraContactLinkActive(harness.trxMock, {
        tenantId: 'tenant-113',
        clientId: 'client-remapped-113',
        contactNameId: 'contact-remapped-113',
        user: buildUser('113'),
      })
    ).rejects.toMatchObject({
      name: 'EntraContactLinkGuardError',
      code: 'FOREIGN_OWNER',
    });

    const storedRows = Array.from(harness.rowStore.values());
    expect(storedRows).toHaveLength(1);
    expect(storedRows[0]).toMatchObject({
      contact_name_id: 'contact-updated-113',
      client_id: 'client-original-113',
      link_status: 'active',
      is_active: true,
      last_seen_at: expect.stringMatching(ISO_TIMESTAMP),
    });
  });

  it('rejects missing clientId with MISSING_CLIENT_ID', async () => {
    const harness = createLinkRepoTrxHarness();

    await expect(
      upsertEntraContactLinkActive(harness.trxMock, {
        tenantId: 'tenant-1',
        clientId: '' as string,
        contactNameId: 'contact-1',
        user: buildUser('1'),
      })
    ).rejects.toMatchObject({
      code: 'MISSING_CLIENT_ID',
    });

    await expect(
      upsertEntraContactLinkActive(harness.trxMock, {
        tenantId: 'tenant-1',
        clientId: null as unknown as string,
        contactNameId: 'contact-1',
        user: buildUser('1'),
      })
    ).rejects.toBeInstanceOf(EntraContactLinkGuardError);
  });

  it('rejects contacts that do not belong to the target client', async () => {
    const harness = createLinkRepoTrxHarness({
      contacts: [{ tenant: 'tenant-1', contact_name_id: 'contact-b', client_id: 'client-b' }],
    });

    await expect(
      upsertEntraContactLinkActive(harness.trxMock, {
        tenantId: 'tenant-1',
        clientId: 'client-a',
        contactNameId: 'contact-b',
        user: buildUser('1'),
      })
    ).rejects.toMatchObject({
      code: 'CONTACT_CLIENT_MISMATCH',
    });
    expect(harness.rowStore.size).toBe(0);
  });

  it('rejects missing/inactive/unconfirmed mappings and stale mapping revisions even without explicit options', async () => {
    const harness = createLinkRepoTrxHarness({
      contacts: [{ tenant: 'tenant-1', contact_name_id: 'contact-a', client_id: 'client-a' }],
      mappings: [
        {
          tenant: 'tenant-1',
          mapping_id: 'map-active',
          managed_tenant_id: 'mt-1',
          client_id: 'client-a',
          entra_tenant_id: 'entra-tenant-1',
          is_active: true,
          mapping_state: 'mapped',
          revision: 3,
        },
        {
          tenant: 'tenant-1',
          mapping_id: 'map-inactive',
          managed_tenant_id: 'mt-1',
          client_id: 'client-a',
          entra_tenant_id: 'entra-tenant-1',
          is_active: false,
          mapping_state: 'mapped',
          revision: 1,
        },
        {
          tenant: 'tenant-1',
          mapping_id: 'map-unconfirmed',
          managed_tenant_id: 'mt-1',
          client_id: 'client-a',
          entra_tenant_id: 'entra-tenant-1',
          is_active: true,
          mapping_state: 'create_new',
          revision: 1,
        },
      ],
    });

    await expect(
      upsertEntraContactLinkActive(harness.trxMock, {
        tenantId: 'tenant-1',
        clientId: 'client-a',
        contactNameId: 'contact-a',
        user: buildUser('no-mapping'),
      })
    ).rejects.toMatchObject({ code: 'INACTIVE_MAPPING' });

    await expect(
      upsertEntraContactLinkActive(harness.trxMock, {
        tenantId: 'tenant-1',
        clientId: 'client-a',
        contactNameId: 'contact-a',
        user: buildUser('1'),
        mappingId: 'map-unconfirmed',
      })
    ).rejects.toMatchObject({ code: 'INACTIVE_MAPPING' });

    await expect(
      upsertEntraContactLinkActive(harness.trxMock, {
        tenantId: 'tenant-1',
        clientId: 'client-a',
        contactNameId: 'contact-a',
        user: buildUser('1'),
        expectedMappingRevision: 2,
      })
    ).rejects.toMatchObject({ code: 'STALE_MAPPING_REVISION' });

    await expect(
      upsertEntraContactLinkActive(harness.trxMock, {
        tenantId: 'tenant-1',
        clientId: 'client-a',
        contactNameId: 'contact-a',
        user: buildUser('1'),
        mappingId: 'map-inactive',
      })
    ).rejects.toMatchObject({ code: 'INACTIVE_MAPPING' });

    await expect(
      upsertEntraContactLinkActive(harness.trxMock, {
        tenantId: 'tenant-1',
        clientId: 'client-a',
        contactNameId: 'contact-a',
        user: buildUser('1'),
        mappingId: 'map-active',
        expectedMappingRevision: 2,
      })
    ).rejects.toMatchObject({ code: 'STALE_MAPPING_REVISION' });

    await upsertEntraContactLinkActive(harness.trxMock, {
      tenantId: 'tenant-1',
      clientId: 'client-a',
      contactNameId: 'contact-a',
      user: buildUser('1'),
      managedTenantId: 'mt-1',
      mappingId: 'map-active',
      expectedMappingRevision: 3,
    });
    expect(harness.rowStore.size).toBe(1);
  });

  it('enforces expectedPriorClientId and expectedPriorContactNameId guards', async () => {
    const harness = createLinkRepoTrxHarness({
      contacts: [
        { tenant: 'tenant-1', contact_name_id: 'contact-a1', client_id: 'client-a' },
        { tenant: 'tenant-1', contact_name_id: 'contact-a2', client_id: 'client-a' },
      ],
      mappings: [
        {
          tenant: 'tenant-1',
          mapping_id: 'map-1',
          managed_tenant_id: 'mt-1',
          client_id: 'client-a',
          entra_tenant_id: 'entra-tenant-1',
          is_active: true,
          mapping_state: 'mapped',
          revision: 1,
        },
      ],
    });

    // Expecting an existing prior owner when none exists -> PRIOR_OWNER_MISMATCH
    await expect(
      upsertEntraContactLinkActive(harness.trxMock, {
        tenantId: 'tenant-1',
        clientId: 'client-a',
        contactNameId: 'contact-a1',
        user: buildUser('1'),
        expectedPriorClientId: 'client-a',
      })
    ).rejects.toMatchObject({ code: 'PRIOR_OWNER_MISMATCH' });

    // Create initial link expecting null prior owner.
    await upsertEntraContactLinkActive(harness.trxMock, {
      tenantId: 'tenant-1',
      clientId: 'client-a',
      contactNameId: 'contact-a1',
      user: buildUser('1'),
      expectedPriorClientId: null,
    });

    // Expecting null prior owner when link now exists -> PRIOR_OWNER_MISMATCH
    await expect(
      upsertEntraContactLinkActive(harness.trxMock, {
        tenantId: 'tenant-1',
        clientId: 'client-a',
        contactNameId: 'contact-a2',
        user: buildUser('1'),
        expectedPriorClientId: null,
      })
    ).rejects.toMatchObject({ code: 'PRIOR_OWNER_MISMATCH' });

    // Expecting wrong prior contact -> PRIOR_OWNER_MISMATCH
    await expect(
      upsertEntraContactLinkActive(harness.trxMock, {
        tenantId: 'tenant-1',
        clientId: 'client-a',
        contactNameId: 'contact-a2',
        user: buildUser('1'),
        expectedPriorClientId: 'client-a',
        expectedPriorContactNameId: 'contact-other',
      })
    ).rejects.toMatchObject({ code: 'PRIOR_OWNER_MISMATCH' });
  });

  it('refuses with FOREIGN_OWNER when a concurrent insert wins for another client', async () => {
    const harness = createLinkRepoTrxHarness({
      contacts: [{ tenant: 'tenant-1', contact_name_id: 'contact-b', client_id: 'client-b' }],
      mappings: [
        {
          tenant: 'tenant-1',
          mapping_id: 'map-1',
          managed_tenant_id: 'mt-1',
          client_id: 'client-b',
          entra_tenant_id: 'entra-tenant-1',
          is_active: true,
          mapping_state: 'mapped',
          revision: 1,
        },
      ],
      simulateConcurrentInsertOwner: {
        link_id: 'link-winner',
        tenant: 'tenant-1',
        client_id: 'client-a',
        contact_name_id: 'contact-a',
        entra_tenant_id: 'entra-tenant-1',
        entra_object_id: 'entra-object-1',
        is_active: true,
        link_status: 'active',
      },
    });

    await expect(
      upsertEntraContactLinkActive(harness.trxMock, {
        tenantId: 'tenant-1',
        clientId: 'client-b',
        contactNameId: 'contact-b',
        user: buildUser('1'),
      })
    ).rejects.toMatchObject({ code: 'FOREIGN_OWNER' });

    expect(harness.updateSpy).not.toHaveBeenCalled();
    expect(Array.from(harness.rowStore.values())[0]).toMatchObject({
      client_id: 'client-a',
      contact_name_id: 'contact-a',
    });
  });

  it('normalizes per-identity advisory lock keys and acquires stage 3 lock before missing-row insert', async () => {
    expect(
      buildEntraIdentityAdvisoryLockKey({
        tenantId: '  Tenant-ABC ',
        entraTenantId: ' ENTRA-DIR-1 ',
        entraObjectId: ' OBJ-XYZ ',
      })
    ).toBe('entra:contact_identity:tenant-abc:entra-dir-1:obj-xyz');

    const harness = createLinkRepoTrxHarness({
      contacts: [{ tenant: 'Tenant-ABC', contact_name_id: 'contact-1', client_id: 'client-a' }],
      mappings: [
        {
          tenant: 'Tenant-ABC',
          mapping_id: 'map-1',
          managed_tenant_id: 'mt-1',
          client_id: 'client-a',
          entra_tenant_id: 'ENTRA-DIR-1',
          is_active: true,
          mapping_state: 'mapped',
          revision: 1,
        },
      ],
    });

    await upsertEntraContactLinkActive(harness.trxMock, {
      tenantId: 'Tenant-ABC',
      clientId: 'client-a',
      contactNameId: 'contact-1',
      user: {
        ...buildUser('1'),
        entraTenantId: 'ENTRA-DIR-1',
        entraObjectId: 'OBJ-XYZ',
      },
    });

    expect(harness.lockOrder).toEqual([
      'entra_managed_tenants',
      'entra_client_tenant_mappings',
      'pg_advisory_xact_lock',
      'entra_contact_links',
    ]);
    expect(harness.advisoryLockCalls).toEqual([
      {
        sql: ENTRA_CONTACT_IDENTITY_ADVISORY_LOCK_SQL,
        bindings: ['entra:contact_identity:tenant-abc:entra-dir-1:obj-xyz'],
      },
    ]);
    expect(harness.insertSpy).toHaveBeenCalledTimes(1);
  });
});
