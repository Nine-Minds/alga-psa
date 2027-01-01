# Marketplace Adapter Author Guide

Use this guide to build, register, and verify a procurement, consumption, or combined marketplace provider adapter for Alga PSA. You can validate a complete adapter against real migrated PostgreSQL without live vendor credentials or changes to Billing, Products, Workflow Designer, or invoice rendering.

A complete, self-contained reference adapter built solely from the public contract exports lives at `ee/docs/examples/marketplace-adapter/independentFixtureAdapter.ts`.

---

## 1. Versioned Provider Contract (`1.0`)

The Marketplace & Subscription Core contract is versioned explicitly through `MARKETPLACE_PROVIDER_CONTRACT_VERSION` (`'1.0'`) and `SUPPORTED_MARKETPLACE_CONTRACT_VERSIONS` (`['1.0']`).

### Import paths and edition boundary

| Caller location | Import path | Runtime resolution |
| --- | --- | --- |
| Enterprise modules, scripts, and tests (`ee/server/src`, `ee/scripts`, `ee/docs/examples`, Vitest) | `@ee/lib/integrations/marketplace` | Resolves directly to `ee/server/src/lib/integrations/marketplace/index.ts`. |
| Community/shared callers crossing the edition boundary (`server/`, `packages/`) | `@enterprise/lib/integrations/marketplace` | Resolves to `ee/server/src/lib/integrations/marketplace` in Enterprise builds and to the inert stub at `packages/ee/src/lib/integrations/marketplace` in Community Edition builds. |

All provider implementations live under `ee/`. In Community Edition builds, `packages/ee/src/lib/integrations/marketplace/` returns zero providers from discovery, refuses registration and persistence with `MarketplaceProviderRegistryError('edition_unavailable')`, and imports nothing from `ee/`. Keep `defaultMarketplaceProviderRegistry` empty on module import so installations without configured marketplace providers incur no vendor activity.

### Core contract types and helpers

Every public type and helper is exported from `ee/server/src/lib/integrations/marketplace/index.ts`:

| Symbol | Source file | Role |
| --- | --- | --- |
| `MARKETPLACE_PROVIDER_CONTRACT_VERSION`, `SUPPORTED_MARKETPLACE_CONTRACT_VERSIONS` | `contracts.ts` | Contract version constants (`'1.0'`). |
| `MarketplaceProviderRegistration` | `contracts.ts` | Full provider descriptor plus `readers` map (`procurement`, `consumption`, or both). |
| `MarketplaceProviderCapabilities` | `contracts.ts` | Frozen, metadata-only projection returned by capability discovery (omits `readers`). |
| `MarketplaceReader` | `contracts.ts` | Reader interface declaring `kind` and `readPage(request): Promise<MarketplaceReaderResponse>`. |
| `MarketplaceReaderRequest` | `contracts.ts` | Tenant-scoped page request carrying `connection`, `accountScope`, `providerNamespace`, `streamKey`, `checkpoint`, and `pageSize`. |
| `MarketplaceReaderResponse` | `contracts.ts` | Bounded page payload carrying `records`, `nextCheckpoint`, `coverage`, `mode`, `completeness`, and `rowRejections`. |
| `MarketplaceNormalizedRecord` | `contracts.ts` | Discriminated union of `MarketplaceOfferRecord` (`offer`), `MarketplaceSubscriptionTermRecord` (`subscription_term`), `MarketplacePoolRecord` (`pool`), `MarketplaceAssignmentRecord` (`assignment`), and `MarketplaceStatementRecord` (`statement`). |
| `MarketplaceSubjectIdentity` | `contracts.ts` | External entity identity scoped by `accountScope`, `providerNamespace`, `entityFamily`, and `externalId` (plus optional `displayName` and `externalParentId`). |
| `MarketplaceEffectiveTime` | `contracts.ts` | Source-effective instant (`effectiveAt`) or half-open interval (`[effectiveStart, effectiveEnd)`) paired with `effectiveDateBasis`. |
| `MarketplaceTermMetadata` | `contracts.ts` | Optional `billingTerm`, `commitmentTerm`, `renewalAt`, and `cancellationDeadlineAt`. |
| `MarketplaceCoverageDescriptor` | `contracts.ts` | Exact scope (`accountScope`, `providerNamespace`, `streamKey`), optional window bounds, and `authoritative` flag. |
| `MarketplaceRowRejection` | `contracts.ts` | Structured per-row rejection (`code: 'row_rejection'`, `sourceEvidenceRef`, `reason`, optional `externalId`, `entityFamily`, `field`, `details`). |
| `MarketplaceReaderError` | `contracts.ts` | Typed error carrying `retryable`, `invalid_credentials`, `unsupported_measure`, or `row_rejection`. |
| `createMarketplaceProviderRegistry`, `registerMarketplaceProvider`, `defaultMarketplaceProviderRegistry` | `registry.ts` | Isolated and process-wide provider registries with strict registration validation. |
| `computeMarketplaceContentFingerprint` | `fingerprint.ts` | Canonical SHA-256 fingerprint (`sha256:<hex>`) that excludes `observedAt`. |
| `normalizeExactDecimal` | `fingerprint.ts` | Exact `numeric(20, 6)` string validator and normalizer. |
| `scrubMarketplaceSecrets`, `scrubMarketplaceRecord` | `fingerprint.ts` | Secret redaction helpers applied before persisting errors, rejections, or metadata. |
| `resolveMarketplaceConnectionSecret` | `evidenceRepository.ts` | Runtime tenant secret lookup via `getSecretProviderInstance().getTenantSecret(tenant, secretRef)`. |

### Runner vs. adapter ownership

The ingestion runner (`runMarketplaceReader` in `ee/server/src/lib/integrations/marketplace/runner.ts`) and your adapter have a strict boundary:

| Responsibility | Owned by runner | Owned by adapter |
| --- | --- | --- |
| Tenant-scoped connection and source authorization | Yes | No |
| Bounded credential scoping, preflight resolution, and secret scrubbing | Yes | No |
| Stream lease locking, expired-lease recovery, and CAS checkpoints | Yes | No |
| Bounded pagination loop, retry backoff, and run history (`marketplace_ingestion_runs`) | Yes | No |
| Page staging, response/record validation, and revision/fingerprint deduplication | Yes | No |
| Authoritative coverage tracking, absence-removal inference, and temporal reads | Yes | No |
| Vendor token exchange and upstream HTTP/API calls | No | Yes |
| Mapping vendor IDs, measures, units, currencies, statuses, and timestamps | No | Yes |
| Returning `<= request.pageSize` records with exact coverage and cursor semantics | No | Yes |

---

## 2. Defining and Registering a Provider

Providers register through `createMarketplaceProviderRegistry()` (isolated registry, recommended for tests and conformance runs) or `registerMarketplaceProvider()` (which delegates to `defaultMarketplaceProviderRegistry`).

Follow two rules when authoring a provider module:

1. **Zero I/O during registration and discovery.** `discoverCapabilities()` returns frozen metadata without touching `readers`, resolving secrets, or making network calls.
2. **No auto-registration on import.** Export a factory function (or registration object) instead of calling `registerMarketplaceProvider()` at module load time. Importing your module must leave `defaultMarketplaceProviderRegistry.listProviders()` empty.

### Procurement-only, consumption-only, and combined registration

```ts
import {
  MARKETPLACE_PROVIDER_CONTRACT_VERSION,
  computeMarketplaceContentFingerprint,
  createMarketplaceProviderRegistry,
  normalizeExactDecimal,
  registerMarketplaceProvider,
  type MarketplaceProviderRegistration,
  type MarketplaceReader,
  type MarketplaceReaderRequest,
  type MarketplaceReaderResponse,
} from '@ee/lib/integrations/marketplace';

function createProcurementReader(): MarketplaceReader {
  return {
    kind: 'procurement',
    async readPage(request: MarketplaceReaderRequest): Promise<MarketplaceReaderResponse> {
      const observedAt = '2026-12-15T12:00:00.000Z';
      const draft = {
        entityFamily: 'offer' as const,
        subject: {
          accountScope: request.accountScope,
          providerNamespace: request.providerNamespace,
          entityFamily: 'offer' as const,
          externalId: 'offer-m365-bp-annual',
          displayName: 'Microsoft 365 Business Premium (Annual)',
        },
        measure: 'supplier_unit_cost',
        unit: 'seat_month',
        quantityValue: null,
        unitAmount: normalizeExactDecimal('18.50'),
        totalAmount: null,
        currencyCode: 'USD',
        effective: {
          effectiveAt: '2026-12-01T00:00:00.000Z',
          effectiveDateBasis: 'source_effective' as const,
        },
        observedAt,
        sourceEvidenceRef: `${request.accountScope}:offer:offer-m365-bp-annual:r1`,
        sourceRevision: 'r1',
        valueStatus: 'present' as const,
      };

      return {
        records: [
          {
            ...draft,
            contentFingerprint: computeMarketplaceContentFingerprint(draft),
          },
        ],
        nextCheckpoint: null,
        coverage: {
          accountScope: request.accountScope,
          providerNamespace: request.providerNamespace,
          streamKey: request.streamKey,
          windowStart: '2026-12-01T00:00:00.000Z',
          windowEnd: '2027-01-01T00:00:00.000Z',
          authoritative: true,
        },
        mode: 'snapshot',
        completeness: 'complete',
        rowRejections: [],
      };
    },
  };
}

function createConsumptionReader(): MarketplaceReader {
  return {
    kind: 'consumption',
    async readPage(request: MarketplaceReaderRequest): Promise<MarketplaceReaderResponse> {
      const observedAt = '2026-12-15T12:00:00.000Z';
      const draft = {
        entityFamily: 'assignment' as const,
        subject: {
          accountScope: request.accountScope,
          providerNamespace: request.providerNamespace,
          entityFamily: 'assignment' as const,
          externalId: 'assign-client-alpha',
          externalParentId: 'pool-m365-bp',
        },
        measure: 'assigned_seats',
        unit: 'seat',
        quantityValue: normalizeExactDecimal('24', { requireInteger: true }),
        unitAmount: null,
        totalAmount: null,
        currencyCode: null,
        effective: {
          effectiveAt: '2026-12-15T00:00:00.000Z',
          effectiveDateBasis: 'source_effective' as const,
        },
        observedAt,
        sourceEvidenceRef: `${request.accountScope}:assign:client-alpha:s1`,
        sourceRevision: null,
        valueStatus: 'present' as const,
      };

      return {
        records: [
          {
            ...draft,
            contentFingerprint: computeMarketplaceContentFingerprint(draft),
          },
        ],
        nextCheckpoint: null,
        coverage: {
          accountScope: request.accountScope,
          providerNamespace: request.providerNamespace,
          streamKey: request.streamKey,
          windowStart: '2026-12-01T00:00:00.000Z',
          windowEnd: '2027-01-01T00:00:00.000Z',
          authoritative: true,
        },
        mode: 'snapshot',
        completeness: 'complete',
        rowRejections: [],
      };
    },
  };
}

export function createProcurementProvider(): MarketplaceProviderRegistration {
  return {
    providerKey: 'acme-distributor',
    contractVersion: MARKETPLACE_PROVIDER_CONTRACT_VERSION,
    displayName: 'Acme Distributor',
    readerKinds: ['procurement'],
    feedModes: ['snapshot'],
    removalSemantics: ['complete_snapshot_absence'],
    measures: [
      {
        measure: 'supplier_unit_cost',
        displayName: 'Supplier Unit Cost',
        entityFamilies: ['offer'],
        valueType: 'monetary_amount',
        supportedUnits: ['seat_month'],
        currencyRequirement: 'required',
      },
    ],
    streams: [
      {
        streamKey: 'offers',
        readerKind: 'procurement',
        displayName: 'Supplier Offers',
        entityFamilies: ['offer'],
        feedModes: ['snapshot'],
        removalSemantics: 'complete_snapshot_absence',
        measures: ['supplier_unit_cost'],
      },
    ],
    credentialRequirements: [
      {
        key: 'supplier_api_token',
        label: 'Supplier API Token',
        required: true,
        storageMode: 'tenant_secret_ref',
        secretKind: 'bearer_token',
        description: 'Tenant-scoped secret reference for supplier API calls.',
      },
    ],
    readers: { procurement: createProcurementReader() },
  };
}

export function createConsumptionProvider(): MarketplaceProviderRegistration {
  return {
    providerKey: 'acme-directory',
    contractVersion: MARKETPLACE_PROVIDER_CONTRACT_VERSION,
    displayName: 'Acme Directory',
    readerKinds: ['consumption'],
    feedModes: ['snapshot'],
    removalSemantics: ['complete_snapshot_absence'],
    measures: [
      {
        measure: 'assigned_seats',
        displayName: 'Assigned Seats',
        entityFamilies: ['assignment'],
        valueType: 'integer_seat',
        supportedUnits: ['seat'],
        currencyRequirement: 'none',
      },
    ],
    streams: [
      {
        streamKey: 'assignments',
        readerKind: 'consumption',
        displayName: 'Seat Assignments',
        entityFamilies: ['assignment'],
        feedModes: ['snapshot'],
        removalSemantics: 'complete_snapshot_absence',
        measures: ['assigned_seats'],
      },
    ],
    credentialRequirements: [
      {
        key: 'directory_client_secret',
        label: 'Directory Client Secret',
        required: true,
        storageMode: 'tenant_secret_ref',
        secretKind: 'oauth_client_secret',
        description: 'Tenant-scoped secret reference for directory OAuth exchange.',
      },
    ],
    readers: { consumption: createConsumptionReader() },
  };
}

export function createCombinedProvider(): MarketplaceProviderRegistration {
  const proc = createProcurementProvider();
  const cons = createConsumptionProvider();
  return {
    providerKey: 'acme-combined',
    contractVersion: MARKETPLACE_PROVIDER_CONTRACT_VERSION,
    displayName: 'Acme Combined Platform',
    readerKinds: ['procurement', 'consumption'],
    feedModes: ['snapshot'],
    removalSemantics: ['complete_snapshot_absence'],
    measures: [...proc.measures, ...cons.measures],
    streams: [...proc.streams, ...cons.streams],
    credentialRequirements: [...proc.credentialRequirements, ...cons.credentialRequirements],
    readers: {
      procurement: proc.readers.procurement,
      consumption: cons.readers.consumption,
    },
  };
}

// Isolated registration (tests, conformance, dry runs):
const registry = createMarketplaceProviderRegistry();
registry.register(createProcurementProvider());
registry.register(createConsumptionProvider());
const capabilities = registry.discoverCapabilities(); // Pure metadata, zero I/O

// Process-wide registration (only inside explicit app startup wiring):
// registerMarketplaceProvider(createCombinedProvider());
```

`registry.register()` validates key format (`^[a-z0-9][a-z0-9._-]{0,63}$`), contract version, uniqueness, exact `readerKinds` to `readers` parity (including `reader.kind === kind`), non-empty `supportedUnits`, stream-to-measure references, and credential requirements. Any violation throws `MarketplaceProviderRegistryError` immediately.

---

## 3. Capability Matrix

### Reader kinds and entity families

| Dimension | Allowed values | Meaning |
| --- | --- | --- |
| `readerKinds` | `procurement` | Reads vendor catalog offers, subscription terms, wholesale costs, and billing statements. |
| `readerKinds` | `consumption` | Reads entitlement pool balances, seat assignments, and metered usage. |
| `entityFamilies` | `offer` | Vendor SKU or offer definition and dated wholesale rate (`MarketplaceOfferRecord`). |
| `entityFamilies` | `subscription_term` | Purchased subscription quantity, billing/commitment term, renewal, and cancellation deadlines (`MarketplaceSubscriptionTermRecord`). |
| `entityFamilies` | `pool` | Shared or single-client entitlement pool balance (`MarketplacePoolRecord`). |
| `entityFamilies` | `assignment` | Attributed seat count or fractional usage for a client or partition (`MarketplaceAssignmentRecord`). |
| `entityFamilies` | `statement` | Dated supplier invoice or statement charge line (`MarketplaceStatementRecord`). |

### Measure value types, units, and currency rules

Every measure must declare at least one explicit string in `supportedUnits` (such as `seat`, `seat_month`, `gb_month`, or `user_month`). Units are never implied.

| `valueType` | Valid numeric fields | `currencyRequirement` options | Validation enforced by runner |
| --- | --- | --- | --- |
| `integer_seat` | `quantityValue` (non-negative integer) | Typically `none` | Rejects fractional digits and negative values; requires `quantityValue` when `valueStatus === 'present'`. |
| `fractional_usage` | `quantityValue` (non-negative decimal, up to 6 fractional digits) | `none`, `optional`, or `required` | Rejects negative values or >6 fractional digits; requires `quantityValue` when `valueStatus === 'present'`. |
| `monetary_amount` | `unitAmount` and/or `totalAmount` (signed decimal, up to 6 fractional digits) | Typically `required` | Requires uppercase 3-letter ISO-4217 `currencyCode` when `valueStatus` is `present`, `explicit_zero`, or `stale` with a monetary amount. Rejects `currencyCode` when `currencyRequirement === 'none'`. |
| `term_metadata` | Optional numeric fields | `none`, `optional`, or `required` | Carries term, renewal, and cancellation metadata on `record.term`. |

### Feed modes and removal semantics

| Dimension | Value | Behavior |
| --- | --- | --- |
| `feedModes` | `snapshot` | Full-scope sweep starting at `checkpoint: null` and paginating until `nextCheckpoint: null`. |
| `feedModes` | `delta` | Incremental change stream advancing a cursor from the last committed checkpoint. |
| `removalSemantics` | `complete_snapshot_absence` | Runner may infer `valueStatus: 'removed'` for previously active `(identity, measure)` pairs absent from a clean, complete, authoritative snapshot sweep. |
| `removalSemantics` | `explicit_event` | Removals arrive only as explicit records with `valueStatus: 'removed'`. Absence in a snapshot never infers removal. |
| `removalSemantics` | `explicit_only` | Same as explicit-only handling: runner never infers removal from absence. |

#### Exact absence-removal eligibility rules

`evaluateAbsenceRemovalEligibility` (`ee/server/src/lib/integrations/marketplace/coverageTemporal.ts`) permits inferred absence removals only when **every** condition below holds:

1. `stream.removalSemantics === 'complete_snapshot_absence'`.
2. Both the configured source and the reader response report `mode === 'snapshot'`.
3. Response `coverage` matches the source's exact `(accountScope, providerNamespace, streamKey)`.
4. Every page in the snapshot sweep reports `coverage.authoritative === true`.
5. The snapshot sweep started from the beginning (`requestedCheckpoint === null` on the first page of the cycle).
6. The sweep reached terminal completion (`nextCheckpoint === null` and was not truncated by `maxPages`).
7. The final page reports `completeness === 'complete'`.
8. No page in the sweep reported `completeness === 'unknown'`.
9. Zero row rejections occurred across the sweep (`response.rowRejections` and runner validation rejections combined).

If any condition fails, the runner infers zero removals and preserves `last_complete_*` authoritative coverage in `marketplace_scope_coverage`.

### Value statuses and effective date bases

| `valueStatus` | Meaning and runner behavior |
| --- | --- |
| `present` | Authoritative measured value. Requires `quantityValue` (seat/usage) or `unitAmount`/`totalAmount` (monetary). |
| `explicit_zero` | Authoritative zero balance. All supplied numeric values must equal zero; the runner normalizes missing numeric values to `'0.000000'` so zero is never confused with missing evidence. |
| `missing` | Value was unavailable from the source. Does not lower quantities or overwrite `lastGoodObservation`. |
| `unsupported` | Source does not support this measure for this subject. |
| `stale` | Cached or outdated upstream value. Temporal reads flag `isStale: true` while retaining `lastGoodObservation`. |
| `removed` | Subject or measure was removed (explicitly or via eligible snapshot absence). |

| `effectiveDateBasis` | Rule |
| --- | --- |
| `source_effective` | True upstream effective timestamp or half-open interval. Requires `effectiveAt` or `effectiveStart`. When `effectiveEnd` is present, it must be strictly after `effectiveStart`. |
| `first_observed` | Used when the upstream API does not expose historical effective dates. Never backdate `effectiveAt` or `effectiveStart` earlier than `observedAt` (the runner rejects backdated `first_observed` records). If both are omitted, the runner anchors `effectiveAt` to `observedAt`. |

---

## 4. Sample Normalized Input and Output

### Page request (`MarketplaceReaderRequest`)

```json
{
  "tenant": "00000000-0000-4000-8000-000000000001",
  "connection": {
    "connectionId": "00000000-0000-4000-8000-000000000010",
    "providerKey": "example-procurement-adapter",
    "contractVersion": "1.0",
    "displayName": "Distributor Connection",
    "credentialSecretRefs": {
      "supplier_api_token": "marketplace/acme/supplier-api-token"
    },
    "config": {
      "region": "us"
    }
  },
  "accountScope": "dist-acct-1001",
  "providerNamespace": "acme.us",
  "streamKey": "catalog-offers-and-terms",
  "checkpoint": null,
  "pageSize": 2
}
```

### Procurement response (`offer`, `subscription_term`, and `statement`)

Snapshot page containing an `offer` and a `subscription_term`:

```json
{
  "records": [
    {
      "entityFamily": "offer",
      "subject": {
        "accountScope": "dist-acct-1001",
        "providerNamespace": "acme.us",
        "entityFamily": "offer",
        "externalId": "offer-suite-annual-v1",
        "displayName": "Productivity Suite (Annual Commitment)"
      },
      "measure": "supplier_unit_cost",
      "unit": "seat_month",
      "quantityValue": null,
      "unitAmount": "15.750000",
      "totalAmount": null,
      "currencyCode": "USD",
      "effective": {
        "effectiveAt": "2026-12-01T00:00:00.000Z",
        "effectiveDateBasis": "source_effective"
      },
      "observedAt": "2026-12-15T12:00:00.000Z",
      "term": {
        "billingTerm": "monthly",
        "commitmentTerm": "annual",
        "renewalAt": "2027-12-01T00:00:00.000Z",
        "cancellationDeadlineAt": "2027-11-15T00:00:00.000Z"
      },
      "sourceEvidenceRef": "dist-acct-1001:offer:offer-suite-annual-v1:rev1",
      "sourceRevision": "rev-2026-12-01",
      "contentFingerprint": "sha256:<computeMarketplaceContentFingerprint output>",
      "valueStatus": "present",
      "vendorSku": "PROD-SUITE-A1",
      "offerName": "Productivity Suite Annual"
    },
    {
      "entityFamily": "subscription_term",
      "subject": {
        "accountScope": "dist-acct-1001",
        "providerNamespace": "acme.us",
        "entityFamily": "subscription_term",
        "externalId": "sub-term-primary-40",
        "displayName": "Primary Suite Subscription (40 seats)",
        "externalParentId": "offer-suite-annual-v1"
      },
      "measure": "committed_seats",
      "unit": "seat",
      "quantityValue": "40.000000",
      "unitAmount": null,
      "totalAmount": null,
      "currencyCode": null,
      "effective": {
        "effectiveStart": "2026-12-01T00:00:00.000Z",
        "effectiveEnd": "2027-01-01T00:00:00.000Z",
        "effectiveDateBasis": "source_effective"
      },
      "observedAt": "2026-12-15T12:00:00.000Z",
      "term": {
        "billingTerm": "monthly",
        "commitmentTerm": "annual",
        "renewalAt": "2027-12-01T00:00:00.000Z",
        "cancellationDeadlineAt": "2027-11-15T00:00:00.000Z"
      },
      "sourceEvidenceRef": "dist-acct-1001:sub:sub-term-primary-40:rev1",
      "sourceRevision": "sub-rev-1",
      "contentFingerprint": "sha256:<computeMarketplaceContentFingerprint output>",
      "valueStatus": "present",
      "offerExternalId": "offer-suite-annual-v1"
    }
  ],
  "nextCheckpoint": null,
  "coverage": {
    "accountScope": "dist-acct-1001",
    "providerNamespace": "acme.us",
    "streamKey": "catalog-offers-and-terms",
    "windowStart": "2026-12-01T00:00:00.000Z",
    "windowEnd": "2027-01-01T00:00:00.000Z",
    "authoritative": true
  },
  "mode": "snapshot",
  "completeness": "complete",
  "rowRejections": []
}
```

Delta statement record (`entityFamily: 'statement'`):

```json
{
  "entityFamily": "statement",
  "subject": {
    "accountScope": "dist-acct-1001",
    "providerNamespace": "acme.us",
    "entityFamily": "statement",
    "externalId": "stmt-2026-12-line-1",
    "displayName": "December 2026 Primary Suite Charge",
    "externalParentId": "sub-term-primary-40"
  },
  "measure": "statement_charge",
  "unit": "seat_month",
  "quantityValue": "40.000000",
  "unitAmount": "15.750000",
  "totalAmount": "630.000000",
  "currencyCode": "USD",
  "effective": {
    "effectiveStart": "2026-12-01T00:00:00.000Z",
    "effectiveEnd": "2027-01-01T00:00:00.000Z",
    "effectiveDateBasis": "source_effective"
  },
  "observedAt": "2026-12-15T12:00:00.000Z",
  "sourceEvidenceRef": "dist-acct-1001:stmt:2026-12:line-1",
  "sourceRevision": "stmt-2026-12-final",
  "contentFingerprint": "sha256:<computeMarketplaceContentFingerprint output>",
  "valueStatus": "present",
  "statementPeriodStart": "2026-12-01T00:00:00.000Z",
  "statementPeriodEnd": "2027-01-01T00:00:00.000Z",
  "isFinal": true
}
```

### Consumption response (`pool`, `assignment`, `gb_month`, `explicit_zero`, and `removed`)

```json
{
  "records": [
    {
      "entityFamily": "pool",
      "subject": {
        "accountScope": "dir-tenant-2001",
        "providerNamespace": "directory.global",
        "entityFamily": "pool",
        "externalId": "pool-suite-shared-01",
        "displayName": "Shared Productivity Suite Pool"
      },
      "measure": "pool_assigned_seats",
      "unit": "seat",
      "quantityValue": "36.000000",
      "unitAmount": null,
      "totalAmount": null,
      "currencyCode": null,
      "effective": {
        "effectiveAt": "2026-12-15T00:00:00.000Z",
        "effectiveDateBasis": "source_effective"
      },
      "observedAt": "2026-12-15T12:00:00.000Z",
      "sourceEvidenceRef": "dir-tenant-2001:pool:pool-suite-shared-01:snap1",
      "sourceRevision": null,
      "contentFingerprint": "sha256:<computeMarketplaceContentFingerprint output>",
      "valueStatus": "present",
      "productExternalId": "PROD-SUITE-A1"
    },
    {
      "entityFamily": "assignment",
      "subject": {
        "accountScope": "dir-tenant-2001",
        "providerNamespace": "directory.global",
        "entityFamily": "assignment",
        "externalId": "assign-group-alpha-storage",
        "displayName": "Client Alpha Archival Storage",
        "externalParentId": "pool-suite-shared-01"
      },
      "measure": "metered_storage_usage",
      "unit": "gb_month",
      "quantityValue": "142.375000",
      "unitAmount": null,
      "totalAmount": null,
      "currencyCode": null,
      "effective": {
        "effectiveStart": "2026-12-01T00:00:00.000Z",
        "effectiveEnd": "2027-01-01T00:00:00.000Z",
        "effectiveDateBasis": "source_effective"
      },
      "observedAt": "2026-12-15T12:00:00.000Z",
      "sourceEvidenceRef": "dir-tenant-2001:usage:group-alpha-storage:snap1",
      "sourceRevision": null,
      "contentFingerprint": "sha256:<computeMarketplaceContentFingerprint output>",
      "valueStatus": "present",
      "poolExternalId": "pool-suite-shared-01",
      "assigneeExternalId": "partition-alpha"
    },
    {
      "entityFamily": "assignment",
      "subject": {
        "accountScope": "dir-tenant-2001",
        "providerNamespace": "directory.global",
        "entityFamily": "assignment",
        "externalId": "assign-group-standby-seats",
        "displayName": "Standby Partition (Authoritative Zero)",
        "externalParentId": "pool-suite-shared-01"
      },
      "measure": "pool_assigned_seats",
      "unit": "seat",
      "quantityValue": "0.000000",
      "unitAmount": null,
      "totalAmount": null,
      "currencyCode": null,
      "effective": {
        "effectiveAt": null,
        "effectiveDateBasis": "first_observed"
      },
      "observedAt": "2026-12-15T12:00:00.000Z",
      "sourceEvidenceRef": "dir-tenant-2001:assign:group-standby-seats:snap1",
      "sourceRevision": null,
      "contentFingerprint": "sha256:<computeMarketplaceContentFingerprint output>",
      "valueStatus": "explicit_zero",
      "poolExternalId": "pool-suite-shared-01",
      "assigneeExternalId": "partition-standby"
    },
    {
      "entityFamily": "assignment",
      "subject": {
        "accountScope": "dir-tenant-2001",
        "providerNamespace": "directory.global",
        "entityFamily": "assignment",
        "externalId": "assign-group-retired-seats",
        "displayName": "Retired Partition Assignment",
        "externalParentId": "pool-suite-shared-01"
      },
      "measure": "pool_assigned_seats",
      "unit": "seat",
      "quantityValue": null,
      "unitAmount": null,
      "totalAmount": null,
      "currencyCode": null,
      "effective": {
        "effectiveAt": "2026-12-14T00:00:00.000Z",
        "effectiveDateBasis": "source_effective"
      },
      "observedAt": "2026-12-15T12:00:00.000Z",
      "sourceEvidenceRef": "dir-tenant-2001:delta:group-retired-seats:evt2",
      "sourceRevision": "evt-1002",
      "contentFingerprint": "sha256:<computeMarketplaceContentFingerprint output>",
      "valueStatus": "removed",
      "poolExternalId": "pool-suite-shared-01",
      "assigneeExternalId": "partition-retired"
    }
  ],
  "nextCheckpoint": null,
  "coverage": {
    "accountScope": "dir-tenant-2001",
    "providerNamespace": "directory.global",
    "streamKey": "entitlement-pools-and-usage",
    "windowStart": "2026-12-01T00:00:00.000Z",
    "windowEnd": "2027-01-01T00:00:00.000Z",
    "authoritative": true
  },
  "mode": "snapshot",
  "completeness": "complete",
  "rowRejections": []
}
```

### Canonical fingerprinting and `numeric(20, 6)` precision

- **`computeMarketplaceContentFingerprint(record)`** (`ee/server/src/lib/integrations/marketplace/fingerprint.ts`) hashes a canonical JSON payload with SHA-256 and returns `sha256:<hex>`. It intentionally excludes `observedAt` so replaying the same source record on a later poll produces the identical fingerprint and deduplicates cleanly in PostgreSQL (`marketplace_observations_dedupe_fingerprint_ux` when `sourceRevision` is null, or `marketplace_observations_dedupe_revision_ux` when `sourceRevision` is present).
- **`normalizeExactDecimal(value, options)`** (`ee/server/src/lib/integrations/marketplace/fingerprint.ts`) enforces PostgreSQL `numeric(20, 6)` bounds: at most 14 integer digits and 6 fractional digits, padded to 6 decimal places (for example `'15.75'` becomes `'15.750000'`). Pass `{ requireInteger: true }` for `integer_seat` quantities. Negative values are rejected for `quantityValue` and permitted for `unitAmount` and `totalAmount` (for credits or adjustments).

---

## 5. Credential and Error Handling

### Scoped tenant secret references

Declare every required or optional credential slot in `provider.credentialRequirements` using `MarketplaceCredentialRequirement`:

- `storageMode` must be `'tenant_secret_ref'`.
- `secretKind` must be one of `api_key`, `oauth_client_secret`, `oauth_refresh_token`, `bearer_token`, `signing_secret`, `certificate`, or `custom`.
- `ee/server/src/lib/integrations/marketplace/registry.ts` rejects any credential requirement carrying raw secret fields (`value`, `secret`, `secretValue`, `token`, `password`, `apiKey`, `clientSecret`).

Before calling `readPage()`, the runner validates `connection.credential_secret_refs` with `buildBoundedCredentialSecretRefs`:

1. Any key not declared on the provider is rejected immediately as `failed_auth` (`invalid_credentials`).
2. Any missing or blank required key is rejected immediately as `failed_auth` (`invalid_credentials`).
3. Only declared keys are passed to `request.connection.credentialSecretRefs`.
4. Each configured reference is resolved via `resolveMarketplaceConnectionSecret(tenant, credentialSecretRefs, key)`, which calls `getSecretProviderInstance().getTenantSecret(tenant, secretRef)`.

Inside your reader, resolve secrets on demand through `resolveMarketplaceConnectionSecret(request.tenant, request.connection.credentialSecretRefs, '<key>')`. Never store decrypted credentials in `record.metadata`, checkpoints, logs, or thrown error messages. As defense in depth, the runner scrubs all resolved secret values and common `Bearer`/`Basic`/`Token` headers using `scrubMarketplaceSecrets` and `scrubMarketplaceRecord` before persisting failure messages, row rejections, or record metadata.

### Explicit error classification and inline row rejections

Throw `MarketplaceReaderError` with one of the four contract error codes:

| `MarketplaceReaderError` code | Fields | Runner behavior |
| --- | --- | --- |
| `retryable` | `message`, optional `retryAfterMs`, optional `causeCode` | Retries the page up to `maxRetries` (respecting `retryAfterMs` or exponential backoff capped at `30_000` ms). Records `failed_retryable` if retries are exhausted. |
| `invalid_credentials` | `message`, optional `credentialKey` | Non-retryable. Scrubs error text, keeps checkpoint unchanged, and records `failed_auth`. |
| `unsupported_measure` | `message`, `measure`, optional `streamKey` | Non-retryable. Keeps checkpoint unchanged and records `failed_validation`. |
| `row_rejection` | `message`, `rowRejection` | Persists the rejection to `marketplace_ingestion_row_rejections`, stops the run as `failed_validation`, and does not advance the checkpoint. |

To skip malformed individual rows while letting valid sibling rows on the same page commit, return them in `response.rowRejections` instead of throwing `row_rejection`. The runner persists both adapter-reported rejections and runner-side record validation rejections to `marketplace_ingestion_row_rejections` inside the same transaction as the valid sibling records. Remember that any row rejection in a snapshot sweep blocks absence-based removal inference for that sweep.

### Resulting `marketplace_ingestion_runs` statuses

| Run status | When the runner writes it |
| --- | --- |
| `running` | Lease acquired and page loop in progress. |
| `completed` | All requested pages committed (including runs with inline `rowRejections` or `maxPages` truncation). |
| `failed_retryable` | Reader threw `retryable` and exhausted `maxRetries`. |
| `failed_auth` | Credential scoping/resolution failed before `readPage`, or reader threw `invalid_credentials`. |
| `failed_validation` | Reader threw `unsupported_measure`, `row_rejection`, or an unexpected error, or response validation failed (`page_size_exceeded`, `coverage_scope_mismatch`, `invalid_completeness`, `unsupported_feed_mode`, etc.). |
| `failed_conflict` | Another worker holds a live stream lease (`stream_lease_conflict`) or beat the CAS checkpoint commit (`checkpoint_conflict`). |
| `interrupted` | A previous `running` run lost its worker process and was superseded after lease expiry; its uncommitted staged pages are marked `aborted`. |

---

## 6. Runnable Conformance Command

Validate built-in fixtures or your own adapter module against an isolated ephemeral PostgreSQL database with merged CE+EE migrations:

```sh
# Show CLI help, flags, and environment variables
npm run marketplace:conformance -- --help

# Run built-in fixtures across procurement, consumption, and combined modes
npm run marketplace:conformance -- --mode all

# Run the independent example adapter across all three modes
npm run marketplace:conformance -- \
  --adapter ee/docs/examples/marketplace-adapter/independentFixtureAdapter.ts \
  --mode all

# Run one mode and emit machine-readable JSON
npm run -s marketplace:conformance -- \
  --adapter ee/docs/examples/marketplace-adapter/independentFixtureAdapter.ts \
  --mode procurement \
  --json

# Load a specific named export from your adapter module
npm run marketplace:conformance -- \
  --adapter ee/server/src/lib/integrations/myVendor/adapter.ts \
  --export createMyVendorProvider
```

### CLI flags, database environment, and exit codes

| Flag | Default | Description |
| --- | --- | --- |
| `--help`, `-h` | — | Print usage and exit `0`. |
| `--mode <mode>` | `all` | `procurement`, `consumption`, `combined`, or `all`. |
| `--adapter <modulePath>` | built-in fixtures | Path to a `.ts`/`.js`/`.mjs` module exporting a `MarketplaceProviderRegistration`, a zero-arg factory `() => MarketplaceProviderRegistration`, or a mode map `{ procurement?, consumption?, combined? }`. |
| `--export <name>` | auto-detect (`default`, mode map, `provider`, `registration`) | Named export to load from `--adapter`. |
| `--page-size <n>` | `2` | Bounded `pageSize` passed to conformance runs (1–500). |
| `--json` | off | Emit structured JSON report to stdout (incidental migration logs route to stderr). |

| Environment variable | Default | Purpose |
| --- | --- | --- |
| `DB_HOST` | `127.0.0.1` | PostgreSQL host. |
| `DB_PORT` | `5432` | PostgreSQL port. |
| `DB_USER_ADMIN` | `postgres` | Admin role used to create and drop the ephemeral conformance database. |
| `DB_PASSWORD_ADMIN` | `secrets/postgres_password` fallback | Admin password (or path to a secret file). |

- **Exit code `0`:** Every reader and coverage/temporal conformance check passed for every selected mode, and `defaultMarketplaceProviderRegistry` remained empty on import.
- **Exit code `1`:** Any check failed, the adapter mutated `defaultMarketplaceProviderRegistry` on import, or CLI/adapter input was invalid.
- **Zero external prerequisites:** The Next.js app server does not need to run, and no live vendor credentials are used. The command creates an ephemeral PostgreSQL database and a temporary merged CE+EE migration directory under `server/`, then drops the database and removes the temporary directory in `finally` even when a check fails.

### Assertions executed by the conformance command

The command executes both reusable harnesses from `ee/server/src/lib/integrations/marketplace/conformance.ts` plus a default-registry hygiene check:

**Reader Conformance (`runMarketplaceReaderConformance`):**

1. `zero_io_capability_discovery`: `discoverCapabilities` returns frozen metadata omitting `readers` with zero `readPage` invocations.
2. `bounded_pagination_and_ingestion`: Every declared stream ingests >=1 page and >=1 accepted observation, commits all staged pages, advances CAS `checkpoint_version`, and releases the stream lease.
3. `atomic_checkpoint_and_replay_idempotency`: Replaying the primary stream from `checkpoint: null` inserts `0` duplicate observations and deduplicates every replayed record.
4. `explicit_failure_classification`: Verifies `retryable` recovery, non-retryable `invalid_credentials` with secret scrubbing and no checkpoint advance, non-retryable `unsupported_measure`, and inline `row_rejection` persisted durably alongside valid sibling commits.
5. `bounded_credential_scoping_and_no_leakage`: Verifies readers only see declared credential keys, rejects undeclared and missing required keys as `failed_auth`, and scans all 10 marketplace tables to confirm zero resolved secrets persisted.
6. `cross_tenant_isolation`: Verifies cross-tenant runs fail with `connection_not_found`, and parallel ingestion for a second tenant with identical `accountScope` and `externalId` stays strictly isolated with zero secret leakage.

**Coverage and Temporal Conformance (`runMarketplaceCoverageTemporalConformance`):**

7. `authoritative_complete_coverage_and_dual_account_isolation`: Records independent complete authoritative coverage (`lastCompleteRunId`, `latestAuthoritative`, `latestCompleteness`) across two distinct account scopes.
8. `partial_and_non_authoritative_preserve_last_complete_coverage`: Verifies a partial non-authoritative run infers `0` removals and preserves prior `last_complete_*` metadata.
9. `temporal_latest_and_history_reads_with_staleness`: Verifies latest scope reads, expired `staleAfterMs` staleness flags retaining `lastGoodObservation`, and immutable observation audit history.

---

## 7. Pre-Merge Checklist and Downstream Ownership

### New adapter checklist

- [ ] Code lives under `ee/` and uses `@ee/lib/integrations/marketplace` (or `@enterprise/lib/integrations/marketplace` across the CE/EE boundary).
- [ ] `contractVersion` is `MARKETPLACE_PROVIDER_CONTRACT_VERSION` (`'1.0'`).
- [ ] Importing the adapter module does not register into `defaultMarketplaceProviderRegistry` or perform I/O.
- [ ] Every measure declares explicit `supportedUnits`, `valueType`, and `currencyRequirement`.
- [ ] Every credential requirement sets `storageMode: 'tenant_secret_ref'` and contains no raw secret values.
- [ ] `readPage` returns at most `request.pageSize` records, echoes exact scope in `coverage`, computes deterministic `contentFingerprint` via `computeMarketplaceContentFingerprint`, and normalizes numbers via `normalizeExactDecimal`.
- [ ] `first_observed` records never backdate before `observedAt`.
- [ ] Adapter contains zero imports from Billing, Products, Workflows, or invoice rendering.
- [ ] `npm run marketplace:conformance -- --adapter <your-adapter-path> --mode <mode>` exits `0`.
- [ ] `npm run guard:ee-import-counterparts`, `npm -w server run typecheck`, and `npm -w ee/server run typecheck` pass.

### What downstream vendor integrations own

A vendor integration card owns only provider-specific work:

- Vendor authentication protocol, token refresh, and rate-limit mapping into `MarketplaceReaderError('retryable')` or `MarketplaceReaderError('invalid_credentials')`.
- Upstream endpoints, pagination cursors, API scopes, and account-scope discovery.
- Translation of vendor payloads into normalized `offer`, `subscription_term`, `pool`, `assignment`, and `statement` records.
- Provider-specific emulator or recorded-fixture acceptance tests.
- Shared-directory client partition resolvers (where a single directory tenant supplies assignments shared across multiple MSP clients).

Adding a conformant procurement, consumption, or combined adapter requires **zero changes** to Billing, Products, Workflow Designer, or invoice rendering.
