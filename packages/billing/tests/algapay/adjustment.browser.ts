import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromium, expect as browserExpect, type Browser, type Locator, type Page } from '@playwright/test';
import { build, type Plugin } from 'vite';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import billing from '../../vitest.config';
import { calculateAdjustmentQuote, calculateSettlementCapacity, type AdjustmentQuoteState } from '../../src/services/algapay/adjustmentQuoteCalculation';
import { currencyFractionDigits, formatExactCurrencyFromMinorUnits } from '@alga-psa/core/formatters';
import { deriveSelectedLineGross, getInvoiceAdjustmentLineLimits } from '../../src/lib/invoiceAdjustmentAllocation';
import type { AdjustmentSubmission, adjustmentPreviewInput } from '../../src/services/algapay/adjustmentActionInput';
import type { z } from 'zod';

type Input = z.input<typeof adjustmentPreviewInput>;
const fixture = fileURLToPath(new URL('./adjustment-browser/fixture.tsx', import.meta.url));
const i18n = fileURLToPath(new URL('../../../ui/src/lib/i18n/client.tsx', import.meta.url));
const fixtureSeams: Plugin = {
  name: 'adjustment-action-fixtures',
  enforce: 'pre',
  resolveId(id, importer) {
    if (id === 'next/navigation' || /(?:^|\/)hooks\/useFeatureFlag(?:\.tsx)?$/.test(id) || /\/actions\/algapay(Adjustment|Operations|Delegation)Actions$/.test(id)) {
      return fixture;
    }
    if (importer && /(?:^|\/)i18n\/client$/.test(id)) return fixture;
    if (importer === i18n) throw new Error('The fixture must use deterministic locale resources.');
  },
};

const translatedLocales = [
  ['af', 'af-ZA'], ['de', 'de-DE'], ['es', 'es-ES'], ['it', 'it-IT'],
  ['nl', 'nl-NL'], ['pl', 'pl-PL'], ['pt', 'pt-BR'], ['sv', 'sv-SE'],
] as const;

type BillingLocale = {
  payments: {
    adjustments: Record<
      'amountDue' | 'awaitingReceipt' | 'confirm' | 'customGross' | 'confirmRepayment' | 'eligibleAmount' | 'gross' | 'preview' | 'reason'
      | 'receipt' | 'receiptRefreshFailed' | 'lastKnownOutcome' | 'recoverDraft' | 'recoveryUsesOriginalKey' | 'refreshReceipt' | 'repaymentConfirmation'
      | 'repaymentDue' | 'repaymentWarning' | 'resultingBalance' | 'retryRepayment' | 'retryRequest' | 'staleQuote' | 'title' | 'uncertain',
      string
    > & {
      mode: Record<'credit' | 'refund' | 'repayment' | 'split', string>;
      outcome: { pending: string };
    };
  };
};

const localeFiles = [['en', 'en-US'], ['fr', 'fr-FR'], ...translatedLocales] as const;
let localeResources: Record<(typeof localeFiles)[number][0], readonly [string, BillingLocale]>;

let browser: Browser;
let javascript: string;
beforeAll(async () => {
  const entries = await Promise.all(localeFiles.map(async ([code, locale]) => {
    const file = new URL(`../../../../server/public/locales/${code}/msp/billing.json`, import.meta.url);
    const dictionary: BillingLocale = JSON.parse(await readFile(file, 'utf8'));
    return [code, [locale, dictionary]] as const;
  }));
  localeResources = Object.fromEntries(entries) as typeof localeResources;

  const result = await build({
    configFile: false,
    logLevel: 'error',
    resolve: billing.resolve,
    plugins: [fixtureSeams],
    esbuild: { jsx: 'automatic', jsxDev: false },
    define: {
      'process.env.NODE_ENV': JSON.stringify('production'),
      __S28_BILLING_LOCALES__: JSON.stringify(localeResources),
    },
    build: {
      write: false,
      minify: false,
      lib: { entry: fixture, formats: ['es'], fileName: 'fixture' },
      rollupOptions: { output: { inlineDynamicImports: true } },
    },
  });
  const output = (Array.isArray(result) ? result[0] : result) as { output: Array<{ type: string; code?: string }> };
  javascript = output.output.find(item => item.type === 'chunk')!.code!;
  browser = await chromium.launch();
}, 60_000);

afterAll(async () => { await browser?.close(); });

const source = {
  invoiceId: '11111111-1111-4111-8111-111111111111',
  paymentId: '22222222-2222-4222-8222-222222222222',
  connectionId: '33333333-3333-4333-8333-333333333333',
  allocationId: 'allocation-500',
};

const sourceLine = {
  lineId: '44444444-4444-4444-8444-444444444444', currency: 'USD', quantity: '5',
  gross: 50000, revenue: 45000, discount: 0,
  taxes: [{ taxId: 'original-tax', amount: 5000 }], pricing: 'exclusive' as const, taxTreatment: 'taxable' as const,
};
const actorId = '55555555-5555-4555-8555-555555555555';

function fixtureError(key: string) {
  return { actionError: key, messageKey: `msp/billing:payments.adjustments.${key}` };
}

// Enough dialog geometry for cases that do not measure layout.
const standInStyle = '<style>       [role="dialog"] { position: fixed; inset: 5vh 20vw auto; max-height: 90vh; overflow: auto;         transform: none !important; z-index: 20; background: white; padding: 1rem; }       [data-radix-popper-content-wrapper] { z-index: 30 !important; }       [role="listbox"] { background: white; max-width: 74vw; }     </style>';

async function mount(options: {
  surface: 'invoice' | 'collections';
  flag?: 'off' | 'unresolved';
  admission?: 'closed' | 'denied';
  failInitialDiscovery?: true | 'typed';
  trackPaymentRefresh?: boolean;
  legacy?: 'denied';
  readOnly?: boolean;
  reopenTab?: boolean;
  paid?: number;
  currency?: 'JPY' | 'KWD';
  withPriorAdjustments?: boolean;
  manualCredit?: boolean;
  modes?: Array<Input['mode']>;
  locale?: 'en' | 'af' | 'de' | 'es' | 'fr' | 'it' | 'nl' | 'pl' | 'pt' | 'sv';
  blockCash?: boolean;
  multiple?: boolean;
  matching?: boolean;
  independentEligibility?: boolean;
  behavior?: Array<'timeout' | 'lost' | 'stale' | 'stale-then-closed' | 'conflict' | 'late-original'>;
}, layout?: { css: string; viewport: { width: number; height: number } }) {
  const context = await browser.newContext(layout ? { viewport: layout.viewport }
    : process.env.S28_CAPTURE_DIR ? { viewport: { width: 1440, height: 1500 } } : undefined);
  async function newPage() {
    const page = await context.newPage();
    page.setDefaultTimeout(4000);
    page.on('pageerror', error => console.error('Adjustment fixture page error:', error.message));
    return page;
  }
  const calls: Array<{ action: string; input: unknown }> = [];
  const paid = options.paid ?? (options.multiple ? 15000 : 50000);
  const currency = options.currency ?? 'USD';
  const fractionDigits = currencyFractionDigits(currency, 'en');
  const state: AdjustmentQuoteState = {
    tenant: 'fixture', source: {
      ...source, currency, clientId: 'client', billingProfileId: 'profile', billingProfileActive: true,
      settled: paid, allocated: paid, transactionId: 'txn-500', delegationId: 'delegation', remotePaymentId: 'payment-500',
    },
    invoiceGross: 50000, netPaid: options.multiple ? 3 * paid : paid, creditApplied: 0, availableFutureCredit: 0, lines: [{ ...sourceLine, currency }],
    priorCorrections: [], commitments: [],
    policy: { autoApplyEnabled: !options.manualCredit, applicationOrder: 'oldest_first', eligibleServiceTypeIds: null, serviceTypeRestrictionMode: 'all' },
  };
  const alternateSource = {
    ...state.source, paymentId: '22222222-2222-4222-8222-222222222223',
    allocationId: 'allocation-other', transactionId: 'txn-other',
    settled: options.independentEligibility ? 12000 : paid,
    allocated: options.independentEligibility ? 12000 : paid,
  };
  const acceptedSubmissions: Array<AdjustmentSubmission & { adjustmentId: string }> = [];
  const unavailableDiscovery = {
    actionError: 'This AlgaPay settlement is unavailable or needs review.',
    messageKey: 'msp/billing:payments.adjustments.sourceUnavailable',
  };
  let onlyFirstSettlement = false;
  let admission = options.admission;
  let originalUnavailable = false;
  let failNextDiscovery = options.failInitialDiscovery;
  let blockCash = options.blockCash;
  let unsupportedMethod = false;
  const references = { 'txn-500': 'A2B4-C6D8-EC92', 'txn-other': 'AC05-2346-E002', 'txn-unmasked': 'E923-AB72-ED36' };
  function accept(submission: AdjustmentSubmission) {
    const accepted = { ...submission, adjustmentId: randomUUID() };
    acceptedSubmissions.push(accepted);
    return accepted;
  }
  if (options.withPriorAdjustments) {
    state.availableFutureCredit = 2000;
    state.commitments = [
      { id: 'issued', kind: 'issued_credit', source: state.source, amount: 2000, restoresReceivable: false },
      { id: 'pending', kind: 'reservation', source: state.source, amount: 3000, restoresReceivable: false },
    ];
  }
  let cashState = 'reserved';
  let creditState = 'reserved';
  let revision = 0;
  const behavior = [...options.behavior ?? []];
  let modes = options.modes ?? ['refund', 'repayment', 'credit', 'split'];
  let delayDiscovery: Promise<void> | undefined;
  let delayQuote: Promise<void> | undefined;
  let delaySubmit: Promise<void> | undefined;
  let delayRead: Promise<void> | undefined;
  let failNextRead: true | 'typed' = false;
  let failPayment = false;
  let denyPayment = false;
  let denyReceipt = false;
  let mismatchReceipt = false;
  let delayReceiptSnapshot: Promise<void> | undefined;
  let failedLocator: { key: string; type: 'transport' | 'typed' } | undefined;
  let mapping = true;
  let remaining = sourceLine.gross;
  let alternateCashBlocked = false;

  function choices(settlement = state) {
    const alternateBlocked = settlement.source.allocationId === alternateSource.allocationId && alternateCashBlocked;
    return modes.map(value => ({
      mode: value, maximumGross: Math.min(remaining, calculateSettlementCapacity(settlement, value).maximumGross),
      unavailableMessageKey: value === 'split' && remaining === 1
        ? 'msp/billing:payments.adjustments.splitMinimum'
        : unsupportedMethod && value !== 'credit' ? 'msp/billing:payments.adjustments.unsupportedCashMethod'
          : blockCash && value !== 'credit' ? 'msp/billing:payments.adjustments.refundsDisabled'
          : alternateBlocked && value !== 'credit' ? 'msp/billing:payments.adjustments.missingRefundGrant'
            : remaining === 0 ? 'msp/billing:payments.adjustments.noCapacity' : null,
    }));
  }

  function quote(input: Input) {
    if (admission === 'closed') return fixtureError('disabled');
    if (originalUnavailable && input.source.allocationId === source.allocationId) return fixtureError('sourceUnavailable');
    const alternate = input.source.allocationId === alternateSource.allocationId;
    if (alternate && alternateCashBlocked && input.mode !== 'credit') return fixtureError('missingRefundGrant');
    if (blockCash && input.mode !== 'credit') return fixtureError('refundsDisabled');
    if ('selection' in input && input.selection.kind === 'custom' && !mapping) return fixtureError('mappingRequired');
    let gross = 'gross' in input ? input.gross : null;
    if (!('gross' in input) && input.selection.kind === 'lines') {
      gross = deriveSelectedLineGross(state.lines, state.priorCorrections, currency, input.selection.lines);
    }
    if (!gross) return fixtureError('lineSelectionInvalid');
    const cash = input.mode === 'credit' ? 0 : input.mode === 'split' ? input.cash! : gross;
    const amount = { currency, fractionDigits, gross, cash, futureCredit: gross - cash };
    const selected = { ...state, source: { ...(alternate ? alternateSource : state.source), ...input.source } };
    const result = calculateAdjustmentQuote(selected, input.mode === 'repayment'
      ? { ...amount, mode: input.mode }
      : { ...amount, mode: input.mode, selection: input.selection.kind === 'lines' ? input.selection : {
        kind: 'custom', mapping: { adjustmentItemId: 'adjustment-item', lines: [{
          lineId: sourceLine.lineId, revenueAccountId: 'revenue', taxTreatment: 'original', taxes: [{ taxId: 'original-tax', taxCode: 'tax' }],
        }] },
      } });
    if (result.kind === 'unavailable' && result.code === 'capacity_exceeded') return fixtureError('capacityExceeded');
    if (result.kind !== 'quoted') return fixtureError('invalidInput');
    return { ...result, choices: choices(selected), quote: { ...result.quote, version: `v1:${String(revision).padStart(64, '0')}` } };
  }

  await context.route('http://adjustment.test/**', async route => {
    const pathname = new URL(route.request().url()).pathname;
    if (pathname === '/') return route.fulfill({ contentType: 'text/html', body: `${layout ? '<!doctype html><html class="light">' : ''}<script>globalThis.process = {env: {NODE_ENV: "production"}}</script>${layout ? `<style>${layout.css}</style>` : standInStyle}<main id="root"></main><script type="module" src="/fixture.js"></script>` });
    if (pathname === '/fixture.js') return route.fulfill({ contentType: 'application/javascript', body: javascript });
    if (!pathname.startsWith('/action/')) return route.fulfill({ status: 404 });
    const action = pathname.slice('/action/'.length);
    const input: unknown = route.request().postDataJSON();
    calls.push({ action, input });
    if (action === 'invoice' || action === 'collections') {
      if (failNextDiscovery) {
        const failure = failNextDiscovery;
        failNextDiscovery = false;
        if (failure === 'typed') return route.fulfill({ json: unavailableDiscovery });
        return route.abort();
      }
      if (admission === 'closed') return route.fulfill({ json: fixtureError('disabled') });
      if (admission === 'denied') return route.fulfill({ json: fixtureError('permissionDenied') });
      const limits = getInvoiceAdjustmentLineLimits(state.lines, state.priorCorrections, currency);
      if (limits.kind !== 'limits') throw new Error('Invalid fixture line limits');
      const eligible = {
          source: state.source,
          paymentDisplayReference: references['txn-500'],
          billingProfileName: 'Main billing profile', method: 'card', maskedMethodLabel: options.multiple && !options.matching ? 'Visa •••• 1234' : null, settledAt: '2026-12-20T12:00:00Z',
          lineLimits: limits.lines.map(line => ({
            ...line, gross: Math.min(remaining, line.gross), description: 'Managed services',
          })),
          choices: choices(),
      };
      const alternate = {
        ...eligible, source: alternateSource, choices: choices({ ...state, source: alternateSource }),
        paymentDisplayReference: references['txn-other'], maskedMethodLabel: options.matching ? null : 'Mastercard •••• 4821' };
      const unmasked = { ...eligible, source: {
        ...eligible.source, paymentId: '22222222-2222-4222-8222-222222222224', allocationId: 'allocation-unmasked',
      }, paymentDisplayReference: references['txn-unmasked'], maskedMethodLabel: null };
      const reference = (input as { transactionReference?: string }).transactionReference;
      const offered = options.multiple && action === 'invoice'
        ? onlyFirstSettlement ? [eligible] : options.matching ? [eligible, alternate] : [eligible, alternate, unmasked]
        : onlyFirstSettlement && reference === 'txn-other' ? []
          : [reference === 'txn-other' ? alternate : reference === 'txn-unmasked' ? unmasked : eligible];
      const settlements = offered.filter(item => !originalUnavailable || item.source.allocationId !== source.allocationId);
      const hold = delayDiscovery;
      delayDiscovery = undefined;
      await hold;
      return route.fulfill({ json: {
        kind: 'settlements', actorId, invoiceNumber: 'INV-500', clientName: 'Northwind',
        settlements,
      } });
    }
    if (action === 'payment-view') {
      if (denyPayment) return route.fulfill({ json: { denied: true } });
      if (failPayment) {
        failPayment = false;
        return route.abort();
      }
      const refunded = cashState === 'succeeded'
        ? acceptedSubmissions.reduce((sum, submission) => sum + submission.cash, 0)
        : 0;
      return route.fulfill({ json: { refunded } });
    }
    if (action === 'quote') {
      const outcome = quote(input as Input);
      const hold = delayQuote;
      delayQuote = undefined;
      await hold;
      return route.fulfill({ json: outcome });
    }
    if (action === 'submit') {
      const hold = delaySubmit;
      delaySubmit = undefined;
      await hold;
      if (admission === 'closed') return route.fulfill({ json: fixtureError('disabled') });
      const fault = behavior.shift();
      if (fault === 'stale' || fault === 'stale-then-closed') {
        if (fault === 'stale-then-closed') admission = 'closed';
        revision++;
        return route.fulfill({ json: fixtureError('staleQuote') });
      }
      if (fault === 'conflict') return route.fulfill({ json: fixtureError('submissionConflict') });
      if (fault === 'timeout') return route.abort();
      const submission = input as AdjustmentSubmission;
      if (!modes.includes(submission.mode)) return route.fulfill({ json: fixtureError('permissionDenied') });
      if (blockCash && submission.cash) return route.fulfill({ json: fixtureError('refundsDisabled') });
      if (fault === 'late-original') {
        const original = calls.find(call => call.action === 'submit')!.input as AdjustmentSubmission;
        accept(original);
      }
      if (acceptedSubmissions.some(item => item.submissionKey === submission.submissionKey)) {
        return route.fulfill({ json: fixtureError('submissionConflict') });
      }
      const receipt = accept(submission);
      if (fault === 'lost') return route.abort();
      return route.fulfill({ json: {
        kind: 'reserved', adjustmentId: receipt.adjustmentId, mode: receipt.mode, currency, gross: receipt.gross,
        legs: [
          ...(submission.cash ? [{ legId: 'cash', kind: 'cash', amount: submission.cash }] : []),
          ...(submission.futureCredit ? [{ legId: 'credit', kind: 'credit', amount: submission.futureCredit }] : []),
        ],
      } });
    }
    if (action === 'read') {
      const hold = delayRead;
      delayRead = undefined;
      await hold;
      if (denyReceipt) return route.fulfill({ json: { kind: 'rejected', code: 'permission_denied' } });
      const { submissionKey, transactionReference } = input as { submissionKey: string; transactionReference?: string };
      if (failedLocator?.key === submissionKey && (!transactionReference || transactionReference === 'txn-other')) {
        const { type } = failedLocator;
        failedLocator = undefined;
        if (type === 'transport') return route.abort();
        return route.fulfill({ json: { kind: 'rejected', code: 'source_unavailable' } });
      }
      if (failNextRead === 'typed') {
        failNextRead = false;
        return route.fulfill({ json: { kind: 'rejected', code: 'source_unavailable' } });
      }
      if (failNextRead || submissionKey === 'transport-failure') {
        failNextRead = false;
        return route.abort();
      }
      // Deliberately simulate a response with the wrong invoice or Collections transaction.
      const mismatch = submissionKey === 'mismatch-invoice' || (submissionKey === 'mismatch-payment' && transactionReference);
      const current = mismatch ? { ...acceptedSubmissions[0], adjustmentId: 'mismatched-receipt' }
        : acceptedSubmissions.find(item => item.submissionKey === submissionKey);
      // The write rules require every leg permission. Receipt reads need any
      // applicable leg permission and are independent of cash capability.
      const canReadCash = modes.includes('refund') || modes.includes('repayment') || modes.includes('split');
      const canReadCredit = modes.includes('credit') || modes.includes('split');
      if (!current || !(current.cash > 0 && canReadCash || current.futureCredit > 0 && canReadCredit)) {
        return route.fulfill({ json: { kind: 'rejected', code: 'permission_denied' } });
      }
      const transactionId = current.source.allocationId === 'allocation-other' ? 'txn-other'
        : current.source.allocationId === 'allocation-unmasked' ? 'txn-unmasked' : 'txn-500';
      if (!mismatch && transactionReference && transactionId !== transactionReference) {
        return route.fulfill({ json: { kind: 'rejected', code: 'permission_denied' } });
      }
      const legs = [{ kind: 'cash', state: cashState, amount: current.cash }, {
        kind: 'credit', state: creditState, amount: current.futureCredit,
      }].filter(leg => leg.amount > 0).map(leg => ({
        ...leg, legId: leg.kind, attempts: leg.state === 'failed' ? [{ failureCode: 'refund_failed' }] : [],
        effects: leg.state === 'succeeded' ? [
          {
            kind: leg.kind === 'cash' ? 'cash_reversal' : 'credit_issuance', amount: leg.amount,
            creditNoteInvoiceId: leg.kind === 'credit' ? source.invoiceId : null,
          },
          ...(leg.kind === 'cash' && current.mode !== 'repayment' ? [{ kind: 'consumed_adjustment', amount: leg.amount }] : []),
        ] : [],
      }));
      const success = legs.filter(leg => leg.state === 'succeeded').length;
      const snapshot = {
        kind: 'adjustment', source: {
          ...current.source,
          invoiceId: submissionKey === 'mismatch-invoice' ? 'other-invoice' : current.source.invoiceId,
          transactionId: submissionKey === 'mismatch-payment' ? 'other-transaction' : transactionId,
          ...(mismatchReceipt ? { paymentId: 'wrong-payment', allocationId: 'wrong-allocation' } : {}),
        }, paymentDisplayReference: references[transactionId], mode: current.mode, adjustmentId: current.adjustmentId, currency, createdAt: '2026-12-20T12:00:00Z',
        gross: current.gross, cash: current.cash, futureCredit: current.futureCredit,
        outcome: success === legs.length ? 'complete' : success ? 'partially_complete' : 'pending', legs,
      };
      const pendingSnapshot = delayReceiptSnapshot;
      delayReceiptSnapshot = undefined;
      await pendingSnapshot;
      return route.fulfill({ json: snapshot });
    }
    return route.fulfill({ json: { commandId: 'legacy', amountMinor: 100, remainingRefundableMinor: paid - 100 } });
  });
  const query = new URLSearchParams(Object.entries({ ...options, paid }).filter(([, value]) => value !== undefined)
    .map(([key, value]) => [key, String(value)]));
  const page = await newPage();
  if (!options.reopenTab) page.once('close', () => { void context.close().catch(() => {}); });
  await page.goto(`http://adjustment.test/?${query}`);
  return {
    page, calls, acceptedSubmissions,
    async reopen() {
      await page.close();
      const reopened = await newPage();
      await reopened.goto(`http://adjustment.test/?${query}`);
      return reopened;
    },
    close: () => context.close(),
    offerOnlyFirstSettlement() { onlyFirstSettlement = true; },
    closeAdmission() { admission = 'closed'; },
    reopenAdmission() { admission = undefined; },
    denyDiscovery() { admission = 'denied'; },
    restrictToCredit() { modes = ['credit']; },
    restoreRefundPermission() { modes = ['refund', 'repayment', 'credit', 'split']; },
    disableCashRefunds() { blockCash = true; },
    disableCashMethod() { unsupportedMethod = true; },
    setRemaining(value: number) { remaining = value; },
    reserveEligibility() {
      state.commitments = [
        { id: 'competing-legacy', kind: 'legacy_command', source: state.source, amount: 35000, restoresReceivable: false },
      ];
    },
    consumeEligibility({ blockCash: blocksCash = true } = {}) {
      // Another adjustment consumed USD 350 and 3.5 units on the same settlement.
      state.commitments = [
        { id: 'competing-credit', kind: 'issued_credit', source: state.source, amount: 35000, restoresReceivable: false },
      ];
      state.priorCorrections = [{
        lineId: sourceLine.lineId, currency, quantity: '3.5',
        gross: 35000, revenue: 31500, discount: 0, taxes: [{ taxId: 'original-tax', amount: 3500 }],
      }];
      if (options.independentEligibility) {
        state.commitments.push({
          id: 'competing-repayment', kind: 'reversal', source: alternateSource, amount: 4500, restoresReceivable: true,
        });
        alternateCashBlocked = true;
      }
      remaining = 15000;
      revision++;
      blockCash = blocksCash;
    },
    removeOriginalSettlement() { originalUnavailable = true; },
    failDiscovery(type: true | 'typed' = true) { failNextDiscovery = type; },
    acceptSubmission(index = 0) {
      const submission = calls.filter(call => call.action === 'submit')[index];
      return accept(submission.input as AdjustmentSubmission);
    },
    resolveLegs(cash: string, credit: string) { cashState = cash; creditState = credit; },
    setMapping(value: boolean) { mapping = value; },
    holdDiscovery() {
      let release!: () => void;
      delayDiscovery = new Promise<void>(resolve => { release = resolve; });
      return release;
    },
    holdQuote() {
      let release!: () => void;
      const pending = new Promise<void>(resolve => { release = resolve; });
      delayQuote = pending;
      return release;
    },
    failSavedRead(key: string, type: 'transport' | 'typed') { failedLocator = { key, type }; },
    failReceiptRefresh(type: true | 'typed' = true) { failNextRead = type; },
    failPaymentRefresh() { failPayment = true; },
    revokePaymentAccess() { denyPayment = true; },
    revokeReceiptAccess() { denyReceipt = true; },
    mismatchReceiptIdentity() { mismatchReceipt = true; },
    holdReceiptSnapshot() {
      let release!: () => void;
      delayReceiptSnapshot = new Promise<void>(resolve => { release = resolve; });
      return release;
    },
    holdRead() {
      let release!: () => void;
      delayRead = new Promise<void>(resolve => { release = resolve; });
      return release;
    },
    holdSubmit() {
      let release!: () => void;
      delaySubmit = new Promise<void>(resolve => { release = resolve; });
      return release;
    },
  };
}

async function open(page: Page, title = 'Refund or issue credit') {
  await page.getByRole('button', { name: title === 'Adjustment receipt' ? /^Adjustment receipt/ : title, exact: true }).click();
  return page.getByRole('dialog', { name: title });
}

const modeLabel = {
  refund: 'Refund to original payment method',
  credit: 'Issue account credit',
  split: 'Split refund and credit',
  repayment: 'Refund and request repayment',
};

async function fillCustom(page: Page, mode: Input['mode'], gross: number, cash?: number, credit?: number) {
  await page.getByRole('radio', { name: modeLabel[mode], exact: true }).check();
  if (mode !== 'repayment') await page.getByRole('radio', { name: 'Custom gross amount' }).check();
  await page.getByLabel('Adjustment gross amount').fill(String(gross));
  if (cash !== undefined) await page.getByLabel('Cash refund', { exact: true }).fill(String(cash));
  if (credit !== undefined) await page.getByLabel('Account credit', { exact: true }).fill(String(credit));
  await page.getByLabel('Reason for adjustment').fill('Approved service adjustment');
}

async function expectAmount(page: Page, label: string, value: string) {
  const preview = page.getByRole('heading', { name: 'Projected outcome after completion' }).locator('..');
  await browserExpect(preview.getByText(label, { exact: true }).locator('..').locator('dd')).toHaveText(value);
}

// Opt-in captures use synthetic data and omit network payloads and browser storage.
async function capture(page: Page, surface: string, scenario: string) {
  if (!process.env.S28_CAPTURE_DIR) return;
  const directory = join(process.env.S28_CAPTURE_DIR, surface);
  await mkdir(directory, { recursive: true });
  await page.screenshot({ path: join(directory, scenario + '.png'), animations: 'disabled' });
  await writeFile(join(directory, scenario + '.aria.txt'), await page.locator('body').ariaSnapshot());
}

it.each([
  ['collections', 'permitted', 'timeout'], ['collections', 'denied', 'timeout'], ['collections', 'permitted', 'retry'],
  ['invoice', 'permitted', 'pending'], ['invoice', 'denied', 'pending'],
  ['invoice', 'permitted', 'retry'], ['invoice', 'denied', 'retry'],
] as const)('T031 parent closure preserves recovery on %s (refund %s, %s)', async (surface, permission, phase) => {
  const permitted = permission === 'permitted';
  const fixture = await mount({
    surface, behavior: phase === 'pending' ? [] : ['timeout'],
    legacy: permitted ? undefined : 'denied', modes: permitted ? undefined : ['credit'],
  });
  const { page, calls, acceptedSubmissions } = fixture;
  try {
    const dialog = await open(page);
    await fillCustom(page, permitted ? 'refund' : 'credit', 100);
    await dialog.getByRole('button', { name: 'Preview adjustment' }).click();
    await dialog.getByRole('button', { name: 'Confirm adjustment', exact: true }).click();
    if (phase === 'pending') await browserExpect(dialog.getByRole('status')).toContainText('Pending fulfillment');
    else await browserExpect(dialog.getByRole('alert')).toContainText('No confirmation');
    const retry = dialog.getByRole('button', { name: 'Retry same submission', exact: true });
    const recover = dialog.getByRole('button', { name: 'Re-enter adjustment details', exact: true });
    if (phase !== 'pending') {
      await browserExpect(retry).toBeEnabled();
      await browserExpect(recover).toBeEnabled();
    }
    const release = phase === 'retry' ? fixture.holdRead() : undefined;
    const releaseOlderDiscovery = phase === 'pending' ? fixture.holdDiscovery() : undefined;
    try {
      if (releaseOlderDiscovery) {
        const count = calls.filter(call => call.action === surface).length;
        await page.evaluate(() => dispatchEvent(new Event('fixture-parent-refresh')));
        await expect.poll(() => calls.filter(call => call.action === surface).length).toBeGreaterThan(count);
      }
      if (release) {
        await retry.click();
        await expect.poll(() => calls.filter(call => call.action === 'read').length).toBe(2);
      }
      fixture.closeAdmission();
      const closed = page.waitForResponse(response => response.url().endsWith(`/action/${surface}`));
      await page.evaluate(() => dispatchEvent(new Event('fixture-parent-refresh')));
      expect(await (await closed).json()).toMatchObject({
        messageKey: 'msp/billing:payments.adjustments.disabled',
      });
      await browserExpect(retry).toHaveCount(0);
      await browserExpect(recover).toHaveCount(0);
      if (phase !== 'pending') await browserExpect(dialog.getByRole('alert')).toHaveText('AlgaPay adjustments are disabled for this account.');

      if (releaseOlderDiscovery) {
        const older = page.waitForResponse(response => response.url().endsWith(`/action/${surface}`));
        releaseOlderDiscovery();
        expect(await (await older).json()).toMatchObject({ kind: 'settlements' });
      }
      release?.();
      const refresh = dialog.getByRole('button', { name: 'Refresh receipt', exact: true });
      await browserExpect(refresh).toBeEnabled();
      const submissions = calls.filter(call => call.action === 'submit');
      expect(submissions).toHaveLength(1);
      expect(acceptedSubmissions).toHaveLength(phase === 'pending' ? 1 : 0);
      const { submissionKey } = submissions[0].input as AdjustmentSubmission;
      // The original request can still turn up as an authorized receipt.
      if (phase !== 'pending') fixture.acceptSubmission();
      fixture.resolveLegs('succeeded', 'succeeded');
      await refresh.click();
      await browserExpect(dialog.getByRole('status')).toContainText('Complete');
      expect(calls.filter(call => call.action === 'read').at(-1)?.input).toEqual({
        invoiceId: source.invoiceId, submissionKey, ...(surface === 'collections' && { transactionReference: 'txn-500' }),
      });
      await browserExpect(dialog.getByRole('button', { name: 'Start another adjustment', exact: true })).toHaveCount(0);

      const discoveryCount = calls.filter(call => call.action === surface).length;
      await page.keyboard.press('Escape');
      await browserExpect(dialog).toHaveCount(0);
      await browserExpect(page.getByRole('button', { name: 'Refund or issue credit', exact: true })).toHaveCount(0);
      const legacy = page.getByRole('button', { name: surface === 'invoice' ? 'Issue refund' : 'Refund', exact: true });
      if (permitted) {
        await legacy.click();
        await browserExpect(page.getByRole('dialog', { name: 'Issue AlgaPay refund' })).toContainText('A2B4-C6D8-EC92');
      } else {
        await browserExpect(legacy).toHaveCount(0);
      }
      expect(calls.filter(call => call.action === surface)).toHaveLength(discoveryCount);
      expect(calls.filter(call => call.action === 'submit')).toEqual(submissions);
    } finally {
      release?.();
      releaseOlderDiscovery?.();
    }
  } finally { await page.close(); }
});

describe.each(['invoice', 'collections'] as const)('T031 %s entry', surface => {
  it.each([
    ['definitive rejection', 'network'], ['definitive rejection', 'typed'],
    ['uncertain submission', 'network'], ['uncertain submission', 'typed'],
  ] as const)('recovers a %s after a %s receipt lookup failure', async (outcome, failure) => {
    const uncertain = outcome === 'uncertain submission';
    const fixture = await mount({ surface, behavior: uncertain ? ['timeout'] : [], trackPaymentRefresh: true });
    const { page, calls, acceptedSubmissions } = fixture;
    const submissions = () => calls.filter(call => call.action === 'submit').map(call => call.input as AdjustmentSubmission);
    const isReceiptRead = (request: { url(): string }) => request.url().endsWith('/action/read');
    try {
      const dialog = await open(page);
      const button = (name: string) => dialog.getByRole('button', { name, exact: true });
      await fillCustom(page, 'refund', 100);
      await button('Preview adjustment').click();
      await browserExpect(button('Confirm adjustment')).toBeEnabled();
      fixture.restrictToCredit();
      fixture.failReceiptRefresh(failure === 'typed' ? 'typed' : true);
      const failedLookup = failure === 'typed'
        ? page.waitForResponse(response => isReceiptRead(response.request())).then(response => response.json())
        : page.waitForEvent('requestfailed', { predicate: isReceiptRead }).then(request => request.failure());
      await button('Confirm adjustment').click();
      expect(await failedLookup).toMatchObject(failure === 'typed'
        ? { kind: 'rejected', code: 'source_unavailable' }
        : { errorText: expect.any(String) });
      await browserExpect(dialog.getByRole('alert')).toContainText(uncertain ? 'No confirmation' : 'You do not have permission');
      const [refund] = submissions();
      expect(refund).toMatchObject({ mode: 'refund', cash: 10000, futureCredit: 0 });
      expect(submissions()).toEqual([refund]);
      expect(acceptedSubmissions).toHaveLength(0);

      const retryRead = page.waitForResponse(response => isReceiptRead(response.request()));
      await button('Refresh receipt').click();
      const retried = await retryRead;
      expect(retried.request().postDataJSON()).toMatchObject({ submissionKey: refund.submissionKey });
      expect(await retried.json()).toEqual({ kind: 'rejected', code: 'permission_denied' });
      await browserExpect(button('Refresh receipt')).toBeEnabled();
      expect(submissions()).toEqual([refund]);

      await page.reload();
      await open(page);
      await browserExpect(dialog.getByRole('alert')).toContainText('Ask a billing administrator');
      await browserExpect(button('Retry same submission')).toHaveCount(0);
      expect(calls.filter(call => call.action === 'read').at(-1)?.input)
        .toMatchObject({ submissionKey: refund.submissionKey });
      await button('Re-enter adjustment details').click();
      await browserExpect(dialog.getByRole('radio', { name: modeLabel.refund, exact: true })).toBeDisabled();
      await fillCustom(page, 'credit', 25);
      await button('Preview adjustment').click();
      await browserExpect(button('Confirm adjustment')).toBeEnabled();
      expect(submissions()).toEqual([refund]);
      fixture.resolveLegs('succeeded', 'succeeded');
      await button('Confirm adjustment').click();

      if (uncertain) {
        await browserExpect(dialog.getByRole('alert')).toContainText('Ask a billing administrator');
        expect(submissions()).toEqual([refund]);
        expect(acceptedSubmissions).toHaveLength(0);
        fixture.restoreRefundPermission();
        fixture.acceptSubmission();
        await page.reload();
        await open(page, 'Adjustment receipt');
        await browserExpect(page.getByRole('dialog', { name: 'Adjustment receipt' }).getByRole('status'))
          .toContainText('Refund to original payment method · USD 100.00');
        expect(acceptedSubmissions).toMatchObject([refund]);
        expect(submissions()).toEqual([refund]);
      } else {
        await browserExpect(dialog.getByRole('status').filter({ hasText: 'Issue account credit · USD 25.00' }))
          .toBeVisible();
        await browserExpect(dialog.getByText(/^Complete ·/)).toBeVisible();
        await browserExpect(page.locator('html')).toHaveAttribute('data-refresh-count', '1');
        const [, credit] = submissions();
        expect(credit).toMatchObject({ mode: 'credit', cash: 0, futureCredit: 2500 });
        expect(credit.submissionKey).not.toBe(refund.submissionKey);
        expect(acceptedSubmissions).toMatchObject([credit]);

        await page.reload();
        const receipt = await open(page, 'Adjustment receipt');
        await browserExpect(receipt.getByRole('status')).toContainText('Issue account credit · USD 25.00');
        await browserExpect(receipt.getByText(/^Complete ·/)).toBeVisible();
        expect(submissions()).toEqual([refund, credit]);
        expect(acceptedSubmissions).toMatchObject([credit]);
      }
    } finally { await fixture.close(); }
  });

  it.each(['confirmation', 'later lookup', 'dismissed confirmation'] as const)(
    'retires a completed refund before a credit after permission loss (%s)',
    async completion => {
      const fixture = await mount({ surface, trackPaymentRefresh: true });
      const { page, calls, acceptedSubmissions } = fixture;
      const submissions = () => calls.filter(call => call.action === 'submit').map(call => call.input as AdjustmentSubmission);
      const saved = page.getByRole('button', { name: /^Adjustment receipt ·/ });
      const complete = (dialog: ReturnType<Page['getByRole']>) => dialog.getByText(/^Complete ·/);
      const preview = (dialog: ReturnType<Page['getByRole']>) => dialog.getByRole('button', { name: 'Preview adjustment' });
      const confirm = (dialog: ReturnType<Page['getByRole']>) => dialog.getByRole('button', { name: 'Confirm adjustment', exact: true });
      try {
        const dialog = await open(page);
        await fillCustom(page, 'refund', 100);
        await preview(dialog).click();
        if (completion !== 'later lookup') fixture.resolveLegs('succeeded', 'reserved');
        const release = completion === 'dismissed confirmation' ? fixture.holdSubmit() : undefined;
        try {
          await confirm(dialog).evaluate(button => { button.click(); button.click(); });
          await expect.poll(() => submissions().length).toBe(1);
          if (release) {
            await page.keyboard.press('Escape');
            await browserExpect(dialog).toBeHidden();
          }
        } finally { release?.(); }
        if (completion === 'later lookup') {
          await browserExpect(dialog.getByText('Pending fulfillment')).toBeVisible();
          fixture.resolveLegs('succeeded', 'reserved');
          await dialog.getByRole('button', { name: 'Refresh receipt' }).click();
        }
        if (!release) {
          await browserExpect(complete(dialog)).toBeVisible();
          await capture(page, surface, 'key-lifecycle-completed-refund');
        } else {
          await browserExpect(saved).toHaveCount(1);
        }
        await browserExpect(page.locator('html')).toHaveAttribute('data-refresh-count', '1');
        const [refund] = acceptedSubmissions;
        const refundLocations = await page.evaluate(key => Object.keys(localStorage).filter(
          location => location.endsWith(`:${key}`),
        ), refund.submissionKey);
        expect.soft(refundLocations).toEqual([expect.stringContaining(':completed:')]);
        if (!release) await page.keyboard.press('Escape');
        await browserExpect(saved).toHaveCount(1);

        fixture.setRemaining(40000);
        fixture.restrictToCredit();
        await page.reload();
        const creditDialog = await open(page);
        await browserExpect(saved).toHaveCount(0);
        await browserExpect(creditDialog.getByRole('radio', { name: modeLabel.refund, exact: true })).toBeDisabled();
        await browserExpect(creditDialog.getByText('Ask a billing administrator for the permissions needed for this choice.').first()).toBeVisible();
        await browserExpect(creditDialog.getByText('Up to USD 400.00 eligible for this choice.')).toBeVisible();
        await capture(page, surface, 'key-lifecycle-credit-only');
        fixture.resolveLegs('succeeded', 'succeeded');
        await fillCustom(page, 'credit', 25);
        await preview(creditDialog).click();
        await confirm(creditDialog).click();
        await browserExpect(complete(creditDialog)).toBeVisible();
        await capture(page, surface, 'key-lifecycle-completed-credit');
        const [cash, credit] = acceptedSubmissions;
        expect(acceptedSubmissions).toHaveLength(2);
        expect(credit.submissionKey).not.toBe(cash.submissionKey);
        expect(new Set([cash.adjustmentId, credit.adjustmentId]).size).toBe(2);
        expect(submissions()).toMatchObject([
          { submissionKey: refund.submissionKey, mode: 'refund', cash: 10000, futureCredit: 0 },
          { submissionKey: credit.submissionKey, mode: 'credit', cash: 0, futureCredit: 2500 },
        ]);

        fixture.restoreRefundPermission();
        await page.reload();
        await browserExpect(saved).toHaveCount(2);
        await capture(page, surface, 'key-lifecycle-both-receipts');
        for (const [record, amount] of [[cash, '100.00'], [credit, '25.00']] as const) {
          const response = page.waitForResponse(item => item.url().endsWith('/action/read')
            && item.request().postDataJSON().submissionKey === record.submissionKey);
          await saved.filter({ hasText: modeLabel[record.mode] }).click();
          expect(await (await response).json()).toMatchObject({
            adjustmentId: record.adjustmentId, mode: record.mode, gross: record.gross, outcome: 'complete',
          });
          const receipt = page.getByRole('dialog', { name: 'Adjustment receipt' });
          await browserExpect(receipt.getByRole('status')).toContainText(`${modeLabel[record.mode]} · USD ${amount}`);
          await page.keyboard.press('Escape');
        }
        expect(submissions()).toHaveLength(2);
      } finally { await fixture.close(); }
    },
  );

  it('keeps a new refund active when a delayed receipt completes for a prior refund', async () => {
    const fixture = await mount({ surface });
    const { page, calls, acceptedSubmissions } = fixture;
    const submit = async (amount: number) => {
      await fillCustom(page, 'refund', amount);
      await page.getByRole('button', { name: 'Preview adjustment' }).click();
      await page.getByRole('button', { name: 'Confirm adjustment', exact: true }).click();
    };
    try {
      fixture.resolveLegs('succeeded', 'reserved');
      const dialog = await open(page);
      await submit(100);
      await browserExpect(dialog.getByText(/^Complete ·/)).toBeVisible();
      const [first] = acceptedSubmissions;
      fixture.setRemaining(40000);
      await dialog.getByRole('button', { name: 'Start another adjustment' }).click();
      await browserExpect(dialog.getByRole('radio', { name: modeLabel.refund, exact: true })).toBeChecked();
      await page.keyboard.press('Escape');

      const oldRead = page.waitForResponse(item => item.url().endsWith('/action/read')
        && item.request().postDataJSON().submissionKey === first.submissionKey);
      const readCount = calls.filter(call => call.action === 'read').length;
      const release = fixture.holdReceiptSnapshot();
      try {
        await page.reload();
        await expect.poll(() => calls.filter(call => call.action === 'read').length).toBe(readCount + 1);
        fixture.resolveLegs('reserved', 'reserved');
        await open(page);
        await submit(25);
        await browserExpect(dialog.getByRole('status')).toContainText('Pending fulfillment');
        release();
        expect(await (await oldRead).json()).toMatchObject({ adjustmentId: first.adjustmentId, outcome: 'complete' });
        await browserExpect(dialog.getByRole('status')).toContainText('Refund to original payment method · USD 25.00');
        await browserExpect(dialog.getByText(/^Complete ·/)).toHaveCount(0);
        const second = acceptedSubmissions[1];
        expect(second).toMatchObject({ mode: 'refund', cash: 2500 });
        expect(second.submissionKey).not.toBe(first.submissionKey);
        expect(await page.evaluate(key => Object.keys(localStorage).filter(
          location => location.endsWith(`:${key}`),
        ), second.submissionKey)).toEqual([expect.stringMatching(/^algapay-adjustment:[^:]+:\[/)]);
        expect(acceptedSubmissions).toHaveLength(2);
      } finally { release(); }
    } finally { await fixture.close(); }
  });

  it('preserves an unresolved refund key across reload and a credit-only recovery attempt', async () => {
    const fixture = await mount({ surface, behavior: ['timeout'] });
    const { page, calls, acceptedSubmissions } = fixture;
    const submissions = () => calls.filter(call => call.action === 'submit').map(call => call.input as AdjustmentSubmission);
    try {
      let dialog = await open(page);
      await fillCustom(page, 'refund', 100);
      await dialog.getByRole('button', { name: 'Preview adjustment' }).click();
      await dialog.getByRole('button', { name: 'Confirm adjustment', exact: true }).click();
      await browserExpect(dialog.getByRole('alert')).toContainText('No confirmation');
      const [original] = submissions();
      await page.keyboard.press('Escape');

      fixture.restrictToCredit();
      await page.reload();
      dialog = await open(page);
      await browserExpect(dialog.getByRole('alert')).toContainText('Ask a billing administrator');
      await browserExpect(dialog.getByRole('button', { name: 'Retry same submission' })).toHaveCount(0);
      await capture(page, surface, 'key-lifecycle-unresolved-permission');
      expect(calls.filter(call => call.action === 'read').at(-1)?.input).toMatchObject({ submissionKey: original.submissionKey });
      await dialog.getByRole('button', { name: 'Re-enter adjustment details' }).click();
      await fillCustom(page, 'credit', 25);
      await dialog.getByRole('button', { name: 'Preview adjustment' }).click();
      await dialog.getByRole('button', { name: 'Confirm adjustment', exact: true }).click();
      await browserExpect(dialog.getByRole('alert')).toContainText('Ask a billing administrator');
      expect(submissions()).toEqual([original]);
      expect(acceptedSubmissions).toHaveLength(0);

      fixture.restoreRefundPermission();
      await page.reload();
      dialog = await open(page);
      await browserExpect(dialog.getByText('Original adjustment request', { exact: false })).toBeVisible();
      await capture(page, surface, 'key-lifecycle-unresolved-restored');
      await dialog.getByRole('button', { name: 'Retry same submission' }).click();
      await browserExpect(dialog.getByText('Pending fulfillment')).toBeVisible();
      expect(submissions()).toEqual([original, original]);
      expect(acceptedSubmissions).toMatchObject([original]);

      fixture.resolveLegs('succeeded', 'reserved');
      await dialog.getByRole('button', { name: 'Refresh receipt' }).click();
      await browserExpect(dialog.getByText(/^Complete ·/)).toBeVisible();
      expect(await page.evaluate(key => Object.keys(localStorage).filter(
        location => location.endsWith(`:${key}`),
      ), original.submissionKey)).toEqual([expect.stringContaining(':completed:')]);
      expect(submissions()).toHaveLength(2);
    } finally { await fixture.close(); }
  });

  it.each([
    ['refund', 'permission'], ['repayment', 'permission'], ['split', 'permission'], ['refund', 'method'],
  ] as const)('blocks a saved %s after losing %s eligibility on reload', async (mode, restriction) => {
    const fixture = await mount({ surface, behavior: ['timeout'] });
    const { page, calls, acceptedSubmissions } = fixture;
    try {
      const original = await open(page);
      await fillCustom(page, mode, 100, ...(mode === 'split' ? [60, 40] as const : []));
      await original.getByRole('button', { name: 'Preview adjustment' }).click();
      await original.getByRole('button', {
        name: mode === 'repayment' ? 'Confirm refund and repayment request' : 'Confirm adjustment', exact: true,
      }).click();
      await browserExpect(original.getByRole('alert')).toContainText('No confirmation');
      if (restriction === 'permission') fixture.restrictToCredit();
      else fixture.disableCashMethod();
      await page.reload();

      const dialog = await open(page);
      await dialog.getByRole('button', { name: 'Refresh receipt', exact: true }).click();
      await browserExpect(dialog.getByRole('button', { name: /Retry same submission|Confirm retry of refund and repayment request/ })).toHaveCount(0);
      await browserExpect(dialog.getByRole('alert')).toContainText(restriction === 'permission'
        ? 'Ask a billing administrator' : 'Verify the original payment method');
      const [originalSubmission] = calls.filter(call => call.action === 'submit');
      expect(calls.filter(call => call.action === 'read').at(-1)?.input).toEqual({
        invoiceId: source.invoiceId, submissionKey: (originalSubmission.input as AdjustmentSubmission).submissionKey,
        ...(surface === 'collections' && { transactionReference: 'txn-500' }),
      });
      await dialog.getByRole('button', { name: 'Re-enter adjustment details' }).click();
      await fillCustom(page, 'credit', 100);
      await dialog.getByRole('button', { name: 'Preview adjustment' }).click();
      await browserExpect(dialog.getByRole('button', { name: 'Confirm adjustment', exact: true })).toBeEnabled();
      expect(calls.filter(call => call.action === 'submit')).toEqual([originalSubmission]);
      expect(acceptedSubmissions).toHaveLength(0);
    } finally { await fixture.close(); }
  });

  it.each([
    ['permission', 'same dialog'], ['cash capability', 'same dialog'], ['permission', 'reload'],
  ] as const)(
    'refreshes eligibility after confirmation rejects a change in %s (%s)',
    async (restriction, recovery) => {
      const fixture = await mount({ surface });
      const { page, calls, acceptedSubmissions } = fixture;
      try {
        const dialog = await open(page);
        await fillCustom(page, 'refund', 100);
        await dialog.getByRole('button', { name: 'Preview adjustment' }).click();
        const confirm = dialog.getByRole('button', { name: 'Confirm adjustment', exact: true });
        await browserExpect(confirm).toBeEnabled();
        if (restriction === 'permission') fixture.restrictToCredit();
        else fixture.disableCashRefunds();

        const discoveryCount = calls.filter(call => call.action === surface).length;
        const release = fixture.holdDiscovery();
        const retry = dialog.getByRole('button', { name: 'Retry same submission' });
        try {
          await confirm.click();
          await browserExpect(dialog.getByText('Checking payment eligibility…')).toBeVisible();
          await browserExpect(retry).toHaveCount(0);
          await browserExpect(confirm).toHaveCount(0);
        } finally {
          release();
        }
        await browserExpect(dialog.getByRole('alert')).toContainText(restriction === 'permission'
          ? 'Ask a billing administrator' : 'Enable refunds on the AlgaPay merchant connection');
        await browserExpect(retry).toHaveCount(0);
        expect(calls.filter(call => call.action === surface)).toHaveLength(discoveryCount + 1);
        const [attempt] = calls.filter(call => call.action === 'submit');
        const original = attempt.input as AdjustmentSubmission;
        expect(calls.filter(call => call.action === 'read').at(-1)?.input)
          .toMatchObject({ invoiceId: source.invoiceId, submissionKey: original.submissionKey });
        expect(acceptedSubmissions).toHaveLength(0);

        if (recovery === 'reload') {
          await page.reload();
          await open(page);
          await browserExpect(dialog.getByRole('alert')).toContainText('Ask a billing administrator');
        }
        await dialog.getByRole('button', { name: 'Re-enter adjustment details' }).click();
        await fillCustom(page, 'credit', 100);
        await dialog.getByRole('button', { name: 'Preview adjustment' }).click();
        await browserExpect(confirm).toBeEnabled();
        expect(calls.filter(call => call.action === 'submit')).toEqual([attempt]);

        await confirm.click();
        await browserExpect(dialog.getByRole('status')).toContainText('Issue account credit · USD 100.00');
        const submissions = calls.filter(call => call.action === 'submit');
        expect(submissions).toHaveLength(2);
        const credit = submissions[1].input as AdjustmentSubmission;
        expect(credit).toMatchObject({ mode: 'credit' });
        expect(credit.submissionKey).not.toBe(original.submissionKey);
        expect(acceptedSubmissions).toMatchObject([credit]);
      } finally { await fixture.close(); }
    },
  );

  it.each(['submission', 'receipt lookup'] as const)(
    'keeps a definitive rejection when the dialog closes during the %s',
    async phase => {
      const fixture = await mount({ surface });
      const { page, calls, acceptedSubmissions } = fixture;
      const submissions = () => calls.filter(call => call.action === 'submit').map(call => call.input as AdjustmentSubmission);
      try {
        const dialog = await open(page);
        const button = (name: string) => dialog.getByRole('button', { name, exact: true });
        await fillCustom(page, 'refund', 100);
        await button('Preview adjustment').click();
        await browserExpect(button('Confirm adjustment')).toBeEnabled();
        fixture.restrictToCredit();

        const heldAction = phase === 'submission' ? 'submit' : 'read';
        const release = phase === 'submission' ? fixture.holdSubmit() : fixture.holdRead();
        const receipt = page.waitForResponse(response => response.url().endsWith('/action/read'));
        try {
          await button('Confirm adjustment').click();
          await expect.poll(() => calls.filter(call => call.action === heldAction).length).toBe(1);
          await page.keyboard.press('Escape');
          await browserExpect(dialog).toBeHidden();
        } finally {
          release();
        }
        expect(await (await receipt).json()).toEqual({ kind: 'rejected', code: 'permission_denied' });

        const [refund] = submissions();
        expect(refund).toMatchObject({ mode: 'refund', cash: 10000 });
        expect(acceptedSubmissions).toHaveLength(0);
        await expect.poll(() => page.evaluate(key => Object.keys(localStorage).some(
          location => location.endsWith(`:${key}`) && localStorage.getItem(location) === `rejected:${key}`,
        ), refund.submissionKey)).toBe(true);

        await page.reload();
        await open(page);
        await browserExpect(dialog.getByRole('alert')).toContainText('Ask a billing administrator');
        await button('Re-enter adjustment details').click();
        await fillCustom(page, 'credit', 25);
        await button('Preview adjustment').click();
        await button('Confirm adjustment').click();
        await browserExpect(dialog.getByRole('status')).toContainText('Issue account credit · USD 25.00');

        const [, credit] = submissions();
        expect(submissions()).toEqual([refund, credit]);
        expect(credit).toMatchObject({ mode: 'credit', cash: 0, futureCredit: 2500 });
        expect(credit.submissionKey).not.toBe(refund.submissionKey);
        expect(acceptedSubmissions).toMatchObject([credit]);
      } finally { await fixture.close(); }
    },
  );

  it('keeps the refund key after a stale quote is reconfirmed and the retry times out', async () => {
    const fixture = await mount({ surface, behavior: ['stale', 'timeout'] });
    const { page, calls, acceptedSubmissions } = fixture;
    const submissions = () => calls.filter(call => call.action === 'submit').map(call => call.input as AdjustmentSubmission);
    try {
      const dialog = await open(page);
      const button = (name: string) => dialog.getByRole('button', { name, exact: true });
      await fillCustom(page, 'refund', 100);
      await button('Preview adjustment').click();
      await button('Confirm adjustment').click();
      await browserExpect(dialog.getByRole('alert')).toContainText('quote has changed');
      await button('Confirm adjustment').click();
      await browserExpect(dialog.getByRole('alert')).toContainText('No confirmation');
      const [first, retry] = submissions();
      expect(retry).toMatchObject({ submissionKey: first.submissionKey, mode: 'refund', cash: 10000 });
      expect(retry.expectedQuoteRevision).not.toBe(first.expectedQuoteRevision);
      expect(acceptedSubmissions).toHaveLength(0);

      await button('Re-enter adjustment details').click();
      await fillCustom(page, 'credit', 25);
      await button('Preview adjustment').click();
      await button('Confirm adjustment').click();
      await browserExpect(dialog.getByRole('alert')).toContainText('Recovery uses the original submission key');
      expect(submissions()).toEqual([first, retry]);
      expect(acceptedSubmissions).toHaveLength(0);

      await page.reload();
      await open(page);
      const retryButton = button('Retry same submission');
      await browserExpect(retryButton).toBeEnabled();
      const release = fixture.holdRead();
      try {
        const checks = calls.filter(call => call.action === 'read').length;
        await retryButton.click();
        await expect.poll(() => calls.filter(call => call.action === 'read').length).toBe(checks + 1);
        const accepted = fixture.acceptSubmission(1);
        fixture.resolveLegs('succeeded', 'reserved');
        release();
        await browserExpect(dialog.getByRole('status')).toContainText('Complete');
        await browserExpect(dialog.getByRole('status')).toContainText('Refund to original payment method · USD 100.00');
        expect(acceptedSubmissions).toEqual([accepted]);
        expect(submissions()).toEqual([first, retry]);
        expect(await page.evaluate(key => Object.keys(localStorage).filter(
          location => location.endsWith(`:${key}`),
        ), first.submissionKey)).toEqual([expect.stringContaining(':completed:')]);
      } finally { release(); }
    } finally { await fixture.close(); }
  });

  it('blocks a retry when eligibility changes while its receipt lookup is pending', async () => {
    const fixture = await mount({ surface, behavior: ['timeout'] });
    const { page, calls, acceptedSubmissions } = fixture;
    try {
      const dialog = await open(page);
      await fillCustom(page, 'refund', 100);
      await dialog.getByRole('button', { name: 'Preview adjustment' }).click();
      await dialog.getByRole('button', { name: 'Confirm adjustment', exact: true }).click();
      await browserExpect(dialog.getByRole('alert')).toContainText('No confirmation');
      const retry = dialog.getByRole('button', { name: 'Retry same submission' });
      const release = fixture.holdRead();
      try {
        await retry.click();
        await expect.poll(() => calls.filter(call => call.action === 'read').length).toBe(2);
        fixture.restrictToCredit();
        const discovered = page.waitForResponse(response => response.url().endsWith(`/action/${surface}`));
        await page.evaluate(() => dispatchEvent(new Event('fixture-parent-refresh')));
        expect(await (await discovered).json()).toMatchObject({
          kind: 'settlements', settlements: [{ choices: [{ mode: 'credit' }] }],
        });
        await browserExpect(retry).toHaveCount(0);
        release();
        const refresh = dialog.getByRole('button', { name: 'Refresh receipt' });
        await browserExpect(refresh).toBeEnabled();
        await browserExpect(dialog.getByRole('alert')).toContainText('Ask a billing administrator');
        expect(calls.filter(call => call.action === 'submit')).toHaveLength(1);
        expect(acceptedSubmissions).toHaveLength(0);

        const original = fixture.acceptSubmission();
        const deniedRead = page.waitForResponse(response => response.url().endsWith('/action/read'));
        await refresh.click();
        expect(await (await deniedRead).json()).toEqual({ kind: 'rejected', code: 'permission_denied' });
        await browserExpect(refresh).toBeEnabled();
        await browserExpect(dialog.getByRole('status').filter({ hasText: 'Pending fulfillment' })).toHaveCount(0);
        await browserExpect(page.getByRole('button', { name: /^Adjustment receipt ·/ })).toHaveCount(0);
        expect(calls.filter(call => call.action === 'submit')).toHaveLength(1);

        fixture.restoreRefundPermission();
        await refresh.click();
        await browserExpect(dialog.getByRole('status')).toContainText('Pending fulfillment');
        expect(calls.filter(call => call.action === 'read').slice(-2).map(call => call.input)).toEqual(
          Array.from({ length: 2 }, () => ({
            invoiceId: source.invoiceId, submissionKey: original.submissionKey,
            ...(surface === 'collections' && { transactionReference: 'txn-500' }),
          })),
        );
        expect(calls.filter(call => call.action === 'submit')).toHaveLength(1);
        expect(acceptedSubmissions).toHaveLength(1);
      } finally { release(); }
    } finally { await fixture.close(); }
  });

  it.each(['permitted', 'denied'] as const)('closes admission at confirmation with refund %s', async permission => {
    const permitted = permission === 'permitted';
    const { page, calls, acceptedSubmissions, closeAdmission } = await mount({
      surface, legacy: permitted ? undefined : 'denied', modes: permitted ? undefined : ['credit'],
    });
    try {
      const dialog = await open(page);
      await fillCustom(page, permitted ? 'refund' : 'credit', 100);
      await dialog.getByRole('button', { name: 'Preview adjustment' }).click();
      const confirm = dialog.getByRole('button', { name: 'Confirm adjustment', exact: true });
      await browserExpect(confirm).toBeEnabled();
      closeAdmission();
      await confirm.click();

      await browserExpect(dialog.getByRole('alert')).toHaveText('AlgaPay adjustments are disabled for this account.');
      const submissions = calls.filter(call => call.action === 'submit');
      expect(submissions).toHaveLength(1);
      expect(acceptedSubmissions).toHaveLength(0);
      const { submissionKey } = submissions[0].input as AdjustmentSubmission;
      const locator = { invoiceId: source.invoiceId, submissionKey, ...(surface === 'collections' && { transactionReference: 'txn-500' }) };
      expect(calls.filter(call => call.action === 'read').map(call => call.input)).toEqual([locator]);
      await capture(page, surface, `confirmation-closure-${permission}`);
      await expect.poll(() => dialog.getByRole('button', {
        name: /Confirm adjustment|Retry same submission|Re-enter adjustment details|Start another adjustment/,
      }).count()).toBe(0);
      await dialog.getByRole('button', { name: 'Refresh receipt', exact: true }).click();
      await browserExpect(dialog.getByRole('alert')).toHaveText('AlgaPay adjustments are disabled for this account.');
      expect(calls.filter(call => call.action === 'read').map(call => call.input)).toEqual([locator, locator]);
      await browserExpect(dialog.getByRole('button', { name: /Retry same submission|Re-enter adjustment details/ })).toHaveCount(0);

      const discoveryCount = calls.filter(call => call.action === surface).length;
      await page.keyboard.press('Escape');
      await browserExpect(dialog).toHaveCount(0);
      await browserExpect(page.getByRole('button', { name: 'Refund or issue credit', exact: true })).toHaveCount(0);
      const legacy = page.getByRole('button', { name: surface === 'invoice' ? 'Issue refund' : 'Refund', exact: true });
      await capture(page, surface, `dismissed-confirmation-closure-${permission}`);
      if (permitted) {
        await legacy.click();
        await browserExpect(page.getByRole('dialog', { name: 'Issue AlgaPay refund' })).toContainText('A2B4-C6D8-EC92');
      } else {
        await browserExpect(legacy).toHaveCount(0);
      }
      expect(calls.filter(call => call.action === surface)).toHaveLength(discoveryCount);
      expect(calls.filter(call => call.action === 'submit')).toEqual(submissions);
    } finally { await page.close(); }
  });

  it.each(['initial confirmation', 'uncertain retry'] as const)(
    'recovers safely after disabled %s',
    async phase => {
      const retry = phase === 'uncertain retry';
      const fixture = await mount({ surface, behavior: retry ? ['timeout'] : [] });
      const { page, calls, acceptedSubmissions } = fixture;
      const submissions = () => calls.filter(call => call.action === 'submit').map(call => call.input as AdjustmentSubmission);
      const read = () => page.waitForResponse(response => response.url().endsWith('/action/read'));
      const button = (name: string) => page.getByRole('dialog').getByRole('button', { name, exact: true });
      try {
        let dialog = await open(page);
        await fillCustom(page, 'refund', 100);
        await button('Preview adjustment').click();
        await browserExpect(button('Confirm adjustment')).toBeEnabled();
        if (retry) {
          await button('Confirm adjustment').click();
          await browserExpect(dialog.getByRole('alert')).toContainText('No confirmation');
          expect(submissions()).toHaveLength(1);
          expect(acceptedSubmissions).toHaveLength(0);
          await page.reload();
          dialog = await open(page);
          await browserExpect(button('Retry same submission')).toBeEnabled();
        }

        const disabled = page.waitForResponse(response => response.url().endsWith('/action/submit'));
        const releaseSubmit = fixture.holdSubmit();
        const priorReads = calls.filter(call => call.action === 'read').length;
        let releaseRead: (() => void) | undefined;
        try {
          if (!retry) fixture.closeAdmission();
          await button(retry ? 'Retry same submission' : 'Confirm adjustment').click();
          await expect.poll(() => submissions().length).toBe(retry ? 2 : 1);
          // For a retry, close admission only after the preflight reaches submit.
          if (retry) fixture.closeAdmission();
          releaseRead = fixture.holdRead();
          fixture.failReceiptRefresh('typed');
          const firstRead = read();
          releaseSubmit();
          expect(await (await disabled).json()).toMatchObject({
            messageKey: 'msp/billing:payments.adjustments.disabled',
          });
          await browserExpect(dialog.getByRole('alert')).toHaveText('AlgaPay adjustments are disabled for this account.');
          await expect.poll(() => calls.filter(call => call.action === 'read').length).toBe(priorReads + (retry ? 2 : 1));
          await browserExpect(button('Refresh receipt')).toBeDisabled();

          const [refund] = submissions();
          const key = refund.submissionKey;
          expect(refund).toMatchObject({ mode: 'refund', gross: 10000, cash: 10000, futureCredit: 0 });
          expect(submissions()).toEqual(retry ? [refund, refund] : [refund]);
          expect(acceptedSubmissions).toHaveLength(0);
          expect(calls.filter(call => call.action === 'legacy')).toHaveLength(0);
          const locator = () => page.evaluate(key => Object.entries(localStorage)
            .filter(([location]) => location.endsWith(`:${key}`))
            .map(([, value]) => value), key);
          // Check before releasing recovery, and continue on baseline to exercise replacement.
          const expectedLocator = retry ? expect.stringMatching(/^attempt:/) : `rejected:${key}`;
          expect.soft(await locator(), 'locator while the first receipt recovery is pending').toEqual([expectedLocator]);
          await capture(page, surface, retry ? 'disabled-retry-pending-read' : 'disabled-initial-pending-read');

          releaseRead();
          expect(await (await firstRead).json()).toEqual({ kind: 'rejected', code: 'source_unavailable' });
          const refresh = read();
          await button('Refresh receipt').click();
          expect((await refresh).request().postDataJSON()).toMatchObject({ submissionKey: key });
          expect(await (await refresh).json()).toEqual({ kind: 'rejected', code: 'permission_denied' });
          expect.soft(await locator(), 'locator after failed recovery and refresh').toEqual([expectedLocator]);
        } finally {
          releaseSubmit();
          releaseRead?.();
        }

        const [refund] = submissions();
        fixture.reopenAdmission();
        fixture.restrictToCredit();
        await page.reload();
        dialog = await open(page);
        await browserExpect(dialog.getByRole('alert')).toContainText('Ask a billing administrator');
        await browserExpect(button('Retry same submission')).toHaveCount(0);
        expect(calls.filter(call => call.action === 'read').at(-1)?.input)
          .toMatchObject({ submissionKey: refund.submissionKey });
        await button('Re-enter adjustment details').click();
        await browserExpect(dialog.getByRole('radio', { name: modeLabel.refund, exact: true })).toBeDisabled();
        await fillCustom(page, 'credit', 25);
        await button('Preview adjustment').click();
        await browserExpect(button('Confirm adjustment')).toBeEnabled();
        expect(submissions()).toEqual(retry ? [refund, refund] : [refund]);
        fixture.resolveLegs('succeeded', 'succeeded');
        await button('Confirm adjustment').click();

        if (retry) {
          await browserExpect(dialog.getByRole('alert')).toContainText('Ask a billing administrator');
          expect(submissions()).toEqual([refund, refund]);
          expect(acceptedSubmissions).toHaveLength(0);
          await capture(page, surface, 'disabled-retry-credit-blocked');
          fixture.restoreRefundPermission();
          fixture.acceptSubmission();
        } else {
          const creditReceipt = dialog.getByRole('status').filter({ hasText: 'Issue account credit · USD 25.00' });
          await browserExpect(creditReceipt.or(dialog.getByRole('alert'))).toBeVisible();
          await capture(page, surface, 'disabled-initial-credit-confirmed');
          await browserExpect(creditReceipt).toBeVisible();
          const [, credit] = submissions();
          expect(credit).toMatchObject({ mode: 'credit', gross: 2500, cash: 0, futureCredit: 2500 });
          expect(credit.submissionKey).not.toBe(refund.submissionKey);
          expect(submissions()).toEqual([refund, credit]);
          expect(acceptedSubmissions).toMatchObject([credit]);
        }

        await page.reload();
        const receipt = await open(page, 'Adjustment receipt');
        await browserExpect(receipt.getByRole('status')).toContainText(
          retry ? 'Refund to original payment method · USD 100.00' : 'Issue account credit · USD 25.00',
        );
        await browserExpect(receipt.getByText(/^Complete ·/)).toBeVisible();
        await capture(page, surface, retry ? 'disabled-retry-original-recovered' : 'disabled-initial-credit-recovered');
        expect(submissions()).toHaveLength(2);
        expect(acceptedSubmissions).toMatchObject([retry ? refund : submissions()[1]]);
        expect(calls.filter(call => call.action === 'legacy')).toHaveLength(0);
      } finally { await fixture.close(); }
    },
  );

  it.each(['rejected', 'unknown'] as const)('replaces a stale key after a disabled reconfirmation only if every attempt was %s', async history => {
    const unknown = history === 'unknown';
    const fixture = await mount({ surface, behavior: unknown ? ['stale', 'timeout'] : ['stale'] });
    const { page, calls, acceptedSubmissions } = fixture;
    const submissions = () => calls.filter(call => call.action === 'submit').map(call => call.input as AdjustmentSubmission);
    const button = (name: string) => page.getByRole('dialog').getByRole('button', { name, exact: true });
    try {
      let dialog = await open(page);
      await fillCustom(page, 'refund', 100);
      await button('Preview adjustment').click();
      await button('Confirm adjustment').click();
      await browserExpect(dialog.getByRole('alert')).toContainText('quote has changed');
      await browserExpect(button('Confirm adjustment')).toBeEnabled();
      if (unknown) {
        await button('Confirm adjustment').click();
        await browserExpect(dialog.getByRole('alert')).toContainText('No confirmation');
        await browserExpect(button('Retry same submission')).toBeEnabled();
      }

      // Close admission only once the reconfirmation or retry is waiting for its answer.
      const dispatches = submissions().length + 1;
      const release = fixture.holdSubmit();
      try {
        const disabled = page.waitForResponse(response => response.url().endsWith('/action/submit'));
        await button(unknown ? 'Retry same submission' : 'Confirm adjustment').click();
        await expect.poll(() => submissions().length).toBe(dispatches);
        fixture.closeAdmission();
        release();
        expect(await (await disabled).json()).toMatchObject({ messageKey: 'msp/billing:payments.adjustments.disabled' });
        await browserExpect(dialog.getByRole('alert')).toHaveText('AlgaPay adjustments are disabled for this account.');
      } finally { release(); }

      const [refund] = submissions();
      const attempts = submissions();
      expect(new Set(attempts.map(attempt => attempt.submissionKey))).toEqual(new Set([refund.submissionKey]));
      expect(attempts.every(attempt => attempt.mode === 'refund')).toBe(true);
      const locator = await page.evaluate(key => Object.entries(localStorage)
        .filter(([location]) => location.endsWith(`:${key}`)).map(([, value]) => value), refund.submissionKey);
      expect.soft(locator).toEqual([unknown ? expect.stringMatching(/^attempt:/) : `rejected:${refund.submissionKey}`]);

      fixture.reopenAdmission();
      fixture.restrictToCredit();
      await page.reload();
      dialog = await open(page);
      await browserExpect(dialog.getByRole('alert')).toContainText('Ask a billing administrator');
      await button('Re-enter adjustment details').click();
      await fillCustom(page, 'credit', 25);
      await button('Preview adjustment').click();
      fixture.resolveLegs('succeeded', 'succeeded');
      await button('Confirm adjustment').click();

      if (unknown) {
        await browserExpect(dialog.getByRole('alert')).toContainText('Ask a billing administrator');
        expect(submissions()).toEqual(attempts);
        expect(acceptedSubmissions).toHaveLength(0);
        // The original request can still turn up under its original key.
        fixture.restoreRefundPermission();
        fixture.acceptSubmission();
        await page.reload();
        const receipt = await open(page, 'Adjustment receipt');
        await browserExpect(receipt.getByRole('status')).toContainText('Refund to original payment method · USD 100.00');
        expect(calls.filter(call => call.action === 'read').at(-1)?.input)
          .toMatchObject({ submissionKey: refund.submissionKey });
        expect(submissions()).toEqual(attempts);
        expect(acceptedSubmissions).toMatchObject([{ submissionKey: refund.submissionKey, mode: 'refund' }]);
      } else {
        await browserExpect(dialog.getByRole('status').filter({ hasText: 'Issue account credit · USD 25.00' })).toBeVisible();
        const credit = submissions().at(-1)!;
        expect(submissions()).toEqual([...attempts, credit]);
        expect(credit).toMatchObject({ mode: 'credit', cash: 0, futureCredit: 2500 });
        expect(credit.submissionKey).not.toBe(refund.submissionKey);
        expect(acceptedSubmissions).toMatchObject([credit]);
      }
      expect(calls.filter(call => call.action === 'legacy')).toHaveLength(0);
    } finally { await fixture.close(); }
  });

  it('closes on same-key retry before a delayed authorized receipt resolves', async () => {
    const fixture = await mount({ surface, behavior: ['timeout'], trackPaymentRefresh: true });
    const { page, calls, acceptedSubmissions } = fixture;
    try {
      const dialog = await open(page);
      await fillCustom(page, 'refund', 100);
      await dialog.getByRole('button', { name: 'Preview adjustment' }).click();
      await dialog.getByRole('button', { name: 'Confirm adjustment', exact: true }).click();
      await browserExpect(dialog.getByRole('alert')).toContainText('No confirmation');
      const retry = dialog.getByRole('button', { name: 'Retry same submission' });
      const releaseSubmit = fixture.holdSubmit();
      try {
        fixture.closeAdmission();
        await retry.click();
        await expect.poll(() => calls.filter(call => call.action === 'submit').length).toBe(2);
        // The original request made it through after the retry's preflight read.
        fixture.acceptSubmission();
        fixture.resolveLegs('succeeded', 'reserved');
        const releaseRead = fixture.holdRead();
        try {
          releaseSubmit();
          await browserExpect(dialog.getByRole('alert')).toHaveText('AlgaPay adjustments are disabled for this account.');
          await browserExpect(retry).toHaveCount(0);
          await browserExpect(dialog.getByRole('button', { name: 'Refresh receipt' })).toBeDisabled();
          await capture(page, surface, 'confirmation-closure-delayed-read');
          releaseRead();
          await browserExpect(dialog.getByRole('status')).toContainText('Complete');
          await browserExpect(dialog.getByRole('alert')).toHaveCount(0);
          await dialog.getByRole('button', { name: 'Refresh receipt' }).click();
          await browserExpect(dialog.getByRole('button', { name: 'Refresh receipt' })).toBeEnabled();
          await browserExpect(retry).toHaveCount(0);
          await browserExpect(dialog.getByRole('button', { name: 'Start another adjustment' })).toHaveCount(0);
          await browserExpect(page.locator('html')).toHaveAttribute('data-refresh-count', '1');
          await capture(page, surface, 'confirmation-closure-authorized-receipt');
          const submissions = calls.filter(call => call.action === 'submit');
          expect(submissions[1].input).toEqual(submissions[0].input);
          expect(acceptedSubmissions).toHaveLength(1);
          const { submissionKey } = submissions[0].input as AdjustmentSubmission;
          expect(calls.filter(call => call.action === 'read').map(call => call.input)).toEqual(Array(4).fill({
            invoiceId: source.invoiceId, submissionKey,
            ...(surface === 'collections' && { transactionReference: 'txn-500' }),
          }));
          await page.keyboard.press('Escape');
          await browserExpect(page.getByRole('button', { name: 'Refund or issue credit', exact: true })).toHaveCount(0);
          await page.reload();
          const saved = await open(page, 'Adjustment receipt');
          await browserExpect(saved.getByRole('status')).toContainText('Complete');
        } finally { releaseRead(); }
      } finally { releaseSubmit(); }
    } finally { await page.close(); }
  });

  it.each(['eligibility refresh', 'restored preview'] as const)('closes draft recovery during %s', async stage => {
    const fixture = await mount({ surface, behavior: ['timeout'] });
    const { page, calls, acceptedSubmissions } = fixture;
    try {
      const dialog = await open(page);
      await fillCustom(page, 'refund', 100);
      await dialog.getByRole('button', { name: 'Preview adjustment' }).click();
      await dialog.getByRole('button', { name: 'Confirm adjustment', exact: true }).click();
      await browserExpect(dialog.getByRole('alert')).toContainText('No confirmation');
      const release = stage === 'restored preview' ? fixture.holdDiscovery() : undefined;
      try {
        if (!release) fixture.closeAdmission();
        await dialog.getByRole('button', { name: 'Re-enter adjustment details' }).click();
        if (release) {
          await expect.poll(() => calls.filter(call => call.action === surface).length).toBe(3);
          fixture.closeAdmission();
          release();
        }
        await browserExpect(dialog.getByRole('alert')).toHaveText('AlgaPay adjustments are disabled for this account.');
        await browserExpect(dialog.getByRole('button', { name: /Preview adjustment|Confirm adjustment|Retry same submission|Re-enter adjustment details/ })).toHaveCount(0);
        await browserExpect(dialog.getByRole('button', { name: 'Refresh receipt' })).toBeEnabled();
        await page.keyboard.press('Escape');
        await browserExpect(page.getByRole('button', { name: 'Refund or issue credit', exact: true })).toHaveCount(0);
        await browserExpect(page.getByRole('button', { name: surface === 'invoice' ? 'Issue refund' : 'Refund', exact: true })).toBeVisible();
        expect(calls.filter(call => call.action === 'submit')).toHaveLength(1);
        expect(acceptedSubmissions).toHaveLength(0);
      } finally { release?.(); }
    } finally { await page.close(); }
  });

  it('closes on a parent eligibility refresh and discards an in-flight preview', async () => {
    const { page, calls, holdQuote, closeAdmission } = await mount({ surface });
    try {
      const dialog = await open(page);
      await fillCustom(page, 'refund', 100);
      const release = holdQuote();
      try {
        await dialog.getByRole('button', { name: 'Preview adjustment' }).click();
        await expect.poll(() => calls.filter(call => call.action === 'quote').length).toBe(1);
        closeAdmission();
        await page.evaluate(() => dispatchEvent(new Event('fixture-parent-refresh')));
        await browserExpect(dialog.getByRole('alert')).toHaveText('AlgaPay adjustments are disabled for this account.');
        const quote = page.waitForResponse(response => response.url().endsWith('/action/quote'));
        release();
        await (await quote).finished();
        await browserExpect(dialog.getByRole('button', { name: /Preview adjustment|Confirm adjustment|Retry payment eligibility check/ })).toHaveCount(0);
        await page.keyboard.press('Escape');
        await browserExpect(page.getByRole('button', { name: 'Refund or issue credit', exact: true })).toHaveCount(0);
        expect(calls.filter(call => call.action === 'submit')).toHaveLength(0);
      } finally { release(); }
    } finally { await page.close(); }
  });

  it('keeps a completed receipt readable when starting another adjustment encounters closure', async () => {
    const fixture = await mount({ surface });
    const { page, calls, acceptedSubmissions } = fixture;
    try {
      const dialog = await open(page);
      await fillCustom(page, 'refund', 100);
      await dialog.getByRole('button', { name: 'Preview adjustment' }).click();
      fixture.resolveLegs('succeeded', 'reserved');
      await dialog.getByRole('button', { name: 'Confirm adjustment', exact: true }).click();
      await browserExpect(dialog.getByRole('status')).toContainText('Complete');
      fixture.closeAdmission();
      const start = dialog.getByRole('button', { name: 'Start another adjustment' });
      await start.click();
      await browserExpect(dialog.getByRole('alert')).toHaveText('AlgaPay adjustments are disabled for this account.');
      await browserExpect(start).toHaveCount(0);
      await dialog.getByRole('button', { name: 'Refresh receipt' }).click();
      await browserExpect(dialog.getByRole('status')).toContainText('Complete');
      await browserExpect(dialog.getByRole('button', { name: 'Refresh receipt' })).toBeEnabled();
      await browserExpect(start).toHaveCount(0);
      expect(calls.filter(call => call.action === 'submit')).toHaveLength(1);
      expect(acceptedSubmissions).toHaveLength(1);
    } finally { await page.close(); }
  });

  describe('reservation and typed discovery repair', () => {
    it.each(['retry wins', 'delayed original wins'] as const)('refreshes payment and saved receipt after reload when %s', async winner => {
      const late = winner === 'delayed original wins';
      const fixture = await mount({ surface, trackPaymentRefresh: true, behavior: late ? ['timeout', 'late-original'] : ['timeout'] });
      const { page, calls, acceptedSubmissions } = fixture;
      const button = (name: string) => page.getByRole('button', { name, exact: true });
      const saved = page.getByRole('button', { name: /^Adjustment receipt · A2B4-C6D8-EC92/ });
      try {
        await open(page);
        await fillCustom(page, 'refund', 100);
        await button('Preview adjustment').click();
        await button('Confirm adjustment').click();
        await browserExpect(page.getByRole('alert')).toContainText('No confirmation');
        expect(acceptedSubmissions).toHaveLength(0);
        await page.reload();
        await browserExpect(saved).toHaveCount(0);
        const dialog = await open(page);
        await browserExpect(dialog.getByRole('status')).toContainText('The outcome is unknown');
        fixture.resolveLegs('succeeded', 'reserved');

        let retry = button('Retry same submission');
        if (late) {
          await button('Refresh receipt').click();
          await button('Re-enter adjustment details').click();
          await fillCustom(page, 'refund', 75);
          await button('Preview adjustment').click();
          retry = button('Confirm adjustment');
        }
        const beforeRetry = calls.length;
        await retry.click();
        const outcome = dialog.getByRole('status').filter({ hasText: 'Complete' });
        await browserExpect(outcome).toContainText('Refund to original payment method · USD 100.00');
        if (late) await browserExpect(outcome).toContainText('An earlier submission was already accepted');
        const [first, second] = calls.filter(call => call.action === 'submit').map(call => call.input as AdjustmentSubmission);
        expect(calls.filter(call => call.action === 'submit')).toHaveLength(2);
        expect(second).toMatchObject({ submissionKey: first.submissionKey, gross: late ? 7500 : 10000, mode: 'refund' });
        expect(acceptedSubmissions).toMatchObject([late ? first : second]);
        await button('Refresh receipt').click();
        await browserExpect(button('Refresh receipt')).toBeEnabled();
        await page.keyboard.press('Escape');
        await browserExpect(dialog).toBeHidden();
        await capture(page, surface, `reload-${late ? 'original' : 'retry'}-wins`);
        await browserExpect(saved).toHaveText(/Refund to original payment method · USD\s100\.00/);
        const payment = surface === 'invoice'
          ? page.getByRole('listitem').filter({ hasText: 'Refund succeeded' })
          : page.getByRole('row').filter({ hasText: 'A2B4-C6D8-EC92' });
        await browserExpect(payment).toContainText(surface === 'invoice' ? /100\.00/ : /Refunded:.*100\.00/);
        await saved.click();
        await browserExpect(page.getByRole('dialog', { name: 'Adjustment receipt' }))
          .toContainText('Refund to original payment method · USD 100.00');
        await page.keyboard.press('Escape');

        // The completed receipt is available from its saved entry. Reopening
        // the adjustment shows a fresh editor without another receipt lookup.
        const reopened = await open(page);
        await browserExpect(reopened.getByRole('radio', { name: modeLabel.refund, exact: true })).toBeChecked();
        await page.keyboard.press('Escape');
        await browserExpect(page.locator('html')).toHaveAttribute('data-refresh-count', '1');
        expect(calls.slice(beforeRetry).filter(call => call.action === 'payment-view')).toHaveLength(1);
        expect(calls.slice(beforeRetry).filter(call => call.action === 'read')).toHaveLength(4);
      } finally { await fixture.close(); }
    });

    describe.each(['initial', 'reopening'] as const)('typed source failure on %s discovery', phase => {
      it.each(['eligible', 'closed', 'denied', 'out of scope'] as const)('retries and recovers to %s', async target => {
        const german = target === 'eligible';
        const fixture = await mount({
          surface, locale: german ? 'de' : 'en', failInitialDiscovery: phase === 'initial' ? 'typed' : undefined,
        });
        const { page, calls } = fixture;
        const title = german ? 'Rückerstattung oder Kontoguthaben' : 'Refund or issue credit';
        const action = page.getByRole('button', { name: title, exact: true });
        const legacy = page.getByRole('button', { name: surface === 'invoice' ? 'Issue refund' : 'Refund', exact: true });
        const retry = page.getByRole('button', { name: german ? 'Zahlung erneut prüfen' : 'Retry payment eligibility check' });
        try {
          if (phase === 'reopening') {
            await browserExpect(action).toBeVisible();
            fixture.failDiscovery('typed');
            await action.click();
          }
          await capture(page, surface, `typed-discovery-${phase}-${target.replaceAll(' ', '-')}`);
          await browserExpect(page.getByRole('alert')).toHaveText(german
            ? 'Die Zahlung konnte nicht auf ihre Eignung geprüft werden.'
            : 'Payment eligibility could not be checked.');
          await browserExpect(action).toHaveCount(0);
          await browserExpect(legacy).toHaveCount(0);
          await browserExpect(page.getByRole('dialog')).toHaveCount(0);
          if (target === 'closed') fixture.closeAdmission();
          if (target === 'denied') fixture.denyDiscovery();
          if (target === 'out of scope') fixture.removeOriginalSettlement();
          await retry.focus();
          await page.keyboard.press('Enter');
          await browserExpect(page.getByRole('alert')).toHaveCount(0);
          if (target === 'eligible') {
            await action.click();
            await browserExpect(page.getByRole('dialog', { name: title })).toContainText('A2B4-C6D8-EC92');
          } else if (target === 'closed') {
            await legacy.click();
            const dialog = page.getByRole('dialog', { name: 'Issue AlgaPay refund' });
            await browserExpect(dialog).toContainText('A2B4-C6D8-EC92');
            await dialog.getByLabel('Reason (audited)').fill('Fixture legacy refund');
            await dialog.getByRole('button', { name: 'Confirm refund' }).click();
            await browserExpect(dialog).toBeHidden();
            expect(calls.find(call => call.action === 'legacy')?.input).toMatchObject({
              invoiceId: source.invoiceId, paymentId: 'payment-500', transactionId: 'txn-500',
            });
          } else {
            await browserExpect(page.getByRole('status').filter({ hasText: 'Checking payment eligibility' })).toHaveCount(0);
            await browserExpect(action).toHaveCount(0);
            await browserExpect(legacy).toHaveCount(0);
            await browserExpect(page.getByRole('dialog')).toHaveCount(0);
          }
          expect(calls.filter(call => call.action === surface)).toHaveLength((phase === 'initial' ? 2 : 3) + Number(target === 'eligible'));
        } finally { await fixture.close(); }
      });
    });
  });

  it.each(['off', 'unresolved', 'closed'] as const)('preserves legacy behavior with flag/admission %s', async gate => {
    const { page, calls } = await mount(gate === 'closed' ? { surface, admission: gate } : { surface, flag: gate });
    try {
      const legacy = page.getByRole('button', { name: surface === 'invoice' ? 'Issue refund' : 'Refund', exact: true });
      if (surface === 'invoice' && gate === 'off') {
        await browserExpect(legacy).toHaveCount(0);
      } else {
        await browserExpect(legacy).toBeVisible();
        await legacy.click();
        await browserExpect(page.getByRole('dialog', { name: 'Issue AlgaPay refund' })).toBeVisible();
        if (gate === 'closed') await capture(page, surface, 'legacy-refund');
      }
      await browserExpect(page.getByRole('button', { name: 'Refund or issue credit' })).toHaveCount(0);
      expect(calls.map(call => call.action)).toEqual(gate === 'closed' ? [surface] : []);
    } finally { await page.close(); }
  });

  it.each(['closed', 'closed without refund permission', 'denied', 'admitted'] as const)('repair: retries initial discovery with admission %s', async admission => {
    const { page, calls, holdDiscovery } = await mount({
      surface, failInitialDiscovery: true,
      admission: admission === 'admitted' ? undefined : admission === 'denied' ? 'denied' : 'closed',
      legacy: admission === 'denied' || admission === 'closed without refund permission' ? 'denied' : undefined,
    });
    try {
      const legacy = page.getByRole('button', { name: surface === 'invoice' ? 'Issue refund' : 'Refund', exact: true });
      const adjustment = page.getByRole('button', { name: 'Refund or issue credit', exact: true });
      const retry = page.getByRole('button', { name: 'Retry payment eligibility check' });
      await browserExpect(page.getByRole('alert')).toContainText('Payment eligibility could not be checked');
      await browserExpect(legacy).toHaveCount(0);
      await browserExpect(adjustment).toHaveCount(0);
      await capture(page, surface, 'initial-discovery-failure');
      const release = holdDiscovery();
      try {
        await retry.focus();
        await page.keyboard.press('Enter');
        if (admission === 'admitted') {
          await browserExpect(retry).toBeDisabled();
          await page.keyboard.press('Enter');
          expect(calls.filter(call => call.action === surface)).toHaveLength(2);
        }
      } finally { release(); }
      await browserExpect(retry).toHaveCount(0);
      if (admission === 'closed') {
        await legacy.click();
        const dialog = page.getByRole('dialog', { name: 'Issue AlgaPay refund' });
        await browserExpect(dialog).toContainText('A2B4-C6D8-EC92');
        await dialog.getByLabel('Reason (audited)').fill('Fixture refund after discovery retry');
        await dialog.getByRole('button', { name: 'Confirm refund' }).click();
        await browserExpect(dialog).toBeHidden();
        expect(calls.find(call => call.action === 'legacy')?.input).toMatchObject({
          invoiceId: source.invoiceId, paymentId: 'payment-500', transactionId: 'txn-500',
        });
      } else if (admission === 'admitted') {
        await adjustment.click();
        await browserExpect(page.getByRole('dialog')).toContainText('A2B4-C6D8-EC92');
      } else {
        await browserExpect(adjustment).toHaveCount(0);
        await browserExpect(legacy).toHaveCount(0);
      }
      expect(calls.filter(call => call.action === surface).map(call => call.input)).toEqual(
        Array(admission === 'admitted' ? 3 : 2).fill(surface === 'invoice' ? { invoiceId: source.invoiceId }
          : { invoiceId: source.invoiceId, transactionReference: 'txn-500' }),
      );
    } finally { await page.close(); }
  });

  it('repair: retains completed receipts after cancelling and completing another draft', async () => {
    const { page, calls, acceptedSubmissions, resolveLegs, setRemaining, failDiscovery } = await mount({ surface });
    const saved = (amount: string) => page.getByRole('button', { name: new RegExp(`^Adjustment receipt.*${amount}`) });
    const submit = async (mode: 'split' | 'credit', amount: number, cash?: number, credit?: number) => {
      await fillCustom(page, mode, amount, cash, credit);
      await page.getByRole('button', { name: 'Preview adjustment' }).click();
      await page.getByRole('button', { name: 'Confirm adjustment' }).click();
      await browserExpect(page.getByRole('dialog').getByText(/^Complete ·/)).toBeVisible();
    };
    const reopenReceipt = async (gross: string, mode: string, amounts: string[]) => {
      await saved(gross).click();
      const dialog = page.getByRole('dialog', { name: 'Adjustment receipt' });
      for (const detail of ['A2B4-C6D8-EC92', `${mode} · USD ${gross}`, 'Complete', ...amounts]) {
        await browserExpect(dialog).toContainText(detail);
      }
      await capture(page, surface, `retained-receipt-${gross}`);
      await page.keyboard.press('Escape');
    };
    try {
      resolveLegs('succeeded', 'succeeded');
      const dialog = await open(page);
      await submit('split', 150, 100, 50);
      const [first] = acceptedSubmissions;
      expect(first).toMatchObject({ source, gross: 15000, cash: 10000, futureCredit: 5000, mode: 'split' });
      setRemaining(35000);
      await dialog.getByRole('button', { name: 'Start another adjustment' }).click();
      await browserExpect(dialog.getByRole('radio', { name: modeLabel.refund, exact: true })).toBeChecked();
      await page.keyboard.press('Escape');
      const beforeReload = calls.length;
      await page.reload();
      await reopenReceipt('150.00', modeLabel.split, ['USD 100.00', 'USD 50.00']);
      expect(calls.slice(beforeReload).some(call => call.action === 'read'
        && (call.input as { submissionKey: string }).submissionKey === first.submissionKey)).toBe(true);
      expect(calls.filter(call => ['submit', 'legacy'].includes(call.action))).toHaveLength(1);
      await open(page);
      await submit('credit', 25);
      expect(acceptedSubmissions).toHaveLength(2);
      expect(acceptedSubmissions[1].submissionKey).not.toBe(first.submissionKey);
      expect(acceptedSubmissions[1]).toMatchObject({ source, gross: 2500, cash: 0, futureCredit: 2500, mode: 'credit' });
      failDiscovery();
      await page.reload();
      await browserExpect(page.getByRole('button', { name: 'Retry payment eligibility check' })).toBeVisible();
      await reopenReceipt('150.00', modeLabel.split, ['USD 100.00', 'USD 50.00']);
      await reopenReceipt('25.00', modeLabel.credit, []);
    } finally { await page.close(); }
  });

  it.each(['split', 'repayment'] as const)('repair: discloses an uncertain %s before retry', async mode => {
    const { page, calls, acceptedSubmissions, acceptSubmission } = await mount({
      surface, behavior: ['timeout'], paid: 30000,
    });
    const repayment = mode === 'repayment';
    const gross = repayment ? 75 : 150;
    try {
      await open(page);
      await fillCustom(page, mode, gross, repayment ? undefined : 100, repayment ? undefined : 50);
      await page.getByRole('button', { name: 'Preview adjustment' }).click();
      await page.getByRole('button', { name: repayment ? 'Confirm refund and repayment request' : 'Confirm adjustment' }).click();
      await browserExpect(page.getByRole('alert')).toContainText('No confirmation');
      await page.reload();
      const dialog = await open(page);
      const request = dialog.getByRole('region', { name: 'Original adjustment request' });
      await browserExpect(request).toContainText(modeLabel[mode]);
      await browserExpect(request).toContainText('A2B4-C6D8-EC92');
      await browserExpect(request).toContainText(`USD ${gross}.00`);
      if (!repayment) await browserExpect(request).not.toContainText('USD 300.00');
      if (repayment) {
        await browserExpect(request.getByText(/customer will owe/)).toContainText('USD 275.00');
      } else {
        await browserExpect(request).toContainText('USD 100.00');
        await browserExpect(request).toContainText('USD 50.00');
      }
      const retry = dialog.getByRole('button', { name: repayment ? 'Confirm retry of refund and repayment request' : 'Retry same submission' });
      await browserExpect(retry).toHaveAccessibleDescription(/A2B4-C6D8-EC92.*USD/);
      await capture(page, surface, `uncertain-${mode}-before-retry`);
      expect(calls.filter(call => call.action === 'submit')).toHaveLength(1);
      if (repayment) acceptSubmission();
      await retry.focus();
      await page.keyboard.press('Enter');
      await browserExpect(dialog.getByText(/^Pending fulfillment ·/)).toBeVisible();
      await browserExpect(retry).toHaveCount(0);
      const submissions = calls.filter(call => call.action === 'submit');
      expect(submissions).toHaveLength(repayment ? 1 : 2);
      if (!repayment) expect(submissions[1].input).toEqual(submissions[0].input);
      expect(acceptedSubmissions).toHaveLength(1);
    } finally { await page.close(); }
  });

  it.each(['reviewed', 'legacy', 'unreadable'] as const)('repair: handles %s repayment details in French', async storage => {
    const messages = localeResources.fr[1].payments.adjustments;
    const { page, calls } = await mount({ surface, locale: 'fr', behavior: ['timeout'] });
    try {
      const dialog = await open(page, messages.title);
      await dialog.getByRole('radio', { name: messages.mode.repayment, exact: true }).check();
      await dialog.getByLabel(messages.gross, { exact: true }).fill('75');
      await dialog.getByRole('textbox', { name: messages.reason, exact: true }).fill('Remboursement approuvé');
      await dialog.getByRole('button', { name: messages.preview, exact: true }).click();
      await dialog.getByRole('button', { name: messages.confirmRepayment, exact: true }).click();
      await browserExpect(dialog.getByRole('alert')).toContainText(messages.uncertain);
      const original = calls.find(call => call.action === 'submit')!.input as AdjustmentSubmission;
      if (storage !== 'reviewed') {
        await page.evaluate(({ storage, submissionKey }) => {
          const location = Object.keys(sessionStorage).find(key => key.endsWith(submissionKey))!;
          const { payload } = JSON.parse(sessionStorage.getItem(location)!);
          sessionStorage.setItem(location, JSON.stringify(storage === 'legacy' ? payload : { submissionKey }));
        }, { storage, submissionKey: original.submissionKey });
      }
      await page.reload();
      await open(page, messages.title);
      const retry = dialog.getByRole('button', { name: messages.retryRepayment, exact: true });
      const request = dialog.getByRole('region', { name: messages.retryRequest, exact: true });
      const amount = formatExactCurrencyFromMinorUnits(7500, 'USD', 'fr-FR');
      const due = messages.repaymentDue.replace('{{due}}', amount).replace('{{currency}}', 'USD');
      if (storage === 'unreadable') {
        await browserExpect(retry).toHaveCount(0);
        await browserExpect(request).toHaveCount(0);
        await dialog.getByRole('button', { name: messages.recoverDraft, exact: true }).click();
        await browserExpect(dialog.getByRole('status').filter({ hasText: messages.recoveryUsesOriginalKey })).toBeVisible();
        await dialog.getByRole('radio', { name: messages.mode.repayment, exact: true }).check();
        await dialog.getByLabel(messages.gross, { exact: true }).fill('75');
        await dialog.getByRole('textbox', { name: messages.reason, exact: true }).fill('Remboursement approuvé');
        await dialog.getByRole('button', { name: messages.preview, exact: true }).click();
        await dialog.getByRole('button', { name: messages.confirmRepayment, exact: true }).click();
      } else {
        await browserExpect(dialog.getByRole('status').filter({ hasText: messages.awaitingReceipt })).toBeVisible();
        await browserExpect(request).toContainText(amount);
        await browserExpect(request).toContainText(messages.repaymentWarning);
        if (storage === 'reviewed') await browserExpect(request).toContainText(due);
        else await browserExpect(request).not.toContainText(due);
        await browserExpect(retry).toHaveAccessibleDescription(new RegExp(messages.mode.repayment));
        await capture(page, surface, `fr-uncertain-repayment-${storage}`);
        await dialog.getByRole('button', { name: messages.refreshReceipt, exact: true }).focus();
        await page.keyboard.press('Tab');
        await browserExpect(retry).toBeFocused();
        await page.keyboard.press('Enter');
      }
      await browserExpect(dialog.getByRole('status').filter({ hasText: messages.outcome.pending })).toBeVisible();
      expect(calls.filter(call => call.action === 'submit').map(call => call.input)).toEqual([original, original]);
    } finally { await page.close(); }
  });

  it('identifies and refunds the second of two identical payments with admission closed', async () => {
    const { page, calls } = await mount({ surface, admission: 'closed', multiple: true, matching: true });
    try {
      const first = 'A2B4-C6D8-EC92';
      const second = 'AC05-2346-E002';
      const row = (reference: string) => page.getByRole(surface === 'invoice' ? 'listitem' : 'row')
        .filter({ has: page.getByText(`Payment reference ${reference}`, { exact: true }) });
      await browserExpect(row(first)).toContainText('$150.00');
      await browserExpect(row(second)).toContainText('$150.00');
      await browserExpect(row(first)).toContainText('Dec 20, 2026');
      await browserExpect(row(second)).toContainText('Dec 20, 2026');
      await browserExpect(page.getByRole('button', { name: 'Refund or issue credit' })).toHaveCount(0);
      await capture(page, surface, 'legacy-identical-payment-rows');

      const legacy = surface === 'invoice'
        ? page.getByRole('button', { name: 'Issue refund', exact: true })
        : row(second).getByRole('button', { name: 'Refund', exact: true });
      await legacy.click();
      const dialog = page.getByRole('dialog', { name: 'Issue AlgaPay refund' });
      if (surface === 'invoice') {
        await dialog.getByRole('combobox', { name: 'Settled payment' }).click();
        await browserExpect(page.getByRole('option', { name: new RegExp(first) })).toBeVisible();
        await page.getByRole('option', { name: new RegExp(second) }).click();
      }
      await browserExpect(dialog.getByText(`Reference: ${second}`, { exact: true })).toBeVisible();
      await browserExpect(dialog.getByText('Original payment: $150.00', { exact: true })).toBeVisible();
      await capture(page, surface, 'legacy-identical-second-payment');
      await dialog.getByLabel('Reason (audited)').fill('Fixture refund against the second payment');
      await dialog.getByRole('button', { name: 'Confirm refund' }).click();
      await browserExpect(dialog).toBeHidden();
      expect(calls.filter(call => call.action === 'legacy')).toEqual([{
        action: 'legacy',
        input: {
          invoiceId: source.invoiceId, paymentId: 'payment-other', transactionId: 'txn-other',
          amountMinor: 15000, reason: 'Fixture refund against the second payment',
        },
      }]);
    } finally { await page.close(); }
  });

  it.each([
    { modes: ['credit'], enabled: ['credit'] },
    { modes: ['refund', 'repayment'], enabled: ['refund', 'repayment'] },
    { modes: ['refund', 'credit', 'split', 'repayment'], enabled: ['refund', 'credit', 'split', 'repayment'] },
  ] as const)('offers precisely the authorized choices $modes', async ({ modes, enabled }) => {
    const { page } = await mount({ surface, modes: [...modes], legacy: 'denied' });
    try {
      const dialog = await open(page);
      for (const [mode, label] of Object.entries(modeLabel)) {
        const radio = dialog.getByRole('radio', { name: label, exact: true });
        if ((enabled as readonly string[]).includes(mode)) await browserExpect(radio).toBeEnabled();
        else await browserExpect(radio).toBeDisabled();
      }
      await browserExpect(dialog.getByRole('radio', { name: modes[0] === 'credit' ? modeLabel.credit : modeLabel.refund })).toBeChecked();
      if (modes.length < 4) await browserExpect(dialog.getByText(/Ask a billing administrator/).first()).toBeVisible();
      if (modes.length === 1) await capture(page, surface, 'credit-permissions');
    } finally { await page.close(); }
  });

  it('keeps denied sources out of the editor', async () => {
    const { page, calls } = await mount({ surface, admission: 'denied', legacy: 'denied' });
    try {
      await expect.poll(() => calls.length).toBe(1);
      await browserExpect(page.getByRole('button', { name: 'Refund or issue credit' })).toHaveCount(0);
    } finally { await page.close(); }
  });

  it.each([
    ['refund', 500, 500, 500, 0, 0, 500],
    ['refund', 100, 100, 100, 0, 0, 500],
    ['credit', 150, 0, 0, 150, 0, 500],
    ['split', 150, 100, 100, 50, 0, 500],
    ['repayment', 75, 75, 0, 0, 75, 500],
    ['refund', 100, 100, 100, 0, 200, 300],
    ['repayment', 100, 100, 0, 0, 300, 300],
  ] as const)('projects %s %i from the authoritative quote', async (mode, gross, cash, offset, credit, due, paid) => {
    const { page, calls, acceptedSubmissions } = await mount({ surface, paid: paid * 100, manualCredit: mode === 'credit' });
    try {
      await open(page);
      await fillCustom(page, mode, gross, mode === 'split' ? cash : undefined, mode === 'split' ? credit : undefined);
      await page.getByLabel('Private staff notes').fill('Approved by billing');
      await page.getByLabel('Customer-facing text').fill('Service adjustment');
      await page.getByRole('button', { name: 'Preview adjustment' }).click();
      const dollars = (amount: number) => `USD ${amount.toFixed(2)}`;
      await expectAmount(page, 'Original invoice gross', 'USD 500.00');
      await expectAmount(page, 'Original payment', dollars(paid));
      await expectAmount(page, 'Prior adjustments on this allocation', dollars(0));
      await expectAmount(page, 'Pending reservations on this allocation', dollars(0));
      await expectAmount(page, 'Remaining eligibility before this adjustment', dollars(paid));
      await expectAmount(page, 'Cash returned to original method', dollars(cash));
      await expectAmount(page, 'Immediate price correction on this invoice', dollars(offset));
      await expectAmount(page, 'New non-expiring account credit', dollars(credit));
      await expectAmount(page, 'Resulting amount due', dollars(due));
      await expectAmount(page, 'Resulting net payment', dollars(paid - cash));
      expect(calls.filter(call => call.action === 'submit')).toHaveLength(0);
      const dialog = page.getByRole('dialog');
      const confirmation = dialog.getByRole('button', {
        name: mode === 'repayment' ? 'Confirm refund and repayment request' : 'Confirm adjustment',
        exact: true,
      });
      if (mode === 'repayment') {
        await browserExpect(dialog.getByRole('region', { name: 'Repayment', exact: true }).getByRole('radio')).toBeChecked();
        await browserExpect(dialog.getByRole('status').filter({ hasText: /customer will owe/ })).toContainText(dollars(due));
      }
      if (mode === 'credit') {
        await browserExpect(dialog.getByText(/Authorized staff apply account credit manually/)).toBeVisible();
      }
      await browserExpect(confirmation).toHaveAccessibleDescription(new RegExp(mode === 'repayment'
        ? `Confirm in USD.*${cash.toFixed(2)}.*${due.toFixed(2)}`
        : `Confirm in USD.*${cash.toFixed(2)}.*${offset.toFixed(2)}.*${credit.toFixed(2)}`));
      await capture(page, surface, `${mode}-${gross}-paid-${paid}-preview`);
      await confirmation.click();
      const receipt = dialog.getByRole('status').filter({ hasText: 'Pending fulfillment' });
      await browserExpect(receipt).toContainText(`${modeLabel[mode]} · ${dollars(gross)}`);
      await browserExpect(receipt).toContainText('Delivery status unavailable');
      const payload = calls.find(call => call.action === 'submit')?.input;
      expect(payload).toMatchObject({
        source, cash: cash * 100, futureCredit: credit * 100, gross: gross * 100, mode,
        reason: 'Approved service adjustment', staffNotes: 'Approved by billing', clientSafeText: 'Service adjustment',
      });
      if (mode === 'repayment') expect(payload).not.toHaveProperty('selection');
      else expect(payload).toMatchObject({ selection: { kind: 'custom' } });
      expect(acceptedSubmissions).toEqual([{ ...payload as AdjustmentSubmission, adjustmentId: expect.any(String) }]);
      await capture(page, surface, `${mode}-${gross}-paid-${paid}-receipt`);
    } finally { await page.close(); }
  });

  it('shows disabled remedies and validates custom mapping, amount precision, and split totals', async () => {
    const { page, setMapping } = await mount({ surface, blockCash: true });
    try {
      const dialog = await open(page);
      await browserExpect(dialog.getByRole('radio', { name: modeLabel.refund })).toBeDisabled();
      await browserExpect(dialog.getByText(/Enable refunds/).first()).toBeVisible();
      await capture(page, surface, 'disabled-remedy');
      await fillCustom(page, 'credit', 0.001);
      await page.getByRole('button', { name: 'Preview adjustment' }).click();
      await browserExpect(dialog.getByRole('alert')).toContainText('positive amount');
      await page.getByLabel('Adjustment gross amount').fill('150');
      setMapping(false);
      await page.getByRole('button', { name: 'Preview adjustment' }).click();
      await browserExpect(dialog.getByRole('alert')).toContainText('revenue and tax mappings');
      await browserExpect(dialog.getByRole('button', { name: 'Confirm adjustment' })).toHaveCount(0);
    } finally { await page.close(); }

    const split = await mount({ surface });
    try {
      const dialog = await open(split.page);
      await fillCustom(split.page, 'split', 150, 100, 49);
      await split.page.getByRole('button', { name: 'Preview adjustment' }).click();
      await browserExpect(dialog.getByRole('alert')).toContainText('add up');
      await split.page.getByLabel('Account credit', { exact: true }).fill('0');
      await split.page.getByRole('button', { name: 'Preview adjustment' }).click();
      await browserExpect(dialog.getByRole('alert')).toContainText('two positive amounts');
    } finally { await split.page.close(); }
  });

  it('selects whole lines, quantities and partial gross and ignores an obsolete preview', async () => {
    const { page, calls, holdQuote, consumeEligibility, acceptedSubmissions } = await mount({ surface });
    try {
      await open(page);
      await page.getByLabel('Reason for adjustment').fill('Service adjustment');
      const line = page.getByRole('combobox', { name: 'Adjustment for Managed services' });
      const changeLine = async (option: string) => {
        await line.click();
        await page.getByRole('option', { name: option, exact: true }).click();
      };
      await changeLine('Whole remaining line');
      await page.getByRole('button', { name: 'Preview adjustment' }).click();
      await expectAmount(page, 'Cash returned to original method', 'USD 500.00');
      await changeLine('Partial quantity');
      await page.getByLabel('Quantity to adjust').fill('1.5');
      const release = holdQuote();
      await page.getByRole('button', { name: 'Preview adjustment' }).click();
      await expect.poll(() => calls.filter(call => call.action === 'quote').length).toBe(2);
      consumeEligibility({ blockCash: false });
      await changeLine('Partial gross amount');
      await page.getByLabel('Line gross amount').fill('100');
      await page.getByRole('button', { name: 'Preview adjustment' }).click();
      await expectAmount(page, 'Cash returned to original method', 'USD 100.00');
      const obsolete = page.waitForResponse(response => response.url().endsWith('/action/quote'));
      release();
      await (await obsolete).finished();
      await browserExpect(page.getByText(/150\.00 remaining · Quantity 1\.5/)).toBeVisible();
      await expectAmount(page, 'Cash returned to original method', 'USD 100.00');
      await changeLine('Partial quantity');
      await page.getByLabel('Quantity to adjust').fill('1.5');
      await page.getByRole('button', { name: 'Preview adjustment' }).click();
      await expectAmount(page, 'Cash returned to original method', 'USD 150.00');
      await browserExpect(page.getByText('Tax component 1 · USD 15.00')).toBeVisible();
      await browserExpect(page.getByText(/Account credit applies automatically/)).toBeVisible();
      await capture(page, surface, 'partial-quantity-preview');
      await page.getByRole('button', { name: 'Confirm adjustment' }).click();
      await browserExpect(page.getByText('Pending fulfillment')).toBeVisible();
      expect(acceptedSubmissions).toMatchObject([{
        source, gross: 15000, cash: 15000,
        selection: { kind: 'lines', lines: [{ lineId: sourceLine.lineId, kind: 'quantity', quantity: '1.5' }] },
      }]);
    } finally { await page.close(); }
  });

  it('requires renewed confirmation for a stale quote and recovers a lost response on reload', async () => {
    const { page, calls, resolveLegs, setRemaining, acceptedSubmissions } = await mount({ surface, behavior: ['stale', 'lost'] });
    try {
      await open(page);
      await fillCustom(page, 'split', 150, 100, 50);
      await page.getByRole('button', { name: 'Preview adjustment' }).click();
      const confirm = page.getByRole('button', { name: 'Confirm adjustment' });
      await confirm.evaluate((button: HTMLButtonElement) => { button.click(); button.click(); });
      await browserExpect(page.getByRole('alert')).toContainText('quote has changed');
      await browserExpect(confirm).toBeVisible();
      const dialog = page.getByRole('dialog');
      await browserExpect(dialog.getByRole('status').filter({ hasText: 'Recovery uses the original submission key' })).toBeVisible();
      expect(await dialog.ariaSnapshot()).not.toMatch(/The outcome is unknown|Checking the submission|Refresh receipt|Refresh it/);
      await capture(page, surface, 'stale-reconfirm');
      expect(calls.filter(call => call.action === 'submit')).toHaveLength(1);
      await confirm.click();
      await browserExpect(page.getByText('Pending fulfillment')).toBeVisible();
      const [first, second] = calls.filter(call => call.action === 'submit').map(call => call.input as AdjustmentSubmission);
      expect(second.expectedQuoteRevision).not.toBe(first.expectedQuoteRevision);
      expect(second.submissionKey).toBe(first.submissionKey);
      expect(acceptedSubmissions).toMatchObject([second]);
      await page.reload();
      const receipt = await open(page);
      await browserExpect(receipt.getByRole('status').filter({ hasText: 'Pending fulfillment' })).toBeVisible();
      await capture(page, surface, 'stale-lost-receipt-reload');
      resolveLegs('failed', 'succeeded');
      await receipt.getByRole('button', { name: 'Refresh receipt' }).click();
      await browserExpect(receipt.getByRole('status')).toContainText('Partially complete');
      await browserExpect(receipt.getByRole('status')).toContainText('AlgaPay confirmed the refund failed');
      await browserExpect(receipt.getByRole('status')).toContainText('Credit issued');
      await browserExpect(receipt.getByRole('link', { name: 'View credit note' })).toBeVisible();
      resolveLegs('succeeded', 'succeeded');
      await receipt.getByRole('button', { name: 'Refresh receipt' }).click();
      await browserExpect(receipt.getByRole('status')).toContainText('Complete');
      await browserExpect(receipt.getByRole('status')).toContainText('Cash returned');
      setRemaining(35000);
      await receipt.getByRole('button', { name: 'Start another adjustment' }).click();
      await browserExpect(receipt.getByText(/350\.00\s+remaining/)).toBeVisible();
      expect(calls.filter(call => call.action === surface).at(-1)?.input)
        .toEqual(surface === 'collections' ? { invoiceId: source.invoiceId, transactionReference: 'txn-500' }
          : { invoiceId: source.invoiceId });
    } finally { await page.close(); }
  });

  it('refreshes eligibility on the first successful preview after external consumption', async () => {
    const { page, calls, consumeEligibility, acceptedSubmissions } = await mount({ surface });
    try {
      const dialog = await open(page);
      const chooseLine = async (option: string) => {
        await dialog.getByRole('combobox', { name: 'Adjustment for Managed services' }).click();
        await page.getByRole('option', { name: option, exact: true }).click();
      };
      const discoveryCount = calls.filter(call => call.action === surface).length;
      await browserExpect(dialog.getByText(/500\.00 remaining · Quantity 5/)).toBeVisible();
      await browserExpect(dialog.getByText(/Up to .*500\.00 eligible/)).toBeVisible();

      consumeEligibility({ blockCash: false });
      await chooseLine('Partial quantity');
      const quantity = dialog.getByLabel('Quantity to adjust');
      const reason = dialog.getByLabel('Reason for adjustment');
      const preview = dialog.getByRole('button', { name: 'Preview adjustment', exact: true });
      const confirm = dialog.getByRole('button', { name: 'Confirm adjustment', exact: true });
      await reason.fill('Approved line adjustment');
      await quantity.fill('1');
      await preview.click();

      await expectAmount(page, 'Cash returned to original method', 'USD 100.00');
      await expectAmount(page, 'Remaining eligibility before this adjustment', 'USD 150.00');
      await browserExpect(confirm).toBeEnabled();
      expect(calls.filter(call => call.action === 'quote')).toHaveLength(1);
      expect(calls.filter(call => call.action === surface)).toHaveLength(discoveryCount);
      await browserExpect(dialog.getByText(/150\.00 remaining · Quantity 1\.5/)).toBeVisible();
      await browserExpect(dialog.getByText(/Up to .*150\.00 eligible/)).toBeVisible();
      await browserExpect(quantity).toHaveValue('1');
      await browserExpect(reason).toHaveValue('Approved line adjustment');
      await browserExpect(dialog.getByRole('radio', { name: modeLabel.refund, exact: true })).toBeChecked();
      await capture(page, surface, 'successful-preview-refreshed-limits');

      await quantity.fill('1.500001');
      await preview.click();
      await browserExpect(dialog.getByRole('alert')).toContainText('Check the remaining line quantities');
      await browserExpect(confirm).toHaveCount(0);
      await chooseLine('Partial gross amount');
      await dialog.getByLabel('Line gross amount').fill('150.01');
      await preview.click();
      await browserExpect(dialog.getByRole('alert')).toContainText('Check the remaining line quantities');
      await dialog.getByRole('radio', { name: 'Custom gross amount' }).check();
      await dialog.getByLabel('Adjustment gross amount').fill('150.01');
      await preview.click();
      await browserExpect(dialog.getByRole('alert')).toContainText('within the eligible balance');
      expect(calls.filter(call => call.action === 'quote')).toHaveLength(1);

      await dialog.getByRole('radio', { name: 'Original invoice lines' }).check();
      await chooseLine('Partial quantity');
      await quantity.fill('1.5');
      await preview.click();
      await browserExpect(confirm).toHaveAccessibleDescription(/USD.*150\.00/);
      expect(acceptedSubmissions).toHaveLength(0);
      await confirm.click();
      await browserExpect(dialog.getByText('Pending fulfillment')).toBeVisible();
      expect(acceptedSubmissions).toMatchObject([{ mode: 'refund', gross: 15000, reason: 'Approved line adjustment' }]);
    } finally { await page.close(); }
  });

  it('refreshes changed settlement and line limits before allowing another confirmation', async () => {
    const { page, calls, consumeEligibility, acceptedSubmissions } = await mount({ surface, behavior: ['stale'] });
    try {
      const dialog = await open(page);
      await dialog.getByRole('combobox', { name: 'Adjustment for Managed services' }).click();
      await page.getByRole('option', { name: 'Partial quantity' }).click();
      await dialog.getByLabel('Quantity to adjust').fill('2');
      await dialog.getByLabel('Reason for adjustment').fill('Approved line adjustment');
      const preview = dialog.getByRole('button', { name: 'Preview adjustment' });
      const confirm = dialog.getByRole('button', { name: 'Confirm adjustment', exact: true });
      await preview.click();
      await browserExpect(confirm).toHaveAccessibleDescription(/USD.*200\.00/);
      await browserExpect(dialog.getByText(/500\.00 remaining · Quantity 5/)).toBeVisible();

      consumeEligibility();
      await confirm.click();
      await browserExpect(dialog.getByText(/150\.00 remaining · Quantity 1\.5/)).toBeVisible();
      await browserExpect(dialog.getByText(/500\.00 remaining · Quantity 5/)).toHaveCount(0);
      await browserExpect(dialog.getByRole('radio', { name: modeLabel.refund, exact: true })).toBeDisabled();
      await browserExpect(dialog.getByText('Enable refunds on the AlgaPay merchant connection before requesting a refund.').first()).toBeVisible();
      await browserExpect(confirm).toHaveCount(0);

      await dialog.getByRole('radio', { name: modeLabel.credit, exact: true }).check();
      await browserExpect(dialog.getByText(/Up to .*150\.00 eligible/)).toBeVisible();
      await browserExpect(dialog.getByLabel('Quantity to adjust')).toHaveValue('2');
      await browserExpect(dialog.getByLabel('Reason for adjustment')).toHaveValue('Approved line adjustment');
      await preview.click();
      await browserExpect(dialog.getByText(/Check the remaining line quantities and gross amounts/)).toBeVisible();
      await browserExpect(confirm).toHaveCount(0);
      await capture(page, surface, 'stale-changed-eligibility-invalid-quantity');

      await dialog.getByLabel('Quantity to adjust').fill('1');
      await preview.click();
      await browserExpect(confirm).toHaveAccessibleDescription(/USD.*100\.00/);
      await capture(page, surface, 'stale-changed-eligibility-reconfirm');
      expect(acceptedSubmissions).toHaveLength(0);
      await confirm.click();
      await browserExpect(dialog.getByText('Pending fulfillment')).toBeVisible();
      const [first, second] = calls.filter(call => call.action === 'submit').map(call => call.input as AdjustmentSubmission);
      expect(second).toMatchObject({ mode: 'credit', gross: 10000, source });
      expect(second.submissionKey).not.toBe(first.submissionKey);
      expect(acceptedSubmissions).toMatchObject([second]);
      expect(calls.filter(call => call.action === surface).map(call => call.input)).toEqual(Array(3).fill(
        surface === 'collections' ? { invoiceId: source.invoiceId, transactionReference: 'txn-500' }
          : { invoiceId: source.invoiceId },
      ));
    } finally { await page.close(); }
  });

  it('ignores eligibility from a stale refresh after closing and reopening the dialog', async () => {
    const { page, calls, consumeEligibility, holdDiscovery } = await mount({ surface, behavior: ['stale'] });
    try {
      const dialog = await open(page);
      await fillCustom(page, 'refund', 100);
      await dialog.getByRole('button', { name: 'Preview adjustment' }).click();
      const confirm = dialog.getByRole('button', { name: 'Confirm adjustment', exact: true });
      await browserExpect(confirm).toBeVisible();
      const releaseStale = holdDiscovery();
      try {
        await confirm.click();
        await expect.poll(() => calls.filter(call => call.action === surface).length).toBe(3);
        await browserExpect(confirm).toHaveCount(0);
        await browserExpect(dialog.getByRole('button', { name: 'Preview adjustment' })).toHaveCount(0);
        await page.keyboard.press('Escape');
        await browserExpect(dialog).toHaveCount(0);

        consumeEligibility();
        await open(page);
        await dialog.getByRole('button', { name: 'Refresh receipt' }).click();
        await dialog.getByRole('button', { name: 'Re-enter adjustment details' }).click();
        await browserExpect(dialog.getByRole('radio', { name: modeLabel.refund, exact: true })).toBeDisabled();
        const delayed = page.waitForResponse(response => response.url().endsWith(`/action/${surface}`));
        releaseStale();
        await (await delayed).finished();
        await dialog.getByRole('radio', { name: modeLabel.credit, exact: true }).check();
        await browserExpect(dialog.getByText(/Up to .*150\.00 eligible/)).toBeVisible();
        await browserExpect(dialog.getByText(/Up to .*500\.00 eligible/)).toHaveCount(0);
        await browserExpect(dialog.getByRole('radio', { name: modeLabel.refund, exact: true })).toBeDisabled();
        await browserExpect(confirm).toHaveCount(0);
        expect(calls.filter(call => call.action === 'submit')).toHaveLength(1);
      } finally { releaseStale(); }
    } finally { await page.close(); }
  });

  it.each(['removed', 'closed', 'transport failure'])('blocks stale confirmation if discovery is %s and can recover the receipt', async failure => {
    const { page, calls, removeOriginalSettlement, failDiscovery, acceptSubmission } = await mount({
      surface, paid: 50000, multiple: surface === 'invoice', behavior: [failure === 'closed' ? 'stale-then-closed' : 'stale'],
    });
    try {
      await page.getByRole('button', { name: 'Refund or issue credit', exact: true }).first().click();
      const dialog = page.getByRole('dialog', { name: 'Refund or issue credit' });
      await fillCustom(page, 'refund', 100);
      await dialog.getByRole('button', { name: 'Preview adjustment' }).click();
      const confirm = dialog.getByRole('button', { name: 'Confirm adjustment', exact: true });
      await browserExpect(confirm).toBeVisible();
      if (failure === 'removed') removeOriginalSettlement();
      if (failure === 'transport failure') failDiscovery();
      await confirm.click();
      const message = failure === 'removed' ? 'This AlgaPay settlement is unavailable or needs review.'
        : failure === 'closed' ? 'AlgaPay adjustments are disabled for this account.'
          : 'The preview is unavailable. Review the payment details and try again.';
      await browserExpect(dialog.getByRole('alert')).toContainText(message);
      await browserExpect(dialog.getByText('A2B4-C6D8-EC92', { exact: true })).toBeVisible();
      await browserExpect(dialog.getByRole('button', { name: 'Preview adjustment' })).toHaveCount(0);
      await browserExpect(confirm).toHaveCount(0);
      await capture(page, surface, `stale-discovery-${failure.replace(' ', '-')}`);

      // A receipt can become readable after a failed eligibility refresh.
      acceptSubmission();
      await dialog.getByRole('button', { name: 'Refresh receipt' }).click();
      await browserExpect(dialog.getByText('Pending fulfillment')).toBeVisible();
      await browserExpect(dialog.getByRole('alert')).toHaveCount(0);
      expect(calls.filter(call => call.action === 'quote')).toHaveLength(1);
      expect(calls.filter(call => call.action === 'submit')).toHaveLength(1);
    } finally { await page.close(); }
  });

  it('retries only the identical submission after a timeout and reload', async () => {
    const { page, calls } = await mount({ surface, behavior: ['timeout'] });
    try {
      await open(page);
      await fillCustom(page, 'refund', 100);
      await page.getByRole('button', { name: 'Preview adjustment' }).click();
      await page.getByRole('button', { name: 'Confirm adjustment' }).click();
      await browserExpect(page.getByRole('alert')).toContainText('No confirmation');
      await page.reload();
      const dialog = await open(page);
      await browserExpect(dialog.getByRole('status')).toContainText('The outcome is unknown');
      await browserExpect(dialog.getByRole('button', { name: 'Re-enter adjustment details' })).toHaveCount(0);
      await dialog.getByRole('button', { name: 'Refresh receipt' }).click();
      await browserExpect(dialog.getByRole('button', { name: 'Re-enter adjustment details' })).toBeEnabled();
      await dialog.getByRole('button', { name: 'Retry same submission' }).click();
      await browserExpect(page.getByText('Pending fulfillment')).toBeVisible();
      const submissions = calls.filter(call => call.action === 'submit');
      expect(submissions).toHaveLength(2);
      expect(submissions[1].input).toEqual(submissions[0].input);
    } finally { await page.close(); }
  });

  it('restores the reviewed line draft and requotes after a timeout, reload and stale retry', async () => {
    const { page, calls } = await mount({ surface, behavior: ['timeout', 'stale'] });
    try {
      await open(page);
      await page.getByRole('radio', { name: modeLabel.split, exact: true }).check();
      await page.getByRole('combobox', { name: 'Adjustment for Managed services' }).click();
      await page.getByRole('option', { name: 'Partial quantity' }).click();
      await page.getByLabel('Quantity to adjust').fill('1.500001');
      await page.getByLabel('Cash refund', { exact: true }).fill('100');
      await page.getByLabel('Reason for adjustment').fill('Restore the saved draft');
      await page.getByRole('button', { name: 'Preview adjustment' }).click();
      await page.getByRole('button', { name: 'Confirm adjustment' }).click();
      await browserExpect(page.getByRole('alert')).toContainText('No confirmation');
      await page.reload();
      await open(page);
      await page.getByRole('button', { name: 'Retry same submission' }).click();
      await browserExpect(page.getByRole('alert')).toContainText('quote has changed');
      await browserExpect(page.getByRole('radio', { name: modeLabel.split, exact: true })).toBeChecked();
      await browserExpect(page.getByLabel('Quantity to adjust')).toHaveValue('1.500001');
      await browserExpect(page.getByLabel('Cash refund', { exact: true })).toHaveValue('100.00');
      await browserExpect(page.getByLabel('Reason for adjustment')).toHaveValue('Restore the saved draft');
      const confirm = page.getByRole('button', { name: 'Confirm adjustment' });
      await browserExpect(confirm).toBeVisible();
      expect(calls.filter(call => call.action === 'quote')).toHaveLength(2);
      expect(calls.filter(call => call.action === 'submit')).toHaveLength(2);
      await confirm.click();
      await browserExpect(page.getByText('Pending fulfillment')).toBeVisible();
      const submissions = calls.filter(call => call.action === 'submit').map(call => call.input as AdjustmentSubmission);
      expect(submissions[0]).toMatchObject({
        selection: { kind: 'lines', lines: [{ kind: 'quantity', lineId: sourceLine.lineId, quantity: '1.500001' }] },
      });
      expect(submissions[1]).toEqual(submissions[0]);
      expect(submissions[2]).toEqual({ ...submissions[0], expectedQuoteRevision: submissions[2].expectedQuoteRevision });
      expect(submissions[2].expectedQuoteRevision).not.toBe(submissions[0].expectedQuoteRevision);
    } finally { await page.close(); }
  });

  it.each([false, true])('recovers an orphaned locator from a new tab (late original: %s)', async late => {
    const fixture = await mount({ surface, reopenTab: true, behavior: late ? ['timeout', 'late-original'] : ['timeout'] });
    try {
      await open(fixture.page);
      await fillCustom(fixture.page, 'refund', 100);
      await fixture.page.getByRole('button', { name: 'Preview adjustment' }).click();
      await fixture.page.getByRole('button', { name: 'Confirm adjustment' }).click();
      await browserExpect(fixture.page.getByRole('alert')).toContainText('No confirmation');
      const scopeReads = () => fixture.calls.filter(call => call.action === 'read').length;
      const beforeReload = scopeReads();
      const page = await fixture.reopen();
      await expect.poll(scopeReads).toBe(beforeReload + 1);
      const releaseLookup = fixture.holdRead();
      const recoveryDialog = await open(page);
      try {
        await browserExpect(recoveryDialog.getByRole('status')).toContainText('Checking the submission…');
        expect(await recoveryDialog.ariaSnapshot()).not.toContain('The outcome is unknown');
        await browserExpect(recoveryDialog.getByRole('button', { name: 'Re-enter adjustment details' })).toBeDisabled();
        if (late) await capture(page, surface, 'race-checking-receipt');
      } finally { releaseLookup(); }
      await browserExpect(recoveryDialog.getByRole('status')).toContainText('The outcome is unknown');
      expect(await recoveryDialog.ariaSnapshot()).not.toContain('Checking the submission');
      if (late) await capture(page, surface, 'race-awaiting-receipt');
      const releaseRefresh = fixture.holdRead();
      try {
        await recoveryDialog.getByRole('button', { name: 'Refresh receipt' }).click();
        await browserExpect(recoveryDialog.getByRole('status')).toContainText('Checking the submission…');
        expect(await recoveryDialog.ariaSnapshot()).not.toContain('The outcome is unknown');
      } finally { releaseRefresh(); }
      await browserExpect(recoveryDialog.getByRole('status')).toContainText('The outcome is unknown');
      expect(await page.evaluate(() => sessionStorage.length)).toBe(0);
      await recoveryDialog.getByRole('button', { name: 'Re-enter adjustment details' }).click();
      await browserExpect(recoveryDialog.getByRole('status').filter({ hasText: 'Recovery uses the original submission key' })).toBeVisible();
      expect(await recoveryDialog.ariaSnapshot()).not.toMatch(/The outcome is unknown|Checking the submission|Refresh receipt|Refresh it/);
      if (late) await capture(page, surface, 'race-reenter');
      await fillCustom(page, 'refund', late ? 75 : 100);
      await page.getByRole('button', { name: 'Preview adjustment' }).click();
      const confirm = page.getByRole('button', { name: 'Confirm adjustment', exact: true });
      await browserExpect(confirm).toBeVisible();
      expect(fixture.calls.filter(call => call.action === 'submit')).toHaveLength(1);
      await confirm.click();
      await browserExpect(page.getByText('Pending fulfillment')).toBeVisible();
      const submissions = fixture.calls.filter(call => call.action === 'submit');
      const original = submissions[0].input as AdjustmentSubmission;
      expect(submissions).toHaveLength(2);
      expect(submissions[1].input).toMatchObject({ submissionKey: original.submissionKey, gross: late ? 7500 : 10000, mode: 'refund' });
      await browserExpect(page.getByRole('dialog').getByRole('status').filter({ hasText: 'Pending fulfillment' }))
        .toContainText('USD 100.00');
      expect(fixture.acceptedSubmissions).toMatchObject([original]);
      if (late) {
        const receipt = page.getByRole('status').filter({ hasText: 'Pending fulfillment' });
        await browserExpect(page.getByRole('dialog').getByRole('alert')).toHaveCount(0);
        await browserExpect(receipt).toContainText('An earlier submission was already accepted');
        await browserExpect(receipt).toContainText('Refund to original payment method · USD 100.00');
        await browserExpect(receipt).not.toContainText('Refund and request repayment');
        await capture(page, surface, 'race-accepted-original');
        await page.reload();
        const dialog = await open(page);
        await browserExpect(dialog.getByRole('status').filter({ hasText: 'Pending fulfillment' }))
          .toContainText('Refund to original payment method · USD 100.00');
        await browserExpect(dialog.getByRole('alert')).toHaveCount(0);
        await capture(page, surface, 'race-receipt-reload');
        fixture.resolveLegs('succeeded', 'reserved');
        await dialog.getByRole('button', { name: 'Refresh receipt' }).click();
        await browserExpect(dialog.getByRole('button', { name: 'Start another adjustment' })).toBeVisible();
        fixture.setRemaining(40000);
        await dialog.getByRole('button', { name: 'Start another adjustment' }).click();
        await browserExpect(dialog.getByText('Up to USD 400.00 eligible for this choice.')).toBeVisible();
        await capture(page, surface, 'race-refreshed-limits');
        expect(fixture.acceptedSubmissions).toHaveLength(1);
      }
    } finally { await fixture.close(); }
  });

  it('confirms and recovers with keyboard focus and live status in French', async () => {
    const { page, holdSubmit, calls, acceptedSubmissions } = await mount({ surface, locale: 'fr', behavior: ['stale', 'lost'] });
    try {
      async function tabTo(control: ReturnType<Page['getByRole']>) {
        await browserExpect(control).toBeVisible();
        for (let attempt = 0; attempt < 40; attempt++) {
          if (await control.evaluate(element => element === document.activeElement)) return;
          await page.keyboard.press('Tab');
        }
        await browserExpect(control).toBeFocused();
      }
      const trigger = page.getByRole('button', { name: 'Rembourser ou émettre un avoir' });
      await tabTo(trigger);
      await page.keyboard.press('Enter');
      const dialog = page.getByRole('dialog', { name: 'Rembourser ou émettre un avoir' });
      await browserExpect(dialog.getByRole('radio', { name: /Rembourser sur/ })).toBeFocused();
      await browserExpect(dialog.getByText(/Détails masqués/)).toBeVisible();
      await page.keyboard.press('ArrowDown');
      await browserExpect(dialog.getByRole('radio', { name: 'Émettre un avoir' })).toBeChecked();
      await tabTo(dialog.getByRole('radio', { name: 'Lignes de la facture initiale' }));
      await page.keyboard.press('ArrowDown');
      await browserExpect(dialog.getByRole('radio', { name: 'Montant TTC personnalisé' })).toBeChecked();
      await tabTo(dialog.getByRole('textbox', { name: 'Montant TTC de l’ajustement' }));
      await page.keyboard.type('150,50');
      await tabTo(dialog.getByRole('textbox', { name: 'Motif de l’ajustement' }));
      await page.keyboard.type('Avoir approuvé');
      await tabTo(dialog.getByRole('button', { name: 'Prévisualiser l’ajustement' }));
      await page.keyboard.press('Enter');
      const preview = dialog.getByRole('heading', { name: 'Résultat prévu après exécution' });
      await browserExpect(preview).toBeFocused();
      const confirm = dialog.getByRole('button', { name: 'Confirmer l’ajustement', exact: true });
      await browserExpect(confirm).toHaveAccessibleDescription(/Confirmez en USD.*150,50/);
      await capture(page, surface, 'fr-keyboard-preview');
      await tabTo(confirm);
      const release = holdSubmit();
      await page.keyboard.press('Enter');
      const checking = dialog.getByRole('status').filter({ hasText: 'Vérification de la demande…' });
      try {
        await browserExpect(checking).toHaveAttribute('aria-live', 'polite');
        expect(await dialog.ariaSnapshot()).not.toContain('Le résultat est inconnu');
        expect(await checking.ariaSnapshot()).toMatch(/status:[\s\S]*Vérification de la demande…/);
        await browserExpect(dialog.getByRole('heading', { name: 'Reçu de l’ajustement' })).toBeFocused();
      } finally { release(); }
      await browserExpect(dialog.getByRole('alert')).toContainText('L’aperçu de l’ajustement a changé');
      await browserExpect(dialog.getByRole('status').filter({ hasText: 'La récupération utilise la clé d’origine' })).toBeVisible();
      await browserExpect(preview).toBeFocused();
      expect(await dialog.ariaSnapshot()).not.toMatch(/Le résultat est inconnu|Vérification de la demande|Actualiser le reçu|Actualisez-le/);
      await capture(page, surface, 'fr-keyboard-stale');
      await tabTo(confirm);
      await page.keyboard.press('Enter');
      const status = dialog.getByRole('status').filter({ hasText: 'Exécution en attente' });
      await browserExpect(status).toHaveAttribute('aria-atomic', 'true');
      const announcement = await status.ariaSnapshot();
      expect(announcement).toMatch(/status:[\s\S]*Émettre un avoir · 150,50 USD[\s\S]*Exécution en attente/);
      await browserExpect(dialog.getByRole('heading', { name: 'Reçu de l’ajustement' })).toBeFocused();
      await browserExpect(dialog.getByRole('alert')).toHaveCount(0);
      expect(await dialog.ariaSnapshot()).not.toMatch(/Le résultat est inconnu|Vérification de la demande|La récupération utilise la clé d’origine/);
      await capture(page, surface, 'fr-keyboard-receipt');
      const submissions = calls.filter(call => call.action === 'submit').map(call => call.input as AdjustmentSubmission);
      expect(submissions).toHaveLength(2);
      expect(submissions[1]).toMatchObject({ submissionKey: submissions[0].submissionKey, mode: 'credit', gross: 15050 });
      expect(acceptedSubmissions).toMatchObject([submissions[1]]);
      await page.keyboard.press('Escape');
      await browserExpect(trigger).toBeFocused();
    } finally { await page.close(); }
  });

  it('identifies same-date and same-amount settlements and quotes the selected allocation', async () => {
    const { page, calls, acceptedSubmissions } = await mount({ surface, multiple: true, behavior: ['conflict'] });
    try {
      const dialog = page.getByRole('dialog', { name: 'Refund or issue credit' });
      const trigger = (reference: string) => (surface === 'collections'
        ? page.getByRole('row').filter({ has: page.getByText(reference, { exact: true }) })
        : page).getByRole('button', { name: 'Refund or issue credit', exact: true });
      const picker = dialog.getByRole('combobox', { name: 'Invoice payment allocation' });

      await trigger('Payment reference A2B4-C6D8-EC92').click();
      await browserExpect(dialog.locator('dd').getByText('Visa •••• 1234', { exact: true })).toBeVisible();
      await capture(page, surface, 'masked-settlement-visa');
      await fillCustom(page, 'refund', 100);
      await dialog.getByRole('button', { name: 'Preview adjustment' }).click();
      await expectAmount(page, 'Cash returned to original method', 'USD 100.00');

      if (surface === 'invoice') {
        await picker.click();
        const first = page.getByRole('option', { name: /Payment 1.*USD 150[.]00.*Visa •••• 1234/ });
        const second = page.getByRole('option', { name: /Payment 2.*USD 150[.]00.*Mastercard •••• 4821/ });
        const unspecified = page.getByRole('option', { name: /Payment 3.*USD 150[.]00.*Masked payment details unavailable/ });
        await browserExpect(first).toBeVisible();
        expect((await first.innerText()).split(' · ')[1]).toBe((await second.innerText()).split(' · ')[1]);
        await capture(page, surface, 'masked-settlement-options');
        await unspecified.click();
      } else {
        await page.keyboard.press('Escape');
        await trigger('Payment reference E923-AB72-ED36').click();
      }
      await browserExpect(dialog.locator('dd').getByText('Card · Masked payment details unavailable', { exact: true })).toBeVisible();
      await capture(page, surface, 'masked-settlement-unavailable');
      if (surface === 'invoice') {
        await picker.click();
        await page.getByRole('option', { name: /Mastercard •••• 4821/ }).click();
      } else {
        await page.keyboard.press('Escape');
        await trigger('Payment reference AC05-2346-E002').click();
      }
      await browserExpect(dialog.locator('dd').getByText('Mastercard •••• 4821', { exact: true })).toBeVisible();
      await capture(page, surface, 'masked-settlement-mastercard');
      await browserExpect(dialog.getByRole('button', { name: 'Confirm adjustment' })).toHaveCount(0);
      await fillCustom(page, 'credit', 150);
      await dialog.getByRole('button', { name: 'Preview adjustment' }).click();
      await expectAmount(page, 'New non-expiring account credit', 'USD 150.00');
      await dialog.getByRole('button', { name: 'Confirm adjustment' }).click();
      await browserExpect(dialog.getByRole('alert')).toContainText('already used');
      await browserExpect(dialog.getByRole('button', { name: 'Re-enter adjustment details' })).toBeEnabled();
      await browserExpect(dialog.getByRole('button', { name: 'Refresh receipt' })).toBeEnabled();
      const submissions = calls.filter(call => call.action === 'submit');
      expect(submissions).toHaveLength(1);
      expect(submissions[0]?.input).toMatchObject({ source: { allocationId: 'allocation-other' }, mode: 'credit' });
      expect(acceptedSubmissions).toHaveLength(0);
    } finally { await page.close(); }
  });

  it('previews prior and pending amounts and leaves the receipt readable when admission closes', async () => {
    const { page, closeAdmission, acceptedSubmissions } = await mount({ surface, withPriorAdjustments: true });
    try {
      await open(page);
      await fillCustom(page, 'credit', 451);
      const preview = page.getByRole('button', { name: 'Preview adjustment' });
      await preview.click();
      await browserExpect(page.getByRole('dialog').getByRole('alert')).toContainText('within the eligible balance');
      await fillCustom(page, 'credit', 150);
      await preview.click();
      await expectAmount(page, 'Prior adjustments on this allocation', 'USD 20.00');
      await expectAmount(page, 'Pending reservations on this allocation', 'USD 30.00');
      await expectAmount(page, 'Remaining eligibility before this adjustment', 'USD 450.00');
      await expectAmount(page, 'New non-expiring account credit', 'USD 150.00');
      await expectAmount(page, 'Available credit from this invoice', 'USD 170.00');
      await capture(page, surface, 'prior-and-pending-preview');
      await page.getByRole('button', { name: 'Confirm adjustment' }).click();
      await browserExpect(page.getByText('Pending fulfillment')).toBeVisible();
      closeAdmission();
      await page.reload();
      const dialog = await open(page, 'Adjustment receipt');
      await browserExpect(dialog.getByRole('status')).toContainText('Issue account credit · USD 150.00');
      expect(acceptedSubmissions).toMatchObject([{ mode: 'credit', gross: 15000, futureCredit: 15000, cash: 0 }]);
    } finally { await page.close(); }
  });
});

it('keeps the read-only invoice timeline free of adjustment controls', async () => {
  const { page, calls } = await mount({ surface: 'invoice', readOnly: true });
  try {
    await browserExpect(page.getByRole('button', { name: /AlgaPay payment activity/ })).toBeVisible();
    await browserExpect(page.getByRole('button', { name: 'Refund or issue credit' })).toHaveCount(0);
    expect(calls).toEqual([]);
  } finally { await page.close(); }
});


it('identifies two same-date same-amount payments through the source, picker and exact confirmation', async () => {
  const { page, calls, acceptedSubmissions } = await mount({ surface: 'invoice', multiple: true, matching: true });
  try {
    for (const reference of ['A2B4-C6D8-EC92', 'AC05-2346-E002']) {
      await browserExpect(page.getByRole('listitem').getByText('Payment reference ' + reference)).toBeVisible();
    }
    const dialog = await open(page);
    await dialog.getByRole('combobox', { name: 'Invoice payment allocation' }).click();
    const first = page.getByRole('option', { name: /USD 150[.]00.*Masked payment details unavailable.*A2B4-C6D8-EC92/ });
    const second = page.getByRole('option', { name: /USD 150[.]00.*Masked payment details unavailable.*AC05-2346-E002/ });
    await browserExpect(first).toBeVisible();
    await browserExpect(second).toBeVisible();
    await capture(page, 'invoice', 'matching-payment-options');
    await second.click();
    await browserExpect(dialog.getByText('AC05-2346-E002', { exact: true })).toBeVisible();
    await fillCustom(page, 'refund', 75);
    await dialog.getByRole('button', { name: 'Preview adjustment' }).click();
    await dialog.getByRole('button', { name: 'Confirm adjustment' }).click();
    const receipt = dialog.getByRole('status').filter({ hasText: 'Pending fulfillment' });
    await browserExpect(receipt).toContainText('Payment reference AC05-2346-E002');
    expect(calls.find(call => call.action === 'quote')?.input).toMatchObject({ source: { allocationId: 'allocation-other' } });
    expect(acceptedSubmissions).toMatchObject([{ source: { allocationId: 'allocation-other' }, gross: 7500 }]);
  } finally { await page.close(); }
});

it('T031 invoice preserves refreshed eligibility across payment switches', async () => {
  const { page, calls, consumeEligibility, acceptedSubmissions } = await mount({
    surface: 'invoice', multiple: true, matching: true, paid: 50000, independentEligibility: true,
  });
  try {
    const dialog = await open(page);
    const selectPayment = async (reference: string) => {
      await dialog.getByRole('combobox', { name: 'Invoice payment allocation' }).click();
      await page.getByRole('option', { name: new RegExp(reference) }).click();
      await browserExpect(dialog.getByText(reference, { exact: true })).toBeVisible();
    };
    const selectLine = async (option: string) => {
      await dialog.getByRole('combobox', { name: 'Adjustment for Managed services' }).click();
      await page.getByRole('option', { name: option, exact: true }).click();
    };
    const preview = dialog.getByRole('button', { name: 'Preview adjustment', exact: true });
    const confirm = dialog.getByRole('button', { name: 'Confirm adjustment', exact: true });
    const reason = dialog.getByLabel('Reason for adjustment');
    const quantity = dialog.getByLabel('Quantity to adjust');
    const sharedLimits = dialog.getByText(/150\.00 remaining · Quantity 1\.5/);

    await browserExpect(dialog.getByText(/500\.00 remaining · Quantity 5/)).toBeVisible();
    consumeEligibility({ blockCash: false });
    await selectLine('Partial quantity');
    await quantity.fill('1');
    await reason.fill('Approved line adjustment');
    await preview.click();
    await expectAmount(page, 'Cash returned to original method', 'USD 100.00');
    await browserExpect(sharedLimits).toBeVisible();
    await browserExpect(confirm).toBeEnabled();
    await browserExpect(quantity).toHaveValue('1');
    await browserExpect(reason).toHaveValue('Approved line adjustment');
    await browserExpect(dialog.getByRole('radio', { name: modeLabel.refund, exact: true })).toBeChecked();

    await selectPayment('AC05-2346-E002');
    await browserExpect(sharedLimits).toBeVisible();
    await browserExpect(confirm).toHaveCount(0);
    await browserExpect(dialog.getByText(/Up to .*75\.00 eligible/)).toBeVisible();
    await browserExpect(dialog.getByRole('radio', { name: modeLabel.credit, exact: true })).toBeChecked();
    await browserExpect(dialog.getByRole('radio', { name: modeLabel.refund, exact: true })).toBeDisabled();
    await browserExpect(dialog.getByRole('radio', { name: modeLabel.split, exact: true })).toBeDisabled();
    await browserExpect(dialog.getByText(/Reauthorize the AlgaPay connection/).first()).toBeVisible();
    await capture(page, 'invoice', 'payment-switch-independent-eligibility');
    await reason.fill('Approved credit');
    await selectLine('Partial gross amount');
    await dialog.getByLabel('Line gross amount').fill('75.01');
    await preview.click();
    await browserExpect(dialog.getByRole('alert')).toContainText('within the eligible balance');
    await browserExpect(confirm).toHaveCount(0);
    await fillCustom(page, 'credit', 75.01);
    await preview.click();
    await browserExpect(dialog.getByRole('alert')).toContainText('within the eligible balance');
    await browserExpect(confirm).toHaveCount(0);

    await selectPayment('A2B4-C6D8-EC92');
    await browserExpect(sharedLimits).toBeVisible();
    await browserExpect(dialog.getByText(/500\.00 remaining · Quantity 5/)).toHaveCount(0);
    await browserExpect(dialog.getByText(/Up to .*150\.00 eligible/)).toBeVisible();
    await browserExpect(dialog.getByRole('radio', { name: modeLabel.refund, exact: true })).toBeChecked();
    await browserExpect(dialog.getByRole('radio', { name: modeLabel.split, exact: true })).toBeEnabled();
    await browserExpect(confirm).toHaveCount(0);
    await reason.fill('Approved after switching payments');
    await selectLine('Partial quantity');
    await quantity.fill('1.500001');
    await preview.click();
    await browserExpect(dialog.getByRole('alert')).toContainText('Check the remaining line quantities');
    await browserExpect(confirm).toHaveCount(0);
    await selectLine('Partial gross amount');
    await dialog.getByLabel('Line gross amount').fill('150.01');
    await preview.click();
    await browserExpect(dialog.getByRole('alert')).toContainText('Check the remaining line quantities');
    await browserExpect(confirm).toHaveCount(0);
    expect(calls.filter(call => call.action === 'quote')).toHaveLength(1);
    expect(calls.filter(call => call.action === 'submit')).toHaveLength(0);

    await selectLine('Partial quantity');
    await quantity.fill('1.5');
    await browserExpect(confirm).toHaveCount(0);
    await preview.click();
    await expectAmount(page, 'Cash returned to original method', 'USD 150.00');
    await browserExpect(confirm).toHaveAccessibleDescription(/USD.*150\.00/);
    expect(calls.filter(call => call.action === 'quote')).toHaveLength(2);
    expect(acceptedSubmissions).toHaveLength(0);
    await confirm.click();
    await browserExpect(dialog.getByText('Pending fulfillment')).toBeVisible();
    expect(acceptedSubmissions).toMatchObject([{
      source, mode: 'refund', gross: 15000, cash: 15000, futureCredit: 0,
      selection: { kind: 'lines', lines: [{ kind: 'quantity', lineId: sourceLine.lineId, quantity: '1.5' }] },
      reason: 'Approved after switching payments',
    }]);
  } finally { await page.close(); }
});

it('T031 invoice closes on allocation switch and restores the legacy settlement picker', async () => {
  const { page, calls, closeAdmission } = await mount({ surface: 'invoice', multiple: true, matching: true });
  try {
    const dialog = await open(page);
    await fillCustom(page, 'refund', 100);
    await dialog.getByRole('button', { name: 'Preview adjustment' }).click();
    await browserExpect(dialog.getByRole('button', { name: 'Confirm adjustment' })).toBeEnabled();
    closeAdmission();
    const picker = dialog.getByRole('combobox', { name: 'Invoice payment allocation' });
    await picker.click();
    await page.getByRole('option', { name: /AC05-2346-E002/ }).click();
    await browserExpect(dialog.getByRole('alert')).toHaveText('AlgaPay adjustments are disabled for this account.');
    await browserExpect(picker).toBeDisabled();
    await browserExpect(dialog.getByRole('button', { name: /Confirm adjustment|Retry payment eligibility check/ })).toHaveCount(0);
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: 'Issue refund', exact: true }).click();
    const legacy = page.getByRole('dialog', { name: 'Issue AlgaPay refund' });
    await legacy.getByRole('combobox', { name: 'Settled payment' }).click();
    await page.getByRole('option', { name: /AC05-2346-E002/ }).click();
    await browserExpect(legacy.getByText('Reference: AC05-2346-E002', { exact: true })).toBeVisible();
    expect(calls.filter(call => call.action === 'submit')).toHaveLength(0);
  } finally { await page.close(); }
});

it('T031 invoice rejects delayed allocation discovery after switching back and re-quoting', async () => {
  const { page, calls, consumeEligibility, holdDiscovery, failDiscovery } = await mount({
    surface: 'invoice', multiple: true, matching: true, paid: 50000, independentEligibility: true,
  });
  try {
    const dialog = await open(page);
    async function switchTo(reference: string) {
      await dialog.getByRole('combobox', { name: 'Invoice payment allocation' }).click();
      await page.getByRole('option', { name: new RegExp(reference) }).click();
    }
    const preview = dialog.getByRole('button', { name: 'Preview adjustment', exact: true });
    const confirm = dialog.getByRole('button', { name: 'Confirm adjustment', exact: true });
    await fillCustom(page, 'refund', 100);
    await preview.click();
    await browserExpect(confirm).toBeEnabled();

    const discoveryCount = calls.filter(call => call.action === 'invoice').length;
    const release = holdDiscovery();
    try {
      await switchTo('AC05-2346-E002');
      await browserExpect(dialog.getByRole('status', { exact: true })).toContainText('Checking payment eligibility');
      await browserExpect(confirm).toHaveCount(0);
      await expect.poll(() => calls.filter(call => call.action === 'invoice').length).toBe(discoveryCount + 1);

      consumeEligibility({ blockCash: false });
      await switchTo('A2B4-C6D8-EC92');
      await fillCustom(page, 'refund', 100);
      await preview.click();
      await expectAmount(page, 'Remaining eligibility before this adjustment', 'USD 150.00');

      const delayed = page.waitForResponse(response => response.url().endsWith('/action/invoice'));
      release();
      await (await delayed).finished();
      await browserExpect(confirm).toBeEnabled();
      await browserExpect(dialog.getByText(/Up to .*150\.00 eligible/)).toBeVisible();
    } finally { release(); }

    failDiscovery('typed');
    await switchTo('AC05-2346-E002');
    await browserExpect(dialog.getByRole('alert')).toContainText('settlement is unavailable');
    await browserExpect(preview).toHaveCount(0);
    await browserExpect(confirm).toHaveCount(0);
    await dialog.getByRole('button', { name: 'Retry payment eligibility check' }).click();
    await browserExpect(dialog.getByText(/Up to .*75\.00 eligible/)).toBeVisible();
    await browserExpect(dialog.getByText(/150\.00 remaining · Quantity 1\.5/)).toBeVisible();
    expect(calls.filter(call => call.action === 'submit')).toHaveLength(0);
  } finally { await page.close(); }
});

describe.each(['invoice', 'collections'] as const)('T031 %s saved receipts', surface => {
  it.each(['closed', 'partly offered'] as const)('recovers each authorized locator with admission %s', async admission => {
    const { page, calls, acceptedSubmissions, closeAdmission, offerOnlyFirstSettlement, failReceiptRefresh } =
      await mount({ surface, multiple: true, matching: true });
    const entry = (reference: string) => surface === 'invoice' ? page
      : page.getByRole('row').filter({ has: page.getByText('Payment reference ' + reference, { exact: true }) });
    try {
      for (const [index, reference] of ['A2B4-C6D8-EC92', 'AC05-2346-E002'].entries()) {
        const mode = index === 0 ? 'credit' : 'refund';
        await entry(reference).getByRole('button', { name: 'Refund or issue credit', exact: true }).click();
        const dialog = page.getByRole('dialog');
        if (surface === 'invoice' && index === 1) {
          await dialog.getByRole('combobox', { name: 'Invoice payment allocation' }).click();
          await page.getByRole('option', { name: /AC05-2346-E002/ }).click();
        }
        await fillCustom(page, mode, index === 0 ? 50 : 75);
        await dialog.getByRole('button', { name: 'Preview adjustment' }).click();
        await dialog.getByRole('button', { name: 'Confirm adjustment' }).click();
        await browserExpect(dialog.getByText('Pending fulfillment', { exact: false })).toBeVisible();
        await page.keyboard.press('Escape');
      }
      // Wait for both post-submit receipt lists before counting the reload's reads.
      await browserExpect(page.getByRole('button', { name: /^Adjustment receipt/ })).toHaveCount(2);
      const base = calls.filter(call => call.action === 'submit');
      await page.evaluate(invoiceId => {
        const prefix = `algapay-adjustment:${invoiceId}:`;
        const firstLocator = Object.keys(localStorage).find(key => key.startsWith(prefix))!;
        localStorage.setItem(prefix + 'duplicate', localStorage.getItem(firstLocator)!);
        localStorage.setItem(prefix + 'unreadable', 'unreadable');
        localStorage.setItem(prefix + 'failed', 'transport-failure');
      }, source.invoiceId);
      if (admission === 'closed') closeAdmission();
      else offerOnlyFirstSettlement();
      const beforeReload = calls.length;
      await page.reload();
      await browserExpect(page.getByRole('button', { name: /^Adjustment receipt/ })).toHaveCount(2);
      const reloadReads = calls.slice(beforeReload).filter(call => call.action === 'read')
        .map(call => call.input as { submissionKey: string; transactionReference?: string });
      expect(reloadReads).toHaveLength(surface === 'invoice' ? 4 : 8);
      expect(new Set(reloadReads.map(read => JSON.stringify(read))).size).toBe(reloadReads.length);
      if (admission === 'closed') {
        await browserExpect(page.getByRole('button', { name: surface === 'invoice' ? 'Issue refund' : 'Refund', exact: true }).first()).toBeVisible();
      } else {
        await browserExpect(page.getByRole('button', { name: 'Refund or issue credit', exact: true })).toHaveCount(1);
      }
      await capture(page, surface, `saved-receipts-${admission.replace(' ', '-')}`);
      for (const [reference, mode, amount] of [
        ['A2B4-C6D8-EC92', 'Issue account credit', '50.00'],
        ['AC05-2346-E002', 'Refund to original payment method', '75.00'],
      ]) {
        const opener = entry(reference).getByRole('button', { name: new RegExp(`^Adjustment receipt.*${reference}`) });
        if (surface === 'collections') await browserExpect(entry(reference).getByRole('button', { name: /^Adjustment receipt/ })).toHaveCount(1);
        await opener.click();
        const dialog = page.getByRole('dialog', { name: 'Adjustment receipt' });
        const receipt = dialog.getByRole('status').filter({ hasText: mode });
        await browserExpect(receipt).toContainText(`${mode} · USD ${amount}`);
        await browserExpect(receipt).toContainText(reference);
        await browserExpect(receipt).toContainText('Pending fulfillment');
        await browserExpect(receipt).toContainText('Delivery status unavailable');
        const refresh = dialog.getByRole('button', { name: 'Refresh receipt' });
        if (admission === 'closed' && amount === '50.00') {
          failReceiptRefresh();
          await refresh.click();
          await browserExpect(dialog.getByRole('alert')).toContainText('The receipt could not be refreshed. Try again.');
          await browserExpect(receipt).toContainText('Pending fulfillment');
        }
        await refresh.click();
        await browserExpect(refresh).toBeEnabled();
        await browserExpect(dialog.getByRole('alert')).toHaveCount(0);
        await browserExpect(receipt).toContainText('Pending fulfillment');
        await capture(page, surface, `saved-${admission.replace(' ', '-')}-${amount}`);
        await page.keyboard.press('Escape');
        await browserExpect(opener).toBeFocused();
      }
      expect(calls.filter(call => call.action === 'submit')).toEqual(base);
      expect(acceptedSubmissions).toHaveLength(2);
    } finally { await page.close(); }
  });
});


describe.each(['invoice', 'collections'] as const)('T031 %s read and eligibility repair', surface => {
  it.each(['admitted', 'closed', 'removed'] as const)('retries a failed initial saved receipt with discovery %s', async discovery => {
    const { page, calls, acceptedSubmissions, closeAdmission, offerOnlyFirstSettlement, failSavedRead } =
      await mount({ surface, multiple: true, matching: true });
    const openers = page.getByRole('button', { name: 'Refund or issue credit', exact: true });
    const saved = (reference: string) => page.getByRole('button', { name: new RegExp(`^Adjustment receipt.*${reference}`) });
    try {
      for (const [index, mode] of (['credit', 'split'] as const).entries()) {
        await openers.nth(surface === 'collections' ? index : 0).click();
        const dialog = page.getByRole('dialog');
        if (surface === 'invoice' && index === 1) {
          await dialog.getByRole('combobox', { name: 'Invoice payment allocation' }).click();
          await page.getByRole('option', { name: /AC05-2346-E002/ }).click();
        }
        await fillCustom(page, mode, index ? 75 : 50, index ? 25 : undefined, index ? 50 : undefined);
        await dialog.getByRole('button', { name: 'Preview adjustment' }).click();
        await dialog.getByRole('button', { name: 'Confirm adjustment' }).click();
        await browserExpect(dialog.getByText('Pending fulfillment', { exact: false })).toBeVisible();
        await page.keyboard.press('Escape');
      }
      await browserExpect(saved('AC05-2346-E002')).toBeVisible();
      const submissions = calls.filter(call => call.action === 'submit');
      await page.evaluate(({ invoiceId, surface }) => {
        const prefix = `algapay-adjustment:${invoiceId}:`;
        localStorage.setItem(prefix + 'denied', 'denied');
        localStorage.setItem(prefix + 'mismatch-invoice', 'mismatch-invoice');
        if (surface === 'collections') localStorage.setItem(prefix + 'mismatch-payment', 'mismatch-payment');
      }, { invoiceId: source.invoiceId, surface });
      if (discovery === 'closed') closeAdmission();
      if (discovery === 'removed') offerOnlyFirstSettlement();
      failSavedRead(acceptedSubmissions[1].submissionKey, discovery === 'closed' ? 'typed' : 'transport');
      await page.reload();

      await browserExpect(saved('A2B4-C6D8-EC92')).toBeVisible();
      await browserExpect(saved('AC05-2346-E002')).toHaveCount(0);
      await browserExpect(page.getByRole('alert')).toContainText('Some saved receipts could not be loaded.');
      const retry = page.getByRole('button', { name: 'Retry saved receipt lookup' });
      await capture(page, surface, `initial-receipt-failure-${discovery}`);
      for (let index = 0; index < 60 && !await retry.evaluate(node => document.activeElement === node); index++) {
        await page.keyboard.press('Tab');
      }
      await browserExpect(retry).toBeFocused();
      await page.keyboard.press('Enter');
      await browserExpect(page.getByRole('alert')).toHaveCount(0);
      await browserExpect(page.getByRole('button', { name: /^Adjustment receipt/ })).toHaveCount(2);
      await saved('AC05-2346-E002').click();
      const receipt = page.getByRole('dialog', { name: 'Adjustment receipt' }).getByRole('status');
      await browserExpect(receipt).toContainText('Split refund and credit · USD 75.00');
      await browserExpect(receipt).toContainText('AC05-2346-E002');
      await browserExpect(receipt).toContainText('USD 25.00');
      await browserExpect(receipt).toContainText('USD 50.00');
      await browserExpect(receipt).toContainText('Pending fulfillment');
      await capture(page, surface, `initial-receipt-recovered-${discovery}`);
      expect(calls.filter(call => call.action === 'submit')).toEqual(submissions);
    } finally { await page.close(); }
  });

  it.each(['reopen', 'refund eligibility rejection', 'capacity rejection'])('refreshes eligibility on %s', async trigger => {
    const { page, calls, consumeEligibility, reserveEligibility } = await mount({ surface });
    try {
      const dialog = await open(page);
      await browserExpect(dialog.getByText(/Up to .*500\.00 eligible/)).toBeVisible();
      if (trigger === 'reopen') await page.keyboard.press('Escape');
      if (trigger === 'capacity rejection') reserveEligibility();
      else consumeEligibility();
      if (trigger === 'reopen') {
        await open(page);
      } else {
        await fillCustom(page, 'refund', trigger === 'capacity rejection' ? 200 : 100);
        await dialog.getByRole('button', { name: 'Preview adjustment' }).click();
        await browserExpect(dialog.getByRole('alert')).toContainText(
          trigger === 'capacity rejection' ? /remaining eligible amount/ : /Enable refunds/,
        );
      }
      const refund = dialog.getByRole('radio', { name: modeLabel.refund, exact: true });
      if (trigger === 'capacity rejection') {
        await browserExpect(refund).toBeEnabled();
      } else {
        await browserExpect(refund).toBeDisabled();
        await dialog.getByRole('radio', { name: modeLabel.credit, exact: true }).check();
      }
      await browserExpect(dialog.getByText(/Up to .*150\.00 eligible/)).toBeVisible();
      await browserExpect(dialog.getByRole('button', { name: 'Confirm adjustment', exact: true })).toHaveCount(0);
      await dialog.getByRole('radio', { name: 'Original invoice lines', exact: true }).check();
      await browserExpect(dialog.getByText(trigger === 'capacity rejection' ? /500\.00.*Quantity 5/ : /150\.00.*1\.5/)).toBeVisible();
      await capture(page, surface, `current-eligibility-${trigger.replace(' ', '-')}`);
      expect(calls.filter(call => call.action === 'submit')).toHaveLength(0);
    } finally { await page.close(); }
  });

  it('invalidates the preview on a parent refresh and ignores an older discovery response', async () => {
    const { page, calls, holdDiscovery, consumeEligibility } = await mount({ surface });
    try {
      const dialog = await open(page);
      await fillCustom(page, 'refund', 100);
      await dialog.getByRole('button', { name: 'Preview adjustment' }).click();
      const confirm = dialog.getByRole('button', { name: 'Confirm adjustment', exact: true });
      await browserExpect(confirm).toBeVisible();

      const release = holdDiscovery();
      const discoveryCount = calls.filter(call => call.action === surface).length;
      try {
        await page.evaluate(() => dispatchEvent(new Event('fixture-parent-refresh')));
        await expect.poll(() => calls.filter(call => call.action === surface).length).toBeGreaterThan(discoveryCount);
        await browserExpect(confirm).toHaveCount(0);
        await browserExpect(dialog.getByRole('status').filter({ hasText: 'Checking payment eligibility' })).toBeVisible();

        consumeEligibility();
        await page.evaluate(() => dispatchEvent(new Event('fixture-parent-refresh')));
        await browserExpect(dialog.getByRole('radio', { name: modeLabel.refund, exact: true })).toBeDisabled();
        const delayed = page.waitForResponse(response => response.url().endsWith(`/action/${surface}`));
        release();
        await (await delayed).finished();
        await dialog.getByRole('radio', { name: modeLabel.credit, exact: true }).check();
        await browserExpect(dialog.getByText(/Up to .*150\.00 eligible/)).toBeVisible();
        await browserExpect(confirm).toHaveCount(0);
        await dialog.getByRole('button', { name: 'Preview adjustment' }).click();
        await browserExpect(confirm).toBeEnabled();
        await capture(page, surface, 'parent-refresh-new-preview');
        expect(calls.filter(call => call.action === 'submit')).toHaveLength(0);
      } finally { release(); }
    } finally { await page.close(); }
  });

  it.each(['transport', 'removed', 'closed', 'closed without refund permission'] as const)('blocks editing after a preview-time discovery failure (%s)', async failure => {
    const legacyDenied = failure === 'closed without refund permission';
    const closed = failure === 'closed' || legacyDenied;
    const { page, calls, consumeEligibility, failDiscovery, removeOriginalSettlement, closeAdmission } = await mount({
      surface,
      legacy: legacyDenied ? 'denied' : undefined,
      modes: legacyDenied ? ['credit'] : undefined,
    });
    try {
      const dialog = await open(page);
      await fillCustom(page, legacyDenied ? 'credit' : 'refund', 100);
      consumeEligibility();
      if (failure === 'transport') failDiscovery();
      if (failure === 'removed') removeOriginalSettlement();
      if (closed) closeAdmission();
      const preview = dialog.getByRole('button', { name: 'Preview adjustment', exact: true });
      await preview.click();
      const retry = dialog.getByRole('button', { name: 'Retry payment eligibility check' });
      if (closed) {
        await browserExpect(dialog.getByRole('alert')).toHaveText('AlgaPay adjustments are disabled for this account.');
        await browserExpect(retry).toHaveCount(0);
        expect(calls.filter(call => call.action === surface)).toHaveLength(2);
      } else {
        await browserExpect(retry).toBeVisible();
      }
      await browserExpect(preview).toHaveCount(0);
      await browserExpect(dialog.getByRole('button', { name: 'Confirm adjustment', exact: true })).toHaveCount(0);
      await capture(page, surface, `preview-discovery-${failure}`);
      if (failure === 'transport') {
        await retry.click();
        await browserExpect(dialog.getByRole('radio', { name: modeLabel.refund, exact: true })).toBeDisabled();
        await dialog.getByRole('radio', { name: modeLabel.credit, exact: true }).check();
        await browserExpect(preview).toBeEnabled();
      }
      if (closed) {
        const discoveryCount = calls.filter(call => call.action === surface).length;
        await page.keyboard.press('Escape');
        await browserExpect(dialog).toHaveCount(0);
        await capture(page, surface, `dismissed-preview-discovery-${failure.replaceAll(' ', '-')}`);
        await browserExpect(page.getByRole('button', { name: 'Refund or issue credit', exact: true })).toHaveCount(0);
        const legacy = page.getByRole('button', { name: surface === 'invoice' ? 'Issue refund' : 'Refund', exact: true });
        if (legacyDenied) {
          await browserExpect(legacy).toHaveCount(0);
        } else {
          await browserExpect(legacy).toBeVisible();
          await legacy.click();
          await browserExpect(page.getByRole('dialog', { name: 'Issue AlgaPay refund' })).toContainText('A2B4-C6D8-EC92');
        }
        expect(calls.filter(call => call.action === surface)).toHaveLength(discoveryCount);
      }
      expect(calls.filter(call => call.action === 'submit')).toHaveLength(0);
    } finally { await page.close(); }
  });

  it.each([
    ['en', 0, undefined], ['en', 1, undefined], ['de', 0, undefined], ['de', 1, undefined],
    ['en', 1, 'JPY'], ['de', 1, 'KWD'],
  ] as const)('explains split limits in %s at %i minor units (%s)', async (locale, minor, currency) => {
    const messages = localeResources[locale][1].payments.adjustments;
    const { page, setRemaining } = await mount({
      surface, locale, currency, blockCash: minor === 1, modes: currency ? ['credit'] : undefined,
    });
    try {
      setRemaining(minor);
      const dialog = await open(page, messages.title);
      const split = dialog.getByRole('radio', { name: messages.mode.split, exact: true });
      const credit = dialog.getByRole('radio', { name: messages.mode.credit, exact: true });
      await browserExpect(split).toBeDisabled();
      if (minor === 0) {
        await browserExpect(credit).toBeDisabled();
        await browserExpect(split).toHaveAccessibleDescription(locale === 'de' ? /ausstehende und abgeschlossene/ : /completed and pending/);
      } else {
        await browserExpect(credit).toBeEnabled();
        const formatted = formatExactCurrencyFromMinorUnits(minor, currency ?? 'USD', locale === 'de' ? 'de-DE' : 'en-US');
        const eligible = messages.eligibleAmount.replace('{{amount}}', formatted);
        await browserExpect(dialog.getByText(eligible, { exact: true })).toBeVisible();
        await browserExpect(dialog.getByRole('radio', { name: messages.mode.refund, exact: true })).toBeDisabled();
        await browserExpect(split).toHaveAccessibleDescription(locale === 'de' ? /zwei positive Beträge.*gutschrift/ : /two positive amounts.*account credit/);
      }
      await capture(page, surface, `split-${minor}-${locale}-${currency ?? 'USD'}`);
    } finally { await page.close(); }
  });
});

describe.each(['invoice', 'collections'] as const)('T031 %s resulting balance', surface => {
  // The fixture invoices USD 500.00, so the amount paid decides what is still owed after a refund.
  const ordinary = ([['en', 'en-US'], ['de', 'de-DE'], ['fr', 'fr-FR'], ['pl', 'pl-PL']] as const)
    .flatMap(([locale, formattingLocale]) => [[50000, 0], [15000, 35000]]
      .map(([paid, due]) => ({ locale, formattingLocale, mode: 'refund' as const, paid, due })));
  const repayments = [
    { locale: 'en' as const, formattingLocale: 'en-US', mode: 'repayment' as const, paid: 50000, due: 7500 },
    { locale: 'fr' as const, formattingLocale: 'fr-FR', mode: 'repayment' as const, paid: 15000, due: 42500 },
  ];

  it.each([...ordinary, ...repayments])('shows $due beside the $mode confirmation in $locale', async ({ locale, formattingLocale, mode, paid, due }) => {
    const messages = localeResources[locale][1].payments.adjustments;
    const { page } = await mount({ surface, locale, paid });
    try {
      const dialog = await open(page, messages.title);
      await dialog.getByRole('radio', { name: messages.mode[mode], exact: true }).check();
      if (mode !== 'repayment') await dialog.getByRole('radio', { name: messages.customGross, exact: true }).check();
      await dialog.getByLabel(messages.gross, { exact: true }).fill('75');
      await dialog.getByRole('textbox', { name: messages.reason, exact: true }).fill('Approved payment correction');
      await dialog.getByRole('button', { name: messages.preview, exact: true }).click();

      const confirm = dialog.getByRole('button', {
        name: mode === 'repayment' ? messages.confirmRepayment : messages.confirm, exact: true,
      });
      const line = (mode === 'repayment' ? messages.repaymentDue : messages.resultingBalance)
        .replace('{{due}}', formatExactCurrencyFromMinorUnits(due, 'USD', formattingLocale)).replace('{{currency}}', 'USD');
      const balance = confirm.locator('xpath=preceding-sibling::*[1]');
      await browserExpect(balance).toBeVisible();
      await browserExpect(balance).toHaveText(line);
      const confirmation = await dialog.locator('[id^="adjustment-confirmation-"]').innerText();
      await browserExpect(confirm).toHaveAccessibleDescription(`${confirmation} ${line}`);
      if (mode === 'repayment') {
        await browserExpect(dialog.getByText(messages.repaymentWarning, { exact: true })).toBeVisible();
      }
      await capture(page, surface, `balance-${mode}-${due}-${locale}`);
    } finally { await page.close(); }
  });

  it.each(['credit', 'split'] as const)('shows the balance for %s without promising a refund only', async mode => {
    const { page } = await mount({ surface, paid: 15000 });
    try {
      const dialog = await open(page);
      await fillCustom(page, mode, 75, ...(mode === 'split' ? [25, 50] : []));
      await dialog.getByRole('button', { name: 'Preview adjustment' }).click();
      const confirm = dialog.getByRole('button', { name: 'Confirm adjustment', exact: true });
      const due = await dialog.getByText('Resulting amount due', { exact: true }).locator('..').locator('dd').innerText();
      await browserExpect(confirm.locator('xpath=preceding-sibling::*[1]'))
        .toHaveText(`The balance due after this adjustment completes will be ${due}.`);
    } finally { await page.close(); }
  });
});

describe.each(['invoice', 'collections'] as const)('T031 %s translations', surface => {
  it.each(translatedLocales)('renders the repayment and recovery workflow in %s', async (locale, formattingLocale) => {
    const messages = localeResources[locale][1].payments.adjustments;
    const { page, calls, acceptedSubmissions, closeAdmission } = await mount({ surface, locale, behavior: ['stale'] });
    const amount = (minor: number) => formatExactCurrencyFromMinorUnits(minor, 'USD', formattingLocale);
    const substitute = (template: string, values: Record<string, string>) =>
      template.replace(/{{(\w+)}}/g, (_, key) => values[key]);
    try {
      const dialog = await open(page, messages.title);
      await dialog.getByRole('radio', { name: messages.mode.repayment, exact: true }).check();
      await browserExpect(dialog.getByText(messages.repaymentWarning, { exact: true })).toBeVisible();
      await dialog.getByLabel(messages.gross, { exact: true }).fill('75');
      await dialog.getByRole('textbox', { name: messages.reason, exact: true }).fill('Approved payment correction');
      const preview = dialog.getByRole('button', { name: messages.preview, exact: true });
      await preview.click();
      const confirm = dialog.getByRole('button', { name: messages.confirmRepayment, exact: true });
      const money = amount(7500);
      await browserExpect(dialog.getByText(messages.amountDue, { exact: true }).locator('..').locator('dd')).toHaveText(money);
      await browserExpect(dialog.getByText(substitute(messages.repaymentDue, { due: money, currency: 'USD' }), { exact: true })).toBeVisible();
      await browserExpect(confirm).toHaveAccessibleDescription([messages.repaymentConfirmation, messages.repaymentDue]
        .map(template => substitute(template, { cash: money, due: money, currency: 'USD' })).join(' '));
      await capture(page, surface, `${locale}-repayment-confirmation`);
      await confirm.click();
      await browserExpect(dialog.getByRole('alert')).toContainText(messages.staleQuote);
      await browserExpect(dialog.getByRole('status').filter({ hasText: messages.recoveryUsesOriginalKey })).toBeVisible();
      await capture(page, surface, `${locale}-repayment-recovery`);
      await preview.click();
      await confirm.click();
      await browserExpect(dialog.getByRole('status').filter({ hasText: messages.outcome.pending })).toContainText(money);
      const submissions = calls.filter(call => call.action === 'submit').map(call => call.input as AdjustmentSubmission);
      expect(submissions).toHaveLength(2);
      expect(submissions[1].submissionKey).toBe(submissions[0].submissionKey);
      closeAdmission();
      await page.reload();
      await page.getByRole('button', { name: new RegExp(`^${messages.receipt}.*A2B4-C6D8-EC92`) }).click();
      const receipt = page.getByRole('dialog', { name: messages.receipt });
      await browserExpect(receipt.getByRole('status')).toContainText(money);
      await browserExpect(receipt.getByRole('status')).toContainText(messages.outcome.pending);
      await browserExpect(receipt.getByRole('button', { name: messages.refreshReceipt })).toBeVisible();
      expect(acceptedSubmissions).toHaveLength(1);
    } finally { await page.close(); }
  });
});

describe.each(['invoice', 'collections'] as const)('T031 %s receipt consistency', surface => {
  it.each(['accepted', 'recovered'] as const)('preserves a receipt after a payment refresh fails (%s)', async origin => {
    const fixture = await mount({ surface, trackPaymentRefresh: true, behavior: origin === 'recovered' ? ['timeout'] : [] });
    const { page, calls } = fixture;
    try {
      const form = await open(page);
      await fillCustom(page, 'refund', 100);
      await page.getByRole('button', { name: 'Preview adjustment' }).click();
      if (origin === 'accepted') fixture.failPaymentRefresh();
      await page.getByRole('button', { name: 'Confirm adjustment' }).click();
      if (origin === 'recovered') {
        await browserExpect(form.getByRole('alert')).toContainText('No confirmation');
        fixture.acceptSubmission();
        fixture.failPaymentRefresh();
        await form.getByRole('button', { name: 'Refresh receipt' }).click();
      }
      await browserExpect(form.getByText('Pending fulfillment', { exact: false })).toBeVisible();
      await page.keyboard.press('Escape');
      await browserExpect(page.getByRole('button', { name: /^Adjustment receipt/ })).toHaveCount(1);
      await browserExpect(page.getByRole('alert')).toContainText('Payment activity could not be refreshed');
      fixture.resolveLegs('succeeded', 'reserved');
      const before = calls.length;
      const retry = page.getByRole('button', { name: 'Retry payment refresh' });
      await retry.focus();
      await page.keyboard.press('Enter');
      await browserExpect(page.getByRole('alert')).toHaveCount(0);
      await browserExpect(page.getByText(surface === 'invoice' ? 'Refund succeeded' : /100[.]00/).first()).toBeVisible();
      expect(calls.slice(before).filter(call => call.action !== 'collections').map(call => call.action))
        .toEqual(['payment-view']);
      expect(calls.filter(call => call.action === 'submit')).toHaveLength(1);
      expect(fixture.acceptedSubmissions).toHaveLength(1);
    } finally { await fixture.close(); }
  });

  it.each(['complete', 'partial', 'closed viewer'] as const)('opens a fresh synchronized receipt for %s', async result => {
    const fixture = await mount({ surface, trackPaymentRefresh: true });
    const { page, calls } = fixture;
    try {
      const form = await open(page);
      await fillCustom(page, 'split', 150, 100, 50);
      await page.getByRole('button', { name: 'Preview adjustment' }).click();
      await page.getByRole('button', { name: 'Confirm adjustment' }).click();
      await browserExpect(form.getByText('Pending fulfillment', { exact: false })).toBeVisible();
      fixture.resolveLegs('succeeded', result === 'partial' ? 'failed' : 'succeeded');
      const outcome = result === 'partial' ? 'Partially complete' : 'Complete';
      let mainReceipt: string | null = null;
      if (result !== 'closed viewer') {
        await form.getByRole('button', { name: 'Refresh receipt' }).click();
        await browserExpect(form.getByRole('status').getByText(new RegExp(`^${outcome} ·`))).toBeVisible();
        mainReceipt = await form.getByRole('status').filter({ hasText: 'USD 150.00' }).textContent();
      }
      await page.keyboard.press('Escape');
      const reads = calls.filter(call => call.action === 'read').length;
      const saved = await open(page, 'Adjustment receipt');
      await browserExpect(saved.getByRole('status').getByText(new RegExp(`^${outcome} ·`))).toBeVisible();
      if (mainReceipt) expect(await saved.getByRole('status').filter({ hasText: 'USD 150.00' }).textContent()).toBe(mainReceipt);
      expect(calls.filter(call => call.action === 'read')).toHaveLength(reads + 1);
      expect(calls.filter(call => call.action === 'submit')).toHaveLength(1);
      await browserExpect(page.locator('html')).toHaveAttribute('data-refresh-count', '1');
    } finally { await fixture.close(); }
  });

  it.each([true, 'typed'] as const)('announces a failed known receipt check (%s) and clears it on retry', async failure => {
    const fixture = await mount({ surface, trackPaymentRefresh: true });
    const { page, calls } = fixture;
    try {
      const form = await open(page);
      await fillCustom(page, 'refund', 100);
      await page.getByRole('button', { name: 'Preview adjustment' }).click();
      await page.getByRole('button', { name: 'Confirm adjustment' }).click();
      await browserExpect(form.getByText('Pending fulfillment', { exact: false })).toBeVisible();
      fixture.failReceiptRefresh(failure);
      const refresh = form.getByRole('button', { name: 'Refresh receipt' });
      await refresh.focus();
      await page.keyboard.press('Enter');
      await browserExpect(form.getByRole('alert')).toContainText('Last known outcome: Pending fulfillment.');
      await browserExpect(form.getByText(/^Pending fulfillment ·/)).toBeVisible();
      await capture(page, surface, `main-receipt-failure-${failure}`);
      await refresh.click();
      await browserExpect(form.getByRole('alert')).toHaveCount(0);
      expect(calls.filter(call => call.action === 'submit')).toHaveLength(1);
      await browserExpect(page.locator('html')).toHaveAttribute('data-refresh-count', '1');
    } finally { await fixture.close(); }
  });
});

describe.each(['invoice', 'collections'] as const)('T031 %s receipt ordering and access', surface => {
  async function acceptPending(locale: 'en' | 'fr' = 'en', mode: 'refund' | 'split' = 'refund') {
    const fixture = await mount({ surface, locale, trackPaymentRefresh: true });
    const { page } = fixture;
    const labels = localeResources[locale][1].payments.adjustments;
    await open(page, labels.title);
    if (locale === 'fr') {
      await page.getByRole('radio', { name: localeResources.fr[1].payments.adjustments.customGross }).check();
      await page.getByLabel(labels.gross, { exact: true }).fill('100');
      await page.getByLabel(labels.reason).fill('Correction approuvée');
      await page.getByRole('button', { name: labels.preview, exact: true }).click();
      await page.getByRole('button', { name: labels.confirm, exact: true }).click();
    } else {
      await fillCustom(page, mode, mode === 'split' ? 150 : 100, ...(mode === 'split' ? [100, 50] : []));
      await page.getByRole('button', { name: 'Preview adjustment' }).click();
      await page.getByRole('button', { name: 'Confirm adjustment' }).click();
    }
    const form = page.getByRole('dialog', { name: labels.title });
    await browserExpect(form.getByText(new RegExp(`^${labels.outcome.pending} ·`))).toBeVisible();
    return { ...fixture, form, labels };
  }

  it.each(['newer completion', 'receipt denial', 'identity mismatch', 'payment denial'] as const)(
    'retires an older pending response after %s', async change => {
      const fixture = await acceptPending();
      const { page, form, calls } = fixture;
      const reads = () => calls.filter(call => call.action === 'read').length;
      const release = fixture.holdReceiptSnapshot();
      try {
        const before = reads();
        await form.getByRole('button', { name: 'Refresh receipt' }).click();
        await browserExpect.poll(reads).toBe(before + 1);
        if (change === 'newer completion') fixture.resolveLegs('succeeded', 'reserved');
        if (change === 'receipt denial') fixture.revokeReceiptAccess();
        if (change === 'identity mismatch') fixture.mismatchReceiptIdentity();
        if (change === 'payment denial') {
          fixture.revokePaymentAccess();
          await page.evaluate(() => dispatchEvent(new Event('fixture-parent-access-refresh')));
        } else {
          await page.keyboard.press('Escape');
          await open(page, 'Adjustment receipt');
        }
        if (change === 'newer completion') {
          await browserExpect(page.getByText(/^Complete ·/)).toBeVisible();
        } else {
          await browserExpect(page.getByRole('dialog')).toHaveCount(0);
          await browserExpect(page.getByRole('button', { name: /^Adjustment receipt/ })).toHaveCount(0);
        }
        const response = page.waitForResponse(async response => response.url().endsWith('/action/read')
          && (await response.json()).outcome === 'pending');
        release();
        await (await response).finished();
        await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
        if (change === 'newer completion') {
          await browserExpect(page.getByText(/^Complete ·/)).toBeVisible();
          await browserExpect(page.getByText(/^Pending fulfillment ·/)).toHaveCount(0);
          await page.keyboard.press('Escape');
        } else {
          await browserExpect(page.getByRole('button', { name: /^Adjustment receipt/ })).toHaveCount(0);
        }
        expect(reads()).toBe(before + (change === 'payment denial' ? 1 : 2));
        expect(calls.filter(call => call.action === 'submit')).toHaveLength(1);
        expect(fixture.acceptedSubmissions).toHaveLength(1);
      } finally {
        release();
        await fixture.close();
      }
    });

  it.each(['denied', 'mismatched'] as const)('clears a %s receipt after refreshing the main form', async failure => {
    const fixture = await acceptPending();
    const { page, form, calls } = fixture;
    try {
      if (failure === 'denied') fixture.revokeReceiptAccess();
      else fixture.mismatchReceiptIdentity();
      const before = calls.filter(call => call.action === 'read').length;
      await form.getByRole('button', { name: 'Refresh receipt' }).click();
      await browserExpect(form.getByRole('alert')).toContainText('You do not have permission');
      await browserExpect(form.getByText(/^Pending fulfillment ·/)).toHaveCount(0);
      await browserExpect(form.getByRole('button', { name: 'Retry same submission' })).toHaveCount(0);
      await page.keyboard.press('Escape');
      await browserExpect(page.getByRole('button', { name: /^Adjustment receipt/ })).toHaveCount(0);
      expect(calls.filter(call => call.action === 'read')).toHaveLength(before + 1);
      expect(calls.filter(call => call.action === 'submit')).toHaveLength(1);
      await browserExpect(page.locator('html')).toHaveAttribute('data-refresh-count', '1');
    } finally { await fixture.close(); }
  });

  it('updates split legs within the same outcome and reads once per unchanged refresh', async () => {
    const fixture = await acceptPending('en', 'split');
    const { form, page, calls } = fixture;
    try {
      const count = (action: string) => calls.filter(call => call.action === action).length;
      const before = count('read');
      fixture.resolveLegs('succeeded', 'reserved');
      const refresh = form.getByRole('button', { name: 'Refresh receipt' });
      await refresh.click();
      await browserExpect(form.getByText(/^Partially complete ·/)).toBeVisible();
      fixture.resolveLegs('succeeded', 'failed');
      await refresh.click();
      await browserExpect(form.getByText(/50[.]00 · Failed/)).toBeVisible();
      await browserExpect(form.getByText(/^Partially complete ·/)).toBeVisible();
      await page.keyboard.press('Escape');
      const saved = await open(page, 'Adjustment receipt');
      await browserExpect(saved.getByText(/50[.]00 · Failed/)).toBeVisible();
      for (let i = 0; i < 2; i++) {
        const button = saved.getByRole('button', { name: 'Refresh receipt' });
        await button.click();
        await browserExpect(button).toBeEnabled();
      }
      await capture(page, surface, 'split-receipt-agreement');
      await page.keyboard.press('Escape');
      await browserExpect(page.getByRole('button', { name: /^Adjustment receipt/ })).toHaveCount(1);
      expect(count('read')).toBe(before + 5);
      expect(count('submit')).toBe(1);
      expect(fixture.acceptedSubmissions).toHaveLength(1);
      await browserExpect(page.locator('html')).toHaveAttribute('data-refresh-count', '1');
    } finally { await fixture.close(); }
  });

  it('announces the last known receipt outcome in French after a keyboard refresh', async () => {
    const fixture = await acceptPending('fr');
    const { form, page, labels } = fixture;
    try {
      fixture.failReceiptRefresh('typed');
      const button = form.getByRole('button', { name: labels.refreshReceipt });
      await button.focus();
      await page.keyboard.press('Enter');
      const alert = form.getByRole('alert');
      await browserExpect(alert).toContainText(labels.receiptRefreshFailed);
      await browserExpect(alert).toContainText(labels.lastKnownOutcome.replace('{{outcome}}', labels.outcome.pending));
      await capture(page, surface, 'french-receipt-retry');
      await button.click();
      await browserExpect(alert).toHaveCount(0);
      expect(fixture.calls.filter(call => call.action === 'submit')).toHaveLength(1);
    } finally { await fixture.close(); }
  });
});

describe.each(['invoice', 'collections'] as const)('T031 %s receipt persistence after closing', surface => {
  it.each(['acknowledged', 'lost'] as const)('ignores acceptance with an %s response after payment access is lost', async responseKind => {
    const fixture = await mount({ surface, trackPaymentRefresh: true, behavior: responseKind === 'lost' ? ['lost'] : [] });
    const { page, calls, acceptedSubmissions } = fixture;
    try {
      const form = await open(page);
      await fillCustom(page, 'refund', 100);
      await form.getByRole('button', { name: 'Preview adjustment' }).click();
      const release = fixture.holdSubmit();
      try {
        await form.getByRole('button', { name: 'Confirm adjustment' }).click();
        await browserExpect.poll(() => calls.filter(call => call.action === 'submit').length).toBe(1);
        fixture.revokePaymentAccess();
        await page.evaluate(() => dispatchEvent(new Event('fixture-parent-access-refresh')));
        await browserExpect(form).toHaveCount(0);
        await browserExpect(page.getByRole('button', { name: 'Refund or issue credit' })).toHaveCount(0);
        const response = responseKind === 'lost'
          ? page.waitForEvent('requestfailed', request => request.url().endsWith('/action/submit'))
          : page.waitForResponse(response => response.url().endsWith('/action/submit')).then(response => response.finished());
        release();
        await response;
        await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
        expect(acceptedSubmissions).toHaveLength(1);
        expect(calls.filter(call => call.action === 'read')).toHaveLength(0);
        expect(calls.filter(call => call.action === 'payment-view')).toHaveLength(surface === 'invoice' ? 2 : 1);
        await browserExpect(page.getByRole('button', { name: /^Adjustment receipt/ })).toHaveCount(0);
        await browserExpect(page.getByRole('button', { name: 'Retry saved receipt lookup' })).toHaveCount(0);
      } finally {
        release();
      }
    } finally {
      await fixture.close();
    }
  });

  it('clears a failed lookup when its retry returns the wrong settlement', async () => {
    const fixture = await mount({ surface, trackPaymentRefresh: true });
    const { page, calls, acceptedSubmissions } = fixture;
    try {
      const form = await open(page);
      await fillCustom(page, 'refund', 100);
      await form.getByRole('button', { name: 'Preview adjustment' }).click();
      fixture.failReceiptRefresh('typed');
      await form.getByRole('button', { name: 'Confirm adjustment' }).click();
      await browserExpect(form.getByRole('alert')).toContainText('The receipt could not be refreshed');
      await page.keyboard.press('Escape');
      const retry = page.getByRole('button', { name: 'Retry saved receipt lookup' });
      await browserExpect(retry).toBeVisible();
      fixture.mismatchReceiptIdentity();
      await retry.click();
      await browserExpect(retry).toHaveCount(0);
      await browserExpect(page.getByRole('button', { name: /^Adjustment receipt/ })).toHaveCount(0);
      expect(acceptedSubmissions).toHaveLength(1);
      expect(calls.filter(call => call.action === 'read')).toHaveLength(2);
      expect(calls.filter(call => call.action === 'submit')).toHaveLength(1);
    } finally {
      await fixture.close();
    }
  });

  it.each(['late acceptance', 'typed read failure', 'transport read failure'] as const)(
    'recovers a saved receipt after %s without reloading', async scenario => {
      const fixture = await mount({ surface, trackPaymentRefresh: true });
      const { page, calls, acceptedSubmissions } = fixture;
      const count = (action: string) => calls.filter(call => call.action === action).length;
      try {
        const form = await open(page);
        await fillCustom(page, 'refund', 100);
        await form.getByRole('button', { name: 'Preview adjustment' }).click();
        const release = scenario === 'late acceptance' ? fixture.holdSubmit() : undefined;
        try {
          if (!release) fixture.failReceiptRefresh(scenario === 'typed read failure' ? 'typed' : true);
          await form.getByRole('button', { name: 'Confirm adjustment' }).click();
          await browserExpect.poll(() => count('submit')).toBe(1);
          if (release) {
            expect(acceptedSubmissions).toHaveLength(0);
          } else {
            await browserExpect(form.getByRole('alert')).toContainText('The receipt could not be refreshed');
          }
          await page.keyboard.press('Escape');
          await browserExpect(form).toHaveCount(0);
        } finally {
          release?.();
        }
        await browserExpect.poll(() => acceptedSubmissions.length).toBe(1);
        const saved = page.getByRole('button', { name: /^Adjustment receipt/ });
        const retry = page.getByRole('button', { name: 'Retry saved receipt lookup' });
        if (!release) {
          await browserExpect(saved).toHaveCount(0);
          await browserExpect(page.getByRole('alert')).toContainText('Some saved receipts could not be loaded');
          expect(count('read')).toBe(1);
          await retry.click();
        }
        await browserExpect(saved).toHaveCount(1);
        await browserExpect(retry).toHaveCount(0);
        await browserExpect(page.locator('html')).toHaveAttribute('data-refresh-count', '1');
        await saved.click();
        const receipt = page.getByRole('dialog', { name: 'Adjustment receipt' });
        await browserExpect(receipt.getByRole('status')).toContainText('Pending fulfillment');
        expect(count('read')).toBe(release ? 2 : 3);
        expect(count('submit')).toBe(1);
        expect(acceptedSubmissions).toHaveLength(1);
        expect(count('payment-view')).toBe(surface === 'invoice' ? 2 : 1);
      } finally {
        await fixture.close();
      }
    },
  );
});

describe.each(['invoice', 'collections'] as const)('T031 %s lost-response recovery after closing', surface => {
  it.each(['before the response', 'during the recovery read', 'after a failed recovery read'] as const)(
    'recovers the submission when the form closes %s', async scenario => {
      const fixture = await mount({ surface, trackPaymentRefresh: true, behavior: ['lost'] });
      const { page, calls, acceptedSubmissions } = fixture;
      const count = (action: string) => calls.filter(call => call.action === action).length;
      try {
        const form = await open(page);
        await fillCustom(page, 'refund', 100);
        await form.getByRole('button', { name: 'Preview adjustment' }).click();
        const release = scenario === 'before the response' ? fixture.holdSubmit()
          : scenario === 'during the recovery read' ? fixture.holdRead() : undefined;
        try {
          if (!release) fixture.failReceiptRefresh('typed');
          await form.getByRole('button', { name: 'Confirm adjustment' }).click();
          await browserExpect.poll(() => count(scenario === 'before the response' ? 'submit' : 'read')).toBe(1);
          if (!release) await browserExpect(form.getByRole('alert')).toContainText('No confirmation');
          await page.keyboard.press('Escape');
          await browserExpect(form).toHaveCount(0);
        } finally {
          release?.();
        }

        const saved = page.getByRole('button', { name: /^Adjustment receipt/ });
        const retry = page.getByRole('button', { name: 'Retry saved receipt lookup' });
        if (!release) {
          await browserExpect(retry).toBeVisible();
          await retry.click();
        }
        await browserExpect(saved).toHaveCount(1);
        await browserExpect(retry).toHaveCount(0);
        await browserExpect(page.locator('html')).toHaveAttribute('data-refresh-count', '1');
        await saved.click();
        const receipt = page.getByRole('dialog', { name: 'Adjustment receipt' });
        await browserExpect(receipt.getByRole('status')).toContainText('Pending fulfillment');
        expect(count('read')).toBe(release ? 2 : 3);
        expect(count('submit')).toBe(1);
        expect(acceptedSubmissions).toHaveLength(1);
        expect(count('payment-view')).toBe(surface === 'invoice' ? 2 : 1);
        const submission = calls.find(call => call.action === 'submit')?.input as AdjustmentSubmission;
        expect(calls.filter(call => call.action === 'read').map(call => call.input)).toEqual(
          Array(count('read')).fill(expect.objectContaining({ submissionKey: submission.submissionKey })),
        );
      } finally {
        await fixture.close();
      }
    },
  );
});

// The app's own Tailwind build, so the dialog has its real height limit and scroll area.
async function compileAppStyles() {
  const require = createRequire(import.meta.url);
  const root = fileURLToPath(new URL('../../../../', import.meta.url));
  const config = require('tailwindcss/loadConfig')(join(root, 'server/tailwind.config.ts'));
  const globals = join(root, 'server/src/app/globals.css');
  const { css } = await require('postcss')([require('tailwindcss')({
    ...config, content: ['ui', 'billing'].map(name => join(root, `packages/${name}/src/**/*.{ts,tsx}`)),
  })]).process(await readFile(globals, 'utf8'), { from: globals });
  return css as string;
}

// toBeVisible() also passes for content scrolled out of view, so measure and hit-test the box.
function placement(alert: Locator) {
  return alert.evaluate(element => {
    const box = element.getBoundingClientRect();
    const dialog = element.closest('[role="dialog"]')!.getBoundingClientRect();
    return {
      insideDialog: box.height > 0 && box.top >= Math.max(dialog.top, 0) && box.bottom <= Math.min(dialog.bottom, innerHeight)
        && box.left >= dialog.left && box.right <= dialog.right,
      unclipped: [box.top + 2, box.bottom - 2].every(y => element.contains(document.elementFromPoint(box.left + box.width / 2, y))),
    };
  });
}
const inView = { insideDialog: true, unclipped: true };

// Each insertion of an alert is one screen reader announcement.
async function countAlerts(page: Page) {
  await page.evaluate(() => {
    document.documentElement.dataset.alerts = '0';
    new MutationObserver(records => {
      const added = records.flatMap(record => [...record.addedNodes])
        .filter((node): node is Element => node instanceof Element)
        .reduce((sum, node) => sum + Number(node.matches('[role="alert"]')) + node.querySelectorAll('[role="alert"]').length, 0);
      document.documentElement.dataset.alerts = String(Number(document.documentElement.dataset.alerts) + added);
    }).observe(document.body, { childList: true, subtree: true });
  });
  return () => page.evaluate(() => Number(document.documentElement.dataset.alerts));
}

// Returns the distance the dialog body can scroll, and moves it to the requested end.
function scrollBody(control: Locator, to?: 'top' | 'bottom') {
  return control.evaluate((element, to) => {
    let body = element.parentElement!;
    while (getComputedStyle(body).overflowY !== 'auto') body = body.parentElement!;
    if (to) body.scrollTop = to === 'top' ? 0 : body.scrollHeight;
    return body.scrollHeight - body.clientHeight;
  }, to);
}

describe.each(['invoice', 'collections'] as const)('T031 %s dialog message placement', surface => {
  let css: string;
  beforeAll(async () => { css = await compileAppStyles(); }, 60_000);

  describe.each([[1366, 768], [1440, 900], [1920, 1080]])('at %ix%i', (width, height) => {
    const layout = () => ({ css, viewport: { width, height } });
    const storedKeys = (page: Page) => page.evaluate(() => Object.keys(localStorage)
      .filter(location => location.startsWith('algapay-adjustment:'))
      .map(location => location.slice(location.lastIndexOf(':') + 1)));

    it('keeps the stale-quote explanation in view through the refreshed preview', async () => {
      const fixture = await mount({ surface, behavior: ['stale'] }, layout());
      const { page, calls } = fixture;
      try {
        const dialog = await open(page);
        // The split fields put the refreshed preview below the fold at every size here.
        await fillCustom(page, 'split', 150, 100, 50);
        await dialog.getByRole('button', { name: 'Preview adjustment' }).click();
        const confirm = dialog.getByRole('button', { name: 'Confirm adjustment', exact: true });
        await browserExpect(confirm).toBeEnabled();
        const announcements = await countAlerts(page);
        const release = fixture.holdQuote();
        const alert = dialog.getByRole('alert');
        try {
          await confirm.click();
          await browserExpect(alert).toContainText('quote has changed');
          expect(await placement(alert)).toEqual(inView);
        } finally { release(); }
        const preview = dialog.getByRole('heading', { name: 'Projected outcome after completion' });
        await browserExpect(preview).toBeFocused();
        await browserExpect(confirm).toBeEnabled();
        await capture(page, surface, `stale-placement-${width}x${height}`);
        expect(await scrollBody(confirm)).toBeGreaterThan(0);
        expect(await placement(alert)).toEqual(inView);
        expect(await announcements()).toBe(1);
        const submitted = calls.filter(call => call.action === 'submit').map(call => call.input as AdjustmentSubmission);
        expect(submitted).toHaveLength(1);
        expect(await storedKeys(page)).toEqual([submitted[0].submissionKey]);
      } finally { await fixture.close(); }
    });

    it('brings the blocked-credit explanation into view on every confirmation', async () => {
      const fixture = await mount({ surface, behavior: ['timeout'] }, layout());
      const { page, calls, acceptedSubmissions } = fixture;
      try {
        let dialog = await open(page);
        await fillCustom(page, 'refund', 100);
        await dialog.getByRole('button', { name: 'Preview adjustment' }).click();
        await dialog.getByRole('button', { name: 'Confirm adjustment', exact: true }).click();
        await browserExpect(dialog.getByRole('alert')).toContainText('No confirmation');
        const original = calls.find(call => call.action === 'submit')!.input as AdjustmentSubmission;

        fixture.restrictToCredit();
        await page.reload();
        dialog = await open(page);
        await dialog.getByRole('button', { name: 'Re-enter adjustment details', exact: true }).click();
        await fillCustom(page, 'credit', 100);
        await dialog.getByRole('button', { name: 'Preview adjustment' }).click();
        const confirm = dialog.getByRole('button', { name: 'Confirm adjustment', exact: true });
        await browserExpect(confirm).toBeEnabled();
        const announcements = await countAlerts(page);
        const alert = dialog.getByRole('alert');
        for (const [attempt, scroll] of (['bottom', 'top', 'bottom'] as const).entries()) {
          expect(await scrollBody(confirm, scroll)).toBeGreaterThan(0);
          await confirm.click();
          await browserExpect(alert).toContainText('Ask a billing administrator');
          if (attempt === 0) await capture(page, surface, `blocked-placement-${width}x${height}`);
          expect(await placement(alert)).toEqual(inView);
          await browserExpect(confirm).toBeFocused();
          await expect.poll(announcements).toBe(attempt + 1);
        }
        expect(calls.filter(call => call.action === 'submit')).toHaveLength(1);
        expect(acceptedSubmissions).toHaveLength(0);
        expect(await storedKeys(page)).toEqual([original.submissionKey]);
      } finally { await fixture.close(); }
    });
  });
});
