import { describe, expect, it, vi } from 'vitest';
import type { EntraDirectorySnapshot } from '@ee/lib/integrations/entra/snapshot/types';
import { EMPTY_ENTRA_USER_FILTER_CONFIG } from '@ee/lib/integrations/entra/sync/userFilterConfig';
import {
  ENTRA_IDENTITY_TRANSITION_LOCK_PREFIX,
  ENTRA_PENDING_RECONCILIATION_LINK_STATUS,
  ENTRA_STALE_TRANSITION_ERROR_CODES,
  EntraContactLinkGuardError,
  acquireEntraIdentityTransitionLock,
  assertNotPendingReconciliation,
  assertSnapshotFreshness,
  buildExpectedSiblingMappings,
  doesStaleErrorRequireFreshSnapshot,
  extractSnapshotWatermarkFromLinkMetadata,
  isEntraStaleTransitionError,
  lockAndValidateManagedDirectoryMappings,
  mergeSnapshotWatermarkIntoLinkMetadata,
} from '@ee/lib/integrations/entra/sync/transitionCommitGuards';
import {
  ENTRA_CLIENT_PORTAL_TRANSITION_EFFECT_TYPE,
} from '@ee/lib/integrations/entra/sync/clientPortalTransitionEffect';
import {
  ENTRA_CO_MANAGED_SEAT_RECONCILIATION_EFFECT_TYPE,
} from '@ee/lib/integrations/entra/sync/coManagedSeatTransitionEffect';
import {
  EntraTransitionEffectRegistry,
  defaultEntraTransitionEffectRegistry,
  drainPendingEntraTransitionEffectsWithDb,
  listIncompleteEntraTransitionReconciliationsWithDb,
  persistPlannedEntraTransitionEffectsInTrx,
  registerEntraClientPortalTransitionEffect,
  registerEntraCoManagedSeatTransitionEffect,
  type EntraTransitionEffectPlanContext,
} from '@ee/lib/integrations/entra/sync/transitionEffectsLedger';
import {
  EntraStaleDirectorySyncExhaustedError,
  executeManagedDirectorySyncWithReevaluation,
  isEntraStaleDirectorySyncExhaustedError,
} from '@ee/lib/integrations/entra/sync/directorySyncOrchestrator';
import { upsertEntraContactLinkActive } from '@ee/lib/integrations/entra/sync/contactLinkRepository';
import { withTenantScope } from '../utils/tenantScopedBuilderDouble';

function makeSnapshot(overrides: Partial<EntraDirectorySnapshot> = {}): EntraDirectorySnapshot {
  return {
    snapshotId: 'snap-1',
    revision: 'rev-1',
    collectedAt: '2026-12-22T10:00:00.000Z',
    entraTenantId: 'entra-dir-1',
    managedTenantId: 'mt-1',
    connectionType: 'direct',
    readMode: 'full',
    membershipMode: 'transitive',
    deltaLink: null,
    priorSnapshotRevision: null,
    requestedGroupIds: [],
    users: {
      status: 'complete',
      pages: 1,
      reasons: [],
      items: [],
    },
    groups: { status: 'not_requested', groups: [], pages: 0 },
    groupMemberships: {},
    sharedMailboxes: { status: 'known', mailboxObjectIds: [] },
    complete: true,
    incompleteReasons: [],
    freshReadIdentityIds: [],
    ...overrides,
  };
}

describe('S8 Commit Guards (F024, F031)', () => {
  it('acquires a deterministic transaction-scoped advisory lock per (tenant, entraTenantId, entraObjectId) matching S14 canonical identityLock', async () => {
    const rawSpy = vi.fn(async () => ({ rows: [] }));
    const trx = { raw: rawSpy } as any;

    await acquireEntraIdentityTransitionLock(trx, {
      tenantId: 'tenant-abc',
      entraTenantId: '  ENTRA-DIR-1 ',
      entraObjectId: ' OBJ-UPPER-42 ',
    });

    expect(rawSpy).toHaveBeenCalledTimes(1);
    expect(rawSpy).toHaveBeenCalledWith(
      'SELECT pg_advisory_xact_lock(hashtextextended(?, 0))',
      [`${ENTRA_IDENTITY_TRANSITION_LOCK_PREFIX}:tenant-abc:entra-dir-1:obj-upper-42`]
    );
  });

  it('classifies stale transition errors accurately and excludes PENDING_RECONCILIATION and validation errors', () => {
    for (const code of ENTRA_STALE_TRANSITION_ERROR_CODES) {
      const err = new EntraContactLinkGuardError(code, `err-${code}`);
      expect(isEntraStaleTransitionError(err)).toBe(true);
    }

    expect(
      isEntraStaleTransitionError(
        new EntraContactLinkGuardError('PENDING_RECONCILIATION', 'pending')
      )
    ).toBe(false);
    expect(
      isEntraStaleTransitionError(new EntraContactLinkGuardError('MISSING_CLIENT_ID', 'missing'))
    ).toBe(false);
    expect(
      isEntraStaleTransitionError(
        new EntraContactLinkGuardError('CONTACT_CLIENT_MISMATCH', 'mismatch')
      )
    ).toBe(false);
    expect(isEntraStaleTransitionError(new Error('plain error'))).toBe(false);

    expect(
      doesStaleErrorRequireFreshSnapshot(new EntraContactLinkGuardError('STALE_SNAPSHOT', 'old'))
    ).toBe(true);
    expect(
      doesStaleErrorRequireFreshSnapshot(
        new EntraContactLinkGuardError('STALE_SIBLING_MAPPINGS', 'siblings changed')
      )
    ).toBe(true);
    expect(
      doesStaleErrorRequireFreshSnapshot(
        new EntraContactLinkGuardError('PRIOR_OWNER_MISMATCH', 'owner changed')
      )
    ).toBe(false);
  });

  it('enforces full sibling mapping set revision check with FOR SHARE locking on managed_tenant before mappings', async () => {
    const lockOrder: string[] = [];
    const liveMappings = [
      {
        mapping_id: 'map-a',
        managed_tenant_id: 'mt-1',
        client_id: 'client-a',
        revision: 2,
        deactivate_excluded_contacts: true,
      },
      {
        mapping_id: 'map-b',
        managed_tenant_id: 'mt-1',
        client_id: 'client-b',
        revision: 3,
        deactivate_excluded_contacts: false,
      },
    ];

    const makeTrx = (rows: typeof liveMappings) =>
      vi.fn((table: string) => {
        if (table === 'entra_managed_tenants') {
          const chain: any = {
            forShare: vi.fn(() => {
              lockOrder.push('entra_managed_tenants:FOR_SHARE');
              return chain;
            }),
            first: vi.fn(async () => ({ managed_tenant_id: 'mt-1', entra_tenant_id: 'dir-1' })),
          };
          return withTenantScope({ where: vi.fn(() => chain) });
        }
        if (table === 'entra_client_tenant_mappings') {
          const chain: any = {
            whereNotNull: vi.fn(() => chain),
            orderBy: vi.fn((col: string, dir: string) => {
              lockOrder.push(`entra_client_tenant_mappings:ORDER_BY_${col}_${dir}`);
              return chain;
            }),
            forShare: vi.fn(() => {
              lockOrder.push('entra_client_tenant_mappings:FOR_SHARE');
              return chain;
            }),
            select: vi.fn(async () => rows),
          };
          return withTenantScope({ where: vi.fn(() => chain) });
        }
        throw new Error(`Unexpected table ${table}`);
      }) as any;

    const expected = buildExpectedSiblingMappings([
      { mappingId: 'map-b', clientId: 'client-b', revision: 3 },
      { mappingId: 'map-a', clientId: 'client-a', revision: 2 },
    ]);

    // Exact match passes regardless of input order and locks managed_tenant before mappings.
    const valid = await lockAndValidateManagedDirectoryMappings(makeTrx(liveMappings), {
      tenantId: 'tenant-1',
      managedTenantId: 'mt-1',
      entraTenantId: 'dir-1',
      expectedSiblingMappings: expected,
    });
    expect(valid.managedTenantId).toBe('mt-1');
    expect(valid.activeMappings).toHaveLength(2);
    expect(lockOrder).toEqual([
      'entra_managed_tenants:FOR_SHARE',
      'entra_client_tenant_mappings:ORDER_BY_mapping_id_asc',
      'entra_client_tenant_mappings:FOR_SHARE',
    ]);

    // Revision bumped on sibling B -> STALE_SIBLING_MAPPINGS
    await expect(
      lockAndValidateManagedDirectoryMappings(
        makeTrx([liveMappings[0], { ...liveMappings[1], revision: 4 }]),
        {
          tenantId: 'tenant-1',
          managedTenantId: 'mt-1',
          entraTenantId: 'dir-1',
          expectedSiblingMappings: expected,
        }
      )
    ).rejects.toMatchObject({ code: 'STALE_SIBLING_MAPPINGS' });

    // Sibling added (client-c) -> STALE_SIBLING_MAPPINGS
    await expect(
      lockAndValidateManagedDirectoryMappings(
        makeTrx([
          ...liveMappings,
          {
            mapping_id: 'map-c',
            managed_tenant_id: 'mt-1',
            client_id: 'client-c',
            revision: 1,
            deactivate_excluded_contacts: null,
          },
        ]),
        {
          tenantId: 'tenant-1',
          managedTenantId: 'mt-1',
          entraTenantId: 'dir-1',
          expectedSiblingMappings: expected,
        }
      )
    ).rejects.toMatchObject({ code: 'STALE_SIBLING_MAPPINGS' });

    // Sibling removed/deactivated -> STALE_SIBLING_MAPPINGS
    await expect(
      lockAndValidateManagedDirectoryMappings(makeTrx([liveMappings[0]]), {
        tenantId: 'tenant-1',
        managedTenantId: 'mt-1',
        entraTenantId: 'dir-1',
        expectedSiblingMappings: expected,
      })
    ).rejects.toMatchObject({ code: 'STALE_SIBLING_MAPPINGS' });

    // Sibling retargeted to different client -> STALE_SIBLING_MAPPINGS
    await expect(
      lockAndValidateManagedDirectoryMappings(
        makeTrx([liveMappings[0], { ...liveMappings[1], client_id: 'client-z' }]),
        {
          tenantId: 'tenant-1',
          managedTenantId: 'mt-1',
          entraTenantId: 'dir-1',
          expectedSiblingMappings: expected,
        }
      )
    ).rejects.toMatchObject({ code: 'STALE_SIBLING_MAPPINGS' });
  });

  it('enforces snapshot freshness watermark, idempotent same-snapshot replay, maxSnapshotAgeMs, and completeness', () => {
    const committedMeta = mergeSnapshotWatermarkIntoLinkMetadata(
      { customKey: 'keep' },
      {
        snapshotId: 'snap-2',
        snapshotRevision: 'rev-2',
        snapshotCollectedAt: '2026-12-22T12:00:00.000Z',
      }
    );
    expect(committedMeta).toEqual({
      customKey: 'keep',
      lastSnapshotId: 'snap-2',
      lastSnapshotRevision: 'rev-2',
      lastSnapshotCollectedAt: '2026-12-22T12:00:00.000Z',
    });
    expect(extractSnapshotWatermarkFromLinkMetadata(committedMeta)).toEqual({
      lastSnapshotId: 'snap-2',
      lastSnapshotRevision: 'rev-2',
      lastSnapshotCollectedAt: '2026-12-22T12:00:00.000Z',
    });

    // Older snapshot with different (snapshotId, snapshotRevision) -> rejected
    expect(() =>
      assertSnapshotFreshness({
        existingMetadata: committedMeta,
        freshness: {
          snapshotId: 'snap-1',
          snapshotRevision: 'rev-1',
          snapshotCollectedAt: '2026-12-22T11:59:00.000Z',
        },
      })
    ).toThrowError(EntraContactLinkGuardError);
    try {
      assertSnapshotFreshness({
        existingMetadata: committedMeta,
        freshness: {
          snapshotId: 'snap-1',
          snapshotRevision: 'rev-1',
          snapshotCollectedAt: '2026-12-22T11:59:00.000Z',
        },
      });
    } catch (err) {
      expect((err as EntraContactLinkGuardError).code).toBe('STALE_SNAPSHOT');
    }

    // Same (snapshotId, snapshotRevision) replay -> accepted
    expect(() =>
      assertSnapshotFreshness({
        existingMetadata: committedMeta,
        freshness: {
          snapshotId: 'snap-2',
          snapshotRevision: 'rev-2',
          snapshotCollectedAt: '2026-12-22T12:00:00.000Z',
        },
      })
    ).not.toThrow();

    // Strictly newer snapshot -> accepted
    expect(() =>
      assertSnapshotFreshness({
        existingMetadata: committedMeta,
        freshness: {
          snapshotId: 'snap-3',
          snapshotRevision: 'rev-3',
          snapshotCollectedAt: '2026-12-22T12:05:00.000Z',
        },
      })
    ).not.toThrow();

    // Exceeding maxSnapshotAgeMs -> rejected
    try {
      assertSnapshotFreshness({
        existingMetadata: {},
        freshness: {
          snapshotId: 'snap-old',
          snapshotRevision: 'rev-old',
          snapshotCollectedAt: '2026-12-22T10:00:00.000Z',
          maxSnapshotAgeMs: 60_000,
          nowMs: Date.parse('2026-12-22T10:05:00.000Z'),
        },
      });
      expect.unreachable('should have thrown STALE_SNAPSHOT');
    } catch (err) {
      expect((err as EntraContactLinkGuardError).code).toBe('STALE_SNAPSHOT');
    }

    // Incomplete snapshot -> rejected
    try {
      assertSnapshotFreshness({
        existingMetadata: {},
        freshness: {
          snapshotId: 'snap-inc',
          snapshotRevision: 'rev-inc',
          snapshotCollectedAt: '2026-12-22T12:00:00.000Z',
          snapshotComplete: false,
        },
      });
      expect.unreachable('should have thrown STALE_SNAPSHOT');
    } catch (err) {
      expect((err as EntraContactLinkGuardError).code).toBe('STALE_SNAPSHOT');
    }

    // Missing snapshotCollectedAt, snapshotId, or snapshotRevision when freshness is provided -> STALE_SNAPSHOT
    for (const incompleteFreshness of [
      { snapshotId: 'snap-x', snapshotRevision: 'rev-x' },
      { snapshotId: 'snap-x', snapshotRevision: 'rev-x', snapshotCollectedAt: '   ' },
      { snapshotId: '', snapshotRevision: 'rev-x', snapshotCollectedAt: '2026-12-22T12:05:00.000Z' },
      { snapshotId: 'snap-x', snapshotRevision: null, snapshotCollectedAt: '2026-12-22T12:05:00.000Z' },
    ]) {
      expect(() =>
        assertSnapshotFreshness({
          existingMetadata: committedMeta,
          freshness: incompleteFreshness,
        })
      ).toThrowError(EntraContactLinkGuardError);
      try {
        assertSnapshotFreshness({
          existingMetadata: committedMeta,
          freshness: incompleteFreshness,
        });
      } catch (err) {
        expect((err as EntraContactLinkGuardError).code).toBe('STALE_SNAPSHOT');
      }
    }

    // Distinct snapshot with EQUAL collectedAt -> rejected (must be strictly newer)
    try {
      assertSnapshotFreshness({
        existingMetadata: committedMeta,
        freshness: {
          snapshotId: 'snap-other',
          snapshotRevision: 'rev-other',
          snapshotCollectedAt: '2026-12-22T12:00:00.000Z',
        },
      });
      expect.unreachable('should have thrown STALE_SNAPSHOT');
    } catch (err) {
      expect((err as EntraContactLinkGuardError).code).toBe('STALE_SNAPSHOT');
    }

    // Exact (snapshotId, snapshotRevision) replay with OLDER collectedAt -> rejected
    try {
      assertSnapshotFreshness({
        existingMetadata: committedMeta,
        freshness: {
          snapshotId: 'snap-2',
          snapshotRevision: 'rev-2',
          snapshotCollectedAt: '2026-12-22T11:59:59.000Z',
        },
      });
      expect.unreachable('should have thrown STALE_SNAPSHOT');
    } catch (err) {
      expect((err as EntraContactLinkGuardError).code).toBe('STALE_SNAPSHOT');
    }

    // Valid exact (snapshotId, snapshotRevision) replay preserves existing committed watermark verbatim
    const replayedMeta = mergeSnapshotWatermarkIntoLinkMetadata(committedMeta, {
      snapshotId: 'snap-2',
      snapshotRevision: 'rev-2',
      snapshotCollectedAt: '2026-12-22T12:01:00.000Z',
    });
    expect(replayedMeta).toEqual(committedMeta);
  });

  it('refuses normal transitions when link_status is pending_reconciliation or unfinished effects exist', async () => {
    const trxNoTable = vi.fn(() => {
      throw new Error('should not query table when link_status already rejects');
    }) as any;

    await expect(
      assertNotPendingReconciliation(trxNoTable, {
        tenantId: 'tenant-1',
        entraTenantId: 'dir-1',
        entraObjectId: 'obj-1',
        existingLink: {
          link_id: 'link-1',
          client_id: 'client-b',
          contact_name_id: 'contact-b',
          is_active: false,
          link_status: ENTRA_PENDING_RECONCILIATION_LINK_STATUS,
        },
      })
    ).rejects.toMatchObject({ code: 'PENDING_RECONCILIATION' });

    const trxWithPendingEffect = vi.fn((table: string) => {
      if (table === 'entra_transition_pending_effects') {
        const chain: any = {
          whereIn: vi.fn(() => chain),
          first: vi.fn(async () => ({
            effect_id: 'eff-1',
            effect_type: 'portal_revoke',
            phase: 'block',
            status: 'failed',
            transition_id: 'tr-1',
          })),
        };
        return withTenantScope({ where: vi.fn(() => chain) });
      }
      throw new Error(`Unexpected table ${table}`);
    }) as any;

    await expect(
      assertNotPendingReconciliation(trxWithPendingEffect, {
        tenantId: 'tenant-1',
        entraTenantId: 'dir-1',
        entraObjectId: 'obj-1',
        existingLink: {
          link_id: 'link-1',
          client_id: 'client-b',
          contact_name_id: 'contact-b',
          is_active: true,
          link_status: 'active',
        },
        checkPendingEffectsTable: true,
      })
    ).rejects.toMatchObject({ code: 'PENDING_RECONCILIATION' });
  });

  it('enforces expectedPriorLinkId, expectedPriorIsActive, expectedPriorLinkStatus, and PENDING_RECONCILIATION in upsertEntraContactLinkActive', async () => {
    const makeTrx = (existingRow: Record<string, unknown>) =>
      Object.assign(
        vi.fn((table: string) => {
          if (table === 'entra_contact_links') {
            const chain: any = {
              forUpdate: vi.fn(() => chain),
              first: vi.fn(async () => existingRow),
              update: vi.fn(async () => 1),
            };
            return withTenantScope({ where: vi.fn(() => chain) });
          }
          if (table === 'entra_managed_tenants') {
            const chain: any = {
              forShare: vi.fn(() => chain),
              first: vi.fn(async () => ({ managed_tenant_id: 'mt-1', entra_tenant_id: 'dir-1' })),
            };
            return withTenantScope({ where: vi.fn(() => chain) });
          }
          if (table === 'entra_client_tenant_mappings') {
            const chain: any = {
              whereNotNull: vi.fn(() => chain),
              orderBy: vi.fn(() => chain),
              forShare: vi.fn(() => chain),
              select: vi.fn(async () => [
                {
                  mapping_id: 'map-a',
                  managed_tenant_id: 'mt-1',
                  client_id: 'client-a',
                  revision: 1,
                  deactivate_excluded_contacts: null,
                },
              ]),
            };
            return withTenantScope({ where: vi.fn(() => chain) });
          }
          if (table === 'contacts') {
            return withTenantScope({
              where: vi.fn(() => ({
                first: vi.fn(async () => ({ contact_name_id: 'c-a', client_id: 'client-a' })),
              })),
            });
          }
          if (table === 'entra_transition_pending_effects') {
            const chain: any = {
              whereIn: vi.fn(() => chain),
              first: vi.fn(async () => undefined),
            };
            return withTenantScope({ where: vi.fn(() => chain) });
          }
          throw new Error(`Unexpected table ${table}`);
        }),
        {
          isTransaction: true,
          fn: { now: vi.fn(() => 'db-now') },
          raw: vi.fn(async () => ({ rows: [] })),
        }
      ) as any;

    const user = {
      entraTenantId: 'dir-1',
      entraObjectId: 'obj-1',
      userPrincipalName: 'u@test.com',
      email: 'u@test.com',
      displayName: 'User',
      givenName: 'U',
      surname: 'Ser',
      accountEnabled: true,
      jobTitle: null,
      mobilePhone: null,
      businessPhones: [],
      raw: {},
    };

    // Pending reconciliation link is locked out
    await expect(
      upsertEntraContactLinkActive(
        makeTrx({
          link_id: 'link-1',
          client_id: 'client-a',
          contact_name_id: 'c-a',
          is_active: false,
          link_status: 'pending_reconciliation',
          metadata: {},
        }),
        {
          tenantId: 'tenant-1',
          clientId: 'client-a',
          contactNameId: 'c-a',
          user,
          expectedSiblingMappings: [{ mappingId: 'map-a', clientId: 'client-a', revision: 1 }],
        }
      )
    ).rejects.toMatchObject({ code: 'PENDING_RECONCILIATION' });

    // Prior link ID mismatch rejected
    await expect(
      upsertEntraContactLinkActive(
        makeTrx({
          link_id: 'link-actual',
          client_id: 'client-a',
          contact_name_id: 'c-a',
          is_active: true,
          link_status: 'active',
          metadata: {},
        }),
        {
          tenantId: 'tenant-1',
          clientId: 'client-a',
          contactNameId: 'c-a',
          user,
          expectedPriorLinkId: 'link-expected',
          expectedSiblingMappings: [{ mappingId: 'map-a', clientId: 'client-a', revision: 1 }],
        }
      )
    ).rejects.toMatchObject({ code: 'PRIOR_OWNER_MISMATCH' });

    // Prior active state mismatch rejected
    await expect(
      upsertEntraContactLinkActive(
        makeTrx({
          link_id: 'link-1',
          client_id: 'client-a',
          contact_name_id: 'c-a',
          is_active: false,
          link_status: 'inactive',
          metadata: {},
        }),
        {
          tenantId: 'tenant-1',
          clientId: 'client-a',
          contactNameId: 'c-a',
          user,
          expectedPriorIsActive: true,
          expectedSiblingMappings: [{ mappingId: 'map-a', clientId: 'client-a', revision: 1 }],
        }
      )
    ).rejects.toMatchObject({ code: 'PRIOR_OWNER_MISMATCH' });

    // Verify strict total lock order in upsertEntraContactLinkActive:
    //   1. entra_managed_tenants (FOR SHARE)
    //   2. entra_client_tenant_mappings (ORDER BY mapping_id ASC, FOR SHARE)
    //   3. pg_advisory_xact_lock
    //   4. entra_contact_links (FOR UPDATE)
    const lockEvents: string[] = [];
    const orderedTrx = Object.assign(
      vi.fn((table: string) => {
        if (table === 'contacts') {
          return withTenantScope({
            where: vi.fn(() => ({
              first: vi.fn(async () => ({ contact_name_id: 'c-a', client_id: 'client-a' })),
            })),
          });
        }
        if (table === 'entra_managed_tenants') {
          const chain: any = {
            forShare: vi.fn(() => {
              lockEvents.push('entra_managed_tenants:FOR_SHARE');
              return chain;
            }),
            first: vi.fn(async () => ({ managed_tenant_id: 'mt-1', entra_tenant_id: 'dir-1' })),
          };
          return withTenantScope({ where: vi.fn(() => chain) });
        }
        if (table === 'entra_client_tenant_mappings') {
          const chain: any = {
            whereNotNull: vi.fn(() => chain),
            orderBy: vi.fn((col: string, dir: string) => {
              lockEvents.push(`entra_client_tenant_mappings:ORDER_BY_${col}_${dir}`);
              return chain;
            }),
            forShare: vi.fn(() => {
              lockEvents.push('entra_client_tenant_mappings:FOR_SHARE');
              return chain;
            }),
            select: vi.fn(async () => [
              {
                mapping_id: 'map-a',
                managed_tenant_id: 'mt-1',
                client_id: 'client-a',
                revision: 1,
                deactivate_excluded_contacts: null,
              },
            ]),
          };
          return withTenantScope({ where: vi.fn(() => chain) });
        }
        if (table === 'entra_contact_links') {
          const chain: any = {
            forUpdate: vi.fn(() => {
              lockEvents.push('entra_contact_links:FOR_UPDATE');
              return chain;
            }),
            first: vi.fn(async () => ({
              link_id: 'link-1',
              client_id: 'client-a',
              contact_name_id: 'c-a',
              is_active: true,
              link_status: 'active',
              metadata: {},
            })),
            update: vi.fn(async () => 1),
          };
          return withTenantScope({ where: vi.fn(() => chain) });
        }
        if (table === 'entra_transition_pending_effects') {
          const chain: any = {
            whereIn: vi.fn(() => chain),
            first: vi.fn(async () => undefined),
          };
          return withTenantScope({ where: vi.fn(() => chain) });
        }
        throw new Error(`Unexpected table ${table}`);
      }),
      {
        isTransaction: true,
        fn: { now: vi.fn(() => 'db-now') },
        raw: vi.fn(async (sql: string) => {
          if (sql.includes('pg_advisory_xact_lock')) {
            lockEvents.push('pg_advisory_xact_lock');
          }
          return { rows: [] };
        }),
      }
    ) as any;

    await upsertEntraContactLinkActive(orderedTrx, {
      tenantId: 'tenant-1',
      clientId: 'client-a',
      contactNameId: 'c-a',
      user,
      expectedSiblingMappings: [{ mappingId: 'map-a', clientId: 'client-a', revision: 1 }],
    });
    expect(lockEvents).toEqual([
      'entra_managed_tenants:FOR_SHARE',
      'entra_client_tenant_mappings:ORDER_BY_mapping_id_asc',
      'entra_client_tenant_mappings:FOR_SHARE',
      'pg_advisory_xact_lock',
      'entra_contact_links:FOR_UPDATE',
    ]);
  });
});

describe('S8 Effect Registry, Ledger, Drainage, and Incomplete Reconciliation Reader (F031)', () => {
  it('registers the built-in S10 client-portal and S11 co-managed seat reconciliation handlers on defaultEntraTransitionEffectRegistry and validates registration', () => {
    expect(defaultEntraTransitionEffectRegistry.size).toBe(2);
    expect(defaultEntraTransitionEffectRegistry.listEffectTypes()).toEqual([
      ENTRA_CLIENT_PORTAL_TRANSITION_EFFECT_TYPE,
      ENTRA_CO_MANAGED_SEAT_RECONCILIATION_EFFECT_TYPE,
    ]);
    expect(registerEntraClientPortalTransitionEffect(defaultEntraTransitionEffectRegistry)).toBe(
      false
    );
    expect(registerEntraCoManagedSeatTransitionEffect(defaultEntraTransitionEffectRegistry)).toBe(
      false
    );

    const registry = new EntraTransitionEffectRegistry();
    expect(() =>
      registry.register({
        effectType: '   ',
        plan: () => [],
        execute: async () => {},
      })
    ).toThrow(/non-empty effectType/);

    registry.register({
      effectType: 'b_enable',
      plan: () => [
        { effectType: 'b_enable', phase: 'enable', dedupeKey: 'k-enable', payload: { x: 1 } },
      ],
      execute: async () => {},
    });
    expect(() =>
      registry.register({
        effectType: 'b_enable',
        plan: () => [],
        execute: async () => {},
      })
    ).toThrow(/already registered/);

    registry.register({
      effectType: 'a_block',
      plan: () => [
        { effectType: 'a_block', phase: 'block', dedupeKey: 'k-block-1' },
        // Duplicate dedupeKey is collapsed once
        { effectType: 'a_block', phase: 'block', dedupeKey: 'k-block-1' },
      ],
      execute: async () => {},
    });

    const planned = registry.planEffects({
      tenantId: 'tenant-1',
      entraTenantId: 'dir-1',
      entraObjectId: 'obj-1',
      transitionKind: 'transfer',
    });
    // Strictly block before enable, deduplicated
    expect(planned.map((p) => `${p.phase}:${p.effectType}:${p.dedupeKey}`)).toEqual([
      'block:a_block:k-block-1',
      'enable:b_enable:k-enable',
    ]);

    expect(registry.unregister('a_block')).toBe(true);
    expect(registry.unregister('missing')).toBe(false);
    expect(registry.listEffectTypes()).toEqual(['b_enable']);
    registry.clear();
    expect(registry.size).toBe(0);
  });

  it('persists planned effects atomically with ON CONFLICT (tenant, dedupe_key) DO NOTHING and is a zero-DB no-op when empty', async () => {
    const trxEmpty = vi.fn(() => {
      throw new Error('should not touch DB when no effects planned');
    }) as any;

    const ctx: EntraTransitionEffectPlanContext = {
      tenantId: 'tenant-1',
      managedTenantId: 'mt-1',
      entraTenantId: 'dir-1',
      entraObjectId: 'obj-1',
      transitionKind: 'transfer',
      transitionId: 'tr-1',
      linkId: 'link-1',
      sourceClientId: 'client-a',
      destinationClientId: 'client-b',
    };

    const emptyRes = await persistPlannedEntraTransitionEffectsInTrx(trxEmpty, {
      context: ctx,
      plannedEffects: [],
    });
    expect(emptyRes).toEqual({
      plannedCount: 0,
      insertedCount: 0,
      insertedEffectIds: [],
      hasBlockEffects: false,
    });

    const onConflictSpy = vi.fn();
    const insertedRows: Array<Record<string, unknown>> = [];
    const seenKeys = new Set<string>();
    const trx = Object.assign(
      vi.fn((table: string) => {
        if (table !== 'entra_transition_pending_effects') {
          throw new Error(`Unexpected table ${table}`);
        }
        return withTenantScope({
          insert: vi.fn((row: Record<string, unknown>) => {
            insertedRows.push(row);
            return {
              onConflict: vi.fn((cols: string[]) => {
                onConflictSpy(cols);
                return {
                  ignore: vi.fn(() => ({
                    returning: vi.fn(async () => {
                      const key = `${row.tenant}|${row.dedupe_key}`;
                      if (seenKeys.has(key)) return [];
                      seenKeys.add(key);
                      return [{ effect_id: row.effect_id }];
                    }),
                  })),
                };
              }),
            };
          }),
        });
      }),
      {
        fn: { now: vi.fn(() => 'now') },
        raw: vi.fn((_sql: string, args: unknown[]) => args[0]),
      }
    ) as any;

    const first = await persistPlannedEntraTransitionEffectsInTrx(trx, {
      context: ctx,
      plannedEffects: [
        { effectType: 'block_portal', phase: 'block', dedupeKey: 'tr-1:block_portal' },
        { effectType: 'enable_portal', phase: 'enable', dedupeKey: 'tr-1:enable_portal' },
      ],
    });
    expect(first.plannedCount).toBe(2);
    expect(first.insertedCount).toBe(2);
    expect(first.hasBlockEffects).toBe(true);
    expect(onConflictSpy).toHaveBeenCalledWith(['tenant', 'dedupe_key']);
    expect(insertedRows.map((row) => row.sync_run_id)).toEqual([null, null]);

    // Replay of the exact same dedupe keys inserts 0 duplicates.
    const replay = await persistPlannedEntraTransitionEffectsInTrx(trx, {
      context: ctx,
      plannedEffects: [
        { effectType: 'block_portal', phase: 'block', dedupeKey: 'tr-1:block_portal' },
        { effectType: 'enable_portal', phase: 'enable', dedupeKey: 'tr-1:enable_portal' },
      ],
    });
    expect(replay.insertedCount).toBe(0);
    expect(replay.insertedEffectIds).toEqual([]);

    // Non-UUID syncRunId is sanitized to null (preventing PostgreSQL 22P02),
    // while a valid UUID syncRunId is preserved (trimmed) verbatim.
    const validUuidSyncRunId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    insertedRows.length = 0;
    await persistPlannedEntraTransitionEffectsInTrx(trx, {
      context: { ...ctx, syncRunId: 'legacy-non-uuid-run-42' },
      plannedEffects: [
        { effectType: 'block_portal', phase: 'block', dedupeKey: 'tr-non-uuid:block_portal' },
      ],
    });
    await persistPlannedEntraTransitionEffectsInTrx(trx, {
      context: { ...ctx, syncRunId: `  ${validUuidSyncRunId}  ` },
      plannedEffects: [
        { effectType: 'block_portal', phase: 'block', dedupeKey: 'tr-uuid:block_portal' },
      ],
    });
    expect(insertedRows.map((row) => row.sync_run_id)).toEqual([null, validUuidSyncRunId]);
  });

  it('enforces strict block-before-enable ordering, never holds DB trx across handler.execute, and deduplicates retries', async () => {
    let activeTrxCount = 0;
    const handlerObservedOpenTrx: number[] = [];
    const executionOrder: string[] = [];

    const effects: Array<Record<string, unknown>> = [
      {
        effect_id: 'eff-block-1',
        tenant: 'tenant-1',
        transition_id: 'tr-1',
        link_id: 'link-1',
        managed_tenant_id: 'mt-1',
        entra_tenant_id: 'dir-1',
        entra_object_id: 'obj-1',
        transition_kind: 'transfer',
        effect_type: 'block_one',
        phase: 'block',
        dedupe_key: 'k-b1',
        payload: {},
        status: 'pending',
        attempt_count: 0,
        max_attempts: 5,
        next_attempt_at: null,
        created_at: '2026-12-22T00:00:00.000Z',
        updated_at: '2026-12-22T00:00:00.000Z',
      },
      {
        effect_id: 'eff-block-2',
        tenant: 'tenant-1',
        transition_id: 'tr-1',
        link_id: 'link-1',
        managed_tenant_id: 'mt-1',
        entra_tenant_id: 'dir-1',
        entra_object_id: 'obj-1',
        transition_kind: 'transfer',
        effect_type: 'block_two',
        phase: 'block',
        dedupe_key: 'k-b2',
        payload: {},
        status: 'pending',
        attempt_count: 0,
        max_attempts: 5,
        next_attempt_at: null,
        created_at: '2026-12-22T00:00:01.000Z',
        updated_at: '2026-12-22T00:00:01.000Z',
      },
      {
        effect_id: 'eff-enable-1',
        tenant: 'tenant-1',
        transition_id: 'tr-1',
        link_id: 'link-1',
        managed_tenant_id: 'mt-1',
        entra_tenant_id: 'dir-1',
        entra_object_id: 'obj-1',
        transition_kind: 'transfer',
        effect_type: 'enable_one',
        phase: 'enable',
        dedupe_key: 'k-e1',
        payload: {},
        status: 'pending',
        attempt_count: 0,
        max_attempts: 5,
        next_attempt_at: null,
        created_at: '2026-12-22T00:00:02.000Z',
        updated_at: '2026-12-22T00:00:02.000Z',
      },
    ];

    const link = {
      link_id: 'link-1',
      tenant: 'tenant-1',
      client_id: 'client-b',
      contact_name_id: 'contact-b',
      entra_tenant_id: 'dir-1',
      entra_object_id: 'obj-1',
      is_active: false,
      link_status: 'pending_reconciliation',
      metadata: { pendingReconciliationTransitionId: 'tr-1' },
    };

    const makeQueryRunner = () => {
      const fn = vi.fn((table: string) => {
        if (table === 'entra_transition_pending_effects') {
          let filters: Record<string, unknown> = {};
          let inFilter: { col: string; vals: unknown[] } | null = null;
          const matches = (row: Record<string, unknown>) => {
            for (const [k, v] of Object.entries(filters)) {
              if (k === 'tenant') continue;
              if (row[k] !== v) return false;
            }
            if (inFilter && !inFilter.vals.includes(row[inFilter.col])) {
              return false;
            }
            return true;
          };
          const chain: any = {
            where: vi.fn((f: Record<string, unknown>) => {
              filters = { ...filters, ...f };
              return chain;
            }),
            andWhere: vi.fn((col: string, val: unknown) => {
              filters[col] = val;
              return chain;
            }),
            whereIn: vi.fn((col: string, vals: unknown[]) => {
              inFilter = { col, vals };
              return chain;
            }),
            orderBy: vi.fn(() => chain),
            limit: vi.fn(() => chain),
            forUpdate: vi.fn(() => chain),
            select: vi.fn(async () => effects.filter(matches).map((r) => ({ ...r }))),
            first: vi.fn(async () => {
              const found = effects.find(matches);
              return found ? { ...found } : undefined;
            }),
            update: vi.fn(async (patch: Record<string, unknown>) => {
              const found = effects.find(matches);
              if (found) {
                Object.assign(found, patch);
                return 1;
              }
              return 0;
            }),
          };
          return withTenantScope(chain);
        }
        if (table === 'entra_contact_links') {
          let filters: Record<string, unknown> = {};
          const matches = () => {
            for (const [k, v] of Object.entries(filters)) {
              if (k === 'tenant') continue;
              if ((link as Record<string, unknown>)[k] !== v) return false;
            }
            return true;
          };
          const chain: any = {
            where: vi.fn((f: Record<string, unknown>) => {
              filters = { ...filters, ...f };
              return chain;
            }),
            andWhere: vi.fn((col: string, val: unknown) => {
              filters[col] = val;
              return chain;
            }),
            forUpdate: vi.fn(() => chain),
            select: vi.fn(async () => (matches() ? [{ ...link }] : [])),
            first: vi.fn(async () => (matches() ? { ...link } : undefined)),
            update: vi.fn(async (patch: Record<string, unknown>) => {
              if (matches()) {
                Object.assign(link, patch);
                return 1;
              }
              return 0;
            }),
          };
          return withTenantScope(chain);
        }
        throw new Error(`Unexpected table ${table}`);
      }) as any;
      fn.raw = vi.fn(async () => ({ rows: [] }));
      fn.fn = { now: vi.fn(() => 'now') };
      fn.transaction = vi.fn(async (cb: (trx: any) => Promise<unknown>) => {
        activeTrxCount += 1;
        try {
          return await cb(fn);
        } finally {
          activeTrxCount -= 1;
        }
      });
      return fn;
    };

    const knexMock = makeQueryRunner();
    let failBlockTwo = true;
    const registry = new EntraTransitionEffectRegistry();
    registry.register({
      effectType: 'block_one',
      plan: () => [],
      execute: async () => {
        handlerObservedOpenTrx.push(activeTrxCount);
        executionOrder.push('block_one');
      },
    });
    registry.register({
      effectType: 'block_two',
      plan: () => [],
      execute: async () => {
        handlerObservedOpenTrx.push(activeTrxCount);
        executionOrder.push('block_two');
        if (failBlockTwo) {
          throw Object.assign(new Error('upstream timeout'), { code: 'UPSTREAM_TIMEOUT' });
        }
      },
    });
    registry.register({
      effectType: 'enable_one',
      plan: () => [],
      execute: async () => {
        handlerObservedOpenTrx.push(activeTrxCount);
        executionOrder.push('enable_one');
      },
    });

    // Pass 1: block_one completes, block_two fails -> link stays pending_reconciliation, enable_one is blocked!
    const pass1 = await drainPendingEntraTransitionEffectsWithDb(knexMock, {
      tenantId: 'tenant-1',
      registry,
      nowMs: Date.parse('2026-12-22T12:00:00.000Z'),
    });
    expect(pass1.completed).toBe(1);
    expect(pass1.failed).toBe(1);
    expect(pass1.linksPromoted).toBe(0);
    expect(pass1.blockedByIncompleteBlockPhase).toBe(1);
    expect(executionOrder).toEqual(['block_one', 'block_two']);
    expect(handlerObservedOpenTrx).toEqual([0, 0]); // NEVER holds DB transaction during handler.execute
    expect(link.is_active).toBe(false);
    expect(link.link_status).toBe('pending_reconciliation');
    expect(effects[1].last_error).toBe('upstream timeout');
    expect(effects[1].last_error_code).toBe('UPSTREAM_TIMEOUT');

    // Pass 2 immediately (within backoff, ignoreBackoff=false): block_two skipped due to backoff, enable still blocked
    failBlockTwo = false;
    const pass2Backoff = await drainPendingEntraTransitionEffectsWithDb(knexMock, {
      tenantId: 'tenant-1',
      registry,
      nowMs: Date.parse('2026-12-22T12:00:05.000Z'),
    });
    expect(pass2Backoff.processed).toBe(0);
    expect(pass2Backoff.skipped).toBe(1);
    expect(pass2Backoff.linksPromoted).toBe(0);
    expect(pass2Backoff.blockedByIncompleteBlockPhase).toBe(1);

    // Pass 3 (explicit recovery with ignoreBackoff=true): block_one NEVER re-runs, block_two completes,
    // link promotes to active, enable_one executes once!
    const pass3 = await drainPendingEntraTransitionEffectsWithDb(knexMock, {
      tenantId: 'tenant-1',
      registry,
      ignoreBackoff: true,
      nowMs: Date.parse('2026-12-22T12:00:10.000Z'),
    });
    expect(pass3.completed).toBe(2);
    expect(pass3.failed).toBe(0);
    expect(pass3.linksPromoted).toBe(1);
    expect(pass3.blockedByIncompleteBlockPhase).toBe(0);
    expect(executionOrder).toEqual(['block_one', 'block_two', 'block_two', 'enable_one']);
    expect(handlerObservedOpenTrx).toEqual([0, 0, 0, 0]);
    expect(link.is_active).toBe(true);
    expect(link.link_status).toBe('active');
  });

  it('projects readable incomplete reconciliations with client names and blockedByIncompleteBlockPhase flag', async () => {
    const joinedRows = [
      {
        effect_id: 'eff-b',
        transition_id: 'tr-1',
        transition_kind: 'transfer',
        link_id: 'link-1',
        managed_tenant_id: 'mt-1',
        entra_tenant_id: 'dir-1',
        entra_object_id: 'obj-1',
        phase: 'block',
        effect_type: 'portal_revoke',
        status: 'failed',
        attempt_count: 2,
        max_attempts: 5,
        last_error: 'session store unreachable',
        last_error_code: 'SESSION_STORE_ERR',
        source_client_id: 'client-a',
        source_client_name: 'Alpha Corp',
        destination_client_id: 'client-b',
        destination_client_name: 'Beta LLC',
        source_contact_name_id: 'c-a',
        destination_contact_name_id: 'c-b',
        snapshot_id: 'snap-1',
        snapshot_revision: 'rev-1',
        sync_run_id: 'run-1',
        payload: { reason: 'transfer' },
        next_attempt_at: '2026-12-22T12:05:00.000Z',
        last_attempted_at: '2026-12-22T12:00:00.000Z',
        created_at: '2026-12-22T11:59:00.000Z',
        updated_at: '2026-12-22T12:00:00.000Z',
        link_status: 'pending_reconciliation',
        link_is_active: false,
      },
      {
        effect_id: 'eff-e',
        transition_id: 'tr-1',
        transition_kind: 'transfer',
        link_id: 'link-1',
        managed_tenant_id: 'mt-1',
        entra_tenant_id: 'dir-1',
        entra_object_id: 'obj-1',
        phase: 'enable',
        effect_type: 'portal_enable',
        status: 'pending',
        attempt_count: 0,
        max_attempts: 5,
        last_error: null,
        last_error_code: null,
        source_client_id: 'client-a',
        source_client_name: 'Alpha Corp',
        destination_client_id: 'client-b',
        destination_client_name: 'Beta LLC',
        source_contact_name_id: 'c-a',
        destination_contact_name_id: 'c-b',
        snapshot_id: 'snap-1',
        snapshot_revision: 'rev-1',
        sync_run_id: 'run-1',
        payload: {},
        next_attempt_at: null,
        last_attempted_at: null,
        created_at: '2026-12-22T11:59:00.000Z',
        updated_at: '2026-12-22T11:59:00.000Z',
        link_status: 'pending_reconciliation',
        link_is_active: false,
      },
    ];

    const knexMock = Object.assign(
      vi.fn((table: string) => {
        if (table === 'entra_managed_tenants') {
          return withTenantScope({
            where: vi.fn(() => ({
              first: vi.fn(async () => ({ entra_tenant_id: 'dir-1' })),
            })),
          });
        }
        if (table.startsWith('entra_transition_pending_effects')) {
          const chain: any = {
            where: vi.fn(() => chain),
            whereIn: vi.fn(() => chain),
            andWhere: vi.fn(() => chain),
            leftJoin: vi.fn(() => chain),
            join: vi.fn(() => chain),
            select: vi.fn(() => chain),
            orderBy: vi.fn(() => chain),
            limit: vi.fn(() => chain),
            then: (resolve: (v: unknown) => unknown) =>
              Promise.resolve(
                table.includes(' as ')
                  ? joinedRows
                  : [{ entra_tenant_id: 'dir-1', entra_object_id: 'obj-1' }]
              ).then(resolve),
          };
          return withTenantScope(chain);
        }
        if (table.startsWith('entra_contact_links')) {
          const chain: any = {
            where: vi.fn(() => chain),
            andWhere: vi.fn(() => chain),
            whereRaw: vi.fn(() => chain),
            leftJoin: vi.fn(() => chain),
            join: vi.fn(() => chain),
            select: vi.fn(() => chain),
            orderBy: vi.fn(() => chain),
            limit: vi.fn(() => chain),
            then: (resolve: (v: unknown) => unknown) => Promise.resolve([]).then(resolve),
          };
          return withTenantScope(chain);
        }
        if (table.startsWith('entra_legacy_co_managed_seat_reviews')) {
          const chain: any = {
            where: vi.fn(() => chain),
            whereIn: vi.fn(() => chain),
            andWhere: vi.fn(() => chain),
            leftJoin: vi.fn(() => chain),
            join: vi.fn(() => chain),
            select: vi.fn(() => chain),
            orderBy: vi.fn(() => chain),
            limit: vi.fn(() => chain),
            then: (resolve: (v: unknown) => unknown) => Promise.resolve([]).then(resolve),
          };
          return withTenantScope(chain);
        }
        throw new Error(`Unexpected table ${table}`);
      }),
      { raw: vi.fn() }
    ) as any;

    const list = await listIncompleteEntraTransitionReconciliationsWithDb(knexMock, {
      tenantId: 'tenant-1',
      managedTenantId: 'mt-1',
    });

    expect(list).toHaveLength(2);
    expect(list[0]).toMatchObject({
      effectId: 'eff-b',
      phase: 'block',
      status: 'failed',
      sourceClientName: 'Alpha Corp',
      destinationClientName: 'Beta LLC',
      linkStatus: 'pending_reconciliation',
      linkIsActive: false,
      blockedByIncompleteBlockPhase: false,
    });
    expect(list[1]).toMatchObject({
      effectId: 'eff-e',
      phase: 'enable',
      status: 'pending',
      sourceClientName: 'Alpha Corp',
      destinationClientName: 'Beta LLC',
      blockedByIncompleteBlockPhase: true,
    });
  });

  it('re-evaluates on stale errors with fresh snapshot reload and throws EntraStaleDirectorySyncExhaustedError when bounded retries exhaust', async () => {
    const loadContext = vi.fn(async (attempt: number) => ({
      tenantId: 'tenant-1',
      managedTenantId: 'mt-1',
      entraTenantId: 'dir-1',
      displayName: 'Shared Dir',
      primaryDomain: 'shared.test',
      mappings: [
        {
          mappingId: 'map-a',
          managedTenantId: 'mt-1',
          entraTenantId: 'dir-1',
          clientId: 'client-a',
          revision: attempt + 1,
          partitionCriteria: null,
          resolverPartitionCriteria: null,
          deactivateExcludedContactsOverride: null,
          effectiveDeactivateExcludedContacts: true,
        },
      ],
      effectiveFilterConfig: EMPTY_ENTRA_USER_FILTER_CONFIG,
      fieldSyncConfig: {},
      deactivateOnEntitlementRemoval: true,
      priorLinks: [],
      openConflictObjectIds: [],
    }));

    const collectSnapshot = vi.fn(async (_ctx, attempt: number) =>
      makeSnapshot({ snapshotId: `snap-${attempt}`, revision: `rev-${attempt}` })
    );
    const drainPendingEffects = vi.fn(async () => ({
      processed: 0,
      completed: 0,
      failed: 0,
      skipped: 0,
      linksPromoted: 0,
      blockedByIncompleteBlockPhase: 0,
      outcomes: [],
    }));

    // Converges on attempt 1 after STALE_SIBLING_MAPPINGS on attempt 0
    const applyConverge = vi.fn(async (_ctx, _plan, attempt: number) => {
      if (attempt === 0) {
        throw new EntraContactLinkGuardError('STALE_SIBLING_MAPPINGS', 'sibling changed');
      }
      return { ok: true, attempt };
    });

    const ok = await executeManagedDirectorySyncWithReevaluation({
      tenantId: 'tenant-1',
      managedTenantId: 'mt-1',
      maxReevaluations: 2,
      loadContext,
      collectSnapshot,
      drainPendingEffects,
      applyPlan: applyConverge,
    });

    expect(ok.attempts).toBe(2);
    expect(ok.reevaluations).toBe(1);
    expect(ok.staleErrorCodesEncountered).toEqual(['STALE_SIBLING_MAPPINGS']);
    expect(ok.result).toEqual({ ok: true, attempt: 1 });
    expect(collectSnapshot).toHaveBeenCalledTimes(2);
    // Drains before_plan on attempt 0, before_plan again on retry attempt 1, and after_apply on attempt 1
    expect(drainPendingEffects).toHaveBeenCalledTimes(3);
    expect(drainPendingEffects.mock.calls).toEqual([
      ['before_plan', 0],
      ['before_plan', 1],
      ['after_apply', 1],
    ]);

    // Bounded exhaustion surfaces retryable EntraStaleDirectorySyncExhaustedError
    const alwaysStale = vi.fn(async () => {
      throw new EntraContactLinkGuardError('STALE_SNAPSHOT', 'too old');
    });
    try {
      await executeManagedDirectorySyncWithReevaluation({
        tenantId: 'tenant-1',
        managedTenantId: 'mt-1',
        maxReevaluations: 2,
        loadContext,
        collectSnapshot,
        applyPlan: alwaysStale,
      });
      expect.unreachable('should have thrown EntraStaleDirectorySyncExhaustedError');
    } catch (error) {
      expect(isEntraStaleDirectorySyncExhaustedError(error)).toBe(true);
      expect(error).toBeInstanceOf(EntraStaleDirectorySyncExhaustedError);
      expect((error as EntraStaleDirectorySyncExhaustedError).attempts).toBe(3);
      expect((error as EntraStaleDirectorySyncExhaustedError).lastStaleErrorCode).toBe(
        'STALE_SNAPSHOT'
      );
    }

    // dryRun=true never drains pending effects
    const dryDrain = vi.fn();
    await executeManagedDirectorySyncWithReevaluation({
      tenantId: 'tenant-1',
      managedTenantId: 'mt-1',
      dryRun: true,
      loadContext,
      collectSnapshot,
      drainPendingEffects: dryDrain,
      applyPlan: async () => 'dry-ok',
    });
    expect(dryDrain).not.toHaveBeenCalled();

    // PENDING_RECONCILIATION is NOT re-evaluated as stale
    const pendingApply = vi.fn(async () => {
      throw new EntraContactLinkGuardError('PENDING_RECONCILIATION', 'recovery pending');
    });
    await expect(
      executeManagedDirectorySyncWithReevaluation({
        tenantId: 'tenant-1',
        managedTenantId: 'mt-1',
        maxReevaluations: 2,
        loadContext,
        collectSnapshot,
        applyPlan: pendingApply,
      })
    ).rejects.toMatchObject({ code: 'PENDING_RECONCILIATION' });
    expect(pendingApply).toHaveBeenCalledTimes(1);
  });

  it('protects active in_progress effects within lease and reclaims crashed in_progress effects after inProgressLeaseMs', async () => {
    const executed: string[] = [];
    const effects: Array<Record<string, unknown>> = [
      {
        effect_id: 'eff-crashed-block',
        tenant: 'tenant-1',
        transition_id: 'tr-crash',
        link_id: 'link-crash',
        managed_tenant_id: 'mt-1',
        entra_tenant_id: 'dir-1',
        entra_object_id: 'obj-crash',
        transition_kind: 'transfer',
        effect_type: 'block_crashed',
        phase: 'block',
        dedupe_key: 'k-crash-block',
        payload: {},
        status: 'in_progress',
        attempt_count: 1,
        max_attempts: 5,
        next_attempt_at: null,
        last_attempted_at: '2026-12-22T12:00:00.000Z',
        created_at: '2026-12-22T11:59:00.000Z',
        updated_at: '2026-12-22T12:00:00.000Z',
      },
      {
        effect_id: 'eff-crashed-enable',
        tenant: 'tenant-1',
        transition_id: 'tr-crash',
        link_id: 'link-crash',
        managed_tenant_id: 'mt-1',
        entra_tenant_id: 'dir-1',
        entra_object_id: 'obj-crash',
        transition_kind: 'transfer',
        effect_type: 'enable_after_crash',
        phase: 'enable',
        dedupe_key: 'k-crash-enable',
        payload: {},
        status: 'pending',
        attempt_count: 0,
        max_attempts: 5,
        next_attempt_at: null,
        last_attempted_at: null,
        created_at: '2026-12-22T11:59:01.000Z',
        updated_at: '2026-12-22T11:59:01.000Z',
      },
      {
        effect_id: 'eff-exhausted-inprogress',
        tenant: 'tenant-1',
        transition_id: 'tr-ex',
        link_id: 'link-ex',
        managed_tenant_id: 'mt-1',
        entra_tenant_id: 'dir-1',
        entra_object_id: 'obj-exhausted',
        transition_kind: 'transfer',
        effect_type: 'block_crashed',
        phase: 'block',
        dedupe_key: 'k-exhausted',
        payload: {},
        status: 'in_progress',
        attempt_count: 5,
        max_attempts: 5,
        next_attempt_at: null,
        last_attempted_at: '2026-12-22T11:00:00.000Z',
        created_at: '2026-12-22T10:59:00.000Z',
        updated_at: '2026-12-22T11:00:00.000Z',
      },
    ];

    const links: Array<Record<string, unknown>> = [
      {
        link_id: 'link-crash',
        tenant: 'tenant-1',
        client_id: 'client-b',
        contact_name_id: 'contact-b',
        entra_tenant_id: 'dir-1',
        entra_object_id: 'obj-crash',
        is_active: false,
        link_status: 'pending_reconciliation',
        metadata: { pendingReconciliationTransitionId: 'tr-crash' },
      },
    ];

    const knexMock: any = vi.fn((table: string) => {
      if (table === 'entra_managed_tenants') {
        return withTenantScope({
          where: vi.fn(() => ({
            first: vi.fn(async () => ({ entra_tenant_id: 'dir-1' })),
          })),
        });
      }
      if (table === 'entra_transition_pending_effects') {
        let filters: Record<string, unknown> = {};
        let inFilter: { col: string; vals: unknown[] } | null = null;
        const matches = (row: Record<string, unknown>) => {
          for (const [k, v] of Object.entries(filters)) {
            if (k === 'tenant') continue;
            if (row[k] !== v) return false;
          }
          if (inFilter && !inFilter.vals.includes(row[inFilter.col])) return false;
          return true;
        };
        const chain: any = {
          where: vi.fn((f: Record<string, unknown>) => {
            filters = { ...filters, ...f };
            return chain;
          }),
          andWhere: vi.fn((col: string, val: unknown) => {
            filters[col] = val;
            return chain;
          }),
          whereIn: vi.fn((col: string, vals: unknown[]) => {
            inFilter = { col, vals };
            return chain;
          }),
          orderBy: vi.fn(() => chain),
          limit: vi.fn(() => chain),
          forUpdate: vi.fn(() => chain),
          select: vi.fn(async () => effects.filter(matches).map((r) => ({ ...r }))),
          first: vi.fn(async () => {
            const found = effects.find(matches);
            return found ? { ...found } : undefined;
          }),
          update: vi.fn(async (patch: Record<string, unknown>) => {
            const found = effects.find(matches);
            if (found) {
              Object.assign(found, patch);
              return 1;
            }
            return 0;
          }),
        };
        return withTenantScope(chain);
      }
      if (table === 'entra_contact_links') {
        let filters: Record<string, unknown> = {};
        const matches = (row: Record<string, unknown>) => {
          for (const [k, v] of Object.entries(filters)) {
            if (k === 'tenant') continue;
            if (row[k] !== v) return false;
          }
          return true;
        };
        const chain: any = {
          where: vi.fn((f: Record<string, unknown>) => {
            filters = { ...filters, ...f };
            return chain;
          }),
          andWhere: vi.fn((col: string, val: unknown) => {
            filters[col] = val;
            return chain;
          }),
          whereRaw: vi.fn(() => chain),
          forUpdate: vi.fn(() => chain),
          select: vi.fn(async () => links.filter(matches).map((r) => ({ ...r }))),
          first: vi.fn(async () => {
            const found = links.find(matches);
            return found ? { ...found } : undefined;
          }),
          update: vi.fn(async (patch: Record<string, unknown>) => {
            const found = links.find(matches);
            if (found) {
              Object.assign(found, patch);
              return 1;
            }
            return 0;
          }),
        };
        return withTenantScope(chain);
      }
      throw new Error(`Unexpected table ${table}`);
    });
    knexMock.raw = vi.fn(async () => ({ rows: [] }));
    knexMock.fn = { now: vi.fn(() => 'now') };
    knexMock.transaction = vi.fn(async (cb: (trx: any) => Promise<unknown>) => cb(knexMock));

    const registry = new EntraTransitionEffectRegistry();
    registry.register({
      effectType: 'block_crashed',
      plan: () => [],
      execute: async (e) => {
        executed.push(`block:${e.effectId}`);
      },
    });
    registry.register({
      effectType: 'enable_after_crash',
      plan: () => [],
      execute: async (e) => {
        executed.push(`enable:${e.effectId}`);
      },
    });

    // 1. Within lease (2 min after last_attempted_at with 5 min lease): active in_progress is NOT double-claimed
    const withinLease = await drainPendingEntraTransitionEffectsWithDb(knexMock, {
      tenantId: 'tenant-1',
      managedTenantId: 'mt-1',
      registry,
      inProgressLeaseMs: 5 * 60_000,
      nowMs: Date.parse('2026-12-22T12:02:00.000Z'),
    });
    expect(withinLease.processed).toBe(0);
    expect(withinLease.skipped).toBe(2); // active in_progress + exhausted in_progress
    expect(withinLease.linksPromoted).toBe(0);
    expect(withinLease.blockedByIncompleteBlockPhase).toBe(1);
    expect(executed).toEqual([]);
    expect(links[0].link_status).toBe('pending_reconciliation');

    // 2. After lease expiry (6 min after last_attempted_at): stranded block effect IS reclaimed,
    //    link promotes to active, enable runs once; exhausted effect (attemptCount === maxAttempts) stays skipped.
    const afterLease = await drainPendingEntraTransitionEffectsWithDb(knexMock, {
      tenantId: 'tenant-1',
      managedTenantId: 'mt-1',
      registry,
      inProgressLeaseMs: 5 * 60_000,
      nowMs: Date.parse('2026-12-22T12:06:00.000Z'),
    });
    expect(afterLease.processed).toBe(2);
    expect(afterLease.completed).toBe(2);
    expect(afterLease.skipped).toBe(1); // exhausted row remains skipped
    expect(afterLease.linksPromoted).toBe(1);
    expect(executed).toEqual(['block:eff-crashed-block', 'enable:eff-crashed-enable']);
    expect(effects[0].attempt_count).toBe(2);
    expect(effects[0].status).toBe('completed');
    expect(effects[2].status).toBe('in_progress');
    expect(links[0].is_active).toBe(true);
    expect(links[0].link_status).toBe('active');
  });

  it('scopes pending_reconciliation link scans by managedTenantId and transitionId so draining M1 never promotes M2 or unrelated transitions', async () => {
    const links: Array<Record<string, unknown>> = [
      {
        link_id: 'link-m1-t1',
        tenant: 'tenant-1',
        client_id: 'client-1',
        contact_name_id: 'contact-1',
        entra_tenant_id: 'dir-m1',
        entra_object_id: 'obj-1',
        is_active: false,
        link_status: 'pending_reconciliation',
        metadata: { pendingReconciliationTransitionId: 'tr-1' },
      },
      {
        link_id: 'link-m1-t2',
        tenant: 'tenant-1',
        client_id: 'client-1',
        contact_name_id: 'contact-2',
        entra_tenant_id: 'dir-m1',
        entra_object_id: 'obj-2',
        is_active: false,
        link_status: 'pending_reconciliation',
        metadata: { pendingReconciliationTransitionId: 'tr-2' },
      },
      {
        link_id: 'link-m2-t3',
        tenant: 'tenant-1',
        client_id: 'client-2',
        contact_name_id: 'contact-3',
        entra_tenant_id: 'dir-m2',
        entra_object_id: 'obj-3',
        is_active: false,
        link_status: 'pending_reconciliation',
        metadata: { pendingReconciliationTransitionId: 'tr-3' },
      },
    ];

    const knexMock: any = vi.fn((table: string) => {
      if (table === 'entra_managed_tenants') {
        let managedId: unknown;
        const chain: any = {
          where: vi.fn((f: Record<string, unknown>) => {
            managedId = f.managed_tenant_id;
            return chain;
          }),
          first: vi.fn(async () =>
            managedId === 'mt-1'
              ? { entra_tenant_id: 'dir-m1' }
              : managedId === 'mt-2'
                ? { entra_tenant_id: 'dir-m2' }
                : undefined
          ),
        };
        return withTenantScope(chain);
      }
      if (table === 'entra_transition_pending_effects') {
        const chain: any = {
          where: vi.fn(() => chain),
          andWhere: vi.fn(() => chain),
          whereIn: vi.fn(() => chain),
          orderBy: vi.fn(() => chain),
          limit: vi.fn(() => chain),
          select: vi.fn(async () => []),
          first: vi.fn(async () => undefined),
        };
        return withTenantScope(chain);
      }
      if (table === 'entra_contact_links') {
        let filters: Record<string, unknown> = {};
        let transitionFilter: string | null = null;
        const matches = (row: Record<string, unknown>) => {
          for (const [k, v] of Object.entries(filters)) {
            if (k === 'tenant') continue;
            if (row[k] !== v) return false;
          }
          if (transitionFilter) {
            const meta = row.metadata as Record<string, unknown> | undefined;
            if (meta?.pendingReconciliationTransitionId !== transitionFilter) return false;
          }
          return true;
        };
        const chain: any = {
          where: vi.fn((f: Record<string, unknown>) => {
            filters = { ...filters, ...f };
            return chain;
          }),
          andWhere: vi.fn((col: string, val: unknown) => {
            filters[col] = val;
            return chain;
          }),
          whereRaw: vi.fn((_sql: string, args: unknown[]) => {
            if (Array.isArray(args) && args.length === 1) {
              transitionFilter = String(args[0]);
            }
            return chain;
          }),
          forUpdate: vi.fn(() => chain),
          select: vi.fn(async () => links.filter(matches).map((r) => ({ ...r }))),
          first: vi.fn(async () => {
            const found = links.find(matches);
            return found ? { ...found } : undefined;
          }),
          update: vi.fn(async (patch: Record<string, unknown>) => {
            const found = links.find(matches);
            if (found) {
              Object.assign(found, patch);
              return 1;
            }
            return 0;
          }),
        };
        return withTenantScope(chain);
      }
      throw new Error(`Unexpected table ${table}`);
    });
    knexMock.raw = vi.fn(async () => ({ rows: [] }));
    knexMock.fn = { now: vi.fn(() => 'now') };
    knexMock.transaction = vi.fn(async (cb: (trx: any) => Promise<unknown>) => cb(knexMock));

    // Drain scoped to mt-1 + tr-1: ONLY link-m1-t1 promotes; link-m1-t2 and link-m2-t3 stay pending!
    const scopedByTransition = await drainPendingEntraTransitionEffectsWithDb(knexMock, {
      tenantId: 'tenant-1',
      managedTenantId: 'mt-1',
      transitionId: 'tr-1',
    });
    expect(scopedByTransition.linksPromoted).toBe(1);
    expect(links[0].link_status).toBe('active');
    expect(links[1].link_status).toBe('pending_reconciliation');
    expect(links[2].link_status).toBe('pending_reconciliation');

    // Drain scoped to mt-1 (without transitionId): promotes link-m1-t2, STILL leaves link-m2-t3 untouched!
    const scopedByManagedTenant = await drainPendingEntraTransitionEffectsWithDb(knexMock, {
      tenantId: 'tenant-1',
      managedTenantId: 'mt-1',
    });
    expect(scopedByManagedTenant.linksPromoted).toBe(1);
    expect(links[1].link_status).toBe('active');
    expect(links[2].link_status).toBe('pending_reconciliation');

    // Conflicting (managedTenantId: mt-1, entraTenantId: dir-m2) intersection is empty -> promotes 0 links!
    const conflicting = await drainPendingEntraTransitionEffectsWithDb(knexMock, {
      tenantId: 'tenant-1',
      managedTenantId: 'mt-1',
      entraTenantId: 'dir-m2',
    });
    expect(conflicting).toEqual({
      processed: 0,
      completed: 0,
      failed: 0,
      skipped: 0,
      linksPromoted: 0,
      blockedByIncompleteBlockPhase: 0,
      outcomes: [],
    });
    expect(links[2].link_status).toBe('pending_reconciliation');
  });

  it('fences effect completion and failure after lease loss, records claim-time timestamps, and defers link promotion until enable succeeds', async () => {
    const effects: Array<Record<string, unknown>> = [
      {
        effect_id: 'eff-block',
        tenant: 'tenant-1',
        transition_id: 'tr-lease',
        link_id: 'link-lease',
        managed_tenant_id: 'mt-1',
        entra_tenant_id: 'dir-1',
        entra_object_id: 'obj-lease',
        transition_kind: 'transfer',
        effect_type: 'block_slow',
        phase: 'block',
        dedupe_key: 'k-lease-block',
        payload: {},
        status: 'pending',
        attempt_count: 0,
        max_attempts: 5,
        next_attempt_at: null,
        last_attempted_at: null,
        created_at: '2026-12-22T12:00:00.000Z',
        updated_at: '2026-12-22T12:00:00.000Z',
      },
      {
        effect_id: 'eff-enable',
        tenant: 'tenant-1',
        transition_id: 'tr-lease',
        link_id: 'link-lease',
        managed_tenant_id: 'mt-1',
        entra_tenant_id: 'dir-1',
        entra_object_id: 'obj-lease',
        transition_kind: 'transfer',
        effect_type: 'enable_flaky',
        phase: 'enable',
        dedupe_key: 'k-lease-enable',
        payload: {},
        status: 'pending',
        attempt_count: 0,
        max_attempts: 5,
        next_attempt_at: null,
        last_attempted_at: null,
        created_at: '2026-12-22T12:00:01.000Z',
        updated_at: '2026-12-22T12:00:01.000Z',
      },
    ];
    const link: Record<string, unknown> = {
      link_id: 'link-lease',
      tenant: 'tenant-1',
      client_id: 'client-b',
      contact_name_id: 'contact-b',
      entra_tenant_id: 'dir-1',
      entra_object_id: 'obj-lease',
      is_active: false,
      link_status: 'pending_reconciliation',
      metadata: { pendingReconciliationTransitionId: 'tr-lease' },
    };

    const knexMock: any = vi.fn((table: string) => {
      if (table === 'entra_transition_pending_effects') {
        let filters: Record<string, unknown> = {};
        let inFilter: { col: string; vals: unknown[] } | null = null;
        const matches = (row: Record<string, unknown>) => {
          for (const [k, v] of Object.entries(filters)) {
            if (k === 'tenant') continue;
            if (row[k] !== v) return false;
          }
          if (inFilter && !inFilter.vals.includes(row[inFilter.col])) return false;
          return true;
        };
        const chain: any = {
          where: vi.fn((f: Record<string, unknown>) => {
            filters = { ...filters, ...f };
            return chain;
          }),
          andWhere: vi.fn((col: string, val: unknown) => {
            filters[col] = val;
            return chain;
          }),
          whereIn: vi.fn((col: string, vals: unknown[]) => {
            inFilter = { col, vals };
            return chain;
          }),
          orderBy: vi.fn(() => chain),
          limit: vi.fn(() => chain),
          forUpdate: vi.fn(() => chain),
          select: vi.fn(async () => effects.filter(matches).map((r) => ({ ...r }))),
          first: vi.fn(async () => {
            const found = effects.find(matches);
            return found ? { ...found } : undefined;
          }),
          update: vi.fn(async (patch: Record<string, unknown>) => {
            const found = effects.find(matches);
            if (found) {
              Object.assign(found, patch);
              return 1;
            }
            return 0;
          }),
        };
        return withTenantScope(chain);
      }
      if (table === 'entra_contact_links') {
        let filters: Record<string, unknown> = {};
        const matches = () => {
          for (const [k, v] of Object.entries(filters)) {
            if (k === 'tenant') continue;
            if (link[k] !== v) return false;
          }
          return true;
        };
        const chain: any = {
          where: vi.fn((f: Record<string, unknown>) => {
            filters = { ...filters, ...f };
            return chain;
          }),
          andWhere: vi.fn((col: string, val: unknown) => {
            filters[col] = val;
            return chain;
          }),
          forUpdate: vi.fn(() => chain),
          select: vi.fn(async () => (matches() ? [{ ...link }] : [])),
          first: vi.fn(async () => (matches() ? { ...link } : undefined)),
          update: vi.fn(async (patch: Record<string, unknown>) => {
            if (matches()) {
              Object.assign(link, patch);
              return 1;
            }
            return 0;
          }),
        };
        return withTenantScope(chain);
      }
      throw new Error(`Unexpected table ${table}`);
    });
    knexMock.raw = vi.fn(async () => ({ rows: [] }));
    knexMock.fn = { now: vi.fn(() => 'now') };
    knexMock.transaction = vi.fn(async (cb: (trx: any) => Promise<unknown>) => cb(knexMock));

    let blockExecutions = 0;
    let failEnable = true;
    let releaseAttempt1!: () => void;
    const attempt1Started = new Promise<void>((resolve) => {
      releaseAttempt1 = resolve;
    });
    let continueAttempt1!: () => void;
    const attempt1CanFinish = new Promise<void>((resolve) => {
      continueAttempt1 = resolve;
    });

    const registry = new EntraTransitionEffectRegistry();
    registry.register({
      effectType: 'block_slow',
      plan: () => [],
      execute: async (eff) => {
        blockExecutions += 1;
        if (eff.attemptCount === 1) {
          releaseAttempt1();
          await attempt1CanFinish;
          throw new Error('stale attempt 1 timed out late');
        }
      },
    });
    registry.register({
      effectType: 'enable_flaky',
      plan: () => [],
      execute: async () => {
        if (failEnable) {
          throw Object.assign(new Error('enable failed'), { code: 'ENABLE_ERR' });
        }
      },
    });

    // Worker 1 starts attempt 1 on eff-block at T=12:00:00Z and stalls mid-execute.
    const worker1Promise = drainPendingEntraTransitionEffectsWithDb(knexMock, {
      tenantId: 'tenant-1',
      registry,
      inProgressLeaseMs: 60_000,
      nowMs: Date.parse('2026-12-22T12:00:00.000Z'),
    });
    await attempt1Started;
    expect(effects[0].status).toBe('in_progress');
    expect(effects[0].attempt_count).toBe(1);

    // Worker 2 reclaims eff-block after lease expiry at T=12:02:00Z and completes block,
    // while enable fails -> link MUST remain pending_reconciliation (NOT promoted prematurely!).
    const worker2 = await drainPendingEntraTransitionEffectsWithDb(knexMock, {
      tenantId: 'tenant-1',
      registry,
      inProgressLeaseMs: 60_000,
      nowMs: Date.parse('2026-12-22T12:02:00.000Z'),
    });
    expect(worker2.completed).toBe(1);
    expect(worker2.failed).toBe(1);
    expect(worker2.linksPromoted).toBe(0);
    expect(effects[0].status).toBe('completed');
    expect(effects[0].attempt_count).toBe(2);
    expect(effects[1].status).toBe('failed');
    expect(link.is_active).toBe(false);
    expect(link.link_status).toBe('pending_reconciliation');

    // Now stalled Worker 1 wakes up and throws -> fenced out! Cannot flip completed eff-block back to failed!
    continueAttempt1();
    const worker1 = await worker1Promise;
    expect(effects[0].status).toBe('completed');
    expect(effects[0].attempt_count).toBe(2);
    expect(effects[0].last_error).toBeNull();
    expect(worker1.outcomes.find((o) => o.effectId === 'eff-block')).toMatchObject({
      status: 'skipped',
      errorCode: 'STALE_EFFECT_LEASE',
      attemptCount: 1,
    });
    expect(blockExecutions).toBe(2);

    // Worker 3 retries enable -> succeeds -> NOW link promotes to active!
    failEnable = false;
    const worker3 = await drainPendingEntraTransitionEffectsWithDb(knexMock, {
      tenantId: 'tenant-1',
      registry,
      ignoreBackoff: true,
      nowMs: Date.parse('2026-12-22T12:03:00.000Z'),
    });
    expect(worker3.completed).toBe(1);
    expect(worker3.linksPromoted).toBe(1);
    expect(link.is_active).toBe(true);
    expect(link.link_status).toBe('active');
  });

  it('refuses transition-scoped promotion when pending_reconciliation link lacks pendingReconciliationTransitionId metadata', async () => {
    const effects: Array<Record<string, unknown>> = [
      {
        effect_id: 'eff-tr-only',
        tenant: 'tenant-1',
        transition_id: 'tr-scoped',
        link_id: 'link-no-marker',
        managed_tenant_id: 'mt-1',
        entra_tenant_id: 'dir-1',
        entra_object_id: 'obj-no-marker',
        transition_kind: 'transfer',
        effect_type: 'noop_block',
        phase: 'block',
        dedupe_key: 'k-tr-only',
        payload: {},
        status: 'pending',
        attempt_count: 0,
        max_attempts: 5,
        next_attempt_at: null,
        last_attempted_at: null,
        created_at: '2026-12-22T12:00:00.000Z',
        updated_at: '2026-12-22T12:00:00.000Z',
      },
    ];
    const link: Record<string, unknown> = {
      link_id: 'link-no-marker',
      tenant: 'tenant-1',
      client_id: 'client-b',
      contact_name_id: 'contact-b',
      entra_tenant_id: 'dir-1',
      entra_object_id: 'obj-no-marker',
      is_active: false,
      link_status: 'pending_reconciliation',
      metadata: {}, // missing pendingReconciliationTransitionId!
    };

    const knexMock: any = vi.fn((table: string) => {
      if (table === 'entra_transition_pending_effects') {
        let filters: Record<string, unknown> = {};
        let inFilter: { col: string; vals: unknown[] } | null = null;
        const matches = (row: Record<string, unknown>) => {
          for (const [k, v] of Object.entries(filters)) {
            if (k === 'tenant') continue;
            if (row[k] !== v) return false;
          }
          if (inFilter && !inFilter.vals.includes(row[inFilter.col])) return false;
          return true;
        };
        const chain: any = {
          where: vi.fn((f: Record<string, unknown>) => {
            filters = { ...filters, ...f };
            return chain;
          }),
          andWhere: vi.fn((col: string, val: unknown) => {
            filters[col] = val;
            return chain;
          }),
          whereIn: vi.fn((col: string, vals: unknown[]) => {
            inFilter = { col, vals };
            return chain;
          }),
          orderBy: vi.fn(() => chain),
          limit: vi.fn(() => chain),
          forUpdate: vi.fn(() => chain),
          select: vi.fn(async () => effects.filter(matches).map((r) => ({ ...r }))),
          first: vi.fn(async () => {
            const found = effects.find(matches);
            return found ? { ...found } : undefined;
          }),
          update: vi.fn(async (patch: Record<string, unknown>) => {
            const found = effects.find(matches);
            if (found) {
              Object.assign(found, patch);
              return 1;
            }
            return 0;
          }),
        };
        return withTenantScope(chain);
      }
      if (table === 'entra_contact_links') {
        let filters: Record<string, unknown> = {};
        let transitionFilter: string | null = null;
        const matches = () => {
          for (const [k, v] of Object.entries(filters)) {
            if (k === 'tenant') continue;
            if (link[k] !== v) return false;
          }
          if (transitionFilter) {
            const meta = link.metadata as Record<string, unknown> | undefined;
            if (meta?.pendingReconciliationTransitionId !== transitionFilter) return false;
          }
          return true;
        };
        const chain: any = {
          where: vi.fn((f: Record<string, unknown>) => {
            filters = { ...filters, ...f };
            return chain;
          }),
          andWhere: vi.fn((col: string, val: unknown) => {
            filters[col] = val;
            return chain;
          }),
          whereRaw: vi.fn((_sql: string, args: unknown[]) => {
            if (Array.isArray(args) && args.length === 1) transitionFilter = String(args[0]);
            return chain;
          }),
          forUpdate: vi.fn(() => chain),
          select: vi.fn(async () => (matches() ? [{ ...link }] : [])),
          first: vi.fn(async () => (matches() ? { ...link } : undefined)),
          update: vi.fn(async (patch: Record<string, unknown>) => {
            if (matches()) {
              Object.assign(link, patch);
              return 1;
            }
            return 0;
          }),
        };
        return withTenantScope(chain);
      }
      throw new Error(`Unexpected table ${table}`);
    });
    knexMock.raw = vi.fn(async () => ({ rows: [] }));
    knexMock.fn = { now: vi.fn(() => 'now') };
    knexMock.transaction = vi.fn(async (cb: (trx: any) => Promise<unknown>) => cb(knexMock));

    const registry = new EntraTransitionEffectRegistry();
    registry.register({
      effectType: 'noop_block',
      plan: () => [],
      execute: async () => {},
    });

    const drained = await drainPendingEntraTransitionEffectsWithDb(knexMock, {
      tenantId: 'tenant-1',
      transitionId: 'tr-scoped',
      registry,
    });
    expect(drained.completed).toBe(1);
    expect(drained.linksPromoted).toBe(0);
    expect(link.link_status).toBe('pending_reconciliation');
    expect(link.is_active).toBe(false);
  });

  it('records last_attempted_at at actual claim time (not drain start) when nowMs is omitted, and surfaces stuck pre-crash pending links in listIncompleteEntraTransitionReconciliationsWithDb', async () => {
    const claimedTimestamps: string[] = [];
    const effects: Array<Record<string, unknown>> = [
      {
        effect_id: 'eff-t1',
        tenant: 'tenant-1',
        transition_id: 'tr-clk',
        link_id: null,
        managed_tenant_id: 'mt-1',
        entra_tenant_id: 'dir-1',
        entra_object_id: 'obj-clk',
        transition_kind: 'transfer',
        effect_type: 'slow_block',
        phase: 'block',
        dedupe_key: 'k-clk-1',
        payload: {},
        status: 'pending',
        attempt_count: 0,
        max_attempts: 5,
        next_attempt_at: null,
        last_attempted_at: null,
        created_at: '2026-12-22T12:00:00.000Z',
        updated_at: '2026-12-22T12:00:00.000Z',
      },
      {
        effect_id: 'eff-t2',
        tenant: 'tenant-1',
        transition_id: 'tr-clk',
        link_id: null,
        managed_tenant_id: 'mt-1',
        entra_tenant_id: 'dir-1',
        entra_object_id: 'obj-clk',
        transition_kind: 'transfer',
        effect_type: 'fast_enable',
        phase: 'enable',
        dedupe_key: 'k-clk-2',
        payload: {},
        status: 'pending',
        attempt_count: 0,
        max_attempts: 5,
        next_attempt_at: null,
        last_attempted_at: null,
        created_at: '2026-12-22T12:00:01.000Z',
        updated_at: '2026-12-22T12:00:01.000Z',
      },
    ];

    let fakeNow = Date.parse('2026-12-22T15:00:00.000Z');
    const dateNowSpy = vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);

    try {
      const knexMock: any = vi.fn((table: string) => {
        if (table === 'entra_transition_pending_effects') {
          let filters: Record<string, unknown> = {};
          let inFilter: { col: string; vals: unknown[] } | null = null;
          const matches = (row: Record<string, unknown>) => {
            for (const [k, v] of Object.entries(filters)) {
              if (k === 'tenant') continue;
              if (row[k] !== v) return false;
            }
            if (inFilter && !inFilter.vals.includes(row[inFilter.col])) return false;
            return true;
          };
          const chain: any = {
            where: vi.fn((f: Record<string, unknown>) => {
              filters = { ...filters, ...f };
              return chain;
            }),
            andWhere: vi.fn((col: string, val: unknown) => {
              filters[col] = val;
              return chain;
            }),
            whereIn: vi.fn((col: string, vals: unknown[]) => {
              inFilter = { col, vals };
              return chain;
            }),
            orderBy: vi.fn(() => chain),
            limit: vi.fn(() => chain),
            forUpdate: vi.fn(() => chain),
            select: vi.fn(async () => effects.filter(matches).map((r) => ({ ...r }))),
            first: vi.fn(async () => {
              const found = effects.find(matches);
              return found ? { ...found } : undefined;
            }),
            update: vi.fn(async (patch: Record<string, unknown>) => {
              const found = effects.find(matches);
              if (found) {
                if (patch.last_attempted_at) {
                  claimedTimestamps.push(String(patch.last_attempted_at));
                }
                Object.assign(found, patch);
                return 1;
              }
              return 0;
            }),
          };
          return withTenantScope(chain);
        }
        if (table === 'entra_contact_links') {
          const chain: any = {
            where: vi.fn(() => chain),
            andWhere: vi.fn(() => chain),
            forUpdate: vi.fn(() => chain),
            select: vi.fn(async () => []),
            first: vi.fn(async () => undefined),
          };
          return withTenantScope(chain);
        }
        throw new Error(`Unexpected table ${table}`);
      });
      knexMock.raw = vi.fn(async () => ({ rows: [] }));
      knexMock.fn = { now: vi.fn(() => 'now') };
      knexMock.transaction = vi.fn(async (cb: (trx: any) => Promise<unknown>) => cb(knexMock));

      const registry = new EntraTransitionEffectRegistry();
      registry.register({
        effectType: 'slow_block',
        plan: () => [],
        execute: async () => {
          // Simulate 25 seconds elapsing during block execution before enable is claimed.
          fakeNow += 25_000;
        },
      });
      registry.register({
        effectType: 'fast_enable',
        plan: () => [],
        execute: async () => {},
      });

      const res = await drainPendingEntraTransitionEffectsWithDb(knexMock, {
        tenantId: 'tenant-1',
        registry,
      });
      expect(res.completed).toBe(2);
      expect(claimedTimestamps).toEqual([
        '2026-12-22T15:00:00.000Z',
        '2026-12-22T15:00:25.000Z',
      ]);
    } finally {
      dateNowSpy.mockRestore();
    }

    // Surface stuck pending_reconciliation link whose effects already completed pre-crash,
    // and return [] when (managedTenantId, entraTenantId) conflict.
    const readerKnex = Object.assign(
      vi.fn((table: string) => {
        if (table === 'entra_managed_tenants') {
          return withTenantScope({
            where: vi.fn(() => ({
              first: vi.fn(async () => ({ entra_tenant_id: 'dir-1' })),
            })),
          });
        }
        if (table.startsWith('entra_transition_pending_effects')) {
          const chain: any = {
            where: vi.fn(() => chain),
            whereIn: vi.fn(() => chain),
            andWhere: vi.fn(() => chain),
            leftJoin: vi.fn(() => chain),
            join: vi.fn(() => chain),
            select: vi.fn(() => chain),
            orderBy: vi.fn(() => chain),
            limit: vi.fn(() => chain),
            then: (resolve: (v: unknown) => unknown) => Promise.resolve([]).then(resolve),
          };
          return withTenantScope(chain);
        }
        if (table.startsWith('entra_contact_links')) {
          const chain: any = {
            where: vi.fn(() => chain),
            andWhere: vi.fn(() => chain),
            whereRaw: vi.fn(() => chain),
            leftJoin: vi.fn(() => chain),
            join: vi.fn(() => chain),
            select: vi.fn(() => chain),
            orderBy: vi.fn(() => chain),
            limit: vi.fn(() => chain),
            then: (resolve: (v: unknown) => unknown) =>
              Promise.resolve([
                {
                  link_id: 'link-stuck-1',
                  client_id: 'client-b',
                  contact_name_id: 'contact-b',
                  entra_tenant_id: 'dir-1',
                  entra_object_id: 'obj-stuck',
                  is_active: false,
                  link_status: 'pending_reconciliation',
                  metadata: {
                    pendingReconciliationTransitionId: 'tr-pre-crash',
                    lastSnapshotId: 'snap-9',
                    lastSnapshotRevision: 'rev-9',
                  },
                  created_at: '2026-12-22T12:00:00.000Z',
                  updated_at: '2026-12-22T12:01:00.000Z',
                  destination_client_name: 'Beta LLC',
                  managed_tenant_id: 'mt-1',
                },
              ]).then(resolve),
          };
          return withTenantScope(chain);
        }
        if (table.startsWith('entra_legacy_co_managed_seat_reviews')) {
          const chain: any = {
            where: vi.fn(() => chain),
            whereIn: vi.fn(() => chain),
            andWhere: vi.fn(() => chain),
            leftJoin: vi.fn(() => chain),
            join: vi.fn(() => chain),
            select: vi.fn(() => chain),
            orderBy: vi.fn(() => chain),
            limit: vi.fn(() => chain),
            then: (resolve: (v: unknown) => unknown) => Promise.resolve([]).then(resolve),
          };
          return withTenantScope(chain);
        }
        throw new Error(`Unexpected table ${table}`);
      }),
      { raw: vi.fn() }
    ) as any;

    const conflictingList = await listIncompleteEntraTransitionReconciliationsWithDb(readerKnex, {
      tenantId: 'tenant-1',
      managedTenantId: 'mt-1',
      entraTenantId: 'dir-other',
    });
    expect(conflictingList).toEqual([]);

    const stuckList = await listIncompleteEntraTransitionReconciliationsWithDb(readerKnex, {
      tenantId: 'tenant-1',
      managedTenantId: 'mt-1',
    });
    expect(stuckList).toHaveLength(1);
    expect(stuckList[0]).toMatchObject({
      effectId: 'pending_link_promotion:link-stuck-1',
      transitionId: 'tr-pre-crash',
      linkId: 'link-stuck-1',
      linkStatus: 'pending_reconciliation',
      linkIsActive: false,
      managedTenantId: 'mt-1',
      entraTenantId: 'dir-1',
      entraObjectId: 'obj-stuck',
      effectType: 'pending_link_promotion',
      status: 'pending',
      destinationClientId: 'client-b',
      destinationClientName: 'Beta LLC',
      snapshotId: 'snap-9',
      snapshotRevision: 'rev-9',
      blockedByIncompleteBlockPhase: false,
    });
  });

  it('captures claim clock strictly AFTER acquiring advisory and FOR UPDATE locks so lock-wait time never produces an already-expired lease or stale eligibility check', async () => {
    const leaseMs = 60_000;
    const t0 = Date.parse('2026-12-22T16:00:00.000Z');
    const tAfterAdvisoryWait = t0 + 120_000; // > leaseMs (2 minutes)
    const tAfterForUpdateWait = t0 + 240_000; // another 2 minutes

    // Case 1: Date.now() advances by > inProgressLeaseMs while waiting on advisory lock.
    // Stored last_attempted_at MUST equal the post-lock timestamp so a concurrent drain
    // at post-lock time cannot immediately reclaim the fresh lease.
    const effectsCase1: Array<Record<string, unknown>> = [
      {
        effect_id: 'eff-lock-wait-1',
        tenant: 'tenant-1',
        transition_id: 'tr-lock-wait',
        link_id: null,
        managed_tenant_id: 'mt-1',
        entra_tenant_id: 'dir-1',
        entra_object_id: 'obj-lock-wait',
        transition_kind: 'transfer',
        effect_type: 'slow_lock_block',
        phase: 'block',
        dedupe_key: 'k-lock-wait-1',
        payload: {},
        status: 'pending',
        attempt_count: 0,
        max_attempts: 5,
        next_attempt_at: null,
        last_attempted_at: null,
        created_at: '2026-12-22T15:59:00.000Z',
        updated_at: '2026-12-22T15:59:00.000Z',
      },
    ];

    let fakeNow = t0;
    let simulateAdvisoryWait = true;
    const dateNowSpy = vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);

    const makeMockKnex = (
      rows: Array<Record<string, unknown>>,
      hooks?: {
        onAdvisoryLock?: () => void;
        onForUpdateFirst?: () => void;
      }
    ) => {
      const knexMock: any = vi.fn((table: string) => {
        if (table === 'entra_transition_pending_effects') {
          let filters: Record<string, unknown> = {};
          let inFilter: { col: string; vals: unknown[] } | null = null;
          let usedForUpdate = false;
          const matches = (row: Record<string, unknown>) => {
            for (const [k, v] of Object.entries(filters)) {
              if (k === 'tenant') continue;
              if (row[k] !== v) return false;
            }
            if (inFilter && !inFilter.vals.includes(row[inFilter.col])) return false;
            return true;
          };
          const chain: any = {
            where: vi.fn((f: Record<string, unknown>) => {
              filters = { ...filters, ...f };
              return chain;
            }),
            andWhere: vi.fn((col: string, val: unknown) => {
              filters[col] = val;
              return chain;
            }),
            whereIn: vi.fn((col: string, vals: unknown[]) => {
              inFilter = { col, vals };
              return chain;
            }),
            orderBy: vi.fn(() => chain),
            limit: vi.fn(() => chain),
            forUpdate: vi.fn(() => {
              usedForUpdate = true;
              return chain;
            }),
            select: vi.fn(async () => rows.filter(matches).map((r) => ({ ...r }))),
            first: vi.fn(async () => {
              if (usedForUpdate) {
                hooks?.onForUpdateFirst?.();
              }
              const found = rows.find(matches);
              return found ? { ...found } : undefined;
            }),
            update: vi.fn(async (patch: Record<string, unknown>) => {
              const found = rows.find(matches);
              if (found) {
                Object.assign(found, patch);
                return 1;
              }
              return 0;
            }),
          };
          return withTenantScope(chain);
        }
        if (table === 'entra_contact_links') {
          const chain: any = {
            where: vi.fn(() => chain),
            andWhere: vi.fn(() => chain),
            forUpdate: vi.fn(() => chain),
            select: vi.fn(async () => []),
            first: vi.fn(async () => undefined),
          };
          return withTenantScope(chain);
        }
        throw new Error(`Unexpected table ${table}`);
      });
      knexMock.raw = vi.fn(async (sql: string) => {
        if (sql.includes('pg_advisory_xact_lock')) {
          hooks?.onAdvisoryLock?.();
        }
        return { rows: [] };
      });
      knexMock.fn = { now: vi.fn(() => 'now') };
      knexMock.transaction = vi.fn(async (cb: (trx: any) => Promise<unknown>) => cb(knexMock));
      return knexMock;
    };

    try {
      const knexCase1 = makeMockKnex(effectsCase1, {
        onAdvisoryLock: () => {
          if (simulateAdvisoryWait) {
            simulateAdvisoryWait = false;
            fakeNow = tAfterAdvisoryWait;
          }
        },
      });

      let observedClaimedAt: string | null = null;
      let secondDrainResult: Awaited<ReturnType<typeof drainPendingEntraTransitionEffectsWithDb>> | null = null;

      const registryCase1 = new EntraTransitionEffectRegistry();
      registryCase1.register({
        effectType: 'slow_lock_block',
        plan: () => [],
        execute: async (claimed) => {
          observedClaimedAt = claimed.lastAttemptedAt;
          // At tAfterAdvisoryWait (the post-lock commit timestamp), the lease MUST be fresh,
          // so a second drain running right now cannot reclaim the row.
          secondDrainResult = await drainPendingEntraTransitionEffectsWithDb(knexCase1, {
            tenantId: 'tenant-1',
            registry: registryCase1,
            inProgressLeaseMs: leaseMs,
          });
        },
      });

      const res1 = await drainPendingEntraTransitionEffectsWithDb(knexCase1, {
        tenantId: 'tenant-1',
        registry: registryCase1,
        inProgressLeaseMs: leaseMs,
      });

      expect(res1.completed).toBe(1);
      expect(observedClaimedAt).toBe(new Date(tAfterAdvisoryWait).toISOString());
      expect(effectsCase1[0].last_attempted_at).toBe(new Date(tAfterAdvisoryWait).toISOString());
      expect(effectsCase1[0].attempt_count).toBe(1);
      expect(secondDrainResult).toMatchObject({
        processed: 0,
        completed: 0,
        skipped: 1,
      });

      // Case 2: Date.now() advances by > inProgressLeaseMs while waiting on FOR UPDATE,
      // AND a prior failed backoff expires during that lock wait.
      // isEligibleForExecution MUST evaluate against the post-lock timestamp so the row
      // becomes eligible and commits last_attempted_at = post-lock timestamp.
      fakeNow = tAfterAdvisoryWait;
      const backoffExpiresAt = new Date(tAfterAdvisoryWait + 30_000).toISOString();
      const effectsCase2: Array<Record<string, unknown>> = [
        {
          effect_id: 'eff-forupdate-wait-2',
          tenant: 'tenant-1',
          transition_id: 'tr-forupdate-wait',
          link_id: null,
          managed_tenant_id: 'mt-1',
          entra_tenant_id: 'dir-1',
          entra_object_id: 'obj-forupdate-wait',
          transition_kind: 'transfer',
          effect_type: 'backoff_during_lock_wait',
          phase: 'block',
          dedupe_key: 'k-forupdate-wait-2',
          payload: {},
          status: 'failed',
          attempt_count: 1,
          max_attempts: 5,
          next_attempt_at: backoffExpiresAt,
          last_attempted_at: new Date(t0).toISOString(),
          created_at: '2026-12-22T15:59:00.000Z',
          updated_at: '2026-12-22T15:59:00.000Z',
        },
      ];

      let simulateForUpdateWait = true;
      const knexCase2 = makeMockKnex(effectsCase2, {
        onForUpdateFirst: () => {
          if (simulateForUpdateWait) {
            simulateForUpdateWait = false;
            fakeNow = tAfterForUpdateWait;
          }
        },
      });

      let claimedAtCase2: string | null = null;
      const registryCase2 = new EntraTransitionEffectRegistry();
      registryCase2.register({
        effectType: 'backoff_during_lock_wait',
        plan: () => [],
        execute: async (claimed) => {
          claimedAtCase2 = claimed.lastAttemptedAt;
        },
      });

      const res2 = await drainPendingEntraTransitionEffectsWithDb(knexCase2, {
        tenantId: 'tenant-1',
        registry: registryCase2,
        inProgressLeaseMs: leaseMs,
      });

      expect(res2.completed).toBe(1);
      expect(claimedAtCase2).toBe(new Date(tAfterForUpdateWait).toISOString());
      expect(effectsCase2[0].last_attempted_at).toBe(new Date(tAfterForUpdateWait).toISOString());
      expect(effectsCase2[0].attempt_count).toBe(2);
      expect(effectsCase2[0].status).toBe('completed');
    } finally {
      dateNowSpy.mockRestore();
    }
  });
});
