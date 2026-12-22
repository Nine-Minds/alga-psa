import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_RENEWAL_BUSINESS_TIMEZONE,
  MARKETPLACE_RENEWAL_WINDOW_DUE_EVENT_TYPE,
  MARKETPLACE_RENEWAL_WINDOW_DUE_SCHEMA_REF,
  MarketplaceRenewalWindowError,
  assertAuthorizedMarketplaceRenewalReference,
  assertValidIanaTimeZone,
  buildMarketplaceRenewalAppPath,
  buildMarketplaceRenewalRecordReference,
  buildMarketplaceRenewalRecordUri,
  buildMarketplaceRenewalWindowDuePayload,
  buildMarketplaceRenewalWindowDuePayloadFromSnapshot,
  computeMarketplaceOccurrenceEventId,
  computeMarketplaceOccurrenceId,
  computeRenewalWindowOccurrenceKey,
  computeSubscriptionTermFingerprint,
  evaluateRenewalWindowSchedule,
  hasExplicitCancellationFlag,
  parseMarketplaceRenewalRecordUri,
  resolveBusinessTimeZone,
  resolveSubscriptionTermDeadline,
} from '@ee/lib/integrations/marketplace';
import * as ceStubMarketplace from '@alga-psa/ee-stubs/lib/integrations/marketplace';
import {
  MARKETPLACE_RENEWAL_WINDOW_SCAN_JOB,
  marketplaceRenewalWindowScanHandler,
} from '../../../lib/jobs/handlers/marketplaceRenewalWindowScanHandler';

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const CONN_ID = '33333333-3333-4333-8333-333333333333';
const SOURCE_ID = '44444444-4444-4444-8444-444444444444';
const IDENTITY_ID = '55555555-5555-4555-8555-555555555555';
const RULE_ID = '66666666-6666-4666-8666-666666666666';
const OBS_ID = '77777777-7777-4777-8777-777777777777';
const CLIENT_ID = '88888888-8888-4888-8888-888888888888';

describe('Marketplace renewal-window pure contracts (S15 / F030)', () => {
  describe('deadline precedence & labelled fallback', () => {
    it('prefers cancellation_deadline_at when both cancellation and renewal dates are present', () => {
      const resolved = resolveSubscriptionTermDeadline({
        connectionStatus: 'active',
        sourceStatus: 'active',
        identityStatus: 'active',
        observationValueStatus: 'present',
        cancellationDeadlineAt: '2026-07-25T23:59:59.000Z',
        renewalAt: '2026-08-01T00:00:00.000Z',
      });
      expect(resolved.actionable).toBe(true);
      if (!resolved.actionable) return;
      expect(resolved.deadlineBasis).toBe('cancellation_deadline');
      expect(resolved.effectiveDeadlineAt).toBe('2026-07-25T23:59:59.000Z');
      expect(resolved.cancellationDeadlineAt).toBe('2026-07-25T23:59:59.000Z');
      expect(resolved.renewalAt).toBe('2026-08-01T00:00:00.000Z');
      expect(resolved.reason.toLowerCase()).toContain('cancellation deadline');
    });

    it('falls back to renewal_at with explicit renewal_date_fallback label when cancellation deadline is absent', () => {
      const resolved = resolveSubscriptionTermDeadline({
        connectionStatus: 'active',
        sourceStatus: 'active',
        identityStatus: 'active',
        observationValueStatus: 'present',
        cancellationDeadlineAt: null,
        renewalAt: '2026-08-01T00:00:00.000Z',
      });
      expect(resolved.actionable).toBe(true);
      if (!resolved.actionable) return;
      expect(resolved.deadlineBasis).toBe('renewal_date_fallback');
      expect(resolved.effectiveDeadlineAt).toBe('2026-08-01T00:00:00.000Z');
      expect(resolved.cancellationDeadlineAt).toBeNull();
      expect(resolved.renewalAt).toBe('2026-08-01T00:00:00.000Z');
      expect(resolved.reason.toLowerCase()).toContain('fallback');
    });

    it('marks non-actionable with explicit invalidation reasons for inactive source, removed identity/observation, cancellation metadata, or missing dates', () => {
      const inactiveConn = resolveSubscriptionTermDeadline({
        connectionStatus: 'disabled',
        sourceStatus: 'active',
        identityStatus: 'active',
        observationValueStatus: 'present',
        cancellationDeadlineAt: '2026-07-25T00:00:00.000Z',
        renewalAt: '2026-08-01T00:00:00.000Z',
      });
      expect(inactiveConn).toMatchObject({
        actionable: false,
        invalidationReason: 'source_inactive',
      });

      const inactiveSource = resolveSubscriptionTermDeadline({
        connectionStatus: 'active',
        sourceStatus: 'paused',
        identityStatus: 'active',
        observationValueStatus: 'present',
        cancellationDeadlineAt: '2026-07-25T00:00:00.000Z',
        renewalAt: '2026-08-01T00:00:00.000Z',
      });
      expect(inactiveSource).toMatchObject({
        actionable: false,
        invalidationReason: 'source_inactive',
      });

      const removedIdentity = resolveSubscriptionTermDeadline({
        connectionStatus: 'active',
        sourceStatus: 'active',
        identityStatus: 'removed',
        observationValueStatus: 'present',
        cancellationDeadlineAt: '2026-07-25T00:00:00.000Z',
        renewalAt: '2026-08-01T00:00:00.000Z',
      });
      expect(removedIdentity).toMatchObject({
        actionable: false,
        invalidationReason: 'subscription_removed',
      });

      const removedObs = resolveSubscriptionTermDeadline({
        connectionStatus: 'active',
        sourceStatus: 'active',
        identityStatus: 'active',
        observationValueStatus: 'removed',
        cancellationDeadlineAt: '2026-07-25T00:00:00.000Z',
        renewalAt: '2026-08-01T00:00:00.000Z',
      });
      expect(removedObs).toMatchObject({
        actionable: false,
        invalidationReason: 'subscription_removed',
      });

      const cancelledMeta = resolveSubscriptionTermDeadline({
        connectionStatus: 'active',
        sourceStatus: 'active',
        identityStatus: 'active',
        observationValueStatus: 'present',
        cancellationDeadlineAt: '2026-07-25T00:00:00.000Z',
        renewalAt: '2026-08-01T00:00:00.000Z',
        payloadMetadata: { subscriptionStatus: 'cancelled' },
      });
      expect(cancelledMeta).toMatchObject({
        actionable: false,
        invalidationReason: 'term_cancelled',
      });

      const neitherDate = resolveSubscriptionTermDeadline({
        connectionStatus: 'active',
        sourceStatus: 'active',
        identityStatus: 'active',
        observationValueStatus: 'present',
        cancellationDeadlineAt: null,
        renewalAt: null,
      });
      expect(neitherDate).toMatchObject({
        actionable: false,
        invalidationReason: 'term_cancelled',
      });

      // Shared explicit cancellation helper covers all lifecycle statuses & flags
      expect(hasExplicitCancellationFlag({ lifecycleStatus: 'revoked' })).toBe(true);
      expect(hasExplicitCancellationFlag({ lifecycle_status: 'deprovisioned' })).toBe(true);
      expect(hasExplicitCancellationFlag({ status: 'deleted' })).toBe(true);
      expect(hasExplicitCancellationFlag({ is_canceled: true })).toBe(true);
      expect(hasExplicitCancellationFlag({ lifecycleStatus: 'active' })).toBe(false);
      expect(hasExplicitCancellationFlag(null)).toBe(false);
    });
  });

  describe('business timezone arithmetic & DST boundaries', () => {
    it('resolves timezone precedence (rule -> tenant -> UTC) and rejects invalid IANA names fail-fast', () => {
      expect(resolveBusinessTimeZone('Pacific/Auckland', 'America/New_York')).toBe(
        'Pacific/Auckland'
      );
      expect(resolveBusinessTimeZone(null, 'America/New_York')).toBe(
        'America/New_York'
      );
      expect(resolveBusinessTimeZone(null, null)).toBe(
        DEFAULT_RENEWAL_BUSINESS_TIMEZONE
      );
      expect(() => assertValidIanaTimeZone('Mars/Olympus')).toThrowError(
        MarketplaceRenewalWindowError
      );
      try {
        resolveBusinessTimeZone('Not/A_Zone', 'UTC');
        expect.unreachable('Expected invalid_timezone');
      } catch (err) {
        expect((err as MarketplaceRenewalWindowError).code).toBe('invalid_timezone');
      }
    });

    it('evaluates non-UTC business timezones (America/New_York, Pacific/Auckland, Asia/Kolkata) instead of UTC midnight', () => {
      // 2026-07-31T02:00:00Z is still 2026-07-30 22:00 EDT in America/New_York!
      // With 10-day lead window at 00:00 EDT -> windowDate = 2026-07-20 -> 2026-07-20T04:00:00.000Z.
      const nyBefore = evaluateRenewalWindowSchedule({
        effectiveDeadlineAt: '2026-07-31T02:00:00.000Z',
        leadDays: 10,
        businessTimezone: 'America/New_York',
        localTriggerTime: '00:00',
        now: '2026-07-20T03:59:59.000Z', // 23:59:59 EDT on July 19 (already July 20 in UTC!)
      });
      expect(nyBefore.effectiveDeadlineLocalDate).toBe('2026-07-30');
      expect(nyBefore.windowDate).toBe('2026-07-20');
      expect(nyBefore.scheduledFor).toBe('2026-07-20T04:00:00.000Z');
      expect(nyBefore.state).toBe('upcoming');
      expect(nyBefore.isDue).toBe(false);

      const nyAtOpen = evaluateRenewalWindowSchedule({
        effectiveDeadlineAt: '2026-07-31T02:00:00.000Z',
        leadDays: 10,
        businessTimezone: 'America/New_York',
        localTriggerTime: '00:00',
        now: '2026-07-20T04:00:00.000Z',
      });
      expect(nyAtOpen.state).toBe('due');
      expect(nyAtOpen.isDue).toBe(true);
      expect(nyAtOpen.isCatchUp).toBe(false);

      // Pacific/Auckland (+12 NZST in July): 2026-07-20T13:00:00Z is already 2026-07-21 01:00 NZST!
      // 7-day lead window -> effectiveDeadlineLocalDate = 2026-07-21 -> windowDate = 2026-07-14 -> 2026-07-13T12:00:00Z.
      const auckland = evaluateRenewalWindowSchedule({
        effectiveDeadlineAt: '2026-07-20T13:00:00.000Z',
        leadDays: 7,
        businessTimezone: 'Pacific/Auckland',
        localTriggerTime: '00:00',
        now: '2026-07-13T12:05:00.000Z',
      });
      expect(auckland.effectiveDeadlineLocalDate).toBe('2026-07-21');
      expect(auckland.windowDate).toBe('2026-07-14');
      expect(auckland.scheduledFor).toBe('2026-07-13T12:00:00.000Z');
      expect(auckland.state).toBe('due');
      expect(auckland.isCatchUp).toBe(false);

      // Asia/Kolkata (+05:30 half-hour offset): 2026-07-15 09:00 IST = 2026-07-15T03:30:00.000Z
      const kolkata = evaluateRenewalWindowSchedule({
        effectiveDeadlineAt: '2026-07-25T10:00:00.000Z',
        leadDays: 10,
        businessTimezone: 'Asia/Kolkata',
        localTriggerTime: '09:00',
        now: '2026-07-15T03:30:00.000Z',
      });
      expect(kolkata.effectiveDeadlineLocalDate).toBe('2026-07-25');
      expect(kolkata.windowDate).toBe('2026-07-15');
      expect(kolkata.scheduledFor).toBe('2026-07-15T03:30:00.000Z');
      expect(kolkata.state).toBe('due');
    });

    it('handles DST spring-forward gap and fall-back overlap deterministically in America/New_York', () => {
      // 2026-03-08 is US DST spring-forward (02:00 EST -> 03:00 EDT).
      // 02:30 local disambiguates via 'compatible' to 03:30 EDT = 07:30Z.
      const springGap = evaluateRenewalWindowSchedule({
        effectiveDeadlineAt: '2026-03-18T18:00:00.000Z',
        leadDays: 10,
        businessTimezone: 'America/New_York',
        localTriggerTime: '02:30',
        now: '2026-03-08T07:30:00.000Z',
      });
      expect(springGap.windowDate).toBe('2026-03-08');
      expect(springGap.scheduledFor).toBe('2026-03-08T07:30:00.000Z');
      expect(springGap.state).toBe('due');

      // 2026-11-01 is US DST fall-back (01:30 occurs twice; 'compatible' picks the earlier EDT occurrence = 05:30Z).
      const fallBack = evaluateRenewalWindowSchedule({
        effectiveDeadlineAt: '2026-11-11T18:00:00.000Z',
        leadDays: 10,
        businessTimezone: 'America/New_York',
        localTriggerTime: '01:30',
        now: '2026-11-01T05:30:00.000Z',
      });
      expect(fallBack.windowDate).toBe('2026-11-01');
      expect(fallBack.scheduledFor).toBe('2026-11-01T05:30:00.000Z');
      expect(fallBack.state).toBe('due');
    });

    it('distinguishes upcoming, on-time due, downtime catch-up, expired, and leadDays=0 clamping', () => {
      // Catch-up after 2 days of downtime while still before deadline
      const catchUp = evaluateRenewalWindowSchedule({
        effectiveDeadlineAt: '2026-07-31T23:59:59.000Z',
        leadDays: 14,
        businessTimezone: 'UTC',
        localTriggerTime: '00:00',
        now: '2026-07-19T12:00:00.000Z',
      });
      expect(catchUp.state).toBe('due');
      expect(catchUp.isDue).toBe(true);
      expect(catchUp.isActionable).toBe(true);
      expect(catchUp.isCatchUp).toBe(true);

      // Expired after deadline passes -> not due, not actionable
      const expired = evaluateRenewalWindowSchedule({
        effectiveDeadlineAt: '2026-07-31T23:59:59.000Z',
        leadDays: 14,
        businessTimezone: 'UTC',
        localTriggerTime: '00:00',
        now: '2026-08-01T00:00:00.000Z',
      });
      expect(expired.state).toBe('expired');
      expect(expired.isDue).toBe(false);
      expect(expired.isActionable).toBe(false);

      // leadDays = 0 with localTriggerTime 09:00 but deadline at 05:00Z -> clamps to 00:00Z
      const clamped = evaluateRenewalWindowSchedule({
        effectiveDeadlineAt: '2026-07-31T05:00:00.000Z',
        leadDays: 0,
        businessTimezone: 'UTC',
        localTriggerTime: '09:00',
        now: '2026-07-31T01:00:00.000Z',
      });
      expect(clamped.scheduledFor).toBe('2026-07-31T00:00:00.000Z');
      expect(clamped.state).toBe('due');
    });
  });

  describe('term fingerprinting, occurrence identity & authorized record references', () => {
    it('computes deterministic termFingerprint, occurrence_key, occurrence_id, and event_id and changes on term edits', () => {
      const fp1 = computeSubscriptionTermFingerprint({
        externalIdentityId: IDENTITY_ID,
        deadlineBasis: 'cancellation_deadline',
        effectiveDeadlineAt: '2026-07-25T23:59:59.000Z',
        cancellationDeadlineAt: '2026-07-25T23:59:59.000Z',
        renewalAt: '2026-08-01T00:00:00.000Z',
        billingTerm: 'monthly',
        commitmentTerm: 'P1Y',
      });
      const fp1Repeat = computeSubscriptionTermFingerprint({
        externalIdentityId: IDENTITY_ID.toUpperCase(),
        deadlineBasis: 'cancellation_deadline',
        effectiveDeadlineAt: new Date('2026-07-25T23:59:59.000Z'),
        cancellationDeadlineAt: new Date('2026-07-25T23:59:59.000Z'),
        renewalAt: new Date('2026-08-01T00:00:00.000Z'),
        billingTerm: ' monthly ',
        commitmentTerm: 'P1Y',
      });
      expect(fp1).toBe(fp1Repeat);

      const fp2 = computeSubscriptionTermFingerprint({
        externalIdentityId: IDENTITY_ID,
        deadlineBasis: 'cancellation_deadline',
        effectiveDeadlineAt: '2026-08-25T23:59:59.000Z',
        cancellationDeadlineAt: '2026-08-25T23:59:59.000Z',
        renewalAt: '2026-09-01T00:00:00.000Z',
        billingTerm: 'monthly',
        commitmentTerm: 'P1Y',
      });
      expect(fp2).not.toBe(fp1);

      const key = computeRenewalWindowOccurrenceKey({
        externalIdentityId: IDENTITY_ID,
        ruleId: RULE_ID,
        termFingerprint: fp1,
        leadDays: 30,
        deadlineBasis: 'cancellation_deadline',
        effectiveDeadlineLocalDate: '2026-07-25',
      });
      const occId = computeMarketplaceOccurrenceId(TENANT_A, key);
      const evtId = computeMarketplaceOccurrenceEventId(TENANT_A, key);
      expect(occId).toBe(computeMarketplaceOccurrenceId(TENANT_A, key));
      expect(evtId).toBe(computeMarketplaceOccurrenceEventId(TENANT_A, key));
      expect(occId).not.toBe(evtId);
      expect(computeMarketplaceOccurrenceId(TENANT_B, key)).not.toBe(occId);
    });

    it('builds, parses, validates, and enforces tenant isolation on authorized subscription record references', () => {
      const ref = buildMarketplaceRenewalRecordReference({
        tenantId: TENANT_A,
        connectionId: CONN_ID,
        sourceId: SOURCE_ID,
        externalIdentityId: IDENTITY_ID,
        externalSubscriptionId: 'sub-acme-001',
        clientId: CLIENT_ID,
      });
      expect(ref.kind).toBe('marketplace_subscription_term');
      expect(ref.recordUri).toBe(buildMarketplaceRenewalRecordUri(TENANT_A, IDENTITY_ID));
      expect(ref.appPath).toBe(buildMarketplaceRenewalAppPath(IDENTITY_ID));
      expect(parseMarketplaceRenewalRecordUri(ref.recordUri)).toEqual({
        tenantId: TENANT_A,
        externalIdentityId: IDENTITY_ID,
      });

      // Owning tenant succeeds (both object ref and URI string)
      expect(assertAuthorizedMarketplaceRenewalReference(TENANT_A, ref)).toEqual({
        tenantId: TENANT_A,
        externalIdentityId: IDENTITY_ID,
      });
      expect(
        assertAuthorizedMarketplaceRenewalReference(TENANT_A, ref.recordUri)
      ).toEqual({
        tenantId: TENANT_A,
        externalIdentityId: IDENTITY_ID,
      });

      // Cross-tenant rejected fail-fast
      try {
        assertAuthorizedMarketplaceRenewalReference(TENANT_B, ref);
        expect.unreachable('Expected cross_tenant_forbidden');
      } catch (err) {
        expect((err as MarketplaceRenewalWindowError).code).toBe(
          'cross_tenant_forbidden'
        );
      }

      // Tampered URI or appPath rejected fail-fast
      try {
        assertAuthorizedMarketplaceRenewalReference(TENANT_A, {
          ...ref,
          appPath: `/msp/billing/marketplace/subscriptions/${RULE_ID}`,
        });
        expect.unreachable('Expected invalid_record_reference');
      } catch (err) {
        expect((err as MarketplaceRenewalWindowError).code).toBe(
          'invalid_record_reference'
        );
      }
    });

    it('builds and re-validates a branded MARKETPLACE_RENEWAL_WINDOW_DUE payload snapshot', () => {
      const fp = computeSubscriptionTermFingerprint({
        externalIdentityId: IDENTITY_ID,
        deadlineBasis: 'renewal_date_fallback',
        effectiveDeadlineAt: '2026-08-01T00:00:00.000Z',
        cancellationDeadlineAt: null,
        renewalAt: '2026-08-01T00:00:00.000Z',
      });
      const key = computeRenewalWindowOccurrenceKey({
        externalIdentityId: IDENTITY_ID,
        ruleId: RULE_ID,
        termFingerprint: fp,
        leadDays: 14,
        deadlineBasis: 'renewal_date_fallback',
        effectiveDeadlineLocalDate: '2026-08-01',
      });
      const occId = computeMarketplaceOccurrenceId(TENANT_A, key);
      const built = buildMarketplaceRenewalWindowDuePayload({
        tenantId: TENANT_A,
        occurredAt: '2026-07-18T00:00:00.000Z',
        occurrenceId: occId,
        ruleId: RULE_ID,
        leadWindowDays: 14,
        businessTimezone: 'UTC',
        scheduledFor: '2026-07-18T00:00:00.000Z',
        windowDate: '2026-07-18',
        isCatchUp: false,
        externalIdentityId: IDENTITY_ID,
        externalSubscriptionId: 'sub-fallback-01',
        subscriptionDisplayName: 'M365 E3 Fallback',
        accountScope: 'acct-1',
        providerNamespace: 'dist-sim',
        providerKey: 'synthetic-distributor',
        connectionId: CONN_ID,
        sourceId: SOURCE_ID,
        termFingerprint: fp,
        observationId: OBS_ID,
        sourceEvidenceRef: 'dist:obs:1',
        clientId: CLIENT_ID,
        attributionScope: 'client',
        deadlineBasis: 'renewal_date_fallback',
        effectiveDeadlineAt: '2026-08-01T00:00:00.000Z',
        effectiveDeadlineLocalDate: '2026-08-01',
        cancellationDeadlineAt: null,
        renewalAt: '2026-08-01T00:00:00.000Z',
        summary: 'M365 E3 Fallback entered its 14-day renewal window.',
        reason: 'Fallback to renewal date because cancellation deadline is absent.',
      });

      expect(MARKETPLACE_RENEWAL_WINDOW_DUE_EVENT_TYPE).toBe(
        'MARKETPLACE_RENEWAL_WINDOW_DUE'
      );
      expect(MARKETPLACE_RENEWAL_WINDOW_DUE_SCHEMA_REF).toBe(
        'payload.MarketplaceRenewalWindowDue.v1'
      );
      const rebuilt = buildMarketplaceRenewalWindowDuePayloadFromSnapshot(
        JSON.parse(JSON.stringify(built))
      );
      expect(rebuilt).toEqual(built);
    });
  });

  describe('Community Edition inert stub parity & handler edition gating', () => {
    it('throws edition_unavailable on CE writes/evaluators and returns empty/null/UTC on reads', async () => {
      expect(() =>
        ceStubMarketplace.resolveSubscriptionTermDeadline({
          connectionStatus: 'active',
          sourceStatus: 'active',
          identityStatus: 'active',
          observationValueStatus: 'present',
          cancellationDeadlineAt: '2026-07-25T00:00:00.000Z',
          renewalAt: null,
        })
      ).toThrowError(ceStubMarketplace.MarketplaceRenewalWindowError);

      expect(() =>
        ceStubMarketplace.hasExplicitCancellationFlag({ lifecycleStatus: 'revoked' })
      ).toThrowError(ceStubMarketplace.MarketplaceRenewalWindowError);

      await expect(
        ceStubMarketplace.evaluateAndDeliverRenewalWindowsForTenant(
          {} as never,
          TENANT_A
        )
      ).rejects.toMatchObject({ code: 'edition_unavailable' });

      expect(
        await ceStubMarketplace.getMarketplaceRenewalWindowRule(
          {} as never,
          TENANT_A,
          RULE_ID
        )
      ).toBeNull();
      expect(
        await ceStubMarketplace.listMarketplaceRenewalWindowRules(
          {} as never,
          TENANT_A
        )
      ).toEqual([]);
      expect(
        await ceStubMarketplace.loadTenantBusinessTimeZone({} as never, TENANT_A)
      ).toBe('UTC');
      expect(
        await ceStubMarketplace.listMarketplaceRenewalScanTenants({} as never)
      ).toEqual([]);
    });

    it('is an inert no-op in marketplaceRenewalWindowScanHandler when running in CE', async () => {
      const prevEdition = process.env.EDITION;
      const prevPublicEdition = process.env.NEXT_PUBLIC_EDITION;
      const spy = vi.fn();
      try {
        process.env.EDITION = 'community';
        process.env.NEXT_PUBLIC_EDITION = 'community';
        expect(MARKETPLACE_RENEWAL_WINDOW_SCAN_JOB).toBe(
          'marketplace-renewal-window-scan'
        );
        const res = await marketplaceRenewalWindowScanHandler(
          { tenantId: TENANT_A },
          { evaluateAndDeliver: spy }
        );
        expect(res).toBeNull();
        expect(spy).not.toHaveBeenCalled();
      } finally {
        if (prevEdition === undefined) delete process.env.EDITION;
        else process.env.EDITION = prevEdition;
        if (prevPublicEdition === undefined) delete process.env.NEXT_PUBLIC_EDITION;
        else process.env.NEXT_PUBLIC_EDITION = prevPublicEdition;
      }
    });
  });
});
