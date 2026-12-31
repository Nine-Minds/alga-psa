import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

/**
 * CE contract for the single EE marketplace billing-hold bridge:
 * - loads and runs with no EE module (EDITION unset / community, or
 *   `@enterprise/lib/integrations/marketplace` import rejecting),
 * - never throws on CE, missing EE tables (42P01), or uninitialized connections,
 * - passes through structured holds when EE is available,
 * - and ensures no other file under `packages/billing/src` imports
 *   `@enterprise/lib/integrations/marketplace`.
 */

afterEach(() => {
  vi.unstubAllEnvs();
  vi.doUnmock('@enterprise/lib/integrations/marketplace');
  vi.resetModules();
});

const SAMPLE_INPUT = {
  clientId: 'client-1',
  periodStart: '2026-01-01T00:00:00.000Z',
  periodEnd: '2026-02-01T00:00:00.000Z',
  targetCurrencyCode: 'USD',
};

describe('CE: EDITION unset or community', () => {
  it('returns null module and zero holds without importing EE', async () => {
    vi.stubEnv('EDITION', '');
    vi.stubEnv('NEXT_PUBLIC_EDITION', '');
    vi.resetModules();

    const bridge = await import('../src/services/enterpriseMarketplaceBridge');
    expect(bridge.isEnterpriseMarketplaceBuild()).toBe(false);
    expect(await bridge.loadEnterpriseMarketplaceModule()).toBeNull();

    const fakeConn = (() => undefined) as never;
    const res = await bridge.evaluateClientMarketplaceBillingHolds(
      fakeConn,
      'tenant-1',
      SAMPLE_INPUT
    );
    expect(res).toEqual({
      bindingCount: 0,
      heldCount: 0,
      holds: [],
      heldBindings: [],
    });
  });

  it('stays inert when EDITION=community', async () => {
    vi.stubEnv('EDITION', 'community');
    vi.stubEnv('NEXT_PUBLIC_EDITION', 'community');
    vi.resetModules();

    const bridge = await import('../src/services/enterpriseMarketplaceBridge');
    expect(bridge.isEnterpriseMarketplaceBuild()).toBe(false);
    expect(await bridge.loadEnterpriseMarketplaceModule()).toBeNull();
  });
});

describe('EE degradation & pass-through', () => {
  it('degrades cleanly with zero holds when @enterprise module is missing', async () => {
    vi.stubEnv('EDITION', 'ee');
    vi.doMock('@enterprise/lib/integrations/marketplace', () => {
      throw new Error('module missing');
    });
    vi.resetModules();

    const bridge = await import('../src/services/enterpriseMarketplaceBridge');
    expect(bridge.isEnterpriseMarketplaceBuild()).toBe(true);
    expect(await bridge.loadEnterpriseMarketplaceModule()).toBeNull();

    const fakeConn = (() => undefined) as never;
    const res = await bridge.evaluateClientMarketplaceBillingHolds(
      fakeConn,
      'tenant-1',
      SAMPLE_INPUT
    );
    expect(res).toEqual({
      bindingCount: 0,
      heldCount: 0,
      holds: [],
      heldBindings: [],
    });
  });

  it('degrades cleanly on PostgreSQL 42P01 (pre-S8/CE schema) without throwing', async () => {
    vi.stubEnv('EDITION', 'enterprise');
    vi.doMock('@enterprise/lib/integrations/marketplace', () => ({
      evaluateClientBillingHoldsForPeriod: vi.fn(async () => {
        const err = new Error('relation "marketplace_contract_item_bindings" does not exist');
        (err as { code?: string }).code = '42P01';
        throw err;
      }),
    }));
    vi.resetModules();

    const bridge = await import('../src/services/enterpriseMarketplaceBridge');
    const fakeConn = (() => undefined) as never;
    const res = await bridge.evaluateClientMarketplaceBillingHolds(
      fakeConn,
      'tenant-1',
      SAMPLE_INPUT
    );
    expect(res).toEqual({
      bindingCount: 0,
      heldCount: 0,
      holds: [],
      heldBindings: [],
    });
  });

  it('propagates unexpected TypeError instead of silently failing open', async () => {
    vi.stubEnv('EDITION', 'enterprise');
    vi.doMock('@enterprise/lib/integrations/marketplace', () => ({
      evaluateClientBillingHoldsForPeriod: vi.fn(async () => {
        throw new TypeError('unexpected evaluator bug');
      }),
    }));
    vi.resetModules();

    const bridge = await import('../src/services/enterpriseMarketplaceBridge');
    const fakeConn = (() => undefined) as never;
    await expect(
      bridge.evaluateClientMarketplaceBillingHolds(fakeConn, 'tenant-1', SAMPLE_INPUT)
    ).rejects.toThrow('unexpected evaluator bug');
  });

  it('returns active holds when EE evaluator reports them', async () => {
    vi.stubEnv('EDITION', 'ee');
    const hold = {
      bindingId: 'binding-1',
      clientId: 'client-1',
      clientContractId: 'cc-1',
      contractLineId: 'line-1',
      serviceId: 'svc-1',
      configId: 'cfg-1',
      quantityAuthority: 'assigned' as const,
      measure: 'assigned_seats',
      unitOfMeasure: 'seat',
      periodStart: SAMPLE_INPUT.periodStart,
      periodEnd: SAMPLE_INPUT.periodEnd,
      isHeld: true,
      quantityMutationHeld: true,
      derivedChargeHeld: true,
      eligibleForBilling: false,
      holdReasons: [
        {
          code: 'conflicting_identity_claim',
          message: 'Conflicting identity claim',
          affectsQuantityMutation: true,
          affectsDerivedCharge: true,
          evidenceRefs: ['ev-1'],
        },
      ],
      lastGoodEvidence: { quantity: null, price: null },
    };
    const spy = vi.fn(async () => ({
      tenant: 'tenant-1',
      clientId: 'client-1',
      periodStart: SAMPLE_INPUT.periodStart,
      periodEnd: SAMPLE_INPUT.periodEnd,
      bindingCount: 1,
      heldCount: 1,
      holds: [hold],
      heldBindings: [hold],
    }));
    vi.doMock('@enterprise/lib/integrations/marketplace', () => ({
      evaluateClientBillingHoldsForPeriod: spy,
    }));
    vi.resetModules();

    const bridge = await import('../src/services/enterpriseMarketplaceBridge');
    const fakeConn = (() => undefined) as never;
    const res = await bridge.evaluateClientMarketplaceBillingHolds(
      fakeConn,
      'tenant-1',
      SAMPLE_INPUT
    );
    expect(spy).toHaveBeenCalledTimes(1);
    expect(res.bindingCount).toBe(1);
    expect(res.heldCount).toBe(1);
    expect(res.holds).toEqual([hold]);
    expect(res.heldBindings).toEqual([hold]);
  });
});

describe('Profitability cost read bridge (S13 F028) — CE & EE behavior', () => {
  const PROFITABILITY_INPUT = {
    scope: { kind: 'client' as const, clientId: 'client-1' },
    periodStart: '2026-01-01T00:00:00.000Z',
    periodEnd: '2026-02-01T00:00:00.000Z',
  };

  it('returns an inert empty profitability result in CE builds without importing EE', async () => {
    vi.stubEnv('EDITION', 'community');
    vi.stubEnv('NEXT_PUBLIC_EDITION', 'community');
    vi.resetModules();

    const bridge = await import('../src/services/enterpriseMarketplaceBridge');
    const fakeConn = (() => undefined) as never;
    const res = await bridge.readMarketplaceProfitabilityCostsBridge(
      fakeConn,
      'tenant-1',
      PROFITABILITY_INPUT
    );
    expect(res.lines).toEqual([]);
    expect(res.currencies).toEqual([]);
    expect(res.totalsByCurrency).toEqual({});
    expect(res.reviewFlags).toEqual([]);
    expect(res.hasFinalStatements).toBe(false);
    expect(res.hasUnattributedResidual).toBe(false);
  });

  it('degrades cleanly on PostgreSQL 42P01 and 42703 without throwing', async () => {
    for (const pgCode of ['42P01', '42703']) {
      vi.stubEnv('EDITION', 'enterprise');
      vi.doMock('@enterprise/lib/integrations/marketplace', () => ({
        readMarketplaceProfitabilityCosts: vi.fn(async () => {
          const err = new Error(`pg error ${pgCode}`);
          (err as { code?: string }).code = pgCode;
          throw err;
        }),
      }));
      vi.resetModules();

      const bridge = await import('../src/services/enterpriseMarketplaceBridge');
      const fakeConn = (() => undefined) as never;
      const res = await bridge.readMarketplaceProfitabilityCostsBridge(
        fakeConn,
        'tenant-1',
        PROFITABILITY_INPUT
      );
      expect(res.lines).toEqual([]);
      expect(res.totalsByCurrency).toEqual({});
      expect(res.reviewFlags).toEqual([]);
    }
  });

  it('propagates unexpected TypeError instead of silently swallowing bugs', async () => {
    vi.stubEnv('EDITION', 'enterprise');
    vi.doMock('@enterprise/lib/integrations/marketplace', () => ({
      readMarketplaceProfitabilityCosts: vi.fn(async () => {
        throw new TypeError('unexpected profitability bug');
      }),
    }));
    vi.resetModules();

    const bridge = await import('../src/services/enterpriseMarketplaceBridge');
    const fakeConn = (() => undefined) as never;
    await expect(
      bridge.readMarketplaceProfitabilityCostsBridge(
        fakeConn,
        'tenant-1',
        PROFITABILITY_INPUT
      )
    ).rejects.toThrow('unexpected profitability bug');
  });

  it('passes through structured EE profitability results when EE is available', async () => {
    vi.stubEnv('EDITION', 'ee');
    const expected = {
      tenant: 'tenant-1',
      scope: PROFITABILITY_INPUT.scope,
      queryMode: 'period' as const,
      asOf: null,
      periodStart: PROFITABILITY_INPUT.periodStart,
      periodEnd: PROFITABILITY_INPUT.periodEnd,
      observedAsOf: null,
      lines: [{ lineKey: 'line-1', totalCost: '1600.000000', currencyCode: 'USD' }],
      attributedLines: [{ lineKey: 'line-1', totalCost: '1600.000000', currencyCode: 'USD' }],
      unattributedResidualLines: [],
      unmatchedStatementLines: [],
      replacedEstimates: [],
      poolResiduals: [],
      currencies: ['USD'],
      totalsByCurrency: {
        USD: {
          currencyCode: 'USD',
          attributedTotal: '1600.000000',
          unattributedResidualTotal: '0.000000',
          unmatchedStatementTotal: '0.000000',
          effectiveTotal: '1600.000000',
          finalTotal: '1600.000000',
          estimatedTotal: '0.000000',
          replacedEstimatedTotal: '1500.000000',
        },
      },
      reviewFlags: [],
      hasFinalStatements: true,
      hasEstimatedCosts: false,
      hasUnattributedResidual: false,
      hasReviewFlags: false,
    };
    const spy = vi.fn(async () => expected);
    vi.doMock('@enterprise/lib/integrations/marketplace', () => ({
      readMarketplaceProfitabilityCosts: spy,
    }));
    vi.resetModules();

    const bridge = await import('../src/services/enterpriseMarketplaceBridge');
    const fakeConn = (() => undefined) as never;
    const res = await bridge.readMarketplaceProfitabilityCostsBridge(
      fakeConn,
      'tenant-1',
      PROFITABILITY_INPUT
    );
    expect(spy).toHaveBeenCalledTimes(1);
    expect(res).toEqual(expected);
  });
});

describe('Finalization version recheck bridge (S11 F025) — CE & EE behavior', () => {
  const FINALIZE_INPUT = {
    invoiceId: 'inv-1',
    expectedVersion: {
      versionToken: 'sha256:expected-token',
      sourceVersion: 'sha256:src-1',
    },
  };

  it('stays inert in CE builds without importing EE or querying DB', async () => {
    vi.stubEnv('EDITION', 'community');
    vi.stubEnv('NEXT_PUBLIC_EDITION', 'community');
    vi.resetModules();

    const bridge = await import('../src/services/enterpriseMarketplaceBridge');
    const fakeConn = vi.fn() as never;
    const stamp = await bridge.computeInvoiceMarketplaceVersionStampBridge(
      fakeConn,
      'tenant-1',
      { invoiceId: 'inv-1' }
    );
    expect(stamp).toEqual({ hasBoundItems: false, stamp: null });

    const check = await bridge.verifyInvoiceMarketplaceFinalizationBridge(
      fakeConn,
      'tenant-1',
      FINALIZE_INPUT
    );
    expect(check).toMatchObject({
      ok: true,
      blocked: false,
      hasBoundItems: false,
      conflictCode: null,
      driftedDimensions: [],
      drifts: [],
    });
    expect(fakeConn).not.toHaveBeenCalled();
  });

  it('degrades cleanly on PostgreSQL 42P01 and 42703 without blocking finalize', async () => {
    for (const pgCode of ['42P01', '42703']) {
      vi.stubEnv('EDITION', 'enterprise');
      vi.doMock('@enterprise/lib/integrations/marketplace', () => ({
        verifyInvoiceMarketplaceFinalization: vi.fn(async () => {
          const err = new Error(`pg error ${pgCode}`);
          (err as { code?: string }).code = pgCode;
          throw err;
        }),
        computeMarketplaceBoundInvoiceVersionStamp: vi.fn(async () => {
          const err = new Error(`pg error ${pgCode}`);
          (err as { code?: string }).code = pgCode;
          throw err;
        }),
      }));
      vi.resetModules();

      const bridge = await import('../src/services/enterpriseMarketplaceBridge');
      const fakeConn = (() => undefined) as never;
      expect(
        await bridge.computeInvoiceMarketplaceVersionStampBridge(fakeConn, 'tenant-1', {
          invoiceId: 'inv-1',
        })
      ).toEqual({ hasBoundItems: false, stamp: null });
      expect(
        await bridge.verifyInvoiceMarketplaceFinalizationBridge(
          fakeConn,
          'tenant-1',
          FINALIZE_INPUT
        )
      ).toMatchObject({ ok: true, blocked: false, hasBoundItems: false });
    }
  });

  it('short-circuits via schema.hasTable before querying when marketplace_contract_item_bindings is absent (pre-S8 tx safety)', async () => {
    vi.stubEnv('EDITION', 'enterprise');
    const stampSpy = vi.fn(async () => {
      throw new Error('should not be called when table is absent');
    });
    const verifySpy = vi.fn(async () => {
      throw new Error('should not be called when table is absent');
    });
    vi.doMock('@enterprise/lib/integrations/marketplace', () => ({
      computeMarketplaceBoundInvoiceVersionStamp: stampSpy,
      verifyInvoiceMarketplaceFinalization: verifySpy,
    }));
    vi.resetModules();

    const bridge = await import('../src/services/enterpriseMarketplaceBridge');
    const hasTable = vi.fn(async () => false);
    const fakeConn = Object.assign(() => undefined, {
      schema: { hasTable },
    }) as never;

    expect(
      await bridge.computeInvoiceMarketplaceVersionStampBridge(fakeConn, 'tenant-1', {
        invoiceId: 'inv-1',
      })
    ).toEqual({ hasBoundItems: false, stamp: null });
    expect(
      await bridge.verifyInvoiceMarketplaceFinalizationBridge(
        fakeConn,
        'tenant-1',
        FINALIZE_INPUT
      )
    ).toMatchObject({ ok: true, blocked: false, hasBoundItems: false });
    expect(hasTable).toHaveBeenCalledWith('marketplace_contract_item_bindings');
    expect(hasTable).toHaveBeenCalledTimes(2);
    expect(stampSpy).not.toHaveBeenCalled();
    expect(verifySpy).not.toHaveBeenCalled();
  });

  it('propagates unexpected TypeError instead of silently failing open', async () => {
    vi.stubEnv('EDITION', 'enterprise');
    vi.doMock('@enterprise/lib/integrations/marketplace', () => ({
      verifyInvoiceMarketplaceFinalization: vi.fn(async () => {
        throw new TypeError('unexpected finalization guard bug');
      }),
    }));
    vi.resetModules();

    const bridge = await import('../src/services/enterpriseMarketplaceBridge');
    const fakeConn = (() => undefined) as never;
    await expect(
      bridge.verifyInvoiceMarketplaceFinalizationBridge(fakeConn, 'tenant-1', FINALIZE_INPUT)
    ).rejects.toThrow('unexpected finalization guard bug');
  });

  it('passes through structured drift conflicts from EE and builds MarketplaceFinalizationVersionConflictError', async () => {
    vi.stubEnv('EDITION', 'ee');
    const blockedResult = {
      ok: false,
      blocked: true,
      hasBoundItems: true,
      conflictCode: 'version_drift' as const,
      reason: 'Source evidence drifted since preview.',
      driftedDimensions: ['source' as const],
      drifts: [
        {
          dimension: 'source' as const,
          expected: 'sha256:src-1',
          actual: 'sha256:src-2',
          message: 'Source evidence drifted since preview.',
        },
      ],
      expectedVersion: FINALIZE_INPUT.expectedVersion,
      actualStamp: {
        versionToken: 'sha256:actual-token',
        tenant: 'tenant-1',
        invoiceId: 'inv-1',
        bindingIds: ['binding-1'],
        components: {
          sourceVersion: 'sha256:src-2',
          policyVersion: 'sha256:pol-1',
          draftStateVersion: 'sha256:draft-1',
          contractRevisionVersion: 'sha256:rev-1',
        },
        itemStamps: [],
        computedAt: '2026-02-01T00:00:00.000Z',
      },
    };
    const spy = vi.fn(async () => blockedResult);
    vi.doMock('@enterprise/lib/integrations/marketplace', () => ({
      verifyInvoiceMarketplaceFinalization: spy,
    }));
    vi.resetModules();

    const bridge = await import('../src/services/enterpriseMarketplaceBridge');
    const fakeConn = (() => undefined) as never;
    const res = await bridge.verifyInvoiceMarketplaceFinalizationBridge(
      fakeConn,
      'tenant-1',
      FINALIZE_INPUT
    );
    expect(spy).toHaveBeenCalledTimes(1);
    expect(res).toEqual(blockedResult);

    const conflictErr = new bridge.MarketplaceFinalizationVersionConflictError('inv-1', res);
    expect(conflictErr).toBeInstanceOf(Error);
    expect(conflictErr.code).toBe('version_drift');
    expect(conflictErr.driftedDimensions).toEqual(['source']);
    expect(conflictErr.invoiceId).toBe('inv-1');
  });
});

describe('Invoice licence evidence snapshot bridge (S12 F026/F027) — CE & EE behavior', () => {
  const ACTOR = { user_id: 'user-1', tenant: 'tenant-1', user_type: 'internal' };

  it('stays completely inert with zero DB queries in CE builds', async () => {
    vi.stubEnv('EDITION', 'community');
    vi.stubEnv('NEXT_PUBLIC_EDITION', 'community');
    vi.resetModules();

    const bridge = await import('../src/services/enterpriseMarketplaceBridge');
    const fakeConn = vi.fn() as never;

    expect(
      await bridge.captureDraftInvoiceMarketplaceEvidenceSnapshotBridge(fakeConn, 'tenant-1', {
        invoiceId: 'inv-1',
      })
    ).toEqual({ action: 'skipped_unbound', snapshot: null });

    expect(
      await bridge.finalizeInvoiceMarketplaceEvidenceSnapshotBridge(fakeConn, 'tenant-1', {
        invoiceId: 'inv-1',
      })
    ).toEqual({ action: 'skipped_unbound', snapshot: null });

    expect(
      await bridge.unfinalizeInvoiceMarketplaceEvidenceSnapshotBridge(fakeConn, 'tenant-1', {
        invoiceId: 'inv-1',
      })
    ).toEqual({ action: 'skipped_unbound', snapshot: null });

    expect(
      await bridge.deleteDraftInvoiceMarketplaceEvidenceSnapshotBridge(fakeConn, 'tenant-1', 'inv-1')
    ).toEqual({ deleted: false });

    expect(
      await bridge.readInternalInvoiceMarketplaceEvidenceSnapshotBridge(fakeConn, 'tenant-1', {
        invoiceId: 'inv-1',
        user: ACTOR,
      })
    ).toBeNull();

    expect(
      await bridge.readClientSafeInvoiceMarketplaceEvidenceSnapshotBridge(fakeConn, 'tenant-1', {
        invoiceId: 'inv-1',
        user: ACTOR,
      })
    ).toBeNull();

    expect(fakeConn).not.toHaveBeenCalled();
  });

  it('short-circuits via schema.hasTable on pre-S12 schemas without poisoning active transactions', async () => {
    vi.stubEnv('EDITION', 'enterprise');
    const captureSpy = vi.fn(async () => {
      throw new Error('should not be invoked when snapshot table is absent');
    });
    const finalizeSpy = vi.fn(async () => {
      throw new Error('should not be invoked when snapshot table is absent');
    });
    const unfinalizeSpy = vi.fn(async () => {
      throw new Error('should not be invoked when snapshot table is absent');
    });
    const deleteSpy = vi.fn(async () => {
      throw new Error('should not be invoked when snapshot table is absent');
    });
    const readInternalSpy = vi.fn(async () => {
      throw new Error('should not be invoked when snapshot table is absent');
    });
    const readClientSafeSpy = vi.fn(async () => {
      throw new Error('should not be invoked when snapshot table is absent');
    });
    vi.doMock('@enterprise/lib/integrations/marketplace', () => ({
      captureDraftInvoiceEvidenceSnapshot: captureSpy,
      finalizeInvoiceEvidenceSnapshot: finalizeSpy,
      unfinalizeInvoiceEvidenceSnapshot: unfinalizeSpy,
      deleteDraftInvoiceEvidenceSnapshot: deleteSpy,
      readInternalInvoiceEvidenceSnapshot: readInternalSpy,
      readClientSafeInvoiceEvidenceSnapshot: readClientSafeSpy,
    }));
    vi.resetModules();

    const bridge = await import('../src/services/enterpriseMarketplaceBridge');
    const hasTable = vi.fn(async () => false);
    const fakeConn = Object.assign(() => undefined, {
      schema: { hasTable },
    }) as never;

    expect(
      await bridge.captureDraftInvoiceMarketplaceEvidenceSnapshotBridge(fakeConn, 'tenant-1', {
        invoiceId: 'inv-1',
      })
    ).toEqual({ action: 'skipped_unbound', snapshot: null });
    expect(
      await bridge.finalizeInvoiceMarketplaceEvidenceSnapshotBridge(fakeConn, 'tenant-1', {
        invoiceId: 'inv-1',
      })
    ).toEqual({ action: 'skipped_unbound', snapshot: null });
    expect(
      await bridge.unfinalizeInvoiceMarketplaceEvidenceSnapshotBridge(fakeConn, 'tenant-1', {
        invoiceId: 'inv-1',
      })
    ).toEqual({ action: 'skipped_unbound', snapshot: null });
    expect(
      await bridge.deleteDraftInvoiceMarketplaceEvidenceSnapshotBridge(fakeConn, 'tenant-1', 'inv-1')
    ).toEqual({ deleted: false });
    expect(
      await bridge.readInternalInvoiceMarketplaceEvidenceSnapshotBridge(fakeConn, 'tenant-1', {
        invoiceId: 'inv-1',
        user: ACTOR,
      })
    ).toBeNull();
    expect(
      await bridge.readClientSafeInvoiceMarketplaceEvidenceSnapshotBridge(fakeConn, 'tenant-1', {
        invoiceId: 'inv-1',
        user: ACTOR,
      })
    ).toBeNull();

    expect(hasTable).toHaveBeenCalledWith('marketplace_invoice_evidence_snapshots');
    expect(captureSpy).not.toHaveBeenCalled();
    expect(finalizeSpy).not.toHaveBeenCalled();
    expect(unfinalizeSpy).not.toHaveBeenCalled();
    expect(deleteSpy).not.toHaveBeenCalled();
    expect(readInternalSpy).not.toHaveBeenCalled();
    expect(readClientSafeSpy).not.toHaveBeenCalled();
  });

  it('degrades cleanly on PG 42P01/42703 or CE edition_unavailable and propagates unexpected TypeError and authorization errors', async () => {
    for (const errCode of ['42P01', '42703', 'edition_unavailable']) {
      vi.stubEnv('EDITION', 'enterprise');
      vi.doMock('@enterprise/lib/integrations/marketplace', () => ({
        captureDraftInvoiceEvidenceSnapshot: vi.fn(async () => {
          const err = new Error(`code ${errCode}`);
          (err as { code?: string }).code = errCode;
          throw err;
        }),
        finalizeInvoiceEvidenceSnapshot: vi.fn(async () => {
          const err = new Error(`code ${errCode}`);
          (err as { code?: string }).code = errCode;
          throw err;
        }),
        unfinalizeInvoiceEvidenceSnapshot: vi.fn(async () => {
          const err = new Error(`code ${errCode}`);
          (err as { code?: string }).code = errCode;
          throw err;
        }),
        deleteDraftInvoiceEvidenceSnapshot: vi.fn(async () => {
          const err = new Error(`code ${errCode}`);
          (err as { code?: string }).code = errCode;
          throw err;
        }),
        readInternalInvoiceEvidenceSnapshot: vi.fn(async () => {
          const err = new Error(`code ${errCode}`);
          (err as { code?: string }).code = errCode;
          throw err;
        }),
        readClientSafeInvoiceEvidenceSnapshot: vi.fn(async () => {
          const err = new Error(`code ${errCode}`);
          (err as { code?: string }).code = errCode;
          throw err;
        }),
      }));
      vi.resetModules();

      const bridge = await import('../src/services/enterpriseMarketplaceBridge');
      const fakeConn = (() => undefined) as never;
      expect(
        await bridge.captureDraftInvoiceMarketplaceEvidenceSnapshotBridge(fakeConn, 'tenant-1', {
          invoiceId: 'inv-1',
        })
      ).toEqual({ action: 'skipped_unbound', snapshot: null });
      expect(
        await bridge.finalizeInvoiceMarketplaceEvidenceSnapshotBridge(fakeConn, 'tenant-1', {
          invoiceId: 'inv-1',
        })
      ).toEqual({ action: 'skipped_unbound', snapshot: null });
      expect(
        await bridge.unfinalizeInvoiceMarketplaceEvidenceSnapshotBridge(fakeConn, 'tenant-1', {
          invoiceId: 'inv-1',
        })
      ).toEqual({ action: 'skipped_unbound', snapshot: null });
      expect(
        await bridge.deleteDraftInvoiceMarketplaceEvidenceSnapshotBridge(fakeConn, 'tenant-1', 'inv-1')
      ).toEqual({ deleted: false });
      expect(
        await bridge.readInternalInvoiceMarketplaceEvidenceSnapshotBridge(fakeConn, 'tenant-1', {
          invoiceId: 'inv-1',
          user: ACTOR,
        })
      ).toBeNull();
      expect(
        await bridge.readClientSafeInvoiceMarketplaceEvidenceSnapshotBridge(fakeConn, 'tenant-1', {
          invoiceId: 'inv-1',
          user: ACTOR,
        })
      ).toBeNull();
    }

    // TypeError and forbidden/snapshot_immutable errors must propagate cleanly
    vi.stubEnv('EDITION', 'enterprise');
    vi.doMock('@enterprise/lib/integrations/marketplace', () => ({
      captureDraftInvoiceEvidenceSnapshot: vi.fn(async () => {
        throw new TypeError('snapshot capture bug');
      }),
      unfinalizeInvoiceEvidenceSnapshot: vi.fn(async () => {
        throw new TypeError('snapshot unfinalize bug');
      }),
      readClientSafeInvoiceEvidenceSnapshot: vi.fn(async () => {
        const err = new Error('Permission denied');
        (err as { code?: string }).code = 'forbidden';
        throw err;
      }),
    }));
    vi.resetModules();

    const bridge = await import('../src/services/enterpriseMarketplaceBridge');
    const fakeConn = (() => undefined) as never;
    await expect(
      bridge.captureDraftInvoiceMarketplaceEvidenceSnapshotBridge(fakeConn, 'tenant-1', {
        invoiceId: 'inv-1',
      })
    ).rejects.toThrow('snapshot capture bug');
    await expect(
      bridge.unfinalizeInvoiceMarketplaceEvidenceSnapshotBridge(fakeConn, 'tenant-1', {
        invoiceId: 'inv-1',
      })
    ).rejects.toThrow('snapshot unfinalize bug');
    await expect(
      bridge.readClientSafeInvoiceMarketplaceEvidenceSnapshotBridge(fakeConn, 'tenant-1', {
        invoiceId: 'inv-1',
        user: ACTOR,
      })
    ).rejects.toThrow('Permission denied');
  });

  it('passes through structured EE snapshot capture, finalize, unfinalize, delete, and read results', async () => {
    vi.stubEnv('EDITION', 'ee');
    const clientSafePayload = {
      invoiceId: 'inv-1',
      invoiceNumber: 'INV-1',
      currencyCode: 'USD',
      billingPeriodStart: '2026-01-01',
      billingPeriodEnd: '2026-02-01',
      finalizedAt: '2026-02-01T00:00:00.000Z',
      segments: [],
    };
    const captureSpy = vi.fn(async () => ({ action: 'captured' as const, snapshot: { snapshotId: 'snap-1' } }));
    const finalizeSpy = vi.fn(async () => ({ action: 'finalized' as const, snapshot: { snapshotId: 'snap-1' } }));
    const unfinalizeSpy = vi.fn(async () => ({
      action: 'reopened' as const,
      snapshot: { snapshotId: 'snap-1', snapshotStatus: 'draft' },
    }));
    const deleteSpy = vi.fn(async () => ({ deleted: true }));
    const readInternalSpy = vi.fn(async () => ({ snapshotId: 'snap-1', snapshotStatus: 'finalized' }));
    const readClientSafeSpy = vi.fn(async () => clientSafePayload);

    vi.doMock('@enterprise/lib/integrations/marketplace', () => ({
      captureDraftInvoiceEvidenceSnapshot: captureSpy,
      finalizeInvoiceEvidenceSnapshot: finalizeSpy,
      unfinalizeInvoiceEvidenceSnapshot: unfinalizeSpy,
      deleteDraftInvoiceEvidenceSnapshot: deleteSpy,
      readInternalInvoiceEvidenceSnapshot: readInternalSpy,
      readClientSafeInvoiceEvidenceSnapshot: readClientSafeSpy,
    }));
    vi.resetModules();

    const bridge = await import('../src/services/enterpriseMarketplaceBridge');
    const fakeConn = (() => undefined) as never;

    expect(
      await bridge.captureDraftInvoiceMarketplaceEvidenceSnapshotBridge(fakeConn, 'tenant-1', {
        invoiceId: 'inv-1',
      })
    ).toEqual({ action: 'captured', snapshot: { snapshotId: 'snap-1' } });
    expect(
      await bridge.finalizeInvoiceMarketplaceEvidenceSnapshotBridge(fakeConn, 'tenant-1', {
        invoiceId: 'inv-1',
      })
    ).toEqual({ action: 'finalized', snapshot: { snapshotId: 'snap-1' } });
    expect(
      await bridge.unfinalizeInvoiceMarketplaceEvidenceSnapshotBridge(fakeConn, 'tenant-1', {
        invoiceId: 'inv-1',
      })
    ).toEqual({ action: 'reopened', snapshot: { snapshotId: 'snap-1', snapshotStatus: 'draft' } });
    expect(
      await bridge.deleteDraftInvoiceMarketplaceEvidenceSnapshotBridge(fakeConn, 'tenant-1', 'inv-1')
    ).toEqual({ deleted: true });
    expect(
      await bridge.readInternalInvoiceMarketplaceEvidenceSnapshotBridge(fakeConn, 'tenant-1', {
        invoiceId: 'inv-1',
        user: ACTOR,
      })
    ).toEqual({ snapshotId: 'snap-1', snapshotStatus: 'finalized' });
    expect(
      await bridge.readClientSafeInvoiceMarketplaceEvidenceSnapshotBridge(fakeConn, 'tenant-1', {
        invoiceId: 'inv-1',
        user: ACTOR,
      })
    ).toEqual(clientSafePayload);
  });

  it('degrades to inert results when EDITION=ee toggles dynamically against the real CE @enterprise stub', async () => {
    vi.stubEnv('EDITION', 'ee');
    vi.stubEnv('NEXT_PUBLIC_EDITION', 'enterprise');
    vi.doMock('@enterprise/lib/integrations/marketplace', async () =>
      await vi.importActual<Record<string, unknown>>('../../ee/src/lib/integrations/marketplace')
    );
    vi.resetModules();

    const bridge = await import('../src/services/enterpriseMarketplaceBridge');
    const fakeConn = (() => undefined) as never;

    expect(
      await bridge.captureDraftInvoiceMarketplaceEvidenceSnapshotBridge(fakeConn, 'tenant-1', {
        invoiceId: 'inv-1',
      })
    ).toEqual({ action: 'skipped_unbound', snapshot: null });
    expect(
      await bridge.finalizeInvoiceMarketplaceEvidenceSnapshotBridge(fakeConn, 'tenant-1', {
        invoiceId: 'inv-1',
      })
    ).toEqual({ action: 'skipped_unbound', snapshot: null });
    expect(
      await bridge.unfinalizeInvoiceMarketplaceEvidenceSnapshotBridge(fakeConn, 'tenant-1', {
        invoiceId: 'inv-1',
      })
    ).toEqual({ action: 'skipped_unbound', snapshot: null });
    expect(
      await bridge.deleteDraftInvoiceMarketplaceEvidenceSnapshotBridge(fakeConn, 'tenant-1', 'inv-1')
    ).toEqual({ deleted: false });
    expect(
      await bridge.readInternalInvoiceMarketplaceEvidenceSnapshotBridge(fakeConn, 'tenant-1', {
        invoiceId: 'inv-1',
        user: ACTOR,
      })
    ).toBeNull();
    expect(
      await bridge.readClientSafeInvoiceMarketplaceEvidenceSnapshotBridge(fakeConn, 'tenant-1', {
        invoiceId: 'inv-1',
        user: ACTOR,
      })
    ).toBeNull();
  });
});

describe('Invoice licence breakdown presentation bridge (S18 F036) — CE & EE behavior', () => {
  const SAMPLE_CLIENT_SAFE_SNAPSHOT = {
    invoiceId: 'inv-1',
    invoiceNumber: 'INV-1',
    currencyCode: 'USD',
    billingPeriodStart: '2026-01-27',
    billingPeriodEnd: '2026-02-26',
    finalizedAt: '2026-02-27T00:00:00.000Z',
    segments: [
      {
        productName: 'M365 E3',
        productSku: 'M365-E3',
        unitOfMeasure: 'seat',
        lineDescription: 'Monthly subscription',
        segmentStart: '2026-01-27',
        segmentEnd: '2026-02-26',
        quantity: '20.000000',
        isProrated: false,
        coveredDays: 30,
        periodDays: 30,
        segmentKind: 'recurring' as const,
        sellUnitRateMinorUnits: 10000,
        sellNetAmountMinorUnits: 200000,
        currencyCode: 'USD',
      },
    ],
  };

  it('stays completely inert in CE builds even when marketplace-core is forced ON', async () => {
    for (const edition of ['', 'community']) {
      vi.stubEnv('EDITION', edition);
      vi.stubEnv('NEXT_PUBLIC_EDITION', edition);
      vi.stubEnv('NEXT_PUBLIC_FORCE_FEATURE_FLAGS', 'marketplace-core:true');
      vi.resetModules();

      const bridge = await import('../src/services/enterpriseMarketplaceBridge');
      expect(bridge.isEnterpriseMarketplaceBuild()).toBe(false);
      // Flag evaluates true, yet edition boundary keeps every bridge inert with 0 SQL
      expect(await bridge.isMarketplaceCoreFlagEnabled({ tenantId: 'tenant-1' })).toBe(true);

      const fakeConn = vi.fn() as never;
      expect(
        await bridge.readClientSafeInvoiceMarketplaceEvidenceSnapshotBridge(fakeConn, 'tenant-1', {
          invoiceId: 'inv-1',
          user: { user_id: 'user-1', tenant: 'tenant-1', user_type: 'client' },
        })
      ).toBeNull();
      expect(
        await bridge.buildInvoiceLicenceBreakdownTemplateRowsBridge(SAMPLE_CLIENT_SAFE_SNAPSHOT)
      ).toEqual([]);
      expect(
        await bridge.renderInvoiceLicenceBreakdownAppendixHtmlBridge(SAMPLE_CLIENT_SAFE_SNAPSHOT)
      ).toBeNull();
      expect(
        await bridge.appendLicenceBreakdownAppendixToHtmlDocumentBridge(
          '<body>doc</body>',
          '<section>appendix</section>'
        )
      ).toBe('<body>doc</body>');
      expect(fakeConn).not.toHaveBeenCalled();
    }
  });

  it('degrades cleanly on 42P01 / edition_unavailable and passes through EE presentation helpers', async () => {
    for (const errCode of ['42P01', 'edition_unavailable']) {
      vi.stubEnv('EDITION', 'enterprise');
      vi.doMock('@enterprise/lib/integrations/marketplace', () => ({
        buildInvoiceLicenceBreakdownTemplateRowsPure: vi.fn(() => {
          const err = new Error(`err ${errCode}`);
          (err as { code?: string }).code = errCode;
          throw err;
        }),
        renderInvoiceLicenceBreakdownAppendixHtml: vi.fn(() => {
          const err = new Error(`err ${errCode}`);
          (err as { code?: string }).code = errCode;
          throw err;
        }),
        appendLicenceBreakdownAppendixToHtmlDocument: vi.fn(() => {
          const err = new Error(`err ${errCode}`);
          (err as { code?: string }).code = errCode;
          throw err;
        }),
      }));
      vi.resetModules();

      const bridge = await import('../src/services/enterpriseMarketplaceBridge');
      expect(
        await bridge.buildInvoiceLicenceBreakdownTemplateRowsBridge(SAMPLE_CLIENT_SAFE_SNAPSHOT)
      ).toEqual([]);
      expect(
        await bridge.renderInvoiceLicenceBreakdownAppendixHtmlBridge(SAMPLE_CLIENT_SAFE_SNAPSHOT)
      ).toBeNull();
      expect(
        await bridge.appendLicenceBreakdownAppendixToHtmlDocumentBridge(
          '<body>doc</body>',
          '<section/>'
        )
      ).toBe('<body>doc</body>');
    }

    // Pass-through when EE presenter is available
    vi.stubEnv('EDITION', 'ee');
    const mockRows = [
      {
        ...SAMPLE_CLIENT_SAFE_SNAPSHOT.segments[0],
        dateRangeLabel: '01/27/2026 – 02/26/2026',
        quantity: '20',
        prorationLabel: null,
      },
    ];
    vi.doMock('@enterprise/lib/integrations/marketplace', () => ({
      buildInvoiceLicenceBreakdownTemplateRowsPure: vi.fn(() => mockRows),
      renderInvoiceLicenceBreakdownAppendixHtml: vi.fn(
        () => '<section data-invoice-licence-breakdown-appendix="true">OK</section>'
      ),
      appendLicenceBreakdownAppendixToHtmlDocument: vi.fn((doc: string, block: string) =>
        doc.replace('</body>', `${block}</body>`)
      ),
    }));
    vi.resetModules();

    const bridge = await import('../src/services/enterpriseMarketplaceBridge');
    expect(
      await bridge.buildInvoiceLicenceBreakdownTemplateRowsBridge(SAMPLE_CLIENT_SAFE_SNAPSHOT)
    ).toEqual(mockRows);
    const appendix = await bridge.renderInvoiceLicenceBreakdownAppendixHtmlBridge(
      SAMPLE_CLIENT_SAFE_SNAPSHOT
    );
    expect(appendix).toContain('data-invoice-licence-breakdown-appendix="true"');
    expect(
      await bridge.appendLicenceBreakdownAppendixToHtmlDocumentBridge(
        '<html><body><p>inv</p></body></html>',
        appendix
      )
    ).toContain('data-invoice-licence-breakdown-appendix="true"');
  });
});

describe('static: single CE-safe marketplace bridge in packages/billing/src', () => {
  const servicesDir = path.resolve(__dirname, '../src/services');

  it('the bridge has exactly one guarded dynamic import and no static @enterprise import', () => {
    const src = readFileSync(
      path.join(servicesDir, 'enterpriseMarketplaceBridge.ts'),
      'utf8'
    );
    expect(
      src.match(/import\(\s*['"]@enterprise\/lib\/integrations\/marketplace['"]\s*\)/g)
    ).toHaveLength(1);
    expect(src).not.toMatch(/^import .* from ['"]@enterprise/m);
  });

  it('no other file in packages/billing/src imports @enterprise/lib/integrations/marketplace', () => {
    const root = path.resolve(servicesDir, '..');
    const walk = (d: string): string[] =>
      readdirSync(d, { withFileTypes: true }).flatMap((entry) =>
        entry.isDirectory()
          ? walk(path.join(d, entry.name))
          : /\.(ts|tsx)$/.test(entry.name) && !/\.test\./.test(entry.name)
            ? [path.join(d, entry.name)]
            : []
      );

    const offenders = walk(root)
      .filter((f) => !f.endsWith('enterpriseMarketplaceBridge.ts'))
      .filter((f) =>
        /import\(\s*['"]@enterprise\/lib\/integrations\/marketplace['"]|from\s+['"]@enterprise\/lib\/integrations\/marketplace['"]/.test(
          readFileSync(f, 'utf8')
        )
      );
    expect(offenders).toEqual([]);
  });
});
