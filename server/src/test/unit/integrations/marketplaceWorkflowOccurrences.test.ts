import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FeatureFlags } from '@alga-psa/core/lib/featureFlagRuntime';
import {
  WORKFLOW_EVENT_CATALOG,
  marketplaceIssueOpenedEventPayloadSchema,
} from '@alga-psa/event-schemas';
import { getWorkflowEventCorrelationPaths } from '@alga-psa/shared/workflow/runtime/correlationDefaults';
import { buildEventTriggerFireKey } from '@alga-psa/workflows/lib/workflowRunLauncher';
import {
  MARKETPLACE_CORE_FEATURE_FLAG,
  filterVisibleWorkflowEvents,
  filterVisibleWorkflowSchemaRefs,
  isMarketplaceCoreWorkflowFlagEnabled,
  isWorkflowEventVisibleForTenant,
} from '@alga-psa/workflows/lib/featureGatedEvents';
import {
  MARKETPLACE_ISSUE_OPENED_EVENT_TYPE,
  MARKETPLACE_ISSUE_OPENED_SCHEMA_REF,
  MarketplaceWorkflowOccurrenceError,
  assertAuthorizedMarketplaceIssueReference,
  buildMarketplaceIssueAppPath,
  buildMarketplaceIssueOpenedPayload,
  buildMarketplaceIssueOpenedPayloadFromSnapshot,
  buildMarketplaceIssueOpenedPayloadFromTransition,
  buildMarketplaceIssueRecordReference,
  buildMarketplaceIssueRecordUri,
  computeIssueOpenedOccurrenceKey,
  computeMarketplaceOccurrenceEventId,
  computeMarketplaceOccurrenceId,
  parseMarketplaceIssueRecordUri,
  scrubOccurrenceErrorMessage,
  type MarketplaceIssueOpenedTransition,
} from '@ee/lib/integrations/marketplace';
import * as ceStubMarketplace from '@alga-psa/ee-stubs/lib/integrations/marketplace';

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const ISSUE_ID = '33333333-3333-4333-8333-333333333333';
const HISTORY_ID_1 = '44444444-4444-4444-8444-444444444441';
const HISTORY_ID_2 = '44444444-4444-4444-8444-444444444442';
const BINDING_ID = '55555555-5555-4555-8555-555555555555';
const CLIENT_ID = '66666666-6666-4666-8666-666666666666';
const CONTRACT_ID = '77777777-7777-4777-8777-777777777777';
const LINE_ID = '88888888-8888-4888-8888-888888888888';
const SERVICE_ID = '99999999-9999-4999-8999-999999999999';
const CONNECTION_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SOURCE_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

const SAMPLE_TRANSITION: MarketplaceIssueOpenedTransition = {
  tenant: TENANT_A,
  issueId: ISSUE_ID,
  historyId: HISTORY_ID_1,
  sequenceNumber: 1,
  transitionKind: 'opened',
  issueCode: 'conflicting_identity_claim',
  severity: 'blocking',
  scope: 'pool',
  issueFingerprint: 'sha256:abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789',
  bindingId: BINDING_ID,
  clientId: CLIENT_ID,
  clientContractId: CONTRACT_ID,
  contractLineId: LINE_ID,
  serviceId: SERVICE_ID,
  configId: null,
  subjectMappingId: null,
  supplierOfferId: null,
  providerKey: 'synthetic-directory',
  connectionId: CONNECTION_ID,
  sourceId: SOURCE_ID,
  periodStart: '2026-07-01T00:00:00.000Z',
  periodEnd: '2026-08-01T00:00:00.000Z',
  firstOccurredAt: '2026-07-12T08:00:00.000Z',
  occurredAt: '2026-07-12T08:00:00.000Z',
  summary: 'Ambiguous pool assignment for shared licence pool.',
  reason: 'Ambiguous pool assignment for shared licence pool.',
  blocksBilling: true,
  affectsQuantityMutation: true,
  affectsDerivedCharge: true,
  evidenceRefs: ['directory:page-1:row-2', 'directory:page-1:row-1'],
  recordReferences: {
    issueId: ISSUE_ID,
    bindingId: BINDING_ID,
    clientId: CLIENT_ID,
    clientContractId: CONTRACT_ID,
    contractLineId: LINE_ID,
    serviceId: SERVICE_ID,
    configId: null,
    subjectMappingId: null,
    supplierOfferId: null,
    connectionId: CONNECTION_ID,
    sourceId: SOURCE_ID,
    observationIds: [],
    shareIds: [],
    invoiceIds: [],
    pricingAssignmentId: null,
    pricingPolicyId: null,
    pricingPolicyVersionId: null,
    pricingDecisionId: null,
  },
};

describe('Marketplace workflow occurrences (S14 unit contracts)', () => {
  it('registers MARKETPLACE_ISSUE_OPENED in WORKFLOW_EVENT_CATALOG and default correlation paths', () => {
    expect(WORKFLOW_EVENT_CATALOG.MARKETPLACE_ISSUE_OPENED).toEqual({
      schemaRef: MARKETPLACE_ISSUE_OPENED_SCHEMA_REF,
    });
    const correlation = getWorkflowEventCorrelationPaths(MARKETPLACE_ISSUE_OPENED_EVENT_TYPE);
    expect(correlation.paths).toEqual(
      expect.arrayContaining([
        'occurrenceId',
        'issueId',
        'bindingId',
        'clientId',
        'clientContractId',
      ])
    );
  });

  it('derives deterministic, distinct occurrence keys, occurrence IDs, and event IDs across opens vs reopens and tenants', () => {
    const key1 = computeIssueOpenedOccurrenceKey({
      issueId: ISSUE_ID,
      historyId: HISTORY_ID_1,
      sequenceNumber: 1,
    });
    const key1Again = computeIssueOpenedOccurrenceKey({
      issueId: ISSUE_ID.toUpperCase(),
      historyId: HISTORY_ID_1.toUpperCase(),
      sequenceNumber: 1,
    });
    expect(key1).toBe(key1Again);

    const keyReopened = computeIssueOpenedOccurrenceKey({
      issueId: ISSUE_ID,
      historyId: HISTORY_ID_2,
      sequenceNumber: 3,
    });
    expect(keyReopened).not.toBe(key1);

    const occId1 = computeMarketplaceOccurrenceId(TENANT_A, key1);
    const eventId1 = computeMarketplaceOccurrenceEventId(TENANT_A, key1);
    expect(occId1).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(eventId1).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(occId1).not.toBe(eventId1);
    expect(computeMarketplaceOccurrenceEventId(TENANT_A, key1)).toBe(eventId1);
    expect(computeMarketplaceOccurrenceEventId(TENANT_A, keyReopened)).not.toBe(eventId1);
    expect(computeMarketplaceOccurrenceEventId(TENANT_B, key1)).not.toBe(eventId1);
  });

  it('builds schema-valid MARKETPLACE_ISSUE_OPENED payloads from transitions and snapshots with sorted evidenceRefs and authorized recordReference', () => {
    const key = computeIssueOpenedOccurrenceKey({
      issueId: ISSUE_ID,
      historyId: HISTORY_ID_1,
      sequenceNumber: 1,
    });
    const occId = computeMarketplaceOccurrenceId(TENANT_A, key);
    const payload = buildMarketplaceIssueOpenedPayloadFromTransition({
      occurrenceId: occId,
      transition: SAMPLE_TRANSITION,
    });

    const parsed = marketplaceIssueOpenedEventPayloadSchema.safeParse(payload);
    expect(parsed.success).toBe(true);
    expect(payload.evidenceRefs).toEqual(['directory:page-1:row-1', 'directory:page-1:row-2']);
    expect(payload.recordReference).toEqual(
      expect.objectContaining({
        kind: 'marketplace_reconciliation_issue',
        tenantId: TENANT_A,
        issueId: ISSUE_ID,
        appPath: buildMarketplaceIssueAppPath(ISSUE_ID),
        recordUri: buildMarketplaceIssueRecordUri(TENANT_A, ISSUE_ID),
      })
    );

    const revived = buildMarketplaceIssueOpenedPayloadFromSnapshot(
      JSON.parse(JSON.stringify(payload))
    );
    expect(revived).toEqual(payload);

    expect(() =>
      buildMarketplaceIssueOpenedPayload({
        ...payload,
        sequenceNumber: 0,
      })
    ).toThrowError(MarketplaceWorkflowOccurrenceError);
  });

  it('validates authorized record references and rejects cross-tenant or tampered references fail-fast', () => {
    const ref = buildMarketplaceIssueRecordReference({
      tenantId: TENANT_A,
      issueId: ISSUE_ID,
      bindingId: BINDING_ID,
      clientId: CLIENT_ID,
      clientContractId: CONTRACT_ID,
      contractLineId: LINE_ID,
      serviceId: SERVICE_ID,
      connectionId: CONNECTION_ID,
      sourceId: SOURCE_ID,
    });

    expect(assertAuthorizedMarketplaceIssueReference(TENANT_A, ref)).toEqual({
      tenantId: TENANT_A,
      issueId: ISSUE_ID,
    });
    expect(assertAuthorizedMarketplaceIssueReference(TENANT_A, ref.recordUri)).toEqual({
      tenantId: TENANT_A,
      issueId: ISSUE_ID,
    });
    expect(parseMarketplaceIssueRecordUri(ref.recordUri)).toEqual({
      tenantId: TENANT_A,
      issueId: ISSUE_ID,
    });

    // Cross-tenant lookup must fail with cross_tenant_forbidden
    try {
      assertAuthorizedMarketplaceIssueReference(TENANT_B, ref);
      expect.unreachable('Expected cross-tenant reference rejection');
    } catch (error) {
      expect(error).toBeInstanceOf(MarketplaceWorkflowOccurrenceError);
      expect((error as MarketplaceWorkflowOccurrenceError).code).toBe(
        'cross_tenant_forbidden'
      );
    }

    try {
      assertAuthorizedMarketplaceIssueReference(TENANT_B, ref.recordUri);
      expect.unreachable('Expected cross-tenant URI rejection');
    } catch (error) {
      expect(error).toBeInstanceOf(MarketplaceWorkflowOccurrenceError);
      expect((error as MarketplaceWorkflowOccurrenceError).code).toBe(
        'cross_tenant_forbidden'
      );
    }

    // Tampered URI mismatching tenantId/issueId fails with invalid_record_reference
    try {
      assertAuthorizedMarketplaceIssueReference(TENANT_A, {
        ...ref,
        recordUri: buildMarketplaceIssueRecordUri(TENANT_B, ISSUE_ID),
      });
      expect.unreachable('Expected tampered recordUri rejection');
    } catch (error) {
      expect(error).toBeInstanceOf(MarketplaceWorkflowOccurrenceError);
      expect((error as MarketplaceWorkflowOccurrenceError).code).toBe(
        'invalid_record_reference'
      );
    }
  });

  it('scrubs sensitive tokens from persisted delivery error messages', () => {
    const scrubbed = scrubOccurrenceErrorMessage(
      new Error('Redis AUTH failed: Bearer super-secret-jwt-123 password=abc')
    );
    expect(scrubbed).not.toContain('super-secret-jwt-123');
    expect(scrubbed).toContain('[REDACTED]');
  });

  it('builds non-colliding deterministic triggerFireKeys scoped by tenant + workflowId + occurrenceId/eventId', () => {
    const wfA = 'aaaaaaaa-0000-4000-8000-000000000001';
    const wfB = 'aaaaaaaa-0000-4000-8000-000000000002';
    const occ1 = 'bbbbbbbb-0000-5000-8000-000000000001';
    const evt1 = 'cccccccc-0000-5000-8000-000000000001';

    const keyA = buildEventTriggerFireKey({
      tenantId: TENANT_A,
      workflowId: wfA,
      eventId: evt1,
      payload: { occurrenceId: occ1 },
    });
    const keyB = buildEventTriggerFireKey({
      tenantId: TENANT_A,
      workflowId: wfB,
      eventId: evt1,
      payload: { occurrenceId: occ1 },
    });
    const keyTenantB = buildEventTriggerFireKey({
      tenantId: TENANT_B,
      workflowId: wfA,
      eventId: evt1,
      payload: { occurrenceId: occ1 },
    });
    const keyFallbackEvent = buildEventTriggerFireKey({
      tenantId: TENANT_A,
      workflowId: wfA,
      eventId: evt1,
      payload: {},
    });

    expect(keyA).toBe(`event:${TENANT_A}:${wfA}:occurrence:${occ1}`);
    expect(keyB).toBe(`event:${TENANT_A}:${wfB}:occurrence:${occ1}`);
    expect(keyA).not.toBe(keyB);
    expect(keyA).not.toBe(keyTenantB);
    expect(keyFallbackEvent).toBe(`event:${TENANT_A}:${wfA}:event:${evt1}`);
  });

  it('keeps Community Edition occurrence stubs inert and throws edition_unavailable on writes/builders', async () => {
    expect(() =>
      ceStubMarketplace.computeIssueOpenedOccurrenceKey({
        issueId: ISSUE_ID,
        historyId: HISTORY_ID_1,
        sequenceNumber: 1,
      })
    ).toThrowError(ceStubMarketplace.MarketplaceWorkflowOccurrenceError);

    try {
      ceStubMarketplace.buildMarketplaceIssueOpenedPayloadFromTransition({
        occurrenceId: ISSUE_ID,
        transition: SAMPLE_TRANSITION,
      });
      expect.unreachable('Expected CE stub to throw edition_unavailable');
    } catch (error) {
      expect((error as ceStubMarketplace.MarketplaceWorkflowOccurrenceError).code).toBe(
        'edition_unavailable'
      );
    }

    await expect(
      ceStubMarketplace.deliverMarketplaceWorkflowOccurrence({} as never, TENANT_A, ISSUE_ID)
    ).rejects.toMatchObject({ code: 'edition_unavailable' });
    await expect(
      ceStubMarketplace.resolveAuthorizedMarketplaceIssueReference({} as never, TENANT_A, 'uri')
    ).rejects.toMatchObject({ code: 'edition_unavailable' });
    expect(
      await ceStubMarketplace.getMarketplaceWorkflowOccurrence({} as never, TENANT_A, ISSUE_ID)
    ).toBeNull();
    expect(
      await ceStubMarketplace.listMarketplaceWorkflowOccurrences({} as never, TENANT_A)
    ).toEqual([]);
  });
});

describe('marketplace-core feature flag default & workflow catalog gating', () => {
  beforeEach(() => {
    vi.stubEnv('DISABLE_FEATURE_FLAGS', 'false');
    vi.stubEnv('NEXT_PUBLIC_DISABLE_FEATURE_FLAGS', 'false');
    vi.stubEnv('NEXT_PUBLIC_FORCE_FEATURE_FLAGS', '');
    vi.stubEnv('FEATURE_FLAG_TENANTS__MARKETPLACE_CORE', undefined as unknown as string);
    delete process.env.FEATURE_FLAG_TENANTS__MARKETPLACE_CORE;
    delete (globalThis as Record<symbol, unknown>)[
      Symbol.for('alga.core.featureFlagChecker')
    ];
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    delete process.env.FEATURE_FLAG_TENANTS__MARKETPLACE_CORE;
    delete (globalThis as Record<symbol, unknown>)[
      Symbol.for('alga.core.featureFlagChecker')
    ];
  });

  it('defaults marketplace-core to false in FeatureFlags runtime and hides MARKETPLACE_ISSUE_OPENED when off', async () => {
    const runtime = new FeatureFlags({ clientResolver: () => null });
    expect(await runtime.isEnabled(MARKETPLACE_CORE_FEATURE_FLAG, { tenantId: TENANT_A })).toBe(
      false
    );

    expect(
      await isMarketplaceCoreWorkflowFlagEnabled({ tenantId: TENANT_A })
    ).toBe(false);
    expect(
      await isWorkflowEventVisibleForTenant(MARKETPLACE_ISSUE_OPENED_EVENT_TYPE, {
        tenantId: TENANT_A,
      })
    ).toBe(false);
    expect(
      await isWorkflowEventVisibleForTenant('TICKET_CREATED', { tenantId: TENANT_A })
    ).toBe(true);

    const catalog = [
      { event_type: 'TICKET_CREATED', name: 'Ticket Created' },
      { event_type: MARKETPLACE_ISSUE_OPENED_EVENT_TYPE, name: 'Marketplace Issue Opened' },
    ];
    expect(await filterVisibleWorkflowEvents(catalog, { tenantId: TENANT_A })).toEqual([
      { event_type: 'TICKET_CREATED', name: 'Ticket Created' },
    ]);
    expect(
      await filterVisibleWorkflowSchemaRefs(
        ['payload.TicketCreated.v1', MARKETPLACE_ISSUE_OPENED_SCHEMA_REF],
        { tenantId: TENANT_A }
      )
    ).toEqual(['payload.TicketCreated.v1']);
  });

  it('exposes MARKETPLACE_ISSUE_OPENED when enabled via FEATURE_FLAG_TENANTS__MARKETPLACE_CORE, DISABLE_FEATURE_FLAGS, or NEXT_PUBLIC_FORCE_FEATURE_FLAGS', async () => {
    const catalog = [
      { event_type: 'TICKET_CREATED', name: 'Ticket Created' },
      { event_type: MARKETPLACE_ISSUE_OPENED_EVENT_TYPE, name: 'Marketplace Issue Opened' },
    ];

    // 1. Server tenant targeting: ON for TENANT_A, OFF for TENANT_B
    vi.stubEnv('FEATURE_FLAG_TENANTS__MARKETPLACE_CORE', TENANT_A);
    expect(await filterVisibleWorkflowEvents(catalog, { tenantId: TENANT_A })).toHaveLength(2);
    expect(await filterVisibleWorkflowEvents(catalog, { tenantId: TENANT_B })).toHaveLength(1);
    expect(
      await filterVisibleWorkflowSchemaRefs(
        ['payload.TicketCreated.v1', MARKETPLACE_ISSUE_OPENED_SCHEMA_REF],
        { tenantId: TENANT_A }
      )
    ).toEqual(['payload.TicketCreated.v1', MARKETPLACE_ISSUE_OPENED_SCHEMA_REF]);

    // 2. Local client/dev forcing via NEXT_PUBLIC_FORCE_FEATURE_FLAGS
    delete process.env.FEATURE_FLAG_TENANTS__MARKETPLACE_CORE;
    vi.stubEnv('NEXT_PUBLIC_FORCE_FEATURE_FLAGS', 'marketplace-core:true');
    expect(await filterVisibleWorkflowEvents(catalog, { tenantId: TENANT_B })).toHaveLength(2);

    vi.stubEnv('NEXT_PUBLIC_FORCE_FEATURE_FLAGS', 'marketplace-core:false');
    expect(await filterVisibleWorkflowEvents(catalog, { tenantId: TENANT_B })).toHaveLength(1);

    // 3. DISABLE_FEATURE_FLAGS=true opens untargeted flags
    vi.stubEnv('NEXT_PUBLIC_FORCE_FEATURE_FLAGS', '');
    vi.stubEnv('DISABLE_FEATURE_FLAGS', 'true');
    expect(await filterVisibleWorkflowEvents(catalog, { tenantId: TENANT_B })).toHaveLength(2);
  });
});
