import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_MARKETPLACE_MAX_PAGES,
  DEFAULT_MARKETPLACE_PAGE_SIZE,
  FIXTURE_CONSUMPTION_DELTA_STREAM,
  FIXTURE_CONSUMPTION_SNAPSHOT_STREAM,
  FIXTURE_INITIAL_CHECKPOINT_KEY,
  FIXTURE_PROCUREMENT_DELTA_STREAM,
  FIXTURE_PROCUREMENT_SNAPSHOT_STREAM,
  MAX_MARKETPLACE_MAX_PAGES,
  MAX_MARKETPLACE_PAGE_SIZE,
  MarketplaceReaderError,
  MarketplaceRunnerConfigurationError,
  buildBoundedCredentialSecretRefs,
  canonicalJsonStringify,
  computeMarketplaceContentFingerprint,
  createCombinedFixtureProvider,
  createConsumptionFixtureProvider,
  createProcurementFixtureProvider,
  defaultMarketplaceProviderRegistry,
  normalizeExactDecimal,
  scrubMarketplaceRecord,
  scrubMarketplaceSecrets,
  validateBoundedPagination,
  validateMarketplaceReaderResponse,
  type MarketplaceNormalizedRecord,
  type MarketplaceReaderResponse,
} from '@ee/lib/integrations/marketplace';
import * as ceStubMarketplace from '@alga-psa/ee-stubs/lib/integrations/marketplace';
import {
  MARKETPLACE_READER_INGEST_JOB,
  marketplaceReaderIngestHandler,
} from '../../../lib/jobs/handlers/marketplaceReaderIngestHandler';

const ORIGINAL_EDITION = process.env.EDITION;
const ORIGINAL_PUBLIC_EDITION = process.env.NEXT_PUBLIC_EDITION;

afterEach(() => {
  if (ORIGINAL_EDITION === undefined) {
    delete process.env.EDITION;
  } else {
    process.env.EDITION = ORIGINAL_EDITION;
  }
  if (ORIGINAL_PUBLIC_EDITION === undefined) {
    delete process.env.NEXT_PUBLIC_EDITION;
  } else {
    process.env.NEXT_PUBLIC_EDITION = ORIGINAL_PUBLIC_EDITION;
  }
});

describe('Marketplace reader runner unit behavior (S2: F005, F006, F009)', () => {
  it('keeps defaultMarketplaceProviderRegistry empty even after importing and instantiating fixture providers (F004, F009)', () => {
    const procurement = createProcurementFixtureProvider();
    const consumption = createConsumptionFixtureProvider();
    const combined = createCombinedFixtureProvider();

    expect(procurement.readerKinds).toEqual(['procurement']);
    expect(consumption.readerKinds).toEqual(['consumption']);
    expect(combined.readerKinds).toEqual(['procurement', 'consumption']);
    expect(defaultMarketplaceProviderRegistry.listProviders()).toEqual([]);
    expect(defaultMarketplaceProviderRegistry.discoverCapabilities()).toEqual([]);
  });

  it('enforces bounded pagination and retry configuration limits', () => {
    expect(validateBoundedPagination({})).toMatchObject({
      pageSize: DEFAULT_MARKETPLACE_PAGE_SIZE,
      maxPages: DEFAULT_MARKETPLACE_MAX_PAGES,
    });
    expect(validateBoundedPagination({ pageSize: 1, maxPages: 1, maxRetries: 0, retryBaseDelayMs: 0, leaseTtlMs: 100 })).toEqual({
      pageSize: 1,
      maxPages: 1,
      maxRetries: 0,
      retryBaseDelayMs: 0,
      leaseTtlMs: 100,
    });

    for (const bad of [
      { pageSize: 0 },
      { pageSize: -5 },
      { pageSize: MAX_MARKETPLACE_PAGE_SIZE + 1 },
      { pageSize: 1.5 },
      { maxPages: 0 },
      { maxPages: MAX_MARKETPLACE_MAX_PAGES + 1 },
      { maxRetries: -1 },
      { retryBaseDelayMs: -10 },
      { leaseTtlMs: 50 },
    ]) {
      expect(() => validateBoundedPagination(bad)).toThrowError(
        MarketplaceRunnerConfigurationError
      );
    }
  });

  it('validates and bounds credential secret references against provider credentialRequirements', () => {
    const provider = createProcurementFixtureProvider();

    const bounded = buildBoundedCredentialSecretRefs(provider, {
      distributor_api_key: '  tenant-secret-ref-1  ',
    });
    expect(bounded).toEqual({ distributor_api_key: 'tenant-secret-ref-1' });
    expect(Object.isFrozen(bounded)).toBe(true);

    // Missing required credential slot -> invalid_credentials
    try {
      buildBoundedCredentialSecretRefs(provider, {});
      expect.unreachable('Expected invalid_credentials for missing required key');
    } catch (error) {
      expect(error).toBeInstanceOf(MarketplaceReaderError);
      expect((error as MarketplaceReaderError).code).toBe('invalid_credentials');
    }

    // Undeclared extra credential slot -> invalid_credentials
    try {
      buildBoundedCredentialSecretRefs(provider, {
        distributor_api_key: 'tenant-secret-ref-1',
        undeclared_admin_token: 'tenant-secret-ref-evil',
      });
      expect.unreachable('Expected invalid_credentials for undeclared key');
    } catch (error) {
      expect(error).toBeInstanceOf(MarketplaceReaderError);
      expect((error as MarketplaceReaderError).code).toBe('invalid_credentials');
    }
  });

  it('computes deterministic canonical content fingerprints independent of key order and observedAt', () => {
    expect(normalizeExactDecimal('40')).toBe('40.000000');
    expect(normalizeExactDecimal('123.456789')).toBe('123.456789');
    expect(normalizeExactDecimal('0', { requireInteger: true })).toBe('0.000000');
    expect(() => normalizeExactDecimal('1.5', { requireInteger: true })).toThrow(RangeError);
    expect(() => normalizeExactDecimal('-1')).toThrow(RangeError);
    expect(() => normalizeExactDecimal('1.1234567')).toThrow(RangeError);

    expect(canonicalJsonStringify({ b: 1, a: { d: 2, c: undefined, e: 3 } })).toBe(
      '{"a":{"d":2,"e":3},"b":1}'
    );

    const base = {
      entityFamily: 'assignment' as const,
      subject: {
        accountScope: 'acct-1',
        providerNamespace: 'ns-1',
        entityFamily: 'assignment' as const,
        externalId: 'assign-1',
      },
      measure: 'metered_storage',
      unit: 'gb_month',
      quantityValue: '123.456789',
      currencyCode: null,
      effective: {
        effectiveStart: '2026-11-27T00:00:00.000Z',
        effectiveEnd: '2026-12-27T00:00:00.000Z',
        effectiveDateBasis: 'source_effective' as const,
      },
      sourceEvidenceRef: 'page-1:row-1',
      sourceRevision: null,
      valueStatus: 'present' as const,
    };

    const fp1 = computeMarketplaceContentFingerprint({
      ...base,
      observedAt: '2026-12-18T08:00:00.000Z',
    });
    const fp2 = computeMarketplaceContentFingerprint({
      ...base,
      quantityValue: '123.456789',
      observedAt: '2026-12-19T12:30:00.000Z',
    });
    const fpChanged = computeMarketplaceContentFingerprint({
      ...base,
      quantityValue: '124.456789',
    });

    expect(fp1).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(fp1).toBe(fp2);
    expect(fp1).not.toBe(fpChanged);
  });

  it('scrubs resolved secrets and inline bearer tokens from error messages and nested details', () => {
    const secret = 's3cr3t+val/ue=98765';
    const raw = `Auth failed for ${secret} (${encodeURIComponent(secret)}) header Bearer abcdef1234567890`;
    const scrubbed = scrubMarketplaceSecrets(raw, [secret]);
    expect(scrubbed).not.toContain(secret);
    expect(scrubbed).not.toContain(encodeURIComponent(secret));
    expect(scrubbed).not.toContain('abcdef1234567890');
    expect(scrubbed).toContain('[REDACTED]');

    const nested = scrubMarketplaceRecord(
      { nested: [{ reason: `leaked ${secret}` }] },
      [secret]
    ) as { nested: Array<{ reason: string }> };
    expect(nested.nested[0].reason).toBe('leaked [REDACTED]');
  });

  it('validates reader responses, rejects undeclared measures explicitly, and converts invalid sibling rows into rowRejections', () => {
    const provider = createProcurementFixtureProvider();
    const stream = provider.streams[0];
    const source = {
      account_scope: 'acct-1',
      provider_namespace: 'ns-1',
      stream_key: stream.streamKey,
    };

    const validRecord: MarketplaceNormalizedRecord = {
      entityFamily: 'subscription_term',
      subject: {
        accountScope: 'acct-1',
        providerNamespace: 'ns-1',
        entityFamily: 'subscription_term',
        externalId: 'sub-valid',
      },
      measure: 'purchased_seats',
      unit: 'seat',
      quantityValue: '40',
      currencyCode: null,
      effective: {
        effectiveAt: '2026-11-27T00:00:00.000Z',
        effectiveDateBasis: 'source_effective',
      },
      observedAt: '2026-12-18T08:00:00.000Z',
      sourceEvidenceRef: 'p1:r1',
      sourceRevision: 'rev-1',
      contentFingerprint: 'fp-1',
      valueStatus: 'present',
    };

    const invalidFractionalSeat: MarketplaceNormalizedRecord = {
      ...validRecord,
      subject: { ...validRecord.subject, externalId: 'sub-bad-fractional' },
      quantityValue: '12.5',
      sourceEvidenceRef: 'p1:r2',
    };

    const invalidIntervalOffer: MarketplaceNormalizedRecord = {
      entityFamily: 'offer',
      subject: {
        accountScope: 'acct-1',
        providerNamespace: 'ns-1',
        entityFamily: 'offer',
        externalId: 'offer-bad-interval',
      },
      measure: 'unit_wholesale_cost',
      unit: 'seat_month',
      unitAmount: '80',
      currencyCode: 'USD',
      effective: {
        effectiveStart: '2026-12-27T00:00:00.000Z',
        effectiveEnd: '2026-11-27T00:00:00.000Z',
        effectiveDateBasis: 'source_effective',
      },
      observedAt: '2026-12-18T08:00:00.000Z',
      sourceEvidenceRef: 'p1:r3',
      contentFingerprint: 'fp-3',
      valueStatus: 'present',
    };

    const response: MarketplaceReaderResponse = {
      records: [validRecord, invalidFractionalSeat, invalidIntervalOffer],
      nextCheckpoint: null,
      coverage: {
        accountScope: 'acct-1',
        providerNamespace: 'ns-1',
        streamKey: stream.streamKey,
        authoritative: true,
      },
      mode: 'snapshot',
      completeness: 'complete',
      rowRejections: [
        {
          code: 'row_rejection',
          sourceEvidenceRef: 'p1:r0',
          reason: 'Reader-level malformed currency',
          field: 'currencyCode',
        },
      ],
    };

    const validated = validateMarketplaceReaderResponse(response, {
      source,
      provider,
      stream,
      pageSize: 10,
    });
    expect(validated.validRecords).toHaveLength(1);
    expect(validated.validRecords[0].subject.externalId).toBe('sub-valid');
    expect(validated.validRecords[0].quantityValue).toBe('40.000000');
    expect(validated.rowRejections).toHaveLength(3);
    expect(validated.rowRejections.map((r) => r.sourceEvidenceRef)).toEqual([
      'p1:r0',
      'p1:r2',
      'p1:r3',
    ]);

    // Undeclared measure -> explicit MarketplaceReaderError('unsupported_measure')
    const undeclaredMeasureResp: MarketplaceReaderResponse = {
      ...response,
      records: [{ ...validRecord, measure: 'gpu_hours' }],
      rowRejections: [],
    };
    try {
      validateMarketplaceReaderResponse(undeclaredMeasureResp, {
        source,
        provider,
        stream,
        pageSize: 10,
      });
      expect.unreachable('Expected unsupported_measure error');
    } catch (error) {
      expect(error).toBeInstanceOf(MarketplaceReaderError);
      expect((error as MarketplaceReaderError).code).toBe('unsupported_measure');
    }

    // Exceeding pageSize -> throws validation error
    expect(() =>
      validateMarketplaceReaderResponse(
        { ...response, records: [validRecord, validRecord], rowRejections: [] },
        { source, provider, stream, pageSize: 1 }
      )
    ).toThrow(/exceeding bounded pageSize 1/);

    // Coverage mismatch -> throws validation error
    expect(() =>
      validateMarketplaceReaderResponse(
        {
          ...response,
          records: [validRecord],
          rowRejections: [],
          coverage: { ...response.coverage, accountScope: 'wrong-acct' },
        },
        { source, provider, stream, pageSize: 10 }
      )
    ).toThrow(/does not match requested stream/);
  });

  it('produces deterministic multi-page snapshot/delta feeds and supports fault injection in fixture providers (F009)', async () => {
    const procurement = createProcurementFixtureProvider({
      faults: {
        transientFailuresByCheckpoint: {
          [FIXTURE_INITIAL_CHECKPOINT_KEY]: { remaining: 1, retryAfterMs: 0 },
        },
      },
    });
    const baseReq = {
      tenant: '00000000-0000-4000-8000-000000000001',
      connection: {
        connectionId: '00000000-0000-4000-8000-000000000010',
        providerKey: procurement.providerKey,
        contractVersion: procurement.contractVersion,
        displayName: 'Test Conn',
        credentialSecretRefs: { distributor_api_key: 'ref-1' },
        config: {},
      },
      accountScope: 'acct-1',
      providerNamespace: 'ns-1',
      streamKey: FIXTURE_PROCUREMENT_SNAPSHOT_STREAM,
      checkpoint: null as string | null,
      pageSize: 2,
    };

    // First call triggers injected transient retryable failure
    await expect(procurement.readers.procurement!.readPage(baseReq)).rejects.toMatchObject({
      code: 'retryable',
    });

    // Retry succeeds and returns bounded page 1 (2 records) -> page 2 (2 records, nextCheckpoint null)
    const p1 = await procurement.readers.procurement!.readPage(baseReq);
    expect(p1.records).toHaveLength(2);
    expect(p1.mode).toBe('snapshot');
    expect(p1.nextCheckpoint).toBe(`${FIXTURE_PROCUREMENT_SNAPSHOT_STREAM}:offset:2`);

    const p2 = await procurement.readers.procurement!.readPage({
      ...baseReq,
      checkpoint: p1.nextCheckpoint,
    });
    expect(p2.records).toHaveLength(2);
    expect(p2.nextCheckpoint).toBeNull();
    expect(p2.completeness).toBe('complete');

    // Delta stream on consumption fixture emits steady cursor at end
    const consumption = createConsumptionFixtureProvider();
    const consDeltaReq = {
      ...baseReq,
      connection: {
        ...baseReq.connection,
        providerKey: consumption.providerKey,
        credentialSecretRefs: { directory_read_token: 'ref-2' },
      },
      streamKey: FIXTURE_CONSUMPTION_DELTA_STREAM,
      pageSize: 2,
    };
    const cd1 = await consumption.readers.consumption!.readPage(consDeltaReq);
    expect(cd1.records).toHaveLength(2);
    expect(cd1.mode).toBe('delta');
    const cd2 = await consumption.readers.consumption!.readPage({
      ...consDeltaReq,
      checkpoint: cd1.nextCheckpoint,
    });
    expect(cd2.records).toHaveLength(1);
    expect(cd2.nextCheckpoint).toBe(`${FIXTURE_CONSUMPTION_DELTA_STREAM}:cursor:end`);

    const cd3 = await consumption.readers.consumption!.readPage({
      ...consDeltaReq,
      checkpoint: cd2.nextCheckpoint,
    });
    expect(cd3.records).toHaveLength(0);
    expect(cd3.nextCheckpoint).toBe(`${FIXTURE_CONSUMPTION_DELTA_STREAM}:cursor:end`);

    // Procurement delta also works
    const procDelta = await procurement.readers.procurement!.readPage({
      ...baseReq,
      streamKey: FIXTURE_PROCUREMENT_DELTA_STREAM,
      pageSize: 10,
    });
    expect(procDelta.records).toHaveLength(3);
    expect(procDelta.mode).toBe('delta');

    // Consumption snapshot preserves fractional precision
    const consSnap = await consumption.readers.consumption!.readPage({
      ...consDeltaReq,
      streamKey: FIXTURE_CONSUMPTION_SNAPSHOT_STREAM,
      pageSize: 10,
    });
    expect(consSnap.records.some((r) => r.quantityValue === '123.456789' && r.unit === 'gb_month')).toBe(true);
  });

  it('skips marketplaceReaderIngestHandler cleanly in Community Edition and rejects incomplete payloads in EE', async () => {
    process.env.EDITION = 'community';
    delete process.env.NEXT_PUBLIC_EDITION;

    const ceResult = await marketplaceReaderIngestHandler('job-ce-1', {
      tenantId: '00000000-0000-4000-8000-000000000001',
      connectionId: '00000000-0000-4000-8000-000000000002',
      sourceId: '00000000-0000-4000-8000-000000000003',
    });
    expect(ceResult).toBeNull();
    expect(MARKETPLACE_READER_INGEST_JOB).toBe('marketplace-reader-ingest');

    process.env.EDITION = 'enterprise';
    await expect(
      marketplaceReaderIngestHandler('job-ee-bad', {
        tenantId: '00000000-0000-4000-8000-000000000001',
        connectionId: '',
        sourceId: '',
      })
    ).rejects.toThrow(/tenantId, connectionId, and sourceId are required/);
  });
});

describe('Community Edition S2 marketplace runner & fixture stubs', () => {
  it('refuses S2 runner, fixture, conformance, and write helpers with edition_unavailable and imports nothing from ee/', async () => {
    const tenant = '00000000-0000-4000-8000-000000000001';
    const id = '00000000-0000-4000-8000-000000000002';

    const expectEditionUnavailableSync = (fn: () => unknown) => {
      try {
        fn();
        expect.unreachable('Expected edition_unavailable');
      } catch (error) {
        expect(error).toBeInstanceOf(ceStubMarketplace.MarketplaceProviderRegistryError);
        expect((error as ceStubMarketplace.MarketplaceProviderRegistryError).code).toBe(
          'edition_unavailable'
        );
      }
    };

    const expectEditionUnavailableAsync = async (fn: () => Promise<unknown>) => {
      try {
        await fn();
        expect.unreachable('Expected edition_unavailable');
      } catch (error) {
        expect(error).toBeInstanceOf(ceStubMarketplace.MarketplaceProviderRegistryError);
        expect((error as ceStubMarketplace.MarketplaceProviderRegistryError).code).toBe(
          'edition_unavailable'
        );
      }
    };

    expectEditionUnavailableSync(() => ceStubMarketplace.validateBoundedPagination({}));
    expectEditionUnavailableSync(() =>
      ceStubMarketplace.buildBoundedCredentialSecretRefs(
        { providerKey: 'p', credentialRequirements: [] },
        {}
      )
    );
    expectEditionUnavailableSync(() => ceStubMarketplace.createProcurementFixtureProvider());
    expectEditionUnavailableSync(() => ceStubMarketplace.createConsumptionFixtureProvider());
    expectEditionUnavailableSync(() => ceStubMarketplace.createCombinedFixtureProvider());
    expectEditionUnavailableSync(() => ceStubMarketplace.normalizeExactDecimal('10'));
    expectEditionUnavailableSync(() => ceStubMarketplace.scrubMarketplaceSecrets('abc', []));
    expectEditionUnavailableSync(() =>
      ceStubMarketplace.assertZeroIoCapabilityDiscovery({} as never)
    );

    await expectEditionUnavailableAsync(() =>
      ceStubMarketplace.runMarketplaceReader({
        conn: {} as never,
        tenant,
        connectionId: id,
        sourceId: id,
      })
    );
    await expectEditionUnavailableAsync(() =>
      ceStubMarketplace.runMarketplaceReaderConformance({
        conn: {} as never,
        tenantA: tenant,
        tenantB: id,
        provider: {} as never,
      })
    );
    await expectEditionUnavailableAsync(() =>
      ceStubMarketplace.insertMarketplaceIngestionRun({} as never, tenant, {} as never)
    );

    // Safe read stubs return null / []
    expect(await ceStubMarketplace.getMarketplaceSource({} as never, tenant, id, id)).toBeNull();
    expect(
      await ceStubMarketplace.getMarketplaceStreamCheckpoint({} as never, tenant, id, id)
    ).toBeNull();
    expect(
      await ceStubMarketplace.getMarketplaceIngestionRun({} as never, tenant, id, id)
    ).toBeNull();
    expect(
      await ceStubMarketplace.listMarketplaceIngestionRuns({} as never, tenant, id, id)
    ).toEqual([]);
    expect(
      await ceStubMarketplace.listMarketplaceStagedPages({} as never, tenant, id, id)
    ).toEqual([]);
    expect(
      await ceStubMarketplace.listMarketplaceRowRejections({} as never, tenant, id, id)
    ).toEqual([]);

    // Structural guard: zero imports from ee/ or @ee/ in CE stub directory
    const stubDir = path.resolve(
      __dirname,
      '../../../../../packages/ee/src/lib/integrations/marketplace'
    );
    for (const file of fs.readdirSync(stubDir).filter((f) => f.endsWith('.ts'))) {
      const content = fs.readFileSync(path.join(stubDir, file), 'utf8');
      expect(content).not.toMatch(/from\s+['"](?:\.\.\/)*ee\//);
      expect(content).not.toMatch(/from\s+['"]@ee\//);
    }
  });
});
