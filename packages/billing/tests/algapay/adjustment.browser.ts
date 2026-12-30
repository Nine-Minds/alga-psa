import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromium, expect as browserExpect, type Browser, type Page } from '@playwright/test';
import { build, type Plugin } from 'vite';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import billing from '../../vitest.config';
import { calculateAdjustmentQuote, calculateSettlementCapacity, type AdjustmentQuoteState } from '../../src/services/algapay/adjustmentQuoteCalculation';
import { deriveSelectedLineGross } from '../../src/lib/invoiceAdjustmentAllocation';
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

let browser: Browser;
let javascript: string;
beforeAll(async () => {
  const result = await build({
    configFile: false,
    logLevel: 'error',
    resolve: billing.resolve,
    plugins: [fixtureSeams],
    esbuild: { jsx: 'automatic', jsxDev: false },
    define: { 'process.env.NODE_ENV': JSON.stringify('production') },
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

async function mount(options: {
  surface: 'invoice' | 'collections';
  flag?: 'off' | 'unresolved';
  admission?: 'closed' | 'denied';
  legacy?: 'denied';
  readOnly?: boolean;
  reopenTab?: boolean;
  paid?: number;
  modes?: Array<Input['mode']>;
  locale?: 'fr';
  blockCash?: boolean;
  multiple?: boolean;
  behavior?: Array<'timeout' | 'lost' | 'stale' | 'conflict' | 'late-original'>;
} ) {
  const context = await browser.newContext();
  async function newPage() {
    const page = await context.newPage();
    page.setDefaultTimeout(4000);
    page.on('pageerror', error => console.error('Adjustment fixture page error:', error.message));
    return page;
  }
  const calls: Array<{ action: string; input: unknown }> = [];
  const paid = options.paid ?? 50000;
  const state: AdjustmentQuoteState = {
    tenant: 'fixture', source: {
      ...source, currency: 'USD', clientId: 'client', billingProfileId: 'profile', billingProfileActive: true,
      settled: paid, allocated: paid, transactionId: 'txn-500', delegationId: 'delegation', remotePaymentId: 'payment-500',
    },
    invoiceGross: 50000, netPaid: paid, creditApplied: 0, availableFutureCredit: 0, lines: [sourceLine],
    priorCorrections: [], commitments: [],
    policy: { autoApplyEnabled: true, applicationOrder: 'oldest_first', eligibleServiceTypeIds: null, serviceTypeRestrictionMode: 'all' },
  };
  let accepted: (AdjustmentSubmission & { adjustmentId: string }) | undefined;
  let cashState = 'reserved';
  let creditState = 'reserved';
  let revision = 0;
  const behavior = [...options.behavior ?? []];
  const mode = options.modes ?? ['refund', 'repayment', 'credit', 'split'];
  let delayQuote: (() => Promise<void>) | undefined;
  let mapping = true;
  let remaining = sourceLine.gross;

  function quote(input: Input) {
    if ('selection' in input && input.selection.kind === 'custom' && !mapping) return fixtureError('mappingRequired');
    let gross = 'gross' in input ? input.gross : null;
    if (!('gross' in input) && input.selection.kind === 'lines') {
      gross = deriveSelectedLineGross(state.lines, [], 'USD', input.selection.lines);
    }
    if (!gross) return fixtureError('lineSelectionInvalid');
    const cash = input.mode === 'credit' ? 0 : input.mode === 'split' ? input.cash! : gross;
    const amount = { currency: 'USD', fractionDigits: 2, gross, cash, futureCredit: gross - cash };
    const result = calculateAdjustmentQuote(state, input.mode === 'repayment'
      ? { ...amount, mode: input.mode }
      : { ...amount, mode: input.mode, selection: input.selection.kind === 'lines' ? input.selection : {
        kind: 'custom', mapping: { adjustmentItemId: 'adjustment-item', lines: [{
          lineId: sourceLine.lineId, revenueAccountId: 'revenue', taxTreatment: 'original', taxes: [{ taxId: 'original-tax', taxCode: 'tax' }],
        }] },
      } });
    if (result.kind !== 'quoted') return fixtureError('invalidInput');
    return { ...result, quote: { ...result.quote, version: `v1:${String(revision).padStart(64, '0')}` } };
  }

  await context.route('http://adjustment.test/**', async route => {
    const pathname = new URL(route.request().url()).pathname;
    if (pathname === '/') return route.fulfill({ contentType: 'text/html', body: '<script>globalThis.process = {env: {NODE_ENV: "production"}}</script><style>       [role="dialog"] { position: fixed; inset: 5vh 20vw auto; max-height: 90vh; overflow: auto;         transform: none !important; z-index: 20; background: white; padding: 1rem; }       [role="listbox"] { background: white; }     </style><main id="root"></main><script type="module" src="/fixture.js"></script>' });
    if (pathname === '/fixture.js') return route.fulfill({ contentType: 'application/javascript', body: javascript });
    if (!pathname.startsWith('/action/')) return route.fulfill({ status: 404 });
    const action = pathname.slice('/action/'.length);
    const input: unknown = route.request().postDataJSON();
    calls.push({ action, input });
    if (action === 'invoice' || action === 'collections') {
      if (options.admission === 'closed') return route.fulfill({ json: fixtureError('disabled') });
      if (options.admission === 'denied') return route.fulfill({ json: fixtureError('permissionDenied') });
      const eligible = {
          source: { ...source, currency: 'USD', allocated: paid },
          billingProfileName: 'Main billing profile', method: 'card', settledAt: '2026-12-20T12:00:00Z',
          lineLimits: [{ ...sourceLine, gross: remaining, description: 'Managed services' }],
          choices: mode.map(value => ({
            mode: value, maximumGross: Math.min(remaining, calculateSettlementCapacity(state, value).maximumGross),
            unavailableMessageKey: options.blockCash && value !== 'credit'
              ? 'msp/billing:payments.adjustments.refundsDisabled' : null,
          })),
      };
      const alternate = { ...eligible, source: { ...eligible.source, allocationId: 'allocation-other' },
        settledAt: '2026-12-21T12:00:00Z' };
      return route.fulfill({ json: {
        kind: 'settlements', actorId, invoiceNumber: 'INV-500', clientName: 'Northwind',
        settlements: options.multiple ? [eligible, alternate] : [eligible],
      } });
    }
    if (action === 'quote') {
      const outcome = quote(input as Input);
      const hold = delayQuote;
      delayQuote = undefined;
      await hold?.();
      return route.fulfill({ json: outcome });
    }
    if (action === 'submit') {
      const fault = behavior.shift();
      if (fault === 'stale') {
        revision++;
        return route.fulfill({ json: fixtureError('staleQuote') });
      }
      if (fault === 'conflict') return route.fulfill({ json: fixtureError('submissionConflict') });
      if (fault === 'timeout') return route.abort();
      const submission = input as AdjustmentSubmission;
      if (fault === 'late-original') {
        const original = calls.find(call => call.action === 'submit')!.input as AdjustmentSubmission;
        accepted = { ...original, adjustmentId: randomUUID() };
      }
      if (accepted?.submissionKey === submission.submissionKey) {
        return route.fulfill({ json: fixtureError('submissionConflict') });
      }
      accepted = { ...submission, adjustmentId: randomUUID() };
      if (fault === 'lost') return route.abort();
      return route.fulfill({ json: {
        kind: 'reserved', adjustmentId: accepted.adjustmentId, currency: 'USD', gross: submission.gross,
        legs: [
          ...(submission.cash ? [{ legId: 'cash', kind: 'cash', amount: submission.cash }] : []),
          ...(submission.futureCredit ? [{ legId: 'credit', kind: 'credit', amount: submission.futureCredit }] : []),
        ],
      } });
    }
    if (action === 'read') {
      if (!accepted || (input as { submissionKey: string }).submissionKey !== accepted.submissionKey) return route.fulfill({ json: { kind: 'rejected' } });
      const current = accepted;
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
      return route.fulfill({ json: {
        kind: 'adjustment', source: { ...source, transactionId: 'txn-500' }, mode: accepted.mode, adjustmentId: accepted.adjustmentId, currency: 'USD', createdAt: '2026-12-20T12:00:00Z',
        outcome: success === legs.length ? 'complete' : success ? 'partially_complete' : 'pending', legs,
      } });
    }
    return route.fulfill({ json: { commandId: 'legacy', amountMinor: 100, remainingRefundableMinor: paid - 100 } });
  });
  const query = new URLSearchParams(Object.entries(options).filter(([, value]) => value !== undefined)
    .map(([key, value]) => [key, String(value)]));
  const page = await newPage();
  if (!options.reopenTab) page.once('close', () => { void context.close().catch(() => {}); });
  await page.goto(`http://adjustment.test/?${query}`);
  return {
    page, calls,
    async reopen() {
      await page.close();
      const reopened = await newPage();
      await reopened.goto(`http://adjustment.test/?${query}`);
      return reopened;
    },
    close: () => context.close(),
    setRemaining(value: number) { remaining = value; },
    resolveLegs(cash: string, credit: string) { cashState = cash; creditState = credit; },
    setMapping(value: boolean) { mapping = value; },
    holdQuote() {
      let release!: () => void;
      const pending = new Promise<void>(resolve => { release = resolve; });
      delayQuote = () => pending;
      return release;
    },
  };
}

async function open(page: Page, title = 'Refund or Issue Credit') {
  await page.getByRole('button', { name: title, exact: true }).click();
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
  await browserExpect(page.getByText(label, { exact: true }).locator('..').locator('dd')).toHaveText(value);
}

describe.each(['invoice', 'collections'] as const)('T031 %s entry', surface => {
  it.each(['off', 'unresolved', 'closed'] as const)('preserves legacy behavior with flag/admission %s', async gate => {
    const { page, calls } = await mount(gate === 'closed' ? { surface, admission: gate } : { surface, flag: gate });
    try {
      const legacy = page.getByRole('button', { name: surface === 'invoice' ? 'Issue refund' : 'Refund', exact: true });
      if (surface === 'invoice' && gate === 'off') {
        await browserExpect(legacy).toHaveCount(0);
      } else {
        await browserExpect(legacy).toBeVisible();
        await legacy.click();
        await browserExpect(page.getByRole('dialog')).toBeVisible();
      }
      await browserExpect(page.getByRole('button', { name: 'Refund or Issue Credit' })).toHaveCount(0);
      expect(calls.map(call => call.action)).toEqual(gate === 'closed' ? [surface] : []);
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
    } finally { await page.close(); }
  });

  it('keeps denied sources out of the editor', async () => {
    const { page, calls } = await mount({ surface, admission: 'denied', legacy: 'denied' });
    try {
      await expect.poll(() => calls.length).toBe(1);
      await browserExpect(page.getByRole('button', { name: 'Refund or Issue Credit' })).toHaveCount(0);
    } finally { await page.close(); }
  });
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
  const { page, calls } = await mount({ surface: mode === 'credit' || mode === 'split' ? 'collections' : 'invoice', paid: paid * 100 });
  try {
    await open(page);
    await fillCustom(page, mode, gross, mode === 'split' ? cash : undefined, mode === 'split' ? credit : undefined);
    await page.getByRole('button', { name: 'Preview adjustment' }).click();
    const dollars = (amount: number) => `USD ${amount.toFixed(2)}`;
    await expectAmount(page, 'Original invoice gross', 'USD 500.00');
    await expectAmount(page, 'Cash returned to original method', dollars(cash));
    await expectAmount(page, 'Immediate price correction on this invoice', dollars(offset));
    await expectAmount(page, 'New non-expiring account credit', dollars(credit));
    await expectAmount(page, 'Resulting amount due', dollars(due));
    await expectAmount(page, 'Resulting net payment', dollars(paid - cash));
    await browserExpect(page.getByText(/Confirm in USD/)).toBeVisible();
    expect(calls.filter(call => call.action === 'submit')).toHaveLength(0);
    if (mode === 'repayment') {
      await browserExpect(page.getByText(/customer will owe/)).toContainText(dollars(due));
      await page.getByRole('button', { name: 'Confirm refund and repayment request' }).click();
      await browserExpect(page.getByText('Pending fulfillment')).toBeVisible();
      const payload = calls.find(call => call.action === 'submit')?.input;
      expect(payload).toMatchObject({ cash: cash * 100, futureCredit: 0, mode: 'repayment' });
      expect(payload).not.toHaveProperty('selection');
    }
  } finally { await page.close(); }
});

it('shows disabled remedies and validates custom mapping, amount precision, and split totals', async () => {
  const { page, setMapping } = await mount({ surface: 'collections', blockCash: true });
  try {
    const dialog = await open(page);
    await browserExpect(dialog.getByRole('radio', { name: modeLabel.refund })).toBeDisabled();
    await browserExpect(dialog.getByText(/Enable refunds/).first()).toBeVisible();
    await fillCustom(page, 'credit', 0.001);
    await page.getByRole('button', { name: 'Preview adjustment' }).click();
    await browserExpect(dialog.getByRole('alert')).toContainText('positive amount');
    await page.getByLabel('Adjustment gross amount').fill('150');
    setMapping(false);
    await page.getByRole('button', { name: 'Preview adjustment' }).click();
    await browserExpect(dialog.getByRole('alert')).toContainText('revenue and tax mappings');
    await browserExpect(dialog.getByRole('button', { name: 'Confirm adjustment' })).toHaveCount(0);
  } finally { await page.close(); }

  const split = await mount({ surface: 'invoice' });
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
  const { page, calls, holdQuote } = await mount({ surface: 'invoice' });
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
    await changeLine('Partial gross amount');
    await page.getByLabel('Line gross amount').fill('100');
    await page.getByRole('button', { name: 'Preview adjustment' }).click();
    await expectAmount(page, 'Cash returned to original method', 'USD 100.00');
    const obsolete = page.waitForResponse(response => response.url().endsWith('/action/quote'));
    release();
    await obsolete;
    await expectAmount(page, 'Cash returned to original method', 'USD 100.00');
    await changeLine('Partial quantity');
    await page.getByLabel('Quantity to adjust').fill('1.5');
    await page.getByRole('button', { name: 'Preview adjustment' }).click();
    await expectAmount(page, 'Cash returned to original method', 'USD 150.00');
    await browserExpect(page.getByText('Tax component 1 · USD 15.00')).toBeVisible();
  } finally { await page.close(); }
});

it('requires renewed confirmation for a stale quote and recovers a lost response on reload', async () => {
  const { page, calls, resolveLegs, setRemaining } = await mount({ surface: 'collections', behavior: ['stale', 'lost'] });
  try {
    await open(page);
    await fillCustom(page, 'split', 150, 100, 50);
    await page.getByRole('button', { name: 'Preview adjustment' }).click();
    const confirm = page.getByRole('button', { name: 'Confirm adjustment' });
    await confirm.evaluate((button: HTMLButtonElement) => { button.click(); button.click(); });
    await browserExpect(page.getByRole('alert')).toContainText('quote has changed');
    await browserExpect(confirm).toBeVisible();
    expect(calls.filter(call => call.action === 'submit')).toHaveLength(1);
    await confirm.click();
    await browserExpect(page.getByText('Pending fulfillment')).toBeVisible();
    const [first, second] = calls.filter(call => call.action === 'submit').map(call => call.input as AdjustmentSubmission);
    expect(second.expectedQuoteRevision).not.toBe(first.expectedQuoteRevision);
    await page.reload();
    const receipt = await open(page);
    await browserExpect(receipt.getByRole('status')).toContainText('Pending fulfillment');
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
    expect(calls.filter(call => call.action === 'collections').at(-1)?.input)
      .toMatchObject({ transactionReference: 'txn-500' });
  } finally { await page.close(); }
});

it('retries only the identical submission after a timeout and reload', async () => {
  const { page, calls } = await mount({ surface: 'invoice', behavior: ['timeout'] });
  try {
    await open(page);
    await fillCustom(page, 'refund', 100);
    await page.getByRole('button', { name: 'Preview adjustment' }).click();
    await page.getByRole('button', { name: 'Confirm adjustment' }).click();
    await browserExpect(page.getByRole('alert')).toContainText('No confirmation');
    await page.reload();
    await open(page);
    await page.getByRole('button', { name: 'Retry same submission' }).click();
    await browserExpect(page.getByText('Pending fulfillment')).toBeVisible();
    const submissions = calls.filter(call => call.action === 'submit');
    expect(submissions).toHaveLength(2);
    expect(submissions[1].input).toEqual(submissions[0].input);
  } finally { await page.close(); }
});

it('restores the reviewed line draft and requotes after a timeout, reload and stale retry', async () => {
  const { page, calls } = await mount({ surface: 'invoice', behavior: ['timeout', 'stale'] });
  try {
    await open(page);
    await page.getByRole('radio', { name: modeLabel.split, exact: true }).check();
    await page.getByRole('combobox', { name: 'Adjustment for Managed services' }).click();
    await page.getByRole('option', { name: 'Partial quantity' }).click();
    await page.getByLabel('Quantity to adjust').fill('1.5');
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
    await browserExpect(page.getByLabel('Quantity to adjust')).toHaveValue('1.5');
    await browserExpect(page.getByLabel('Cash refund', { exact: true })).toHaveValue('100.00');
    await browserExpect(page.getByLabel('Reason for adjustment')).toHaveValue('Restore the saved draft');
    const confirm = page.getByRole('button', { name: 'Confirm adjustment' });
    await browserExpect(confirm).toBeVisible();
    expect(calls.filter(call => call.action === 'quote')).toHaveLength(2);
    expect(calls.filter(call => call.action === 'submit')).toHaveLength(2);
    await confirm.click();
    await browserExpect(page.getByText('Pending fulfillment')).toBeVisible();
    const submissions = calls.filter(call => call.action === 'submit').map(call => call.input as AdjustmentSubmission);
    expect(submissions[1]).toEqual(submissions[0]);
    expect(submissions[2]).toEqual({ ...submissions[0], expectedQuoteRevision: submissions[2].expectedQuoteRevision });
    expect(submissions[2].expectedQuoteRevision).not.toBe(submissions[0].expectedQuoteRevision);
  } finally { await page.close(); }
});

it.each([false, true])('recovers an orphaned locator from a new tab (late original: %s)', async late => {
  const fixture = await mount({ surface: 'collections', reopenTab: true, behavior: late ? ['timeout', 'late-original'] : ['timeout'] });
  try {
    await open(fixture.page);
    await fillCustom(fixture.page, 'refund', 100);
    await fixture.page.getByRole('button', { name: 'Preview adjustment' }).click();
    await fixture.page.getByRole('button', { name: 'Confirm adjustment' }).click();
    await browserExpect(fixture.page.getByRole('alert')).toContainText('No confirmation');
    const page = await fixture.reopen();
    await open(page);
    expect(await page.evaluate(() => sessionStorage.length)).toBe(0);
    await page.getByRole('button', { name: 'Re-enter adjustment details' }).click();
    await fillCustom(page, 'refund', late ? 150 : 100);
    await page.getByRole('button', { name: 'Preview adjustment' }).click();
    const confirm = page.getByRole('button', { name: 'Confirm adjustment' });
    await browserExpect(confirm).toBeVisible();
    expect(fixture.calls.filter(call => call.action === 'submit')).toHaveLength(1);
    await confirm.click();
    await browserExpect(page.getByText('Pending fulfillment')).toBeVisible();
    const submissions = fixture.calls.filter(call => call.action === 'submit');
    const original = submissions[0].input as AdjustmentSubmission;
    expect(submissions).toHaveLength(2);
    expect(submissions[1].input).toMatchObject({ submissionKey: original.submissionKey, gross: late ? 15000 : 10000 });
    await browserExpect(page.getByRole('dialog').getByRole('status').filter({ hasText: 'Pending fulfillment' }))
      .toContainText('USD 100.00');
  } finally { await fixture.close(); }
});

it('supports keyboard-only opening and focus return with a French preview', async () => {
  const { page } = await mount({ surface: 'invoice', locale: 'fr' });
  try {
    const trigger = page.getByRole('button', { name: 'Rembourser ou émettre un avoir' });
    await trigger.focus();
    await page.keyboard.press('Enter');
    const dialog = page.getByRole('dialog', { name: 'Rembourser ou émettre un avoir' });
    await browserExpect(dialog).toBeVisible();
    await browserExpect(dialog.getByRole('radio', { name: /Rembourser sur/ })).toBeFocused();
    await page.keyboard.press('ArrowDown');
    await browserExpect(dialog.getByRole('radio', { name: 'Émettre un avoir' })).toBeChecked();
    await dialog.getByRole('radio', { name: 'Montant TTC personnalisé' }).check();
    await page.getByLabel('Montant TTC de l’ajustement').fill('150,50');
    await page.getByLabel('Motif de l’ajustement').fill('Avoir approuvé');
    await page.getByRole('button', { name: 'Prévisualiser l’ajustement' }).click();
    await browserExpect(page.getByRole('heading', { name: 'Résultat prévu après exécution' })).toBeFocused();
    await browserExpect(page.getByText(/Confirmez en USD/)).toContainText('150,50');
    await page.keyboard.press('Escape');
    await browserExpect(trigger).toBeFocused();
  } finally { await page.close(); }
});

it('keeps the read-only invoice timeline free of adjustment controls', async () => {
  const { page, calls } = await mount({ surface: 'invoice', readOnly: true });
  try {
    await browserExpect(page.getByRole('button', { name: /AlgaPay payment activity/ })).toBeVisible();
    await browserExpect(page.getByRole('button', { name: 'Refund or Issue Credit' })).toHaveCount(0);
    expect(calls).toEqual([]);
  } finally { await page.close(); }
});

it('quotes the selected allocation and discards the previous allocation’s preview', async () => {
  const { page, calls } = await mount({ surface: 'collections', multiple: true, behavior: ['conflict'] });
  try {
    const dialog = await open(page);
    await fillCustom(page, 'refund', 100);
    await dialog.getByRole('button', { name: 'Preview adjustment' }).click();
    await expectAmount(page, 'Cash returned to original method', 'USD 100.00');
    await dialog.getByRole('combobox', { name: 'Invoice payment allocation' }).click();
    await page.getByRole('option', { name: /Payment 2/ }).click();
    await browserExpect(dialog.getByRole('button', { name: 'Confirm adjustment' })).toHaveCount(0);
    await fillCustom(page, 'credit', 150);
    await dialog.getByRole('button', { name: 'Preview adjustment' }).click();
    await expectAmount(page, 'New non-expiring account credit', 'USD 150.00');
    await dialog.getByRole('button', { name: 'Confirm adjustment' }).click();
    await browserExpect(dialog.getByRole('alert')).toContainText('already used');
    await browserExpect(dialog.getByRole('button', { name: 'Confirm adjustment' })).toHaveCount(0);
    const submissions = calls.filter(call => call.action === 'submit');
    expect(submissions).toHaveLength(1);
    expect(submissions[0]?.input).toMatchObject({ source: { allocationId: 'allocation-other' }, mode: 'credit' });
  } finally { await page.close(); }
});
