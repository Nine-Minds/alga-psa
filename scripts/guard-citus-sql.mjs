#!/usr/bin/env node
/**
 * Find SQL that plain PostgreSQL accepts and Citus refuses.
 *
 * Hosted production runs on Citus; local runs and most of CI run on plain
 * PostgreSQL. A statement Citus refuses on a distributed table therefore
 * passes every ordinary test and fails in production. PR #4814 fixed one such
 * failure: `.returning(knex.raw('updated_at::text ...'))` stopped every
 * migration preflight.
 *
 * Each rule below names one shape Citus refuses. To cover another shape, add a
 * rule to RULES and a case to scripts/tests/guard-citus-sql.test.mjs.
 *
 * A site that is safe (the table is not distributed, or the expression is
 * IMMUTABLE) is listed in scripts/lib/citus-sql-allowlist.mjs with its reason.
 *
 * Usage: node scripts/guard-citus-sql.mjs [--json] [--roots=a,b]
 *
 * `--roots` replaces the directories scanned, so the contract test can point
 * the guard at a fixture and prove it still detects.
 */
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, resolve as resolvePath } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CITUS_SQL_ALLOWLIST } from './lib/citus-sql-allowlist.mjs';

const REPO_ROOT = resolvePath(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const ts = require(resolvePath(REPO_ROOT, 'node_modules/typescript'));

const DEFAULT_SEARCH_ROOTS = [
  'packages', 'server/src', 'shared', 'services', 'ee/server/src', 'ee/temporal-workflows/src', 'ee/packages',
  // Shared fixtures: the tests that run on Citus build their data through these.
  'server/test-utils',
];
const rootsFlag = process.argv.find((arg) => arg.startsWith('--roots='));
const SEARCH_ROOTS = rootsFlag
  ? rootsFlag.slice('--roots='.length).split(',').filter(Boolean)
  : DEFAULT_SEARCH_ROOTS;

// No blanket /migrations/ skip: the AMP import code lives under lib/migrations.
const SKIPPED = /(\.test\.|\.spec\.|\.d\.ts$|\/__tests__\/|\/test\/|\/tests\/|\/fixtures\/|\/dist\/|\/node_modules\/)/;

/** `x.raw(...)`: the query builder's escape hatch into arbitrary SQL. */
function isRawCall(node) {
  return ts.isCallExpression(node)
    && ts.isPropertyAccessExpression(node.expression)
    && node.expression.name.text === 'raw';
}

/** `x.fn.now()`: CURRENT_TIMESTAMP, which is STABLE rather than IMMUTABLE. */
function isFnNowCall(node) {
  return ts.isCallExpression(node)
    && ts.isPropertyAccessExpression(node.expression)
    && node.expression.name.text === 'now'
    && ts.isPropertyAccessExpression(node.expression.expression)
    && node.expression.expression.name.text === 'fn';
}

function literalText(node) {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  if (ts.isTemplateExpression(node)) {
    return node.head.text + node.templateSpans.map((span) => `?${span.literal.text}`).join('');
  }
  return null;
}

/** True when `.onConflict(` appears earlier in the same call chain. */
function chainHasOnConflict(node) {
  let current = node.expression;
  while (current) {
    if (ts.isCallExpression(current)) {
      const callee = current.expression;
      if (ts.isPropertyAccessExpression(callee) && callee.name.text === 'onConflict') return true;
      current = callee;
    } else if (ts.isPropertyAccessExpression(current)) {
      current = current.expression;
    } else {
      return false;
    }
  }
  return false;
}

/** A cast or a function call in a column list. */
const EXPRESSION_IN_SQL = /::\s*[a-z]|[a-z_]\s*\(/i;
const NON_IMMUTABLE_IN_SQL = /\b(now\s*\(|current_timestamp|clock_timestamp\s*\(|transaction_timestamp\s*\(|statement_timestamp\s*\(|current_date|random\s*\(|gen_random_uuid\s*\(|uuid_generate_v4\s*\()/i;

/** The text between the parenthesis at `open` and its match. */
function parenthesized(text, open) {
  let depth = 0;
  for (let i = open; i < text.length; i += 1) {
    if (text[i] === '(') depth += 1;
    else if (text[i] === ')' && (depth -= 1) === 0) return text.slice(open + 1, i);
  }
  return text.slice(open + 1);
}

/** A tenant compared with a bound value or literal, not with another column. */
const BOUND_TENANT = /\btenant"?(?:::\w+)?\s*=\s*(?:cast\s*\(\s*)?(?:\?|:\w|\$\d|')/i;

/** True when an arm of a recursive CTE reads a table without binding the tenant. */
function recursiveArmLacksTenant(sql) {
  for (const cte of sql.matchAll(/\b(\w+)\s*(?:\([^()]*\)\s*)?\bas\s*(?:(?:not\s+)?materialized\s*)?\(/gi)) {
    const arms = parenthesized(sql, cte.index + cte[0].length - 1).split(/\bunion(?:\s+all)?\b/i);
    if (arms.length < 2) continue;
    const readsTable = (arm) => [...arm.matchAll(/\b(?:from|join)\s+"?(\w+)/gi)]
      .some(([, table]) => table.toLowerCase() !== cte[1].toLowerCase());
    if (arms.some((arm) => readsTable(arm) && !BOUND_TENANT.test(arm))) return true;
  }
  return false;
}

/**
 * Each rule: `check(node)` returns a message when the node has the refused
 * shape, otherwise null.
 */
export const RULES = [
  {
    id: 'returning-expression',
    citusError: 'non-IMMUTABLE functions are not allowed in the RETURNING clause',
    fix: 'Return plain columns. Read a database-computed value with a SELECT before or after the write.',
    check(node) {
      if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return null;
      if (node.expression.name.text !== 'returning') return null;
      const args = node.arguments.flatMap((arg) => (ts.isArrayLiteralExpression(arg) ? [...arg.elements] : [arg]));
      for (const arg of args) {
        if (isRawCall(arg) || isFnNowCall(arg)) return '.returning() is given an SQL expression';
        const text = literalText(arg);
        if (text !== null && EXPRESSION_IN_SQL.test(text)) return '.returning() is given a cast or function';
      }
      return null;
    },
  },
  {
    id: 'upsert-function',
    citusError: 'functions used in the DO UPDATE SET clause of INSERTs on distributed tables must be marked IMMUTABLE',
    fix: 'Put the value in the inserted row and merge the column by name: .merge([\'updated_at\']) takes it from EXCLUDED.',
    check(node) {
      if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return null;
      if (node.expression.name.text !== 'merge' || !chainHasOnConflict(node)) return null;
      const [arg] = node.arguments;
      if (!arg || !ts.isObjectLiteralExpression(arg)) return null;
      for (const property of arg.properties) {
        if (!ts.isPropertyAssignment(property)) continue;
        if (isFnNowCall(property.initializer)) return '.onConflict().merge() sets a column to fn.now()';
        if (isRawCall(property.initializer)) {
          const text = property.initializer.arguments[0] ? literalText(property.initializer.arguments[0]) : null;
          if (text === null || NON_IMMUTABLE_IN_SQL.test(text)) {
            return '.onConflict().merge() sets a column to a raw SQL function';
          }
        }
      }
      return null;
    },
  },
  {
    id: 'raw-sql-returning-expression',
    citusError: 'non-IMMUTABLE functions are not allowed in the RETURNING clause',
    fix: 'Return plain columns. Read a database-computed value with a SELECT before or after the write.',
    check(node) {
      const text = literalText(node);
      if (text === null || !/\b(insert\s+into|update|delete\s+from)\b/i.test(text)) return null;
      const match = /\breturning\b([^;]*)/i.exec(text);
      if (!match) return null;
      return NON_IMMUTABLE_IN_SQL.test(match[1]) || /::\s*text\b|\bto_char\s*\(/i.test(match[1])
        ? 'raw SQL has a non-immutable expression after RETURNING'
        : null;
    },
  },
  {
    id: 'raw-sql-upsert-function',
    citusError: 'functions used in the DO UPDATE SET clause of INSERTs on distributed tables must be marked IMMUTABLE',
    fix: 'Insert the value and assign it from EXCLUDED: SET updated_at = EXCLUDED.updated_at.',
    check(node) {
      const text = literalText(node);
      if (text === null) return null;
      const match = /\bdo\s+update\s+set\b([^;]*?)(\breturning\b|\bwhere\b|$)/i.exec(text);
      if (!match) return null;
      return NON_IMMUTABLE_IN_SQL.test(match[1]) ? 'raw SQL calls a non-immutable function in DO UPDATE SET' : null;
    },
  },
  {
    id: 'raw-sql-recursive-cte-tenant',
    citusError: 'recursive CTEs are only supported when they contain a filter on the distribution column',
    fix: 'Bind the tenant in both arms of the CTE: tenant = ?. A tenant taken from an outer query does not count.',
    check(node) {
      const text = literalText(node)?.replace(/--[^\n]*/g, '');
      if (!text || !/\bwith\s+recursive\b/i.test(text)) return null;
      return recursiveArmLacksTenant(text.slice(text.search(/\bwith\s+recursive\b/i)))
        ? 'raw SQL has a recursive CTE arm without a bound tenant' : null;
    },
  },
];

function listFiles(roots) {
  const output = execFileSync('git', ['ls-files', '--', ...roots], { cwd: REPO_ROOT, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  return output.split('\n').filter((file) => /\.(ts|tsx|mts|cts|js|mjs|cjs)$/.test(file) && !SKIPPED.test(`/${file}`));
}

export function scanSource(file, source) {
  const kind = /\.tsx$/.test(file) ? ts.ScriptKind.TSX : /\.(js|mjs|cjs)$/.test(file) ? ts.ScriptKind.JS : ts.ScriptKind.TS;
  const sourceFile = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, kind);
  const findings = [];
  const visit = (node) => {
    for (const rule of RULES) {
      const message = rule.check(node);
      if (message) {
        // Point at the method name, not the start of a multi-line call chain.
        const anchor = ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
          ? node.expression.name : node;
        const { line } = sourceFile.getLineAndCharacterOfPosition(anchor.getStart(sourceFile));
        findings.push({ file, line: line + 1, rule: rule.id, message, text: sourceFile.text.split('\n')[line].trim() });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return findings;
}

/** Allowlist entries are keyed by file, rule and the source line's text, so line drift does not break them. */
const allowKey = (finding) => `${finding.file}::${finding.rule}::${finding.text}`;

function main() {
  const findings = [];
  for (const file of listFiles(SEARCH_ROOTS)) {
    const source = readFileSync(resolvePath(REPO_ROOT, file), 'utf8');
    if (!/returning|merge|do\s+update|with\s+recursive/i.test(source)) continue;
    findings.push(...scanSource(file, source));
  }
  const allowed = new Map(CITUS_SQL_ALLOWLIST.map((entry) => [`${entry.file}::${entry.rule}::${entry.text}`, entry]));
  const seen = new Set();
  const violations = [];
  for (const finding of findings) {
    const key = allowKey(finding);
    if (allowed.has(key)) seen.add(key);
    else violations.push(finding);
  }
  // With --roots the default tree is not scanned, so a stale-entry check would be meaningless.
  const stale = rootsFlag ? [] : [...allowed.keys()].filter((key) => !seen.has(key));

  if (process.argv.includes('--json')) {
    console.log(JSON.stringify({ violations, stale, allowlisted: seen.size }, null, 2));
  } else {
    const ruleById = new Map(RULES.map((rule) => [rule.id, rule]));
    for (const finding of violations) {
      const rule = ruleById.get(finding.rule);
      console.error(`${finding.file}:${finding.line}  [${finding.rule}] ${finding.message}`);
      console.error(`    ${finding.text}`);
      console.error(`    Citus: ${rule.citusError}`);
      console.error(`    Fix: ${rule.fix}`);
    }
    for (const key of stale) console.error(`Stale allowlist entry (no longer matches any code): ${key}`);
    if (violations.length || stale.length) {
      console.error(`\n${violations.length} statement(s) Citus would refuse, ${stale.length} stale allowlist entr${stale.length === 1 ? 'y' : 'ies'}.`);
      console.error('If a site is safe on Citus, add it to scripts/lib/citus-sql-allowlist.mjs with the reason.');
    } else {
      console.log(`Citus SQL guard passed (${seen.size} allowlisted site(s)).`);
    }
  }
  process.exitCode = violations.length || stale.length ? 1 : 0;
}

if (process.argv[1] && resolvePath(process.argv[1]) === fileURLToPath(import.meta.url)) main();
