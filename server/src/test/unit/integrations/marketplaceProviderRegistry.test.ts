import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  MARKETPLACE_PROVIDER_CONTRACT_VERSION,
  MarketplaceProviderRegistryError,
  MarketplaceReaderError,
  createMarketplaceProviderRegistry,
  defaultMarketplaceProviderRegistry,
  discoverMarketplaceCapabilities,
  getMarketplaceProvider,
  getMarketplaceReader,
  listMarketplaceProviders,
  type MarketplaceProviderRegistration,
  type MarketplaceReader,
} from '@ee/lib/integrations/marketplace';
import * as ceStubMarketplace from '@alga-psa/ee-stubs/lib/integrations/marketplace';

function makeReader(
  kind: 'procurement' | 'consumption',
  readPageSpy = vi.fn()
): MarketplaceReader & { readPage: ReturnType<typeof vi.fn> } {
  return {
    kind,
    readPage: readPageSpy,
  };
}

function makeProcurementRegistration(
  overrides: Partial<MarketplaceProviderRegistration> = {},
  readPageSpy = vi.fn()
): { registration: MarketplaceProviderRegistration; readPageSpy: ReturnType<typeof vi.fn> } {
  const reader = makeReader('procurement', readPageSpy);
  const registration: MarketplaceProviderRegistration = {
    providerKey: 'synthetic-distributor',
    contractVersion: MARKETPLACE_PROVIDER_CONTRACT_VERSION,
    displayName: 'Synthetic Distributor',
    readerKinds: ['procurement'],
    feedModes: ['snapshot', 'delta'],
    removalSemantics: ['complete_snapshot_absence', 'explicit_event'],
    measures: [
      {
        measure: 'purchased_seats',
        displayName: 'Purchased Seats',
        entityFamilies: ['subscription_term'],
        valueType: 'integer_seat',
        supportedUnits: ['seat'],
        currencyRequirement: 'none',
      },
      {
        measure: 'wholesale_unit_cost',
        displayName: 'Wholesale Unit Cost',
        entityFamilies: ['offer', 'statement'],
        valueType: 'monetary_amount',
        supportedUnits: ['seat_month'],
        currencyRequirement: 'required',
      },
    ],
    streams: [
      {
        streamKey: 'offers',
        readerKind: 'procurement',
        displayName: 'Distributor Offers',
        entityFamilies: ['offer'],
        feedModes: ['snapshot'],
        removalSemantics: 'complete_snapshot_absence',
        measures: ['wholesale_unit_cost'],
      },
      {
        streamKey: 'subscriptions',
        readerKind: 'procurement',
        displayName: 'Distributor Subscriptions',
        entityFamilies: ['subscription_term'],
        feedModes: ['snapshot', 'delta'],
        removalSemantics: 'explicit_event',
        measures: ['purchased_seats'],
      },
    ],
    credentialRequirements: [
      {
        key: 'client_secret',
        label: 'OAuth Client Secret',
        required: true,
        storageMode: 'tenant_secret_ref',
        secretKind: 'oauth_client_secret',
        description: 'Tenant-scoped secret reference for distributor OAuth token exchange.',
      },
    ],
    readers: { procurement: reader },
    ...overrides,
  };
  return { registration, readPageSpy };
}

function makeConsumptionRegistration(
  overrides: Partial<MarketplaceProviderRegistration> = {},
  readPageSpy = vi.fn()
): { registration: MarketplaceProviderRegistration; readPageSpy: ReturnType<typeof vi.fn> } {
  const reader = makeReader('consumption', readPageSpy);
  const registration: MarketplaceProviderRegistration = {
    providerKey: 'synthetic-directory',
    contractVersion: MARKETPLACE_PROVIDER_CONTRACT_VERSION,
    displayName: 'Synthetic Directory',
    readerKinds: ['consumption'],
    feedModes: ['snapshot'],
    removalSemantics: ['complete_snapshot_absence'],
    measures: [
      {
        measure: 'assigned_seats',
        displayName: 'Assigned Seats',
        entityFamilies: ['pool', 'assignment'],
        valueType: 'integer_seat',
        supportedUnits: ['seat'],
        currencyRequirement: 'none',
      },
      {
        measure: 'metered_storage',
        displayName: 'Metered Storage',
        entityFamilies: ['assignment'],
        valueType: 'fractional_usage',
        supportedUnits: ['gb_month'],
        currencyRequirement: 'none',
      },
    ],
    streams: [
      {
        streamKey: 'assignments',
        readerKind: 'consumption',
        displayName: 'Licence Assignments',
        entityFamilies: ['pool', 'assignment'],
        feedModes: ['snapshot'],
        removalSemantics: 'complete_snapshot_absence',
        measures: ['assigned_seats', 'metered_storage'],
      },
    ],
    credentialRequirements: [
      {
        key: 'api_token',
        label: 'Directory API Token',
        required: true,
        storageMode: 'tenant_secret_ref',
        secretKind: 'bearer_token',
        description: 'Tenant-scoped secret reference for read-only directory queries.',
      },
    ],
    readers: { consumption: reader },
    ...overrides,
  };
  return { registration, readPageSpy };
}

describe('Enterprise marketplace provider registry', () => {
  it('initializes the default registry with zero providers', () => {
    expect(defaultMarketplaceProviderRegistry.listProviders()).toEqual([]);
    expect(defaultMarketplaceProviderRegistry.discoverCapabilities()).toEqual([]);
    expect(listMarketplaceProviders()).toEqual([]);
    expect(discoverMarketplaceCapabilities()).toEqual([]);
    expect(getMarketplaceProvider('synthetic-distributor')).toBeUndefined();
    expect(getMarketplaceReader('synthetic-distributor', 'procurement')).toBeUndefined();
  });

  it('registers procurement, consumption, and dual-reader providers and discovers capabilities with zero vendor I/O', () => {
    const registry = createMarketplaceProviderRegistry();
    const { registration: procurement, readPageSpy: procurementSpy } =
      makeProcurementRegistration();
    const { registration: consumption, readPageSpy: consumptionSpy } =
      makeConsumptionRegistration();
    const dualProcSpy = vi.fn();
    const dualConsSpy = vi.fn();
    const dual: MarketplaceProviderRegistration = {
      providerKey: 'combined-vendor',
      contractVersion: MARKETPLACE_PROVIDER_CONTRACT_VERSION,
      displayName: 'Combined Vendor',
      readerKinds: ['procurement', 'consumption'],
      feedModes: ['snapshot', 'delta'],
      removalSemantics: ['complete_snapshot_absence', 'explicit_only'],
      measures: [
        {
          measure: 'purchased_seats',
          displayName: 'Purchased Seats',
          entityFamilies: ['subscription_term'],
          valueType: 'integer_seat',
          supportedUnits: ['seat'],
          currencyRequirement: 'none',
        },
        {
          measure: 'assigned_seats',
          displayName: 'Assigned Seats',
          entityFamilies: ['pool', 'assignment'],
          valueType: 'integer_seat',
          supportedUnits: ['seat'],
          currencyRequirement: 'none',
        },
      ],
      streams: [
        {
          streamKey: 'proc-stream',
          readerKind: 'procurement',
          displayName: 'Procurement',
          entityFamilies: ['subscription_term'],
          feedModes: ['delta'],
          removalSemantics: 'explicit_only',
          measures: ['purchased_seats'],
        },
        {
          streamKey: 'cons-stream',
          readerKind: 'consumption',
          displayName: 'Consumption',
          entityFamilies: ['pool', 'assignment'],
          feedModes: ['snapshot'],
          removalSemantics: 'complete_snapshot_absence',
          measures: ['assigned_seats'],
        },
      ],
      credentialRequirements: [],
      readers: {
        procurement: makeReader('procurement', dualProcSpy),
        consumption: makeReader('consumption', dualConsSpy),
      },
    };

    registry.register(procurement);
    registry.register(consumption);
    registry.register(dual);

    // Deterministic alphabetical order
    expect(registry.listProviders().map((p) => p.providerKey)).toEqual([
      'combined-vendor',
      'synthetic-directory',
      'synthetic-distributor',
    ]);

    const discoveredAll = registry.discoverCapabilities();
    expect(discoveredAll).toHaveLength(3);
    expect(discoveredAll.map((c) => c.providerKey)).toEqual([
      'combined-vendor',
      'synthetic-directory',
      'synthetic-distributor',
    ]);
    // Pure metadata projection: reader functions are omitted and never invoked
    for (const cap of discoveredAll) {
      expect('readers' in cap).toBe(false);
      expect(Object.isFrozen(cap)).toBe(true);
    }

    const single = registry.discoverCapabilities('synthetic-distributor');
    expect(single).toHaveLength(1);
    expect(single[0].readerKinds).toEqual(['procurement']);
    expect(single[0].credentialRequirements[0].storageMode).toBe('tenant_secret_ref');
    expect(registry.discoverCapabilities('nonexistent-provider')).toEqual([]);

    expect(registry.getReader('synthetic-distributor', 'procurement')).toBeDefined();
    expect(registry.getReader('synthetic-distributor', 'consumption')).toBeUndefined();
    expect(registry.getReader('synthetic-directory', 'consumption')).toBeDefined();
    expect(registry.getReader('combined-vendor', 'procurement')).toBeDefined();
    expect(registry.getReader('combined-vendor', 'consumption')).toBeDefined();

    // Zero network/vendor I/O occurred during registration or discovery
    expect(procurementSpy).not.toHaveBeenCalled();
    expect(consumptionSpy).not.toHaveBeenCalled();
    expect(dualProcSpy).not.toHaveBeenCalled();
    expect(dualConsSpy).not.toHaveBeenCalled();
  });

  it('fails fast on invalid registrations', () => {
    const expectCode = (
      fn: () => void,
      code: MarketplaceProviderRegistryError['code']
    ) => {
      try {
        fn();
        expect.unreachable(`Expected MarketplaceProviderRegistryError(${code})`);
      } catch (error) {
        expect(error).toBeInstanceOf(MarketplaceProviderRegistryError);
        expect((error as MarketplaceProviderRegistryError).code).toBe(code);
      }
    };

    // Invalid / empty provider key
    expectCode(() => {
      const reg = createMarketplaceProviderRegistry();
      reg.register(makeProcurementRegistration({ providerKey: '' }).registration);
    }, 'invalid_provider_key');
    expectCode(() => {
      const reg = createMarketplaceProviderRegistry();
      reg.register(makeProcurementRegistration({ providerKey: 'Invalid Key!' }).registration);
    }, 'invalid_provider_key');

    // Duplicate provider key
    expectCode(() => {
      const reg = createMarketplaceProviderRegistry();
      reg.register(makeProcurementRegistration().registration);
      reg.register(makeProcurementRegistration().registration);
    }, 'duplicate_provider');

    // Unsupported contract version
    expectCode(() => {
      const reg = createMarketplaceProviderRegistry();
      reg.register(
        makeProcurementRegistration({
          contractVersion: '9.9' as typeof MARKETPLACE_PROVIDER_CONTRACT_VERSION,
        }).registration
      );
    }, 'unsupported_contract_version');

    // Missing reader for declared readerKind
    expectCode(() => {
      const reg = createMarketplaceProviderRegistry();
      reg.register(
        makeProcurementRegistration({
          readerKinds: ['procurement', 'consumption'],
        }).registration
      );
    }, 'missing_reader');

    // Mismatched reader.kind
    expectCode(() => {
      const reg = createMarketplaceProviderRegistry();
      reg.register(
        makeProcurementRegistration({
          readers: { procurement: makeReader('consumption') },
        }).registration
      );
    }, 'missing_reader');

    // Undeclared extra reader
    expectCode(() => {
      const reg = createMarketplaceProviderRegistry();
      reg.register(
        makeProcurementRegistration({
          readers: {
            procurement: makeReader('procurement'),
            consumption: makeReader('consumption'),
          },
        }).registration
      );
    }, 'unexpected_reader');

    // Duplicate streamKey
    expectCode(() => {
      const reg = createMarketplaceProviderRegistry();
      const base = makeProcurementRegistration().registration;
      reg.register({
        ...base,
        streams: [base.streams[0], base.streams[0]],
      });
    }, 'invalid_stream');

    // Stream referencing undeclared measure
    expectCode(() => {
      const reg = createMarketplaceProviderRegistry();
      const base = makeProcurementRegistration().registration;
      reg.register({
        ...base,
        streams: [{ ...base.streams[0], measures: ['unknown_measure'] }],
      });
    }, 'invalid_stream');

    // Measure without explicit supported unit
    expectCode(() => {
      const reg = createMarketplaceProviderRegistry();
      const base = makeProcurementRegistration().registration;
      reg.register({
        ...base,
        measures: [{ ...base.measures[0], supportedUnits: [] }],
      });
    }, 'invalid_measure');

    // Credential requirement not modeled as tenant_secret_ref
    expectCode(() => {
      const reg = createMarketplaceProviderRegistry();
      const base = makeProcurementRegistration().registration;
      reg.register({
        ...base,
        credentialRequirements: [
          {
            ...base.credentialRequirements[0],
            storageMode: 'inline' as 'tenant_secret_ref',
          },
        ],
      });
    }, 'invalid_credential_requirement');

    // Credential requirement carrying a raw secret field
    expectCode(() => {
      const reg = createMarketplaceProviderRegistry();
      const base = makeProcurementRegistration().registration;
      reg.register({
        ...base,
        credentialRequirements: [
          {
            ...base.credentialRequirements[0],
            secretValue: 'raw-secret-must-be-rejected',
          } as unknown as MarketplaceProviderRegistration['credentialRequirements'][number],
        ],
      });
    }, 'invalid_credential_requirement');

    // Duplicate credential requirement key
    expectCode(() => {
      const reg = createMarketplaceProviderRegistry();
      const base = makeProcurementRegistration().registration;
      reg.register({
        ...base,
        credentialRequirements: [
          base.credentialRequirements[0],
          base.credentialRequirements[0],
        ],
      });
    }, 'invalid_credential_requirement');
  });

  it('constructs typed MarketplaceReaderError shapes for all documented error codes', () => {
    const retryable = new MarketplaceReaderError({
      code: 'retryable',
      message: 'Rate limited by upstream',
      retryAfterMs: 5000,
      causeCode: '429',
    });
    const invalidCreds = new MarketplaceReaderError({
      code: 'invalid_credentials',
      message: 'Token exchange rejected',
      credentialKey: 'client_secret',
    });
    const unsupportedMeasure = new MarketplaceReaderError({
      code: 'unsupported_measure',
      message: 'Metered GPU hours unsupported',
      measure: 'gpu_hours',
      streamKey: 'usage',
    });
    const rowRejection = new MarketplaceReaderError({
      code: 'row_rejection',
      message: 'Negative seat balance',
      rowRejection: {
        code: 'row_rejection',
        sourceEvidenceRef: 'page-1:row-7',
        externalId: 'sub-7',
        entityFamily: 'subscription_term',
        reason: 'Seat balance must be non-negative',
        field: 'quantityValue',
      },
    });

    expect([retryable, invalidCreds, unsupportedMeasure, rowRejection].map((e) => e.code)).toEqual([
      'retryable',
      'invalid_credentials',
      'unsupported_measure',
      'row_rejection',
    ]);
  });
});

describe('Community Edition marketplace stub counterpart', () => {
  it('exposes zero providers on discovery and refuses registration with edition_unavailable', async () => {
    const ceRegistry = ceStubMarketplace.createMarketplaceProviderRegistry();
    expect(ceStubMarketplace.defaultMarketplaceProviderRegistry.listProviders()).toEqual([]);
    expect(ceStubMarketplace.discoverMarketplaceCapabilities()).toEqual([]);
    expect(ceRegistry.listProviders()).toEqual([]);
    expect(ceRegistry.discoverCapabilities()).toEqual([]);
    expect(ceRegistry.getProvider('synthetic-distributor')).toBeUndefined();
    expect(ceRegistry.getReader('synthetic-distributor', 'procurement')).toBeUndefined();

    const { registration } = makeProcurementRegistration();
    expect(() => ceRegistry.register(registration)).toThrowError(
      ceStubMarketplace.MarketplaceProviderRegistryError
    );
    try {
      ceRegistry.register(registration);
      expect.unreachable('Expected CE stub register() to throw');
    } catch (error) {
      expect((error as ceStubMarketplace.MarketplaceProviderRegistryError).code).toBe(
        'edition_unavailable'
      );
    }

    expect(() =>
      ceStubMarketplace.marketplaceTables({} as never, '00000000-0000-4000-8000-000000000001')
    ).toThrowError(ceStubMarketplace.MarketplaceProviderRegistryError);
    await expect(
      ceStubMarketplace.resolveMarketplaceConnectionSecret(
        '00000000-0000-4000-8000-000000000001',
        { client_secret: 'ref' },
        'client_secret'
      )
    ).rejects.toThrowError(ceStubMarketplace.MarketplaceProviderRegistryError);
    expect(
      await ceStubMarketplace.getMarketplaceConnection(
        {} as never,
        '00000000-0000-4000-8000-000000000001',
        '00000000-0000-4000-8000-000000000002'
      )
    ).toBeNull();
    expect(
      await ceStubMarketplace.listMarketplaceObservationsForIdentity(
        {} as never,
        '00000000-0000-4000-8000-000000000001',
        '00000000-0000-4000-8000-000000000002',
        '00000000-0000-4000-8000-000000000003'
      )
    ).toEqual([]);
  });

  it('imports nothing from ee/ in packages/ee/src/lib/integrations/marketplace', () => {
    const stubDir = path.resolve(
      __dirname,
      '../../../../../packages/ee/src/lib/integrations/marketplace'
    );
    const files = fs.readdirSync(stubDir).filter((file) => file.endsWith('.ts'));
    expect(files.sort()).toEqual([
      'catalogMappingContracts.ts',
      'catalogMappingRepository.ts',
      'conformance.ts',
      'contractBindingContracts.ts',
      'contractBindingRepository.ts',
      'contracts.ts',
      'coverageTemporal.ts',
      'evidenceRepository.ts',
      'fingerprint.ts',
      'fixtures.ts',
      'index.ts',
      'invoiceEvidenceSnapshotContracts.ts',
      'invoiceEvidenceSnapshotService.ts',
      'invoiceLicenceBreakdownPresenter.ts',
      'invoiceProtectionContracts.ts',
      'invoiceProtectionService.ts',
      'operationsService.ts',
      'poolAllocationContracts.ts',
      'poolAllocationRepository.ts',
      'pricingPolicyContracts.ts',
      'pricingPolicyRepository.ts',
      'pricingPublicationContracts.ts',
      'pricingPublicationService.ts',
      'profitabilityContracts.ts',
      'profitabilityReadService.ts',
      'quantityApplicationContracts.ts',
      'quantityApplicationService.ts',
      'reconciliationEngine.ts',
      'reconciliationIssueContracts.ts',
      'reconciliationIssueService.ts',
      'registry.ts',
      'renewalWindowContracts.ts',
      'renewalWindowService.ts',
      'runner.ts',
      'spreadsheetImportService.ts',
      'spreadsheetImportWorkerRegistration.ts',
      'workflowOccurrenceContracts.ts',
      'workflowOccurrenceService.ts',
    ]);
    for (const file of files) {
      const content = fs.readFileSync(path.join(stubDir, file), 'utf8');
      expect(content).not.toMatch(/from\s+['"](?:\.\.\/)*ee\//);
      expect(content).not.toMatch(/from\s+['"]@ee\//);
    }
  });
});
