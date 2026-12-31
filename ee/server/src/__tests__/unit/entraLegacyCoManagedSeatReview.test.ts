import { describe, expect, it, vi } from 'vitest';
import {
  ENTRA_LEGACY_CO_MANAGED_SEAT_REVIEW_EFFECT_TYPE,
  collectNormalizedIdentityEmails,
  findSuspectLegacyCoManagedSeatAssignments,
  normalizeLegacySeatEmail,
  previewSuspectLegacyCoManagedSeatReviewsWithDb,
  recordSuspectLegacyCoManagedSeatReviewsInTrx,
} from '@ee/lib/integrations/entra/sync/legacyCoManagedSeatReview';
import {
  drainPendingEntraTransitionEffectsWithDb,
  listIncompleteEntraTransitionReconciliationsWithDb,
} from '@ee/lib/integrations/entra/sync/transitionEffectsLedger';
import { withTenantScope } from '../utils/tenantScopedBuilderDouble';

describe('S12 legacy co-managed seat review unit tests (F038 / T016)', () => {
  it('normalizes and deduplicates identity emails across email, UPN, and source contact emails', () => {
    expect(normalizeLegacySeatEmail('  Alice.Tech@Example.COM  ')).toBe('alice.tech@example.com');
    expect(normalizeLegacySeatEmail('   ')).toBeNull();
    expect(normalizeLegacySeatEmail(null)).toBeNull();

    expect(
      collectNormalizedIdentityEmails({
        email: '  New.Email@Corp.Test ',
        userPrincipalName: 'NEW.EMAIL@corp.test',
        contactEmails: ['Old.Email@Corp.Test', '  ', null, 'new.email@corp.test'],
      })
    ).toEqual(['new.email@corp.test', 'old.email@corp.test']);
  });

  it('queries suspect legacy seats read-only (zero row locks), matches users.email and user_invitations.email with case/whitespace normalization, and ignores revoked, linked, unrelated-client, and non-matching rows', async () => {
    const forUpdateSpy = vi.fn();
    const forShareSpy = vi.fn();
    const whereNullSpy = vi.fn();
    const whereNotSpy = vi.fn();
    const whereInSpy = vi.fn();
    const joinSpy = vi.fn();
    const leftJoinSpy = vi.fn();

    const returnedRows = [
      // 1. Active legacy seat matched via users.email (mixed case + whitespace)
      {
        assignment_id: 'asgn-active-user',
        arrangement_id: 'arr-a',
        client_id: 'client-a',
        contact_id: null,
        state: 'active',
        user_id: 'usr-1',
        invitation_id: 'inv-1',
        user_email: '  Legacy.Tech@Shared.Test ',
        invitation_email: 'different@shared.test',
        invitation_email_normalized: 'different@shared.test',
      },
      // 2. Invited legacy seat matched via user_invitations.email
      {
        assignment_id: 'asgn-invited',
        arrangement_id: 'arr-a',
        client_id: 'client-a',
        contact_id: null,
        state: 'invited',
        user_id: null,
        invitation_id: 'inv-2',
        user_email: null,
        invitation_email: 'OLD.EMAIL@SHARED.TEST',
        invitation_email_normalized: 'old.email@shared.test',
      },
      // 3. Active legacy seat matching BOTH users.email and user_invitations.email
      {
        assignment_id: 'asgn-both',
        arrangement_id: 'arr-b',
        client_id: 'client-b',
        contact_id: null,
        state: 'active',
        user_id: 'usr-3',
        invitation_id: 'inv-3',
        user_email: 'legacy.tech@shared.test',
        invitation_email: 'legacy.tech@shared.test',
        invitation_email_normalized: 'legacy.tech@shared.test',
      },
      // 4. Revoked row — MUST BE IGNORED
      {
        assignment_id: 'asgn-revoked',
        arrangement_id: 'arr-a',
        client_id: 'client-a',
        contact_id: null,
        state: 'revoked',
        user_id: 'usr-4',
        invitation_id: null,
        user_email: 'legacy.tech@shared.test',
        invitation_email: null,
        invitation_email_normalized: null,
      },
      // 5. Linked row (contact_id IS NOT NULL) — MUST BE IGNORED
      {
        assignment_id: 'asgn-linked',
        arrangement_id: 'arr-a',
        client_id: 'client-a',
        contact_id: 'contact-linked-1',
        state: 'active',
        user_id: 'usr-5',
        invitation_id: null,
        user_email: 'legacy.tech@shared.test',
        invitation_email: null,
        invitation_email_normalized: null,
      },
      // 6. Unrelated client — MUST BE IGNORED
      {
        assignment_id: 'asgn-other-client',
        arrangement_id: 'arr-c',
        client_id: 'client-c',
        contact_id: null,
        state: 'active',
        user_id: 'usr-6',
        invitation_id: null,
        user_email: 'legacy.tech@shared.test',
        invitation_email: null,
        invitation_email_normalized: null,
      },
      // 7. Unrelated email — MUST BE IGNORED
      {
        assignment_id: 'asgn-other-email',
        arrangement_id: 'arr-a',
        client_id: 'client-a',
        contact_id: null,
        state: 'active',
        user_id: 'usr-7',
        invitation_id: null,
        user_email: 'someone.else@shared.test',
        invitation_email: 'someone.else@shared.test',
        invitation_email_normalized: 'someone.else@shared.test',
      },
    ];

    const knexMock = vi.fn((table: string) => {
      expect(table).toBe('co_managed_seat_assignments as a');
      const chain: any = {
        where: vi.fn(() => chain),
        whereNull: vi.fn((...args: unknown[]) => {
          whereNullSpy(...args);
          return chain;
        }),
        whereNot: vi.fn((...args: unknown[]) => {
          whereNotSpy(...args);
          return chain;
        }),
        whereIn: vi.fn((...args: unknown[]) => {
          whereInSpy(...args);
          return chain;
        }),
        andWhere: vi.fn((arg: unknown) => {
          if (typeof arg === 'function') {
            arg(chain);
          }
          return chain;
        }),
        whereRaw: vi.fn(() => chain),
        orWhereRaw: vi.fn(() => chain),
        join: vi.fn((...args: unknown[]) => {
          joinSpy(...args);
          return chain;
        }),
        leftJoin: vi.fn((...args: unknown[]) => {
          leftJoinSpy(...args);
          return chain;
        }),
        select: vi.fn(() => chain),
        orderBy: vi.fn(() => chain),
        forUpdate: forUpdateSpy,
        forShare: forShareSpy,
        then: (resolve: (v: unknown) => unknown) => Promise.resolve(returnedRows).then(resolve),
      };
      return withTenantScope(chain);
    }) as any;

    const results = await findSuspectLegacyCoManagedSeatAssignments(knexMock, {
      tenantId: '11111111-1111-4111-8111-111111111111',
      clientIds: ['client-b', 'client-a'],
      candidateEmails: ['  LEGACY.TECH@SHARED.TEST ', 'old.email@shared.test'],
    });

    expect(forUpdateSpy).not.toHaveBeenCalled();
    expect(forShareSpy).not.toHaveBeenCalled();
    expect(whereNullSpy).toHaveBeenCalledWith('a.contact_id');
    expect(whereNotSpy).toHaveBeenCalledWith('a.state', 'revoked');
    expect(whereNotSpy).toHaveBeenCalledWith('r.state', 'ended');
    expect(whereInSpy).toHaveBeenCalledWith('r.client_id', ['client-a', 'client-b']);
    expect(joinSpy).toHaveBeenCalledTimes(1);
    expect(leftJoinSpy).toHaveBeenCalledTimes(2);

    expect(results).toEqual([
      {
        assignmentId: 'asgn-active-user',
        arrangementId: 'arr-a',
        clientId: 'client-a',
        state: 'active',
        userId: 'usr-1',
        invitationId: 'inv-1',
        matchedEmail: 'legacy.tech@shared.test',
        matchedSignal: 'user_email',
        userEmail: 'legacy.tech@shared.test',
        invitationEmail: 'different@shared.test',
      },
      {
        assignmentId: 'asgn-invited',
        arrangementId: 'arr-a',
        clientId: 'client-a',
        state: 'invited',
        userId: null,
        invitationId: 'inv-2',
        matchedEmail: 'old.email@shared.test',
        matchedSignal: 'invitation_email',
        userEmail: null,
        invitationEmail: 'old.email@shared.test',
      },
      {
        assignmentId: 'asgn-both',
        arrangementId: 'arr-b',
        clientId: 'client-b',
        state: 'active',
        userId: 'usr-3',
        invitationId: 'inv-3',
        matchedEmail: 'legacy.tech@shared.test',
        matchedSignal: 'user_and_invitation_email',
        userEmail: 'legacy.tech@shared.test',
        invitationEmail: 'legacy.tech@shared.test',
      },
    ]);

    // Short-circuit with zero DB calls when clientIds or candidateEmails is empty.
    knexMock.mockClear();
    expect(
      await findSuspectLegacyCoManagedSeatAssignments(knexMock, {
        tenantId: '11111111-1111-4111-8111-111111111111',
        clientIds: [],
        candidateEmails: ['legacy.tech@shared.test'],
      })
    ).toEqual([]);
    expect(
      await findSuspectLegacyCoManagedSeatAssignments(knexMock, {
        tenantId: '11111111-1111-4111-8111-111111111111',
        clientIds: ['client-a'],
        candidateEmails: ['   '],
      })
    ).toEqual([]);
    expect(knexMock).not.toHaveBeenCalled();
  });

  it('enforces dryRun zero-write guarantee and Citus-safe ON CONFLICT deduplication with literal Date and non-UUID syncRunId handling', async () => {
    const rawCalls: Array<{ sql: string; bindings: unknown[] }> = [];
    const matchingRow = {
      assignment_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      arrangement_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      client_id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      contact_id: null,
      state: 'active',
      user_id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      invitation_id: null,
      user_email: 'tech@shared.test',
      invitation_email: null,
      invitation_email_normalized: null,
    };

    let upsertCounter = 0;
    const knexMock = Object.assign(
      vi.fn((table: string) => {
        if (table === 'co_managed_seat_assignments as a') {
          const chain: any = {
            where: vi.fn(() => chain),
            whereNull: vi.fn(() => chain),
            whereNot: vi.fn(() => chain),
            whereIn: vi.fn(() => chain),
            andWhere: vi.fn(() => chain),
            join: vi.fn(() => chain),
            leftJoin: vi.fn(() => chain),
            select: vi.fn(() => chain),
            orderBy: vi.fn(() => chain),
            then: (resolve: (v: unknown) => unknown) => Promise.resolve([matchingRow]).then(resolve),
          };
          return withTenantScope(chain);
        }
        throw new Error(`Unexpected table ${table}`);
      }),
      {
        raw: vi.fn(async (sql: string, bindings: unknown[]) => {
          rawCalls.push({ sql, bindings });
          upsertCounter += 1;
          return {
            rows: [
              {
                review_id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
                inserted: upsertCounter === 1,
              },
            ],
          };
        }),
      }
    ) as any;

    // 1. dryRun: true -> returns matchedAssignments read-only, STRICTLY ZERO writes
    const dryRes = await recordSuspectLegacyCoManagedSeatReviewsInTrx(knexMock, {
      tenantId: '11111111-1111-4111-8111-111111111111',
      managedTenantId: '22222222-2222-4222-8222-222222222222',
      entraTenantId: 'ENTRA-DIR-1',
      entraObjectId: 'OBJ-1',
      triggerKind: 'overlap',
      clientIds: ['cccccccc-cccc-4ccc-8ccc-cccccccccccc'],
      candidateEmails: ['tech@shared.test'],
      dryRun: true,
    });
    expect(dryRes.matchedAssignments).toHaveLength(1);
    expect(dryRes.recordedCount).toBe(0);
    expect(rawCalls).toHaveLength(0);

    // 2. Real write + replay -> inserts first time, updates second time; non-UUID syncRunId stored safely in payload
    const firstWrite = await recordSuspectLegacyCoManagedSeatReviewsInTrx(knexMock, {
      tenantId: '11111111-1111-4111-8111-111111111111',
      managedTenantId: '22222222-2222-4222-8222-222222222222',
      entraTenantId: 'ENTRA-DIR-1',
      entraObjectId: 'OBJ-1',
      triggerKind: 'departure',
      clientIds: ['cccccccc-cccc-4ccc-8ccc-cccccccccccc'],
      candidateEmails: ['tech@shared.test'],
      syncRunId: 'non-uuid-legacy-run-1',
      dryRun: false,
    });
    expect(firstWrite).toMatchObject({
      recordedCount: 1,
      insertedCount: 1,
      updatedCount: 0,
      reviewIds: ['eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'],
    });
    expect(rawCalls).toHaveLength(1);
    expect(rawCalls[0].sql).toContain(
      'ON CONFLICT (tenant, client_id, entra_tenant_id, entra_object_id, assignment_id)'
    );
    expect(rawCalls[0].sql).not.toMatch(/\bNOW\s*\(/i);
    // Transition/client/contact fields MUST overwrite directly from EXCLUDED so
    // a later trigger (e.g., join/transfer -> departure/overlap) clears stale metadata.
    expect(rawCalls[0].sql).toContain('transition_id = EXCLUDED.transition_id');
    expect(rawCalls[0].sql).toContain('source_client_id = EXCLUDED.source_client_id');
    expect(rawCalls[0].sql).toContain('source_contact_name_id = EXCLUDED.source_contact_name_id');
    expect(rawCalls[0].sql).toContain('destination_client_id = EXCLUDED.destination_client_id');
    expect(rawCalls[0].sql).toContain(
      'destination_contact_name_id = EXCLUDED.destination_contact_name_id'
    );
    // Directory/identity provenance fields retain COALESCE fallback.
    expect(rawCalls[0].sql).toContain(
      'managed_tenant_id = COALESCE(EXCLUDED.managed_tenant_id, entra_legacy_co_managed_seat_reviews.managed_tenant_id)'
    );
    expect(rawCalls[0].sql).toContain(
      'link_id = COALESCE(EXCLUDED.link_id, entra_legacy_co_managed_seat_reviews.link_id)'
    );
    expect(rawCalls[0].sql).toContain(
      'entra_display_name = COALESCE(EXCLUDED.entra_display_name, entra_legacy_co_managed_seat_reviews.entra_display_name)'
    );
    // Bound Entra IDs are normalized lowercase
    expect(rawCalls[0].bindings[4]).toBe('entra-dir-1');
    expect(rawCalls[0].bindings[5]).toBe('obj-1');
    // Non-UUID syncRunId is bound as null and recorded in payload.rawSyncRunId
    expect(rawCalls[0].bindings[25]).toBeNull();
    const storedPayload = JSON.parse(String(rawCalls[0].bindings[26]));
    expect(storedPayload).toMatchObject({
      manualReviewRequired: true,
      rawSyncRunId: 'non-uuid-legacy-run-1',
      matchedSignal: 'user_email',
      matchedEmail: 'tech@shared.test',
    });
    // Literal Date bound for created_at / updated_at
    expect(rawCalls[0].bindings[27]).toBeInstanceOf(Date);
    expect(rawCalls[0].bindings[28]).toBeInstanceOf(Date);

    // Replay updates the same open row
    const replayWrite = await recordSuspectLegacyCoManagedSeatReviewsInTrx(knexMock, {
      tenantId: '11111111-1111-4111-8111-111111111111',
      managedTenantId: '22222222-2222-4222-8222-222222222222',
      entraTenantId: 'entra-dir-1',
      entraObjectId: 'obj-1',
      triggerKind: 'departure',
      clientIds: ['cccccccc-cccc-4ccc-8ccc-cccccccccccc'],
      candidateEmails: ['tech@shared.test'],
      dryRun: false,
    });
    expect(replayWrite).toMatchObject({
      recordedCount: 1,
      insertedCount: 0,
      updatedCount: 1,
      reviewIds: ['eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'],
    });
  });

  it('previews suspect legacy seat consequences read-only across email renames via contacts lookup without writing', async () => {
    const knexMock = vi.fn((table: string) => {
      if (table === 'contacts') {
        const chain: any = {
          whereIn: vi.fn(() => chain),
          select: vi.fn(async () => [
            {
              contact_name_id: 'contact-renamed',
              email: 'old.tech@shared.test',
              entra_user_principal_name: 'old.tech@shared.test',
            },
          ]),
        };
        return withTenantScope(chain);
      }
      if (table === 'co_managed_seat_assignments as a') {
        const chain: any = {
          where: vi.fn(() => chain),
          whereNull: vi.fn(() => chain),
          whereNot: vi.fn(() => chain),
          whereIn: vi.fn(() => chain),
          andWhere: vi.fn(() => chain),
          join: vi.fn(() => chain),
          leftJoin: vi.fn(() => chain),
          select: vi.fn(() => chain),
          orderBy: vi.fn(() => chain),
          then: (resolve: (v: unknown) => unknown) =>
            Promise.resolve([
              {
                assignment_id: 'asgn-renamed',
                arrangement_id: 'arr-a',
                client_id: 'client-a',
                contact_id: null,
                state: 'active',
                user_id: 'usr-old',
                invitation_id: null,
                user_email: 'old.tech@shared.test',
                invitation_email: null,
                invitation_email_normalized: null,
              },
            ]).then(resolve),
        };
        return withTenantScope(chain);
      }
      throw new Error(`Unexpected table ${table}`);
    }) as any;

    const preview = await previewSuspectLegacyCoManagedSeatReviewsWithDb(knexMock, {
      tenantId: 'tenant-1',
      candidates: [
        {
          triggerKind: 'transfer',
          entraObjectId: 'obj-renamed',
          displayName: 'Renamed Tech',
          email: 'new.tech@shared.test',
          userPrincipalName: 'new.tech@shared.test',
          clientIds: ['client-a', 'client-b'],
          contactNameIds: ['contact-renamed'],
        },
      ],
    });

    expect(preview).toEqual({
      count: 1,
      items: [
        {
          action: 'manual_review_legacy_seat',
          assignmentId: 'asgn-renamed',
          arrangementId: 'arr-a',
          clientId: 'client-a',
          currentState: 'active',
          triggerKind: 'transfer',
          matchedEmail: 'old.tech@shared.test',
          matchedSignal: 'user_email',
          entraObjectId: 'obj-renamed',
          displayName: 'Renamed Tech',
          email: 'new.tech@shared.test',
          userPrincipalName: 'new.tech@shared.test',
        },
      ],
    });
  });

  it('surfaces legacy manual-review items in listIncompleteEntraTransitionReconciliationsWithDb with readable client names and filter support while drainPendingEntraTransitionEffectsWithDb ignores them', async () => {
    const reviewRows = [
      {
        review_id: 'rev-overlap-1',
        managed_tenant_id: 'mt-1',
        client_id: 'client-a',
        legacy_client_name: 'Alpha Corp',
        entra_tenant_id: 'dir-1',
        entra_object_id: 'obj-overlap',
        assignment_id: 'asgn-legacy-1',
        arrangement_id: 'arr-a',
        assignment_state: 'active',
        user_id: 'usr-legacy-1',
        invitation_id: null,
        trigger_kind: 'overlap',
        transition_id: null,
        link_id: 'link-1',
        source_client_id: 'client-a',
        source_client_name: 'Alpha Corp',
        source_contact_name_id: 'contact-a',
        destination_client_id: null,
        destination_client_name: null,
        destination_contact_name_id: null,
        matched_email: 'overlap@shared.test',
        matched_signal: 'user_email',
        entra_display_name: 'Overlap Tech',
        entra_email: 'overlap@shared.test',
        entra_user_principal_name: 'overlap@shared.test',
        snapshot_id: 'snap-1',
        snapshot_revision: 'rev-1',
        sync_run_id: null,
        status: 'open',
        payload: {
          manualReviewRequired: true,
          reason: 'ownership_conflict',
          competingClientIds: ['client-a', 'client-b'],
        },
        created_at: '2026-12-22T12:00:00.000Z',
        updated_at: '2026-12-22T12:05:00.000Z',
        link_status: 'active',
        link_is_active: true,
      },
    ];

    const reviewFilters: Array<[string, unknown]> = [];
    let reviewQueryCount = 0;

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
          reviewQueryCount += 1;
          const chain: any = {
            where: vi.fn(() => chain),
            whereIn: vi.fn((col: string, val: unknown) => {
              reviewFilters.push([col, val]);
              return chain;
            }),
            andWhere: vi.fn((colOrFn: unknown, val?: unknown) => {
              if (typeof colOrFn === 'string') {
                reviewFilters.push([colOrFn, val]);
              }
              return chain;
            }),
            leftJoin: vi.fn(() => chain),
            join: vi.fn(() => chain),
            select: vi.fn(() => chain),
            orderBy: vi.fn(() => chain),
            limit: vi.fn((n: number) => {
              reviewFilters.push(['limit', n]);
              return chain;
            }),
            then: (resolve: (v: unknown) => unknown) => Promise.resolve(reviewRows).then(resolve),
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
      clientId: 'client-a',
      entraObjectId: 'OBJ-OVERLAP',
      limit: 25,
    });

    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      effectId: `${ENTRA_LEGACY_CO_MANAGED_SEAT_REVIEW_EFFECT_TYPE}:rev-overlap-1`,
      effectType: ENTRA_LEGACY_CO_MANAGED_SEAT_REVIEW_EFFECT_TYPE,
      transitionKind: 'overlap',
      status: 'pending',
      manualReviewRequired: true,
      blockedByIncompleteBlockPhase: false,
      sourceClientId: 'client-a',
      sourceClientName: 'Alpha Corp',
      entraTenantId: 'dir-1',
      entraObjectId: 'obj-overlap',
      payload: expect.objectContaining({
        manualReviewRequired: true,
        reviewId: 'rev-overlap-1',
        triggerKind: 'overlap',
        clientName: 'Alpha Corp',
        assignmentId: 'asgn-legacy-1',
        arrangementId: 'arr-a',
        assignmentState: 'active',
        matchedEmail: 'overlap@shared.test',
        matchedSignal: 'user_email',
        displayName: 'Overlap Tech',
      }),
    });
    expect(reviewFilters).toContainEqual(['r.status', ['open']]);
    expect(reviewFilters).toContainEqual(['r.managed_tenant_id', 'mt-1']);
    expect(reviewFilters).toContainEqual(['r.entra_object_id', 'obj-overlap']);
    expect(reviewFilters).toContainEqual(['limit', 25]);

    // Filtering strictly for statuses: ['failed'] skips legacy review table entirely
    const beforeFailedCount = reviewQueryCount;
    const failedOnly = await listIncompleteEntraTransitionReconciliationsWithDb(knexMock, {
      tenantId: 'tenant-1',
      managedTenantId: 'mt-1',
      statuses: ['failed'],
    });
    expect(failedOnly).toEqual([]);
    expect(reviewQueryCount).toBe(beforeFailedCount);

    // drainPendingEntraTransitionEffectsWithDb NEVER queries or loops over legacy review items
    const drainResult = await drainPendingEntraTransitionEffectsWithDb(knexMock, {
      tenantId: 'tenant-1',
      managedTenantId: 'mt-1',
    });
    expect(drainResult).toMatchObject({
      processed: 0,
      completed: 0,
      failed: 0,
      skipped: 0,
      linksPromoted: 0,
    });
    expect(reviewQueryCount).toBe(beforeFailedCount);
  });

  it('respects limit<=0, surfaces automated effects at limit=1 without starvation, returns reviews at limit=1 when no effects exist, and reserves review slots at limit>=2', async () => {
    const newerPendingEffects = [
      {
        effect_id: 'eff-newer-1',
        transition_id: 'tr-1',
        transition_kind: 'transfer',
        link_id: 'link-1',
        link_status: 'pending_reconciliation',
        link_is_active: false,
        managed_tenant_id: 'mt-1',
        entra_tenant_id: 'dir-1',
        entra_object_id: 'obj-eff-1',
        phase: 'block',
        effect_type: 'co_managed_seat_reconciliation',
        status: 'pending',
        attempt_count: 1,
        max_attempts: 5,
        last_error: null,
        last_error_code: null,
        source_client_id: 'client-a',
        source_client_name: 'Alpha Corp',
        destination_client_id: 'client-b',
        destination_client_name: 'Beta Corp',
        source_contact_name_id: 'c-a',
        destination_contact_name_id: 'c-b',
        snapshot_id: 'snap-2',
        snapshot_revision: 'rev-2',
        sync_run_id: null,
        payload: {},
        next_attempt_at: null,
        last_attempted_at: null,
        created_at: '2026-12-22T15:00:00.000Z',
        updated_at: '2026-12-22T15:05:00.000Z',
      },
      {
        effect_id: 'eff-newer-2',
        transition_id: 'tr-2',
        transition_kind: 'departure',
        link_id: 'link-2',
        link_status: 'inactive',
        link_is_active: false,
        managed_tenant_id: 'mt-1',
        entra_tenant_id: 'dir-1',
        entra_object_id: 'obj-eff-2',
        phase: 'block',
        effect_type: 'portal_access_block',
        status: 'failed',
        attempt_count: 2,
        max_attempts: 5,
        last_error: 'transient failure',
        last_error_code: 'TRANSIENT',
        source_client_id: 'client-a',
        source_client_name: 'Alpha Corp',
        destination_client_id: null,
        destination_client_name: null,
        source_contact_name_id: 'c-a2',
        destination_contact_name_id: null,
        snapshot_id: 'snap-2',
        snapshot_revision: 'rev-2',
        sync_run_id: null,
        payload: {},
        next_attempt_at: null,
        last_attempted_at: null,
        created_at: '2026-12-22T15:01:00.000Z',
        updated_at: '2026-12-22T15:06:00.000Z',
      },
      {
        effect_id: 'eff-newer-3',
        transition_id: 'tr-3',
        transition_kind: 'departure',
        link_id: 'link-3',
        link_status: 'inactive',
        link_is_active: false,
        managed_tenant_id: 'mt-1',
        entra_tenant_id: 'dir-1',
        entra_object_id: 'obj-eff-3',
        phase: 'block',
        effect_type: 'co_managed_seat_reconciliation',
        status: 'pending',
        attempt_count: 1,
        max_attempts: 5,
        last_error: null,
        last_error_code: null,
        source_client_id: 'client-a',
        source_client_name: 'Alpha Corp',
        destination_client_id: null,
        destination_client_name: null,
        source_contact_name_id: 'c-a3',
        destination_contact_name_id: null,
        snapshot_id: 'snap-2',
        snapshot_revision: 'rev-2',
        sync_run_id: null,
        payload: {},
        next_attempt_at: null,
        last_attempted_at: null,
        created_at: '2026-12-22T15:02:00.000Z',
        updated_at: '2026-12-22T15:07:00.000Z',
      },
      {
        effect_id: 'eff-newer-4',
        transition_id: 'tr-4',
        transition_kind: 'departure',
        link_id: 'link-4',
        link_status: 'inactive',
        link_is_active: false,
        managed_tenant_id: 'mt-1',
        entra_tenant_id: 'dir-1',
        entra_object_id: 'obj-eff-4',
        phase: 'block',
        effect_type: 'co_managed_seat_reconciliation',
        status: 'pending',
        attempt_count: 1,
        max_attempts: 5,
        last_error: null,
        last_error_code: null,
        source_client_id: 'client-a',
        source_client_name: 'Alpha Corp',
        destination_client_id: null,
        destination_client_name: null,
        source_contact_name_id: 'c-a4',
        destination_contact_name_id: null,
        snapshot_id: 'snap-2',
        snapshot_revision: 'rev-2',
        sync_run_id: null,
        payload: {},
        next_attempt_at: null,
        last_attempted_at: null,
        created_at: '2026-12-22T15:03:00.000Z',
        updated_at: '2026-12-22T15:08:00.000Z',
      },
    ];

    const makeReviewRow = (suffix: string) => ({
      review_id: `rev-older-${suffix}`,
      managed_tenant_id: 'mt-1',
      client_id: 'client-a',
      legacy_client_name: 'Alpha Corp',
      entra_tenant_id: 'dir-1',
      entra_object_id: `obj-legacy-starved-${suffix}`,
      assignment_id: `asgn-legacy-starved-${suffix}`,
      arrangement_id: 'arr-a',
      assignment_state: 'active',
      user_id: `usr-legacy-starved-${suffix}`,
      invitation_id: null,
      trigger_kind: 'departure',
      transition_id: null,
      link_id: null,
      source_client_id: 'client-a',
      source_client_name: 'Alpha Corp',
      source_contact_name_id: null,
      destination_client_id: null,
      destination_client_name: null,
      destination_contact_name_id: null,
      matched_email: `starved.${suffix}@shared.test`,
      matched_signal: 'user_email',
      entra_display_name: `Starved Legacy Tech ${suffix}`,
      entra_email: `starved.${suffix}@shared.test`,
      entra_user_principal_name: `starved.${suffix}@shared.test`,
      snapshot_id: 'snap-1',
      snapshot_revision: 'rev-1',
      sync_run_id: null,
      status: 'open',
      payload: { manualReviewRequired: true },
      created_at: '2026-12-22T10:00:00.000Z',
      updated_at: '2026-12-22T10:00:00.000Z',
      link_status: null,
      link_is_active: null,
    });
    const olderOpenReviews = [makeReviewRow('1'), makeReviewRow('2')];

    const makeKnex = (effects: typeof newerPendingEffects = newerPendingEffects) => {
      const fn = vi.fn((table: string) => {
        if (table === 'entra_managed_tenants') {
          return withTenantScope({
            where: vi.fn(() => ({
              first: vi.fn(async () => ({ entra_tenant_id: 'dir-1' })),
            })),
          });
        }
        if (table.startsWith('entra_transition_pending_effects')) {
          let appliedLimit = effects.length;
          const chain: any = {
            where: vi.fn(() => chain),
            whereIn: vi.fn(() => chain),
            andWhere: vi.fn(() => chain),
            whereRaw: vi.fn(() => chain),
            leftJoin: vi.fn(() => chain),
            join: vi.fn(() => chain),
            select: vi.fn(() => chain),
            orderBy: vi.fn(() => chain),
            limit: vi.fn((n: number) => {
              appliedLimit = n;
              return chain;
            }),
            then: (resolve: (v: unknown) => unknown) =>
              Promise.resolve(effects.slice(0, appliedLimit)).then(resolve),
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
          let appliedLimit = olderOpenReviews.length;
          const chain: any = {
            where: vi.fn(() => chain),
            whereIn: vi.fn(() => chain),
            andWhere: vi.fn(() => chain),
            leftJoin: vi.fn(() => chain),
            join: vi.fn(() => chain),
            select: vi.fn(() => chain),
            orderBy: vi.fn(() => chain),
            limit: vi.fn((n: number) => {
              appliedLimit = n;
              return chain;
            }),
            then: (resolve: (v: unknown) => unknown) =>
              Promise.resolve(olderOpenReviews.slice(0, appliedLimit)).then(resolve),
          };
          return withTenantScope(chain);
        }
        throw new Error(`Unexpected table ${table}`);
      });
      return Object.assign(fn, { raw: vi.fn() }) as any;
    };

    // limit: 0 and negative limit return [] immediately without querying DB
    const zeroLimitKnex = makeKnex();
    expect(
      await listIncompleteEntraTransitionReconciliationsWithDb(zeroLimitKnex, {
        tenantId: 'tenant-1',
        managedTenantId: 'mt-1',
        limit: 0,
      })
    ).toEqual([]);
    expect(zeroLimitKnex).not.toHaveBeenCalled();

    const negativeLimitKnex = makeKnex();
    expect(
      await listIncompleteEntraTransitionReconciliationsWithDb(negativeLimitKnex, {
        tenantId: 'tenant-1',
        managedTenantId: 'mt-1',
        limit: -5,
      })
    ).toEqual([]);
    expect(negativeLimitKnex).not.toHaveBeenCalled();

    // limit: 1 with BOTH effects and reviews returns the automated effect (not starved by reviews)
    const atLimit1 = await listIncompleteEntraTransitionReconciliationsWithDb(makeKnex(), {
      tenantId: 'tenant-1',
      managedTenantId: 'mt-1',
      limit: 1,
    });
    expect(atLimit1).toHaveLength(1);
    expect(atLimit1[0]).toMatchObject({
      effectId: 'eff-newer-1',
      manualReviewRequired: false,
      entraObjectId: 'obj-eff-1',
    });

    // limit: 1 when ONLY reviews exist still returns the open legacy review
    const atLimit1ReviewsOnly = await listIncompleteEntraTransitionReconciliationsWithDb(
      makeKnex([]),
      {
        tenantId: 'tenant-1',
        managedTenantId: 'mt-1',
        limit: 1,
      }
    );
    expect(atLimit1ReviewsOnly).toHaveLength(1);
    expect(atLimit1ReviewsOnly[0]).toMatchObject({
      effectId: `${ENTRA_LEGACY_CO_MANAGED_SEAT_REVIEW_EFFECT_TYPE}:rev-older-1`,
      manualReviewRequired: true,
      entraObjectId: 'obj-legacy-starved-1',
    });

    // limit: 2 still prevents effect backlog from starving manual reviews (1 effect + 1 review)
    const atLimit2 = await listIncompleteEntraTransitionReconciliationsWithDb(makeKnex(), {
      tenantId: 'tenant-1',
      managedTenantId: 'mt-1',
      limit: 2,
    });
    expect(atLimit2).toHaveLength(2);
    expect(
      atLimit2.some(
        (item) =>
          item.effectId === `${ENTRA_LEGACY_CO_MANAGED_SEAT_REVIEW_EFFECT_TYPE}:rev-older-1` &&
          item.manualReviewRequired === true
      )
    ).toBe(true);
    expect(atLimit2.some((item) => item.effectId === 'eff-newer-1')).toBe(true);

    // limit: 4 with 4 effects + 2 reviews reserves floor(4/2)=2 review slots + 2 effects
    const atLimit4 = await listIncompleteEntraTransitionReconciliationsWithDb(makeKnex(), {
      tenantId: 'tenant-1',
      managedTenantId: 'mt-1',
      limit: 4,
    });
    expect(atLimit4).toHaveLength(4);
    expect(atLimit4.filter((item) => item.manualReviewRequired === false)).toHaveLength(2);
    expect(atLimit4.filter((item) => item.manualReviewRequired === true)).toHaveLength(2);
  });
});
