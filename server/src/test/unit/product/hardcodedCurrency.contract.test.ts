import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { CURRENCY_OPTIONS } from "@alga-psa/core";

// Hardcoded-currency guard: user-visible money must go through the currency
// formatters (useCurrencyFormat / formatCurrency / CurrencyInput), which respect
// the tenant's configured currency — never a literal "$". A grep can't do this
// job: `.replace(/…/, '$1')` regex groups and template-literal interpolation
// (`<td>${amount}</td>`) both look like dollar signs textually. So this suite
// parses candidate files with the TypeScript AST, where those are structurally
// distinct: it flags literal "$" only in JSX text, string literals, and the
// *static* chunks of template literals.
//
// Detected shapes:
//   `$${amount.toFixed(2)}`        — template chunk ending in "$" before an interpolation
//   <span>${amount}</span>         — JSX text "$" immediately before a JSX expression
//   <span>$5 off</span>            — JSX text containing $<digit>
//   '$0.00', "Starting at $299/mo" — string literal containing $<digit>
//   <span>$</span>                 — bare-symbol input adornment
//   {currencySymbol ?? '$'}        — bare-symbol fallback in a JSX expression
// (bare-symbol rules use useCurrencyFormat().symbol() as the fix; plain-object
//  currency maps like { USD: '$' } are property assignments and stay exempt)
//
// Every entry in the known list is either a deliberate USD surface (documented
// why) or a REPORTED GAP to burn down. Counts are exact: fixing a site without
// lowering the count fails the honesty test, adding one fails the growth test.
const KNOWN_HARDCODED_CURRENCY: Record<string, { count: number; why: string }> =
  {
    "packages/validation/src/lib/messages/clientValidationMessages.en.ts": {
      count: 1,
      why: "deliberate: English source of common.json clients.validation.annualRevenue.invalid, already allow-listed below as a locale string",
    },
    "ee/server/src/components/settings/account/AccountManagement.tsx": {
      count: 15,
      why: "deliberate: Nine Minds subscription billing is USD (Stripe)",
    },
    "ee/server/src/components/workflow-designer/ActionSchemaReference.tsx": {
      count: 1,
      why: "deliberate: renders expression-language ${path} syntax, not currency",
    },
    "ee/server/src/components/workflow-designer/expression-editor/functionDefinitions.ts":
      {
        count: 2,
        why: "deliberate: builds $functionName tokens for the expression language, not currency",
      },
    "ee/server/src/components/workflow-designer/expression-editor/hoverProvider.ts":
      {
        count: 1,
        why: "deliberate: looks up $functionName tokens for the expression language, not currency",
      },
    "ee/server/src/components/workflow-designer/expression-editor/insertionText.ts":
      {
        count: 1,
        why: 'deliberate: "$0" is the snippet cursor placeholder, not currency',
      },
    "ee/server/src/components/workflow-designer/expression-editor/signatureHelpProvider.ts":
      {
        count: 2,
        why: "deliberate: resolves $functionName tokens for the expression language, not currency",
      },
    "ee/server/src/components/workflow-designer/mapping/textTemplate.ts": {
      count: 1,
      why: "deliberate: builds JSONata $variable paths such as $index, not currency",
    },
    "ee/server/src/lib/scim/credentials.ts": {
      count: 2,
      why: 'deliberate: "$" delimits the algorithm/salt/digest fields of the scrypt hash encoding, not currency',
    },
    "ee/server/src/services/chatWorkflowRegexTransformGuidance.ts": {
      count: 1,
      why: "deliberate: documents regex replacement tokens ($1, $$), not currency",
    },
    "packages/billing/src/lib/pdf-fonts/fontFaceCss.generated.ts": {
      count: 1,
      why: "deliberate: the whole file is one string literal of base64 woff2 binary data (opaque, not text) for the embedded PDF @font-face rules; the ZAR/SEK heuristic (R or kr immediately before a digit) coincidentally matches noise in that payload, not currency",
    },
    "packages/client-portal/src/components/account/ServicesSection.tsx": {
      count: 3,
      why: "REPORTED GAP: sample catalog tiles hardcode USD prices (locale twins in client-portal.json) — product call pending",
    },
    "packages/email/src/sendCancellationFeedbackEmail.ts": {
      count: 2,
      why: "deliberate: Nine Minds subscription pricing is USD (Stripe)",
    },
    "packages/emulators/algapay/src/core.ts": {
      count: 1,
      why: 'deliberate: "R01" is the NACHA ACH return code (Insufficient Funds) in the sandbox simulator, not South African Rand currency',
    },
    "packages/notifications/src/lib/templateVariables/seed.ts": {
      count: 10,
      why: "deliberate: sample preview values documenting template-variable output",
    },
    "packages/validation/src/lib/clientFormValidation.ts": {
      count: 1,
      why: 'deliberate: "$1,000,000" is an illustrative example in a validation hint',
    },
    "server/src/app/static/master_terms/page.tsx": {
      count: 1,
      why: "deliberate: legal terms — contractual amounts are USD",
    },
  };

const KNOWN_LOCALE_HARDCODED: Record<string, string> = {
  "client-portal.json::account.services.catalog.cloudBackup.price":
    "REPORTED GAP: sample catalog tile hardcodes USD pricing",
  "client-portal.json::account.services.catalog.cybersecurity.price":
    "REPORTED GAP: sample catalog tile hardcodes USD pricing",
  "client-portal.json::account.services.catalog.managedIt.price":
    "REPORTED GAP: sample catalog tile hardcodes USD pricing",
  "common.json::clients.validation.annualRevenue.invalid":
    "deliberate: locale twin of the clientFormValidation.ts hint — an illustrative input example (each locale shows its own symbol), not a rendered amount",
};

const SOURCE_ROOTS = ["src", "../ee/server/src", "../packages"];

const SKIP_DIRS = new Set([
  "node_modules",
  ".next",
  ".turbo",
  "dist",
  "build",
  "coverage",
  "__tests__",
  "__mocks__",
  "test",
  "tests",
  "migrations",
  "seeds",
]);

// Config files carry regex-replacement "$1" aliases and can't render user text.
const SKIP_FILES = [
  /\.(test|spec)\.(t|j)sx?$/,
  /\.stories\.(t|j)sx?$/,
  /\.d\.ts$/,
  /\.config\.(t|j)s$/,
];

const SOURCE_FILE = /\.(t|j)sx?$/;

// The guarded symbol set is derived from the product's own currency list, so
// adding a currency to CURRENCY_OPTIONS automatically extends this guard
// (including multi-character symbols like "C$" and "Fr.").
const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const SYMBOLS = [
  ...new Set(CURRENCY_OPTIONS.map((option) => option.symbol)),
].sort((a, b) => b.length - a.length);
const alternation = (symbols: string[]) => symbols.map(escapeRegex).join("|");
const SYMBOL_ALT = alternation(SYMBOLS);

// A literal currency amount: a symbol followed by a digit (one optional
// space). Bare symbols ('¥' in a currency map) are fine; symbol+digit is a
// hardcoded price. $ is the only symbol with regex/template homonyms; the
// others are unambiguous everywhere.
//
// Letter-only symbols ("R" for ZAR) are the exception: unanchored they read
// base64 blobs, opaque ids and "Portland, OR 97205" as prices, so they only
// count when nothing alphanumeric precedes the symbol and no letter follows
// the digit — which still catches R500, R 1,250.00 and R299/mo.
const isAlphaSymbol = (s: string) => /^[A-Za-z]+$/.test(s);
const SYMBOLIC = SYMBOLS.filter((s) => !isAlphaSymbol(s));
const ALPHABETIC = SYMBOLS.filter(isAlphaSymbol);
const AMOUNT_SOURCE = [
  SYMBOLIC.length ? `(?:${alternation(SYMBOLIC)}) ?\\d` : null,
  ALPHABETIC.length
    ? `(?<![A-Za-z0-9])(?:${alternation(ALPHABETIC)}) ?\\d(?![A-Za-z])`
    : null,
]
  .filter(Boolean)
  .join("|");
const AMOUNT = new RegExp(AMOUNT_SOURCE);
// Cheap prefilter so only files that could possibly violate get AST-parsed.
// symbol+digit catches strings/JSX amounts; "$" before "{" catches both the
// `$${x}` template shape and the JSX `<span>${x}</span>` shape.
const CANDIDATE = new RegExp(
  `${AMOUNT_SOURCE}|\\$\\$?\\{|(?:${SYMBOL_ALT})\\s*<|['"](?:${SYMBOL_ALT})['"]`,
);
// Exactly one bare currency symbol (an input adornment or symbol fallback).
const BARE_SYMBOL = new RegExp(`^(?:${SYMBOL_ALT})$`);
// A template chunk or JSX text ending in a symbol, flowing into an interpolation.
const SYMBOL_END = new RegExp(`(?:${SYMBOL_ALT})$`);
const SYMBOL_END_LOOSE = new RegExp(`(?:${SYMBOL_ALT})\\s*$`);

const REPO_ROOT = path.resolve(process.cwd(), "..");
const normalizePath = (file: string): string => file.replace(/\\/g, "/");

// LEVERAGE: pattern source-tree-walker — same recursive walker as routeEntryPointCoverage
function collectSourceFiles(absDir: string, out: string[]): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(absDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const abs = path.join(absDir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      collectSourceFiles(abs, out);
    } else if (
      SOURCE_FILE.test(entry.name) &&
      !SKIP_FILES.some((skip) => skip.test(entry.name))
    ) {
      out.push(abs);
    }
  }
}

interface Violation {
  file: string;
  line: number;
  snippet: string;
}

// `.replace(/…/, '$1')` replacement strings are regex group references.
function isReplaceArg(node: ts.Node): boolean {
  const parent = node.parent;
  return (
    !!parent &&
    ts.isCallExpression(parent) &&
    parent.arguments.includes(node as ts.Expression) &&
    ts.isPropertyAccessExpression(parent.expression) &&
    /^replace(All)?$/.test(parent.expression.name.text)
  );
}

// A bare-symbol string only counts when it flows into rendered JSX
// ({x ?? '$'} or prefix="$"); walking stops at anything else, so currency
// maps, call arguments, and plain assignments stay exempt.
function isJsxValueContext(node: ts.Node): boolean {
  for (let p = node.parent; p; p = p.parent) {
    if (ts.isJsxExpression(p) || ts.isJsxAttribute(p)) return true;
    if (
      ts.isBinaryExpression(p) ||
      ts.isConditionalExpression(p) ||
      ts.isParenthesizedExpression(p)
    )
      continue;
    return false;
  }
  return false;
}

// `new RegExp(`\\$${n}`)` builds a pattern, not a price tag.
function isRegExpArg(node: ts.Node): boolean {
  const parent = node.parent;
  return (
    !!parent &&
    (ts.isNewExpression(parent) || ts.isCallExpression(parent)) &&
    !!parent.arguments?.includes(node as ts.Expression) &&
    ts.isIdentifier(parent.expression) &&
    parent.expression.text === "RegExp"
  );
}

// A string literal that is one unbroken base64 token is an opaque binary
// payload (e.g. packages/email/src/priorSystemBodies.generated.ts, brotli data
// split across literals), never rendered text. The ZAR/SEK heuristic (R or kr
// before a digit) matches noise in such payloads, and the noise moves every
// time the payload is regenerated, so it cannot be held to a known-list count.
const OPAQUE_BASE64 = /^[A-Za-z0-9+/]{32,}={0,2}$/;
function isOpaqueBase64(text: string): boolean {
  return OPAQUE_BASE64.test(text);
}

function scanFile(absFile: string, out: Violation[]): void {
  const text = fs.readFileSync(absFile, "utf8");
  if (!CANDIDATE.test(text)) return;

  const scriptKind = /x$/.test(absFile) ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sourceFile = ts.createSourceFile(
    absFile,
    text,
    ts.ScriptTarget.Latest,
    true,
    scriptKind,
  );
  const file = normalizePath(path.relative(REPO_ROOT, absFile));

  const record = (node: ts.Node, snippet: string) => {
    const { line } = sourceFile.getLineAndCharacterOfPosition(
      node.getStart(sourceFile),
    );
    out.push({
      file,
      line: line + 1,
      snippet: snippet.replace(/\s+/g, " ").trim().slice(0, 60),
    });
  };

  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      if (isOpaqueBase64(node.text)) {
        // opaque binary payload, not text
      } else if (AMOUNT.test(node.text) && !isReplaceArg(node) && !isRegExpArg(node)) {
        record(node, node.text);
      } else if (BARE_SYMBOL.test(node.text) && isJsxValueContext(node)) {
        record(node, `bare '${node.text}' in JSX`);
      }
    } else if (ts.isTemplateExpression(node) && !isRegExpArg(node)) {
      const chunks = [
        node.head,
        ...node.templateSpans.map((span) => span.literal),
      ];
      for (const chunk of chunks) {
        if (AMOUNT.test(chunk.text)) {
          record(chunk, chunk.text);
        } else if (SYMBOL_END.test(chunk.text) && !ts.isTemplateTail(chunk)) {
          // Static text ending in a symbol flows straight into an
          // interpolation: the `$${amount}` shape.
          record(chunk, `${chunk.text}\${…}`);
        }
      }
    } else if (ts.isJsxText(node)) {
      if (AMOUNT.test(node.text)) record(node, node.text);
      else if (BARE_SYMBOL.test(node.text.trim()))
        record(node, `bare '${node.text.trim()}' adornment`);
    } else if (ts.isJsxElement(node) || ts.isJsxFragment(node)) {
      const children = node.children;
      for (let i = 0; i < children.length - 1; i++) {
        const child = children[i];
        const next = children[i + 1];
        if (
          ts.isJsxText(child) &&
          SYMBOL_END_LOOSE.test(child.text) &&
          !AMOUNT.test(child.text) &&
          !BARE_SYMBOL.test(child.text.trim()) &&
          ts.isJsxExpression(next)
        ) {
          record(child, `${child.text.trimStart()}{…}`);
        }
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sourceFile);
}

function collectViolations(): Map<string, Violation[]> {
  const files: string[] = [];
  for (const root of SOURCE_ROOTS) {
    collectSourceFiles(path.resolve(process.cwd(), root), files);
  }
  const violations: Violation[] = [];
  for (const file of files) scanFile(file, violations);

  const byFile = new Map<string, Violation[]>();
  for (const violation of violations) {
    const list = byFile.get(violation.file) ?? [];
    list.push(violation);
    byFile.set(violation.file, list);
  }
  return byFile;
}

function describeFile(file: string, list: Violation[]): string {
  const lines = list.map((v) => `    L${v.line}: ${v.snippet}`).join("\n");
  return `  '${file}': { count: ${list.length}, why: '…' },\n${lines}`;
}

describe("hardcoded currency (source)", () => {
  const byFile = collectViolations();

  it("uses portable paths for known-list matching", () => {
    expect(normalizePath("packages\\notifications\\seed.ts")).toBe("packages/notifications/seed.ts");
    expect(normalizePath("packages/notifications/seed.ts")).toBe("packages/notifications/seed.ts");
  });

  it("treats unbroken base64 tokens as opaque payloads, not text", () => {
    expect(isOpaqueBase64("NfH1EUkPaqXYnFrl9pdwt+0VKF+DB+u8zfCGOoQB9onFtd0LZeJKD8qBFsn6")).toBe(true);
    expect(isOpaqueBase64("3U/iaGxRov630lmSf4OEHmO9cBEAgHTDkDsC0So//R68z/454Yp7GfY++cdb")).toBe(true);
    expect(isOpaqueBase64("Total R100")).toBe(false);
    expect(isOpaqueBase64("$10")).toBe(false);
    expect(isOpaqueBase64("R100")).toBe(false);
  });

  it('no user-visible hardcoded "$" outside the known list', () => {
    // The symbol set derives from the product currency list; if that import
    // ever breaks, every regex here degrades silently.
    expect(SYMBOL_ALT).toContain("Fr");
    expect(SYMBOL_ALT).toContain("€");

    const offenders = [...byFile.entries()]
      .filter(([file, list]) => {
        const known = KNOWN_HARDCODED_CURRENCY[file];
        return !known || list.length > known.count;
      })
      .sort(([a], [b]) => a.localeCompare(b));

    expect(
      offenders.map(([file]) => file),
      `hardcoded dollar signs in user-visible text — render money through the tenant-aware currency formatters (useCurrencyFormat / formatCurrency) instead. If a surface is deliberately USD, document it in KNOWN_HARDCODED_CURRENCY:\n${offenders
        .map(([file, list]) => describeFile(file, list))
        .join("\n")}`,
    ).toEqual([]);
  });

  it("known entries stay honest: counts match what is on disk", () => {
    for (const [file, { count }] of Object.entries(KNOWN_HARDCODED_CURRENCY)) {
      const actual = byFile.get(file)?.length ?? 0;
      expect(
        actual,
        actual === 0
          ? `"${file}" no longer has hardcoded currency — remove its KNOWN_HARDCODED_CURRENCY entry`
          : `"${file}" now has ${actual} hardcoded-currency sites (entry says ${count}) — update the count`,
      ).toBe(count);
    }
  });
});

// ---------------------------------------------------------------------------
// Detector 2: hardcoded currency-code / locale ARGUMENTS.
//
// The literal-"$" detector above can't see the newer creep shape: money routed
// through the CORRECT formatters but with hardcoded arguments —
//   formatCurrency(cents / 100, 'USD')
//   formatCurrencyFromMinorUnits(x, 'en-US', currencyCode)
//   new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' })
//   value.toLocaleString('en-US', { style: 'currency', currency: code })
// Currency codes derive from CURRENCY_OPTIONS (same as the symbol set); a
// locale literal is only flagged inside a money-formatting call, so date
// formatting (a separate i18n concern) and mock-data `currency: 'USD'` fields
// on plain payload objects stay exempt by construction.
const CURRENCY_CODES = new Set(CURRENCY_OPTIONS.map((option) => option.value));
const LOCALE_LITERAL = /^[a-z]{2,3}(-[A-Z][a-zA-Z]{1,3})*$/;

const KNOWN_HARDCODED_CURRENCY_ARGS: Record<
  string,
  { count: number; why: string }
> = {
  "ee/server/src/components/licensing/ReduceLicensesModal.tsx": {
    count: 1,
    why: "deliberate: Nine Minds subscription billing is USD (Stripe)",
  },
  "ee/server/src/lib/platformReports/platformReportService.ts": {
    count: 1,
    why: "deliberate: master-tenant internal platform reports render en-US",
  },
  "packages/billing/src/actions/invoiceGeneration.ts": {
    count: 1,
    why: "deliberate: server log line (PO overage console.warn), not user-visible",
  },
  // Mid-period contract-change line descriptions (automatic adjustments) are
  // composed once at billing time and stored on the invoice line, so there is
  // no viewer whose locale could be used; the amount is printed next to its
  // ISO currency code, which the tenant's contract supplies.
  "packages/billing/src/lib/billing/contractChangeDescription.ts": {
    count: 1,
    why: "persisted invoice-line text written at billing time; no viewer locale, ISO code printed alongside the amount",
  },
  // Contract-simulator compute engine (landed 2026-07-31): formatCents in
  // each compute module renders calculation-trace/step strings. Correct
  // currency comes from the contract; locale threading through the engine is
  // deferred to the simulator workstream.
  "ee/server/src/lib/billing/simulator/loadSimulationCalculationInput.ts": {
    count: 1,
    why: "simulator invoice-view formatting has no viewer locale; stable fallback until locale threading lands",
  },
  // Recurring-discount netting in the simulator renders its own trace strings,
  // the same way the compute modules below do.
  "ee/server/src/lib/billing/simulator/applyScenarioDiscounts.ts": {
    count: 1,
    why: "simulator compute trace strings; tenant-locale threading deferred to simulator work",
  },
  "packages/billing/src/lib/billing/compute/computeBucketCharges.ts": {
    count: 1,
    why: "simulator compute trace strings; tenant-locale threading deferred to simulator work",
  },
  "packages/billing/src/lib/billing/compute/computeDiscountsAndAdjustments.ts":
    {
      count: 1,
      why: "simulator compute trace strings; tenant-locale threading deferred to simulator work",
    },
  "packages/billing/src/lib/billing/compute/computeFixedCharges.ts": {
    count: 1,
    why: "simulator compute trace strings; tenant-locale threading deferred to simulator work",
  },
  "packages/billing/src/lib/billing/compute/computeRecurringQuantityCharges.ts":
    {
      count: 1,
      why: "simulator compute trace strings; tenant-locale threading deferred to simulator work",
    },
  "packages/billing/src/lib/billing/compute/computeTimeBasedCharges.ts": {
    count: 1,
    why: "simulator compute trace strings; tenant-locale threading deferred to simulator work",
  },
  "packages/billing/src/lib/billing/compute/computeUsageBasedCharges.ts": {
    count: 1,
    why: "simulator compute trace strings; tenant-locale threading deferred to simulator work",
  },
};

const ARG_CANDIDATE = /formatCurrency|Intl\s*\.\s*NumberFormat|toLocaleString/;

function calleeName(expr: ts.Expression): string | null {
  if (ts.isIdentifier(expr)) return expr.text;
  if (ts.isPropertyAccessExpression(expr)) return expr.name.text;
  return null;
}

function isIntlNumberFormat(expr: ts.Expression): boolean {
  return (
    ts.isPropertyAccessExpression(expr) &&
    expr.name.text === "NumberFormat" &&
    ts.isIdentifier(expr.expression) &&
    expr.expression.text === "Intl"
  );
}

// An options object formats MONEY when it says so: style: 'currency' or a
// `currency:` property. Plain toLocaleString date options never match.
function moneyOptions(
  args: readonly ts.Expression[] | undefined,
): ts.ObjectLiteralExpression | null {
  for (const arg of args ?? []) {
    if (!ts.isObjectLiteralExpression(arg)) continue;
    for (const prop of arg.properties) {
      if (!ts.isPropertyAssignment(prop) || !ts.isIdentifier(prop.name))
        continue;
      if (prop.name.text === "currency") return arg;
      if (
        prop.name.text === "style" &&
        ts.isStringLiteral(prop.initializer) &&
        prop.initializer.text === "currency"
      ) {
        return arg;
      }
    }
  }
  return null;
}

function scanFileArgs(absFile: string, out: Violation[]): void {
  const text = fs.readFileSync(absFile, "utf8");
  if (!ARG_CANDIDATE.test(text)) return;

  const scriptKind = /x$/.test(absFile) ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sourceFile = ts.createSourceFile(
    absFile,
    text,
    ts.ScriptTarget.Latest,
    true,
    scriptKind,
  );
  const file = normalizePath(path.relative(REPO_ROOT, absFile));

  const record = (node: ts.Node, snippet: string) => {
    const { line } = sourceFile.getLineAndCharacterOfPosition(
      node.getStart(sourceFile),
    );
    out.push({ file, line: line + 1, snippet });
  };

  const flagMoneyCall = (callish: ts.CallExpression | ts.NewExpression) => {
    const options = moneyOptions(callish.arguments);
    if (!options) return;
    const first = callish.arguments?.[0];
    if (first && ts.isStringLiteral(first) && LOCALE_LITERAL.test(first.text)) {
      record(first, `hardcoded locale '${first.text}' in money formatting`);
    }
    for (const prop of options.properties) {
      if (
        ts.isPropertyAssignment(prop) &&
        ts.isIdentifier(prop.name) &&
        prop.name.text === "currency" &&
        ts.isStringLiteral(prop.initializer) &&
        CURRENCY_CODES.has(prop.initializer.text)
      ) {
        record(
          prop.initializer,
          `hardcoded currency '${prop.initializer.text}'`,
        );
      }
    }
  };

  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const name = calleeName(node.expression);
      if (name && /^formatCurrency/.test(name)) {
        for (const arg of node.arguments) {
          if (!ts.isStringLiteral(arg)) continue;
          if (CURRENCY_CODES.has(arg.text)) {
            record(arg, `hardcoded currency '${arg.text}' in ${name}(…)`);
          } else if (LOCALE_LITERAL.test(arg.text)) {
            record(arg, `hardcoded locale '${arg.text}' in ${name}(…)`);
          }
        }
      } else if (
        isIntlNumberFormat(node.expression) ||
        name === "toLocaleString"
      ) {
        flagMoneyCall(node);
      }
    } else if (
      ts.isNewExpression(node) &&
      isIntlNumberFormat(node.expression)
    ) {
      flagMoneyCall(node);
    }
    ts.forEachChild(node, visit);
  };

  visit(sourceFile);
}

function collectArgViolations(): Map<string, Violation[]> {
  const files: string[] = [];
  for (const root of SOURCE_ROOTS) {
    collectSourceFiles(path.resolve(process.cwd(), root), files);
  }
  const violations: Violation[] = [];
  for (const file of files) scanFileArgs(file, violations);

  const byFile = new Map<string, Violation[]>();
  for (const violation of violations) {
    const list = byFile.get(violation.file) ?? [];
    list.push(violation);
    byFile.set(violation.file, list);
  }
  return byFile;
}

describe("hardcoded currency codes and locales (formatter arguments)", () => {
  const byFile = collectArgViolations();

  it("no hardcoded currency code or locale in money formatting outside the known list", () => {
    const offenders = [...byFile.entries()]
      .filter(([file, list]) => {
        const known = KNOWN_HARDCODED_CURRENCY_ARGS[file];
        return !known || list.length > known.count;
      })
      .sort(([a], [b]) => a.localeCompare(b));

    expect(
      offenders.map(([file]) => file),
      `money formatted with hardcoded currency codes or locales — take both from the tenant (useCurrencyFormat().money / the caller's locale) instead. If a surface is deliberately fixed, document it in KNOWN_HARDCODED_CURRENCY_ARGS:\n${offenders
        .map(([file, list]) => describeFile(file, list))
        .join("\n")}`,
    ).toEqual([]);
  });

  it("known argument entries stay honest: counts match what is on disk", () => {
    for (const [file, { count }] of Object.entries(
      KNOWN_HARDCODED_CURRENCY_ARGS,
    )) {
      const actual = byFile.get(file)?.length ?? 0;
      expect(
        actual,
        actual === 0
          ? `"${file}" no longer hardcodes formatter arguments — remove its KNOWN_HARDCODED_CURRENCY_ARGS entry`
          : `"${file}" now has ${actual} hardcoded-argument sites (entry says ${count}) — update the count`,
      ).toBe(count);
    }
  });
});

const LOCALES_ROOT = path.resolve(process.cwd(), "public/locales");

// Locale keys are namespace-relative (no locale segment), so one entry covers
// en and every translation of the same string.
function collectLocaleViolations(): Map<string, Set<string>> {
  const hits = new Map<string, Set<string>>();
  let locales: fs.Dirent[] = [];
  try {
    locales = fs.readdirSync(LOCALES_ROOT, { withFileTypes: true });
  } catch {
    return hits;
  }

  const walkJson = (
    value: unknown,
    jsonPath: string,
    nsPath: string,
    locale: string,
  ) => {
    if (typeof value === "string") {
      if (AMOUNT.test(value)) {
        const key = `${nsPath}::${jsonPath}`;
        const set = hits.get(key) ?? new Set<string>();
        set.add(locale);
        hits.set(key, set);
      }
      return;
    }
    if (value && typeof value === "object") {
      for (const [k, v] of Object.entries(value)) {
        walkJson(v, jsonPath ? `${jsonPath}.${k}` : k, nsPath, locale);
      }
    }
  };

  for (const locale of locales) {
    if (!locale.isDirectory()) continue;
    const localeDir = path.join(LOCALES_ROOT, locale.name);
    const files: string[] = [];
    const collectJson = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const abs = path.join(dir, entry.name);
        if (entry.isDirectory()) collectJson(abs);
        else if (entry.name.endsWith(".json")) files.push(abs);
      }
    };
    collectJson(localeDir);
    for (const file of files) {
      const nsPath = normalizePath(path.relative(localeDir, file));
      walkJson(
        JSON.parse(fs.readFileSync(file, "utf8")),
        "",
        nsPath,
        locale.name,
      );
    }
  }
  return hits;
}

describe("hardcoded currency (locale files)", () => {
  const hits = collectLocaleViolations();

  it('no translation string hardcodes "$" outside the known list', () => {
    const offenders = [...hits.keys()]
      .filter((key) => !(key in KNOWN_LOCALE_HARDCODED))
      .sort();

    expect(
      offenders,
      `locale strings containing hardcoded dollar amounts — interpolate a formatted value ({{amount}}) instead, or document the key in KNOWN_LOCALE_HARDCODED: ${offenders.join(", ")}`,
    ).toEqual([]);
  });

  it("known locale entries stay honest", () => {
    for (const key of Object.keys(KNOWN_LOCALE_HARDCODED)) {
      expect(
        hits.has(key),
        `"${key}" no longer hardcodes currency in any locale — remove it from KNOWN_LOCALE_HARDCODED`,
      ).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------
// Detector 3: currency glyph baked into a LABEL's unit suffix.
//
// "Hourly Rate ($)", "Rate ($/hr)", "(€/h)", "($/Std.)" — the unit belongs in
// the label, the currency belongs in the in-field adornment, which follows the
// contract's currency. A label with a glyph is wrong for every non-USD
// contract. Detector 1 misses this shape (no digit follows the symbol).
//
// Scoped to the billing screens: the whole billing dashboard and the EE
// billing components (contract simulator). Widen when other directories are
// triaged for false positives.
const LABEL_SCOPE_DIRS = [
  "../packages/billing/src/components/billing-dashboard",
  "../ee/server/src/components/billing",
];
const GLYPHS = SYMBOLIC; // letter-only symbols ("kr", "R") are ordinary words in labels
const GLYPH_ALT = alternation(GLYPHS);
// "(" glyph, optional "/unit", ")" — e.g. ($), ($/hr), (€/h), ($/Std.)
const LABEL_GLYPH = new RegExp(`\\(\\s*(?:${GLYPH_ALT})\\s*(?:/[^)]*)?\\)`);

function scanLabelDefaults(absFile: string, out: Violation[]): void {
  const text = fs.readFileSync(absFile, "utf8");
  if (!LABEL_GLYPH.test(text)) return;
  const sourceFile = ts.createSourceFile(
    absFile,
    text,
    ts.ScriptTarget.Latest,
    true,
    /x$/.test(absFile) ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const file = normalizePath(path.relative(REPO_ROOT, absFile));
  const report = (node: ts.Node, snippet: string): void => {
    const { line } = sourceFile.getLineAndCharacterOfPosition(
      node.getStart(sourceFile),
    );
    out.push({ file, line: line + 1, snippet });
  };
  const visit = (node: ts.Node): void => {
    if (
      ts.isPropertyAssignment(node) &&
      ((ts.isIdentifier(node.name) && node.name.text === "defaultValue") ||
        (ts.isStringLiteral(node.name) && node.name.text === "defaultValue")) &&
      (ts.isStringLiteral(node.initializer) ||
        ts.isNoSubstitutionTemplateLiteral(node.initializer)) &&
      LABEL_GLYPH.test(node.initializer.text)
    ) {
      report(node, node.initializer.text);
    } else if (ts.isJsxText(node) && LABEL_GLYPH.test(node.text)) {
      // Raw JSX text, e.g. <span>Rate ($)</span>
      report(node, node.text.trim());
    } else if (
      ts.isJsxAttribute(node) &&
      node.initializer &&
      ts.isStringLiteral(node.initializer) &&
      LABEL_GLYPH.test(node.initializer.text)
    ) {
      // Literal attribute text, e.g. placeholder="Rate ($/hr)"
      report(node, node.initializer.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
}

describe("currency glyph in billing rate labels", () => {
  it("LABEL_GLYPH flags the known bad shapes and spares good labels", () => {
    for (const bad of [
      "Hourly Rate ($)",
      "Rate ($/hr)",
      "Rate (€/h)",
      "Überstundensatz ($/Std.)",
      "Taxa ( $ /hora)",
      "Amount ($)",
    ]) {
      expect(LABEL_GLYPH.test(bad), bad).toBe(true);
    }
    for (const good of [
      "Hourly Rate (per hour)",
      "Rate (per hour)",
      "Stawka (za godzinę)",
      "Threshold (hours/period)",
    ]) {
      expect(LABEL_GLYPH.test(good), good).toBe(false);
    }
  });

  it("no t() defaultValue or JSX text in billing components carries a currency glyph", () => {
    const files: string[] = [];
    for (const dir of LABEL_SCOPE_DIRS) {
      const before = files.length;
      collectSourceFiles(path.resolve(process.cwd(), dir), files);
      expect(files.length, `${dir} yielded no source files`).toBeGreaterThan(before);
    }
    const violations: Violation[] = [];
    for (const f of files) scanLabelDefaults(f, violations);
    expect(
      violations.map((v) => `${v.file}:${v.line} ${v.snippet}`),
      "rate labels must carry the period (per hour), never the currency — the in-field adornment shows the contract's symbol",
    ).toEqual([]);
  });

  it("billing locale strings carry no currency glyph in any locale", () => {
    const FILES = ["contract-lines.json", "contracts.json"];
    const locales = fs
      .readdirSync(LOCALES_ROOT, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
    expect(locales.length).toBeGreaterThanOrEqual(11);
    for (const required of ["sv", "xx", "yy"]) expect(locales).toContain(required);
    const glyph = new RegExp(`\\(\\s*(?:${GLYPH_ALT})`);
    // A currency *word* is as wrong as a glyph: "Tier rate dollars" is announced on a EUR field.
    const CURRENCY_WORD =
      /(?<!\p{L})(?:dollars?|dollari|dollaro|dólares?|dolar(?:es|ach|y|ów)?)(?!\p{L})/iu;
    const offenders: string[] = [];
    const walk = (value: unknown, where: string): void => {
      if (typeof value === "string") {
        if (glyph.test(value) || LABEL_GLYPH.test(value) || CURRENCY_WORD.test(value)) {
          offenders.push(`${where} = ${value}`);
        }
      } else if (value && typeof value === "object") {
        for (const [k, v] of Object.entries(value)) walk(v, `${where}.${k}`);
      }
    };
    for (const locale of locales) {
      for (const name of FILES) {
        const file = path.join(LOCALES_ROOT, locale, "msp", name);
        if (!fs.existsSync(file)) {
          offenders.push(`${locale}/msp/${name} (missing)`);
          continue;
        }
        walk(JSON.parse(fs.readFileSync(file, "utf8")), `${locale}::${name}`);
      }
    }
    expect(offenders).toEqual([]);
  });
});
