import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  MARKETPLACE_PRICING_REVIEW_ISSUE_CODES,
  MarketplaceMappingError,
  MarketplacePricingError,
  MarketplacePricingPublicationError,
  assertPublicationAuthMode,
  assertReviewIssueCode,
  assertReviewIssueStatus,
  classifyPricingEvaluationErrorToIssue,
  computePricingPreviewToken,
  computePricingPublicationFingerprint,
  computePricingReviewIssueFingerprint,
  evaluatePublicationAuthorizationPure,
  validateCandidatePolicyOverridePure,
  type ReviewIssueScopeContext,
} from '@ee/lib/integrations/marketplace';
import * as ceStubMarketplace from '@alga-psa/ee-stubs/lib/integrations/marketplace';

const TENANT_ID = '00000000-0000-4000-8000-000000000001';
const SERVICE_ID = '00000000-0000-4000-8000-000000000100';
const POLICY_ID = '00000000-0000-4000-8000-000000000200';
const VERSION_ID = '00000000-0000-4000-8000-000000000201';
const OFFER_ID = '00000000-0000-4000-8000-000000000300';

const PRODUCT_CONTEXT: ReviewIssueScopeContext = {
  scopeKind: 'product',
  serviceId: SERVICE_ID,
  policyId: POLICY_ID,
  policyVersionId: VERSION_ID,
  supplierOfferId: OFFER_ID,
  effectiveDate: '2026-07-01',
  currencyCode: 'USD',
};

describe('Marketplace pricing publication pure contracts (F017, F019)', () => {
  it('enforces explicit authorization and requires policyVersion.auto_apply for auto_apply mode', () => {
    expect(
      evaluatePublicationAuthorizationPure({
        authorization: { mode: 'manual_authorized', authorized: true, actorUserId: 'user-1' },
        policyAutoApply: false,
        context: PRODUCT_CONTEXT,
      })
    ).toEqual({ allowed: true });

    expect(
      evaluatePublicationAuthorizationPure({
        authorization: { mode: 'auto_apply', authorized: true, actorUserId: 'system' },
        policyAutoApply: true,
        context: PRODUCT_CONTEXT,
      })
    ).toEqual({ allowed: true });

    const missingAuth = evaluatePublicationAuthorizationPure({
      authorization: null,
      policyAutoApply: true,
      context: PRODUCT_CONTEXT,
    });
    expect(missingAuth.allowed).toBe(false);
    if (!missingAuth.allowed) {
      expect(missingAuth.issue.issueCode).toBe('unauthorized_auto_apply');
    }

    const deniedManual = evaluatePublicationAuthorizationPure({
      authorization: { mode: 'manual_authorized', authorized: false },
      policyAutoApply: true,
      context: PRODUCT_CONTEXT,
    });
    expect(deniedManual.allowed).toBe(false);
    if (!deniedManual.allowed) {
      expect(deniedManual.issue.issueCode).toBe('unauthorized_auto_apply');
    }

    const blockedAuto = evaluatePublicationAuthorizationPure({
      authorization: { mode: 'auto_apply', authorized: true },
      policyAutoApply: false,
      context: PRODUCT_CONTEXT,
    });
    expect(blockedAuto.allowed).toBe(false);
    if (!blockedAuto.allowed) {
      expect(blockedAuto.issue.issueCode).toBe('unauthorized_auto_apply');
      expect(blockedAuto.issue.details.reason).toBe('policy_auto_apply_disabled');
      expect(blockedAuto.issue.remediationGuidance).toContain('autoApply=true');
    }
  });

  it('rejects 100% target margin, over-100% target margin, and negative rates as invalid_margin review drafts', () => {
    const margin100 = validateCandidatePolicyOverridePure(
      { pricingMode: 'target_margin', rateDecimal: '1.000000' },
      PRODUCT_CONTEXT
    );
    expect(margin100).not.toBeNull();
    expect(margin100?.issueCode).toBe('invalid_margin');
    expect(margin100?.summary).toContain('100%');

    const margin125 = validateCandidatePolicyOverridePure(
      { pricingMode: 'target_margin', rateDecimal: '1.25' },
      PRODUCT_CONTEXT
    );
    expect(margin125?.issueCode).toBe('invalid_margin');

    const negativeMarkup = validateCandidatePolicyOverridePure(
      { pricingMode: 'markup', rateDecimal: '-0.10' },
      PRODUCT_CONTEXT
    );
    expect(negativeMarkup?.issueCode).toBe('invalid_margin');

    expect(
      validateCandidatePolicyOverridePure(
        { pricingMode: 'target_margin', rateDecimal: '0.20' },
        PRODUCT_CONTEXT
      )
    ).toBeNull();
    expect(
      validateCandidatePolicyOverridePure(
        { pricingMode: 'markup', rateDecimal: '0.00' },
        PRODUCT_CONTEXT
      )
    ).toBeNull();
  });

  it('classifies every S6/S4 evaluation error into typed actionable F019 review issues', () => {
    const cases: Array<[Error, (typeof MARKETPLACE_PRICING_REVIEW_ISSUE_CODES)[number]]> = [
      [new MarketplacePricingError('missing_cost', 'No active cost'), 'missing_cost'],
      [new MarketplacePricingError('unit_mismatch', 'seat vs device'), 'unit_mismatch'],
      [new MarketplacePricingError('currency_mismatch', 'USD vs EUR'), 'currency_mismatch'],
      [new MarketplacePricingError('invalid_currency', 'bad currency'), 'currency_mismatch'],
      [new MarketplacePricingError('invalid_margin_rate', 'margin >= 1'), 'invalid_margin'],
      [new MarketplacePricingError('invalid_rate', 'negative markup'), 'invalid_margin'],
      [
        new MarketplacePricingError('ambiguous_cost_basis', '2 offers mapped'),
        'ambiguous_authority',
      ],
      [
        new MarketplacePricingError('ambiguous_cost_authority', 'csv vs api'),
        'ambiguous_authority',
      ],
      [
        new MarketplacePricingError('cost_basis_conflict', 'offer mismatch'),
        'ambiguous_authority',
      ],
      [
        new MarketplaceMappingError('authority_policy_required', 'authority needed'),
        'ambiguous_authority',
      ],
      [
        new MarketplacePricingError('missing_effective_boundary', 'no open boundary'),
        'billed_period_protected',
      ],
      [
        new MarketplacePricingError('missing_renewal_date', 'no renewal date'),
        'billed_period_protected',
      ],
      [new MarketplacePricingError('policy_archived', 'archived policy'), 'ineligible_target'],
    ];

    for (const [error, expectedCode] of cases) {
      const issue = classifyPricingEvaluationErrorToIssue(error, PRODUCT_CONTEXT);
      expect(issue.issueCode).toBe(expectedCode);
      expect(issue.summary.length).toBeGreaterThan(0);
      expect(issue.remediationGuidance.length).toBeGreaterThan(0);
    }
  });

  it('produces deterministic fingerprints and preview tokens that detect state drift', () => {
    const pubA = computePricingPublicationFingerprint({
      tenant: TENANT_ID,
      scopeKind: 'product',
      targetKind: 'catalog_price',
      serviceId: SERVICE_ID,
      clientContractId: null,
      contractLineId: null,
      configId: null,
      decisionFingerprint: 'sha256:abc',
      resolvedEffectiveDate: '2026-07-01',
      currencyCode: 'USD',
      sellUnitRateMinorUnits: 10000,
    });
    const pubB = computePricingPublicationFingerprint({
      tenant: TENANT_ID,
      scopeKind: 'product',
      targetKind: 'catalog_price',
      serviceId: SERVICE_ID,
      clientContractId: null,
      contractLineId: null,
      configId: null,
      decisionFingerprint: 'sha256:abc',
      resolvedEffectiveDate: '2026-07-01',
      currencyCode: 'USD',
      sellUnitRateMinorUnits: 10000,
    });
    const pubDifferentRate = computePricingPublicationFingerprint({
      tenant: TENANT_ID,
      scopeKind: 'product',
      targetKind: 'catalog_price',
      serviceId: SERVICE_ID,
      clientContractId: null,
      contractLineId: null,
      configId: null,
      decisionFingerprint: 'sha256:abc',
      resolvedEffectiveDate: '2026-07-01',
      currencyCode: 'USD',
      sellUnitRateMinorUnits: 10500,
    });
    expect(pubA).toBe(pubB);
    expect(pubA).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(pubA).not.toBe(pubDifferentRate);

    const tokenV1 = computePricingPreviewToken({
      tenant: TENANT_ID,
      scopeKind: 'product',
      serviceId: SERVICE_ID,
      clientContractId: null,
      contractLineId: null,
      configId: null,
      assignmentId: null,
      assignmentStatus: 'active',
      assignmentUpdatedAt: '2026-06-01T00:00:00.000Z',
      policyId: POLICY_ID,
      policyStatus: 'active',
      policyVersionId: VERSION_ID,
      policyVersionNumber: 1,
      latestPolicyVersionNumber: 1,
      decisionFingerprint: 'sha256:abc',
      resolvedEffectiveDate: '2026-07-01',
      currencyCode: 'USD',
      sellUnitRateMinorUnits: 10000,
      boundaryState: { existingPriceId: null },
    });
    const tokenV2 = computePricingPreviewToken({
      tenant: TENANT_ID,
      scopeKind: 'product',
      serviceId: SERVICE_ID,
      clientContractId: null,
      contractLineId: null,
      configId: null,
      assignmentId: null,
      assignmentStatus: 'active',
      assignmentUpdatedAt: '2026-06-01T00:00:00.000Z',
      policyId: POLICY_ID,
      policyStatus: 'active',
      policyVersionId: VERSION_ID,
      policyVersionNumber: 1,
      latestPolicyVersionNumber: 2,
      decisionFingerprint: 'sha256:abc',
      resolvedEffectiveDate: '2026-07-01',
      currencyCode: 'USD',
      sellUnitRateMinorUnits: 10000,
      boundaryState: { existingPriceId: null },
    });
    expect(tokenV1).not.toBe(tokenV2);

    const issueFp1 = computePricingReviewIssueFingerprint({
      tenant: TENANT_ID,
      issueCode: 'competing_price_book',
      scopeKind: 'product',
      serviceId: SERVICE_ID,
      clientContractId: null,
      contractLineId: null,
      configId: null,
      effectiveDate: '2026-07-01',
      currencyCode: 'USD',
      conflictingEntityType: 'catalog_price_book',
      conflictingEntityId: 'book-1',
    });
    const issueFp2 = computePricingReviewIssueFingerprint({
      tenant: TENANT_ID,
      issueCode: 'competing_price_book',
      scopeKind: 'product',
      serviceId: SERVICE_ID,
      clientContractId: null,
      contractLineId: null,
      configId: null,
      effectiveDate: '2026-07-01',
      currencyCode: 'USD',
      conflictingEntityType: 'catalog_price_book',
      conflictingEntityId: 'book-1',
    });
    expect(issueFp1).toBe(issueFp2);
  });

  it('validates enum assertions strictly', () => {
    expect(assertPublicationAuthMode('manual_authorized')).toBe('manual_authorized');
    expect(assertPublicationAuthMode('auto_apply')).toBe('auto_apply');
    expect(() => assertPublicationAuthMode('bypass')).toThrowError(
      MarketplacePricingPublicationError
    );

    expect(assertReviewIssueCode('competing_price_book')).toBe('competing_price_book');
    expect(() => assertReviewIssueCode('unknown_code')).toThrowError(
      MarketplacePricingPublicationError
    );

    expect(assertReviewIssueStatus('open')).toBe('open');
    expect(() => assertReviewIssueStatus('closed')).toThrowError(
      MarketplacePricingPublicationError
    );
  });
});

describe('Community Edition marketplace pricing publication stub counterpart', () => {
  it('returns empty/null on reads and fails fast with edition_unavailable on writes/preview/apply', async () => {
    expect(
      await ceStubMarketplace.getPricingPublication({} as never, TENANT_ID, 'pub-1')
    ).toBeNull();
    expect(
      await ceStubMarketplace.findPricingPublicationByFingerprint(
        {} as never,
        TENANT_ID,
        'sha256:abc'
      )
    ).toBeNull();
    expect(await ceStubMarketplace.listPricingPublications({} as never, TENANT_ID)).toEqual([]);
    expect(
      await ceStubMarketplace.getPricingReviewIssue({} as never, TENANT_ID, 'issue-1')
    ).toBeNull();
    expect(await ceStubMarketplace.listPricingReviewIssues({} as never, TENANT_ID)).toEqual([]);

    const expectEditionUnavailable = async (fn: () => unknown) => {
      try {
        await fn();
        expect.unreachable('Expected edition_unavailable');
      } catch (error) {
        expect(error).toBeInstanceOf(ceStubMarketplace.MarketplacePricingPublicationError);
        expect((error as ceStubMarketplace.MarketplacePricingPublicationError).code).toBe(
          'edition_unavailable'
        );
      }
    };

    await expectEditionUnavailable(() =>
      ceStubMarketplace.marketplacePricingPublicationTables({} as never, TENANT_ID)
    );
    await expectEditionUnavailable(() =>
      ceStubMarketplace.previewCatalogPricingPublication({} as never, TENANT_ID, {
        serviceId: SERVICE_ID,
        schedule: { billingCycle: 'monthly' },
      })
    );
    await expectEditionUnavailable(() =>
      ceStubMarketplace.applyCatalogPricingPublication({} as never, TENANT_ID, {
        serviceId: SERVICE_ID,
        schedule: { billingCycle: 'monthly' },
        authorization: { mode: 'manual_authorized', authorized: true },
      })
    );
    await expectEditionUnavailable(() =>
      ceStubMarketplace.previewContractItemPricingPublication({} as never, TENANT_ID, {
        clientContractId: 'cc-1',
        contractLineId: 'cl-1',
        serviceId: SERVICE_ID,
        schedule: { billingCycle: 'monthly' },
      })
    );
    await expectEditionUnavailable(() =>
      ceStubMarketplace.applyContractItemPricingPublication({} as never, TENANT_ID, {
        clientContractId: 'cc-1',
        contractLineId: 'cl-1',
        serviceId: SERVICE_ID,
        schedule: { billingCycle: 'monthly' },
        authorization: { mode: 'manual_authorized', authorized: true },
      })
    );
    await expectEditionUnavailable(() =>
      ceStubMarketplace.recordPricingReviewIssue({} as never, TENANT_ID, {} as never)
    );
    await expectEditionUnavailable(() =>
      ceStubMarketplace.resolvePricingReviewIssue({} as never, TENANT_ID, 'issue-1')
    );
    await expectEditionUnavailable(() =>
      ceStubMarketplace.computePricingPublicationFingerprint({} as never)
    );
    await expectEditionUnavailable(() => ceStubMarketplace.computePricingPreviewToken({} as never));
  });

  it('imports nothing from ee/ in pricing publication stub files', () => {
    const stubDir = path.resolve(
      __dirname,
      '../../../../../packages/ee/src/lib/integrations/marketplace'
    );
    for (const file of ['pricingPublicationContracts.ts', 'pricingPublicationService.ts']) {
      const content = fs.readFileSync(path.join(stubDir, file), 'utf8');
      expect(content).not.toMatch(/from\s+['"](?:\.\.\/)*ee\//);
      expect(content).not.toMatch(/from\s+['"]@ee\//);
      expect(content).not.toMatch(/from\s+['"]@alga-psa\/billing/);
    }
  });
});
