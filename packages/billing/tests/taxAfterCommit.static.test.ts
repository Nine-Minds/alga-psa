import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

/**
 * Every save that leaves a tax provider draft pending has to ask for its tax
 * after the commit (`calculateTaxAfterCommit`). Callers are discovered by
 * parsing the source; only the functions that pass a caller's transaction on are
 * declared, and each declaration is verified.
 */

const repoRoot = path.resolve(__dirname, '../../..');
const SOURCE_ROOTS = ['packages', 'shared', 'server/src', 'ee', 'services'];
const SKIPPED_DIRECTORIES = new Set([
  'node_modules', 'dist', 'build', 'coverage', '__tests__', '__mocks__', 'test', 'tests', 'test-utils',
]);

const STEPS = new Set(['calculateTaxAfterCommit', 'calculateWorkflowInvoiceTaxAfterCommit']);

/** Commit hooks flush from these frames. Every other `*.transaction(...)` drops them. */
const FLUSHING = new Set(['withTransaction', 'inCommitHookTransaction', 'withTenantTransaction', 'withTenantTransactionRetryReadOnly']);
const DROPPING = new Set(['transaction', 'withKnexTransaction', 'withAdminTransaction']);

/**
 * Functions that save inside a transaction their caller may own, so each of
 * their call sites is checked too.
 * - `caller`: leaves tax pending; whoever calls it runs the step.
 * - `inside`: runs the step (deferred to the commit), itself or through another `inside` function.
 */
interface Nested {
  step: 'caller' | 'inside';
  /** Also opens its own transaction, so a call outside any frame is fine. */
  opensOwn?: boolean;
  matches?: (call: ts.CallExpression) => boolean;
}

const NESTED: Record<string, Nested> = {
  calculateAndDistributeTax: { step: 'caller' },
  markInvoiceTaxPending: { step: 'caller' },
  restateProviderDraftPending: { step: 'caller' },
  remarkProviderInvoiceTax: { step: 'inside' },
  // Without a transaction argument the engine owns the commit itself.
  recalculateInvoice: { step: 'inside', matches: (call) => isMethodCall(call) && call.arguments.length > 1 },
  updateConfiguration: { step: 'inside', matches: isMethodCall },
  rebindConfiguration: { step: 'inside', opensOwn: true, matches: isMethodCall },
  addServiceToLiveContractLine: { step: 'inside' },
  addToLockedLine: { step: 'inside' },
  applyContractLineServiceMembershipChangesInTransaction: { step: 'inside' },
  addServiceToContractLineInTransaction: { step: 'inside' },
  executeSingleQuantityApplyAttempt: { step: 'inside' },
  applyMarketplaceContractItemQuantity: { step: 'inside', opensOwn: true },
  applyMarketplaceClientQuantitiesForPeriod: { step: 'inside', opensOwn: true },
  applyContractItemPricingPublication: { step: 'inside', opensOwn: true },
  changeInvoiceTaxSourceInternal: { step: 'inside' },
  createHourBlockPurchaseInvoiceInternal: { step: 'inside' },
  createPrepaidBlockFollowOnInvoice: { step: 'inside' },
  createPrepaidReplenishmentInvoice: { step: 'inside' },
  createInvoiceFromBillingResultImpl: { step: 'inside' },
  generateInvoiceForLockedSelectionInputs: { step: 'inside' },
  generateInvoiceForNormalizedSelectionInputs: { step: 'inside', opensOwn: true },
  convertQuoteToDraftInvoiceRecords: { step: 'inside' },
  convertQuoteToDraftContractAndInvoiceRecords: { step: 'inside' },
  convertQuoteToDraftInvoice: { step: 'inside' },
  convertQuoteToDraftContractAndInvoice: { step: 'inside' },
};

function isMethodCall(call: ts.CallExpression): boolean {
  return ts.isPropertyAccessExpression(call.expression);
}

function calleeName(call: ts.CallExpression): string {
  const callee = call.expression;
  if (ts.isIdentifier(callee)) return callee.text;
  return ts.isPropertyAccessExpression(callee) ? callee.name.text : '';
}

function descendants(node: ts.Node): ts.Node[] {
  const found: ts.Node[] = [];
  const visit = (child: ts.Node) => {
    found.push(child);
    ts.forEachChild(child, visit);
  };
  ts.forEachChild(node, visit);
  return found;
}

const callsIn = (node: ts.Node) => descendants(node).filter(ts.isCallExpression);

function functionName(node: ts.Node): string {
  for (let current: ts.Node | undefined = node; current; current = current.parent) {
    if ((ts.isFunctionDeclaration(current) || ts.isMethodDeclaration(current) || ts.isVariableDeclaration(current))
      && current.name) {
      return current.name.getText();
    }
  }
  return '<anonymous>';
}

/** The outermost function around a node: transaction callbacks and local helpers belong to it. */
function ownerOf(node: ts.Node): ts.Node {
  let owner: ts.Node = node.getSourceFile();
  for (let current = node.parent; current; current = current.parent) {
    if (ts.isFunctionLike(current)) owner = current;
  }
  return owner;
}

/** What the transaction a function body is handed to does with commit hooks. */
function frameOfCallee(call: ts.CallExpression): 'flushing' | 'dropping' | null {
  const name = calleeName(call);
  if (FLUSHING.has(name)) return 'flushing';
  if (DROPPING.has(name)) return 'dropping';
  // A wrapper declared in the same file (runInTransaction) is what its body does.
  const wrapper = descendants(call.getSourceFile()).find(
    (node): node is ts.FunctionDeclaration => ts.isFunctionDeclaration(node) && node.name?.text === name,
  );
  const inner = wrapper ? callsIn(wrapper).map(calleeName) : [];
  if (inner.some((callee) => DROPPING.has(callee))) return 'dropping';
  return inner.some((callee) => FLUSHING.has(callee)) ? 'flushing' : null;
}

/** The outermost transaction frame around a node within its owner, if it has one. */
function transactionFrame(node: ts.Node, owner: ts.Node): 'flushing' | 'dropping' | null {
  let frame: 'flushing' | 'dropping' | null = null;
  for (let current: ts.Node = node; current !== owner && current.parent; current = current.parent) {
    if (!ts.isArrowFunction(current) && !ts.isFunctionExpression(current)) continue;
    const parent = current.parent;
    // Either passed straight to the frame, or named first and passed later.
    const uses = ts.isCallExpression(parent)
      ? [parent]
      : ts.isVariableDeclaration(parent)
        ? callsIn(owner).filter((call) => call.arguments.some((arg) => arg.getText() === parent.name.getText()))
        : [];
    for (const use of uses) frame = frameOfCallee(use) ?? frame;
  }
  return frame;
}

interface Source { file: string; text: string }

function findViolations(sources: Source[]): { violations: string[]; sites: string[] } {
  const violations: string[] = [];
  const sites: string[] = [];
  const names = [...Object.keys(NESTED), ...STEPS];
  for (const { file, text } of sources) {
    if (!names.some((name) => text.includes(name))) continue;
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    for (const call of callsIn(source)) {
      const name = calleeName(call);
      const target = Object.prototype.hasOwnProperty.call(NESTED, name) ? NESTED[name] : undefined;
      if (!target || (target.matches && !target.matches(call))) continue;

      const owner = ownerOf(call);
      const ownerName = functionName(owner);
      const where = `${file}:${source.getLineAndCharacterOfPosition(call.getStart()).line + 1} `
        + `${ownerName} -> ${name}`;
      sites.push(where);
      // A wrapper of the same name forwarding to the function it wraps.
      if (ownerName === name) continue;

      const declared = NESTED[ownerName];
      const frame = transactionFrame(call, owner);
      const hasStep = callsIn(owner).some(
        (step) => STEPS.has(calleeName(step)) && transactionFrame(step, owner) !== 'dropping',
      );
      if (frame === 'dropping' && !hasStep) {
        violations.push(`${where}: a raw transaction drops the commit hook; run the step after it`);
      } else if (target.step === 'caller' && !hasStep && declared?.step !== 'caller') {
        violations.push(`${where}: no after-commit step`);
      } else if (frame === null && !declared && !target.opensOwn) {
        violations.push(`${where}: saves in its caller's transaction; declare ${ownerName} in NESTED`);
      }
    }

    // A declaration claiming the step is inside has to be true.
    for (const node of descendants(source)) {
      if (!ts.isFunctionLike(node) || ownerOf(node) !== source) continue;
      const name = functionName(node);
      if (NESTED[name]?.step !== 'inside') continue;
      const delegates = callsIn(node).some((call) => {
        const callee = calleeName(call);
        return STEPS.has(callee) || (NESTED[callee]?.step === 'inside');
      });
      // Only declarations that save something: an unrelated function may share the name.
      const saves = callsIn(node).some((call) => NESTED[calleeName(call)]?.step === 'caller');
      if (saves && !delegates) violations.push(`${file} ${name}: declared to run the step, but does not`);
    }
  }
  return { violations, sites };
}

function sourceFiles(directory: string): string[] {
  if (!fs.existsSync(directory)) return [];
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      return SKIPPED_DIRECTORIES.has(entry.name) || entry.name.startsWith('.') ? [] : sourceFiles(full);
    }
    return /\.tsx?$/.test(entry.name) && !/\.(test|spec)\.|\.d\.ts$/.test(entry.name) ? [full] : [];
  });
}

const read = (file: string): Source => ({
  file: path.relative(repoRoot, file),
  text: fs.readFileSync(file, 'utf8'),
});

describe('tax provider calculation after commit', () => {
  const sources = SOURCE_ROOTS.flatMap((root) => sourceFiles(path.join(repoRoot, root))).map(read);
  const { violations, sites } = findViolations(sources);

  it('follows every save, on a transaction that flushes commit hooks', () => {
    expect(violations).toEqual([]);
  });

  it('found the callers it is meant to guard', () => {
    for (const owner of [
      'invoiceGeneration.ts', 'manualInvoiceActions.ts', 'billingEngine.ts', 'salesOrderInvoicingActions.ts',
      'hourBlockPurchaseInvoice.ts', 'prepaidBlockFollowOnInvoice.ts', 'taxSourceActions.ts',
      'quoteConversionService.ts', 'crmWorkerDal.ts', 'InvoiceService.ts', 'invoicingHostApi.ts',
      'pricingPublicationService.ts', 'quantityApplicationService.ts', 'ContractLineService.ts',
    ]) {
      expect(sites.some((site) => site.includes(owner)), owner).toBe(true);
    }
  });

  it('asks for tax after an external tax import, which the plan lists though it computes nothing', () => {
    const importer = sources.find((source) => source.file.endsWith('services/externalTaxImportService.ts'));
    expect(importer?.text).toContain('await calculateTaxAfterCommit(knex, tenant, invoiceId)');
  });

  it('registers the workflow calculator in the web server', () => {
    const app = sources.find((source) => source.file === 'server/src/lib/initializeApp.ts')!;
    expect(app.text).toMatch(/registerWorkflowInvoiceTaxCalculator\([\s\S]{0,300}calculateTaxAfterCommit\(/);
  });

  // The check itself: each way of losing the step has to be reported.
  it.each([
    ['a save with no step', `
      async function save() { await withTransaction(db, async (trx) => calculateAndDistributeTax(trx)); }`],
    ['a step inside a raw transaction', `
      async function save() {
        await db.transaction(async (trx) => { calculateAndDistributeTax(trx); calculateTaxAfterCommit(trx); });
      }`],
    ['a caller transaction that drops the hook', `
      async function save() { await db.transaction(async (trx) => engine.recalculateInvoice(id, trx)); }`],
    ['a raw wrapper', `
      function runInTransaction(conn, work) { return conn.transaction(work); }
      async function save() { await runInTransaction(db, async (trx) => engine.recalculateInvoice(id, trx)); }`],
    ['an undeclared function passing a transaction on', `
      async function helper(trx) { await remarkProviderInvoiceTax(trx); }`],
    ['a second method without the step', `
      class S {
        async a() { await withTransaction(db, async (trx) => calculateAndDistributeTax(trx)); await calculateTaxAfterCommit(db); }
        async b() { await withTransaction(db, async (trx) => markInvoiceTaxPending(trx)); }
      }`],
  ])('reports %s', (_label, text) => {
    expect(findViolations([{ file: 'fixture.ts', text }]).violations).not.toEqual([]);
  });
});
