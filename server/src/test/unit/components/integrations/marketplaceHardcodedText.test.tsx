/**
 * @vitest-environment jsdom
 *
 * Every word on the marketplace screens has to come from t(). The mocked t() wraps its result in
 * markers, so whatever stays outside them is either data from the fixture or hard-coded English.
 * Dates run in German for a German tenant, so one written in the browser's language stands out.
 */
import React from 'react';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { CurrencyFormatProvider } from '@alga-psa/ui/lib/currency/useCurrencyFormat';

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
}));

vi.mock('@alga-psa/ui/lib/i18n/client', async (importOriginal) => {
  const t = (key: string, options: Record<string, unknown> = {}) => {
    const template = typeof options === 'string' ? options : String(options.defaultValue ?? key);
    return `⟦${template.replace(/\{\{(\w+)\}\}/g, (_m, name) => String(options[name] ?? ''))}⟧`;
  };
  const { formatCalendarDateValue, formatDateValue } = await import('@alga-psa/ui/lib/i18n/formatDateValue');
  const { countryDateFormat } = await import('@alga-psa/core/i18n/countryDateFormat');
  const dateFormat = countryDateFormat('DE');
  const formatters = {
    locale: 'de',
    dateFormat,
    formatDate: (date: Date | string, options?: Intl.DateTimeFormatOptions) =>
      formatDateValue(date, 'de', options, dateFormat),
    formatCalendarDate: (date: Date | string, options?: Intl.DateTimeFormatOptions) =>
      formatCalendarDateValue(date, 'de', options, dateFormat),
  };
  return {
    ...(await importOriginal<typeof import('@alga-psa/ui/lib/i18n/client')>()),
    useTranslation: () => ({ t, i18n: { language: 'de' } }),
    useI18n: () => ({ locale: 'de' }),
    useFormatters: () => formatters,
    useOptionalI18n: () => null,
  };
});

// The real select only mounts the chosen option; the labels of all of them matter here.
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  default: ({
    options,
    placeholder,
  }: {
    options: Array<{ value: string; label: React.ReactNode }>;
    placeholder?: string;
  }) => (
    <div>
      {placeholder}
      {options.map((option) => (
        <span key={option.value}>{option.label}</span>
      ))}
    </div>
  ),
}));

const contractActions = vi.hoisted(() => ({ context: vi.fn(), preview: vi.fn() }));
vi.mock('@ee/lib/actions/marketplace/marketplaceClientAndContractActions', () => ({
  getContractItemMarketplaceContextAction: contractActions.context,
  previewContractItemImpactAction: contractActions.preview,
  applyContractItemImpactAction: vi.fn(),
  saveContractItemBindingAction: vi.fn(),
  saveContractItemPricingControlAction: vi.fn(),
}));

import MarketplaceBillingIssueQueueTab from '@ee/components/billing/MarketplaceBillingIssueQueueTab';
import MarketplaceIntegrationSettings from '@ee/components/settings/integrations/MarketplaceIntegrationSettings';
import ContractItemMarketplacePanel from '@ee/components/marketplace/ContractItemMarketplacePanel';

// West of UTC a day stored as midnight UTC shows as the day before unless it is read as a day.
const originalTimeZone = process.env.TZ;
beforeAll(() => {
  process.env.TZ = 'America/New_York';
});
afterAll(() => {
  process.env.TZ = originalTimeZone;
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

/** Names and messages the server sends; anything else in Latin letters must come from t(). */
const DATA = {
  client: 'Kunde Eins',
  contract: 'Vertrag Eins',
  product: 'Produkt Eins',
  subject: 'Objekt Eins',
  provider: 'Anbieter Eins',
  connection: 'Verbindung Eins',
  scope: 'bereich-eins',
  stream: 'Strom Eins',
  invoice: 'ENTWURF-1',
  message: 'Servertext Eins',
  unit: 'einheit',
  measure: 'messgroesse',
};
/** The format of a secret reference name, the same in every language. */
const SECRET_REF = /^secret-ref:\S+$/;
const CURRENCY_CODE = /\bEUR\b/g;
const START = '2026-12-01T00:00:00.000Z';
const END = '2027-01-01T00:00:00.000Z';

function visibleText(): string[] {
  const texts: string[] = [];
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    if (!walker.currentNode.parentElement?.closest('style, script')) {
      texts.push(walker.currentNode.textContent ?? '');
    }
  }
  for (const element of Array.from(document.body.querySelectorAll('[placeholder], [title], [aria-label]'))) {
    for (const name of ['placeholder', 'title', 'aria-label']) texts.push(element.getAttribute(name) ?? '');
  }
  return texts;
}

function hardCodedText(): string[] {
  return visibleText()
    .map((text) => {
      let rest = text;
      while (/⟦[^⟦⟧]*⟧/.test(rest)) rest = rest.replace(/⟦[^⟦⟧]*⟧/g, '');
      for (const value of Object.values(DATA)) rest = rest.split(value).join('');
      return rest.replace(CURRENCY_CODE, '').replace(SECRET_REF, '').trim();
    })
    .filter((rest) => /\p{L}{2,}/u.test(rest));
}

/** A stored code such as `failed_retryable` must not reach the screen, not even inside a sentence. */
function rawCodes(): string[] {
  return visibleText().flatMap((text) => text.match(/\b[a-z]+(?:_[a-z]+)+\b/g) ?? []);
}

/** Dates in the browser's format instead of the app's: 12/23/2026, Dec 23, 2026, 3:30 PM. */
function browserDates(): string[] {
  return visibleText().filter((text) =>
    /\d\/\d{1,2}\/\d|\b(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d|\d\s[AP]M\b/.test(text)
  );
}

function expectOnlyTranslatedText() {
  expect(document.body.textContent).toContain('⟦');
  expect(hardCodedText()).toEqual([]);
  expect(rawCodes()).toEqual([]);
  expect(browserDates()).toEqual([]);
}

function mockFetch(routes: Array<[fragment: string, data: unknown]>) {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const route = routes.find(([fragment]) => String(input).includes(fragment));
    return new Response(JSON.stringify({ success: Boolean(route), data: route?.[1] }), {
      status: route ? 200 : 404,
    });
  });
}

function renderWithCurrency(node: React.ReactElement) {
  return render(
    <CurrencyFormatProvider currencyCode="EUR" locale="en">
      {node}
    </CurrencyFormatProvider>
  );
}

const issue = (overrides: Record<string, unknown>) => ({
  issueId: 'issue-1',
  clientName: DATA.client,
  contractName: DATA.contract,
  serviceId: 'service-1',
  serviceName: DATA.product,
  subjectDisplayName: DATA.subject,
  supplierOfferId: 'offer-1',
  offerDisplayName: DATA.subject,
  providerDisplayName: DATA.provider,
  connectionDisplayName: DATA.connection,
  sourceLabel: DATA.stream,
  periodStart: START,
  periodEnd: END,
  measure: DATA.measure,
  unitOfMeasure: DATA.unit,
  issueCode: 'missing_price_evidence',
  severity: 'blocking',
  status: 'open',
  summary: DATA.message,
  blocksBilling: true,
  affectsDerivedCharge: true,
  quantities: { procured: '40', assigned: '20', contracted: '20', billed: '18', unitOfMeasure: DATA.unit },
  pricing: { currencyCode: 'EUR', unitCost: null, sellUnitRateMinorUnits: 2200 },
  firstOccurredAt: START,
  lastOccurredAt: START,
  occurrenceCount: 2,
  reopenCount: 1,
  acknowledgedAt: null,
  acknowledgedReason: null,
  resolvedAt: null,
  resolutionKind: null,
  resolutionReason: null,
  links: {
    sourceEvidenceHref: '/source',
    contractHref: '/contract',
    affectedDraftInvoices: [
      {
        invoiceId: 'invoice-1',
        invoiceNumber: DATA.invoice,
        currencyCode: 'EUR',
        totalAmountMinorUnits: 44000,
        href: '/invoice',
      },
    ],
  },
  historyCount: 1,
  ...overrides,
});

describe('marketplace screens show no hard-coded English', () => {
  it('billing issue queue, issue history and the acknowledge and map dialogs', async () => {
    const issues = [
      issue({}),
      issue({
        issueId: 'issue-2',
        issueCode: 'over_allocated',
        severity: 'warning',
        status: 'acknowledged',
        acknowledgedAt: START,
        acknowledgedReason: DATA.message,
      }),
      issue({
        issueId: 'issue-3',
        issueCode: 'unit_mismatch',
        status: 'resolved',
        blocksBilling: false,
        resolvedAt: START,
        resolutionKind: 'mapping_repaired',
        resolutionReason: DATA.message,
      }),
    ];
    mockFetch([
      [
        '/issues/issue-1',
        {
          issue: issues[0],
          history: [
            {
              historyId: 'history-1',
              sequenceNumber: 1,
              eventType: 'opened',
              fromStatus: null,
              toStatus: 'open',
              actor: 'reconciliation',
              reason: DATA.message,
              resolutionKind: null,
              evidenceRefs: [],
              occurredAt: START,
            },
          ],
          expectedVariances: [],
        },
      ],
      [
        '/api/billing/marketplace/issues',
        {
          issues,
          mappingReviews: [
            {
              reviewId: 'review-1',
              subjectKind: 'subscription_term',
              reviewStatus: 'unmapped',
              connectionDisplayName: DATA.connection,
              providerDisplayName: DATA.provider,
              supplierOfferId: 'offer-1',
              accountScope: DATA.scope,
              subjectDisplayName: DATA.subject,
              externalSku: DATA.subject,
              reasonCode: 'no_product_match',
              reasonDetail: DATA.message,
              candidates: [],
              occurrenceCount: 2,
              firstSeenAt: START,
              lastSeenAt: START,
              retainedEvidenceRefs: [],
              affectedContracts: [],
              affectedDraftInvoices: [],
              sourceEvidenceHref: '/source',
            },
          ],
          expectedVariances: [
            {
              bindingId: 'binding-1',
              clientName: DATA.client,
              contractName: DATA.contract,
              serviceName: DATA.product,
              periodStart: START,
              periodEnd: END,
              code: 'expected_pool_residual',
              category: 'expected_unused_capacity',
              message: DATA.message,
              procuredQuantity: '40',
              assignedQuantity: '36',
              poolResidualQuantity: '4',
              unitOfMeasure: DATA.unit,
              contractHref: '/contract',
            },
          ],
          lookupOptions: {
            products: [{ serviceId: 'service-1', name: DATA.product, sku: null, unitOfMeasure: DATA.unit }],
            supplierOffers: [],
            clients: [{ clientId: 'client-1', name: DATA.client }],
          },
          summary: {
            openIssuesCount: 1,
            acknowledgedIssuesCount: 1,
            resolvedIssuesCount: 1,
            blockingHoldsCount: 1,
            openMappingReviewsCount: 1,
            expectedVariancesCount: 1,
          },
          permissions: { canRead: true, canMutate: true },
        },
      ],
    ]);
    renderWithCurrency(<MarketplaceBillingIssueQueueTab />);
    await waitFor(() => expect(screen.getAllByText(DATA.message).length).toBeGreaterThan(0));
    expectOnlyTranslatedText();
    expect(screen.getAllByText('⟦Period: 01.12.2026 – 01.01.2027⟧')).toHaveLength(issues.length);
    // A moment follows the viewer's clock: midnight UTC is 19:00 the day before in New York.
    expect(document.body.textContent).toMatch(/by ⟦?[^⟦⟧]*⟧? on 30\.11\.2026, 19:00/);

    fireEvent.click(screen.getAllByRole('button', { name: /History \(/ })[0]);
    await screen.findByText(/#1 ⟦Opened⟧/);
    expectOnlyTranslatedText();

    fireEvent.click(screen.getAllByRole('button', { name: '⟦Acknowledge⟧', hidden: true })[0]);
    await screen.findByText('⟦Confirm acknowledgement⟧');
    expectOnlyTranslatedText();

    fireEvent.click(screen.getAllByRole('button', { name: '⟦Map⟧', hidden: true })[0]);
    await screen.findByText('⟦Save mapping & re-evaluate⟧');
    expectOnlyTranslatedText();
  });

  it('sync health, source inspection and the connection dialogs', async () => {
    const connection = {
      connectionId: 'connection-1',
      providerKey: 'provider',
      providerDisplayName: DATA.provider,
      providerRegistered: true,
      displayName: DATA.connection,
      status: 'pending_setup',
      credentialSecretRefSlots: [],
      lastSuccessfulSyncAt: null,
      affectedBindingsCount: 2,
      openIssueCount: 1,
      staleSourceCount: 1,
      failingSourceCount: 1,
    };
    const source = {
      sourceId: 'source-1',
      connectionId: 'connection-1',
      accountScope: DATA.scope,
      providerNamespace: DATA.scope,
      readerKind: 'procurement',
      streamKey: 'stream',
      streamDisplayName: DATA.stream,
      feedMode: 'snapshot',
      status: 'active',
    };
    const stalenessReasons = ['never_completed_authoritatively', 'stale_window_exceeded'];
    const run = {
      runId: 'run-1',
      status: 'failed_retryable',
      feedMode: 'snapshot',
      pagesProcessed: 1,
      recordsAccepted: 2,
      recordsDeduplicated: 0,
      recordsRejected: 1,
      attemptCount: 1,
      failureCode: null,
      failureMessage: DATA.message,
      startedAt: START,
      completedAt: START,
    };
    mockFetch([
      [
        '/sources/source-1',
        {
          connection,
          source,
          health: { isStale: true, stalenessReasons },
          runs: [run],
          selectedRunId: 'run-1',
          stagedPages: [
            {
              stagedPageId: 'page-1',
              runId: 'run-1',
              pageSequence: 1,
              status: 'aborted',
              completeness: 'partial',
              acceptedCount: 1,
              deduplicatedCount: 0,
              rejectedCount: 1,
              abortReason: DATA.message,
              windowStart: START,
              windowEnd: END,
            },
          ],
          rowRejections: [
            {
              rejectionId: 'rejection-1',
              sourceEvidenceRef: DATA.scope,
              externalId: DATA.scope,
              entityFamily: 'subscription_term',
              reason: DATA.message,
              field: DATA.measure,
            },
          ],
          recentObservations: [
            {
              observationId: 'observation-1',
              subjectDisplayName: DATA.subject,
              externalId: DATA.scope,
              measure: DATA.measure,
              quantityValue: '0',
              unit: DATA.unit,
              valueStatus: 'explicit_zero',
              effectiveAt: START,
              effectiveStart: START,
              effectiveDateBasis: 'first_observed',
              observedAt: START,
            },
          ],
          affectedBindings: [
            {
              bindingId: 'binding-1',
              clientName: DATA.client,
              contractName: DATA.contract,
              serviceName: DATA.product,
              quantityAuthority: 'cost_only',
              contractHref: '/contract',
            },
          ],
          permissions: { canRead: true, canUpdate: true },
        },
      ],
      [
        '/api/integrations/marketplace/health',
        {
          providers: [
            {
              providerKey: 'provider',
              displayName: DATA.provider,
              contractVersion: '1.0',
              readerKinds: ['procurement', 'consumption'],
              streams: [
                { streamKey: 'stream', displayName: DATA.stream, readerKind: 'consumption', feedMode: 'delta' },
              ],
              credentialRequirements: [{ key: 'secret', label: DATA.subject, required: true }],
            },
          ],
          connections: [
            {
              ...connection,
              sources: [
                {
                  ...source,
                  lastSuccessfulSyncAt: null,
                  coverageStatus: 'partial',
                  periodCoveredStart: null,
                  periodCoveredEnd: null,
                  isStale: true,
                  stalenessReasons,
                  latestRun: run,
                  failedPageCount: 1,
                  rowRejectionCount: 2,
                  affectedBindingsCount: 2,
                  openIssueCount: 1,
                  health: { isStale: true, stalenessReasons },
                },
              ],
            },
          ],
          summary: {
            registeredProviders: 1,
            totalConnections: 1,
            activeConnections: 1,
            totalSources: 1,
            staleSources: 1,
            failingSources: 1,
            totalAffectedBindings: 2,
            openIssues: 1,
            openReviews: 0,
          },
          permissions: { canRead: true, canUpdate: true },
        },
      ],
    ]);
    renderWithCurrency(<MarketplaceIntegrationSettings />);
    await screen.findByText('⟦Pending setup⟧');
    expectOnlyTranslatedText();

    fireEvent.click(screen.getByRole('button', { name: /Inspect/ }));
    await screen.findByText('⟦Retry page⟧');
    expect(screen.getByText('⟦Explicit zero⟧')).toBeTruthy();
    expect(screen.getByText('01.12.2026 – 01.01.2027')).toBeTruthy();
    expect(screen.getByText('⟦Observed: 30.11.2026, 19:00⟧')).toBeTruthy();
    expectOnlyTranslatedText();

    fireEvent.click(screen.getByRole('button', { name: /Add connection/ }));
    const save = await screen.findByRole('button', { name: '⟦Save⟧' });
    fireEvent.click(save);
    expect(document.querySelectorAll('[data-field-link]')).toHaveLength(2);
    expectOnlyTranslatedText();
    fireEvent.click(screen.getByRole('button', { name: '⟦Cancel⟧' }));

    fireEvent.click(screen.getAllByRole('button', { name: /Add source/, hidden: true })[0]);
    await screen.findByText(new RegExp(`Add source — ${DATA.connection}`));
    expectOnlyTranslatedText();
  });

  it('contract item panel with a held quantity and a blocked price preview', async () => {
    contractActions.context.mockResolvedValue({
      productName: DATA.product,
      unitOfMeasure: DATA.unit,
      currencyCode: 'EUR',
      defaultNextPeriodStart: '2027-01-01',
      defaultNextPeriodEnd: '2027-02-01',
      renewalDate: null,
      activeBinding: {
        bindingId: 'binding-1',
        quantityAuthority: 'assigned',
        subjectMappingId: 'mapping-1',
        subjectLabel: DATA.subject,
        supplierOfferId: null,
        costAuthorityPolicy: null,
        measure: DATA.measure,
        unitOfMeasure: DATA.unit,
        staleAfterMs: 3_600_000,
        effectiveStart: START,
        effectiveEnd: null,
      },
      pricingControl: {
        mode: 'contract_policy',
        precedenceSource: 'contract_item_override',
        policyId: 'policy-1',
        policyName: DATA.contract,
        inheritedProductPolicyName: DATA.product,
        fixedUnitPrice: null,
        fixedCurrencyCode: null,
        supplierOfferId: null,
        costAuthorityPolicy: null,
        repricingTimingOverride: null,
      },
      availableSubjectMappings: [
        { subjectMappingId: 'mapping-1', subjectFamily: 'pool', label: DATA.subject, unitOfMeasure: DATA.unit },
      ],
      availableSupplierOffers: [],
      availablePolicies: [
        { policyId: 'policy-1', displayName: DATA.contract, pricingMode: 'target_margin', rateDecimal: '0.2' },
      ],
    });
    contractActions.preview.mockResolvedValue({
      servicePeriodStart: '2027-01-01',
      servicePeriodEnd: '2027-02-01',
      currencyCode: 'EUR',
      canApplyPricing: true,
      previewToken: 'token',
      reconciliation: {
        quantityAuthority: 'assigned',
        unitOfMeasure: DATA.unit,
        contractedQuantity: '10',
        proposedQuantity: '12',
        quantityDeltaFromContracted: '2',
        outcomeCategory: 'actionable_variance',
        holdDecision: { isHeld: true, holdReasons: [{ code: 'stale_evidence', message: DATA.message }] },
        lastGoodEvidence: {
          quantity: { quantity: '10', unit: DATA.unit, observedAt: START },
          price: { sellUnitRateMinorUnits: 2200, currencyCode: 'EUR' },
        },
      },
      pricingPreview: {
        status: 'blocked',
        resolvedEffectiveDate: START,
        currentUnitRateMinorUnits: 2000,
        sellUnitRateMinorUnits: 2200,
        currencyCode: 'EUR',
        evaluation: {
          precedenceSource: 'contract_item_override',
          costBasis: { governingSource: 'csv_import', costEntry: { unit_cost: '18.00', currency_code: 'EUR' } },
        },
        issues: [{ issueCode: 'missing_cost', summary: DATA.message }],
      },
    });
    renderWithCurrency(
      <ContractItemMarketplacePanel clientContractId="contract-1" contractLineId="line-1" serviceId="service-1" />
    );
    await screen.findByText('⟦Preview first-eligible-period impact⟧');
    expectOnlyTranslatedText();

    fireEvent.click(screen.getByRole('button', { name: '⟦Preview first-eligible-period impact⟧' }));
    await screen.findByText('⟦Billing hold active for this item⟧');
    expect(screen.getByText('⟦Missing cost⟧:')).toBeTruthy();
    expectOnlyTranslatedText();
  });
});
