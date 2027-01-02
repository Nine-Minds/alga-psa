#!/usr/bin/env node
// Maintains eslint-plugin-custom-rules/ui-chrome-baseline.json, the per-file
// ceilings of the page-chrome and table column ESLint rules (docs/ui/design_guidelines.md#page-chrome).
//
//   npm run lint:ui-chrome:baseline                   lower ceilings to match the tree
//   npm run lint:ui-chrome:baseline -- --allow-raise  also raise them (reviewed exceptions, moved files),
//                                                     except the spacing ceilings, which never rise
//   npm run lint:ui-chrome:check                      no linting: dead entries and switched-off rules
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ESLint } from 'eslint';
import { BASELINE_FILE } from '../eslint-plugin-custom-rules/ui-chrome-ratchet.js';
import { UI_CLOSED_RATCHETS, UI_RULE_GROUPS } from '../eslint-plugin-custom-rules/ui-chrome-scope.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// The .tsx part of the `npm run lint` glob.
const LINT_ROOTS = ['server', 'ee/server', 'ee/packages', 'shared', 'services', 'packages'];
const RATCHETS = UI_RULE_GROUPS.flatMap((group) => group.ratchets);
const RULES = UI_RULE_GROUPS.flatMap((group) => group.rules);
const RATCHET_IDS = new Map(RATCHETS.map((rule) => [`custom-rules/${rule}`, rule]));

/** Returns the next baseline, or the raises that stop it from being written. `closed` holds the raises nothing allows. */
export function nextBaseline(current, counts, { allowRaise = false } = {}) {
  const raises = [];
  const closed = [];
  const baseline = {};
  for (const file of Object.keys(counts).sort()) {
    for (const rule of RATCHETS) {
      const count = counts[file][rule] ?? 0;
      if (count === 0) continue;
      const ceiling = current[file]?.[rule] ?? 0;
      if (count > ceiling) (UI_CLOSED_RATCHETS.includes(rule) ? closed : raises).push(`${file}: ${rule} ${ceiling} -> ${count}`);
      (baseline[file] ??= {})[rule] = count;
    }
  }
  return { baseline, raises, closed, blocked: closed.length > 0 || (raises.length > 0 && !allowRaise) };
}

/** Baseline entries the rules never look at: deleted, moved or out of scope. */
export function deadEntries(baseline, inScopeFiles) {
  const inScope = new Set(inScopeFiles);
  return Object.keys(baseline).filter((file) => !inScope.has(file));
}

/**
 * Comments that would switch one of the rules off: a disable directive naming
 * one, a disable directive naming no rule at all, or an inline rule config.
 */
export function disablingComments(source) {
  const offending = [];
  const directive = /\/([/*])\s*eslint(-disable(?:-next-line|-line)?)?(?=\s|\*\/|$)/g;
  for (const match of source.matchAll(directive)) {
    const [, opener, disable] = match;
    if (!disable && opener !== '*') continue;
    const start = match.index + match[0].length;
    const end = source.indexOf(opener === '*' ? '*/' : '\n', start);
    const rules = source.slice(start, end === -1 ? undefined : end).split(/\s-{2,}\s/)[0].trim();
    const namesRule = RULES.some((rule) => rules.includes(`custom-rules/${rule}`));
    if (namesRule || (disable && rules === '')) {
      offending.push(source.slice(0, match.index).split('\n').length);
    }
  }
  return offending;
}

export function checkTree({ root, baseline, inScopeFiles }) {
  const problems = deadEntries(baseline, inScopeFiles).map(
    (file) => `${file}: in the baseline but missing or out of scope. Run npm run lint:ui-chrome:baseline (add -- --allow-raise if the file moved).`,
  );
  for (const file of inScopeFiles) {
    for (const line of disablingComments(fs.readFileSync(path.join(root, file), 'utf8'))) {
      problems.push(`${file}:${line}: comment switches a page-chrome or table column rule off. Use the shared control, or raise the file's ceiling where the rule has one.`);
    }
  }
  return problems;
}

async function listInScopeFiles() {
  const eslint = new ESLint({ cwd: ROOT });
  const tracked = execFileSync(
    'git',
    ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', ...LINT_ROOTS],
    { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  ).split('\0');
  const files = [];
  for (const file of new Set(tracked)) {
    if (!file.endsWith('.tsx') || !fs.existsSync(path.join(ROOT, file))) continue;
    // The resolved config decides, so the scope cannot drift from the gate.
    const config = await eslint.calculateConfigForFile(path.join(ROOT, file));
    if (RULES.some((rule) => config?.rules?.[`custom-rules/${rule}`])) files.push(file);
  }
  return files;
}

async function countOccurrences() {
  const eslint = new ESLint({
    cwd: ROOT,
    ruleFilter: ({ ruleId }) => RATCHET_IDS.has(ruleId),
    overrideConfig: UI_RULE_GROUPS.map(({ files, ignores, ratchets }) => ({
      files,
      ignores,
      rules: Object.fromEntries(ratchets.map((rule) => [`custom-rules/${rule}`, ['error', { collect: true }]])),
    })),
  });
  const counts = {};
  for (const result of await eslint.lintFiles([`{${LINT_ROOTS.join(',')}}/**/*.tsx`])) {
    const file = path.relative(ROOT, result.filePath).split(path.sep).join('/');
    const fatal = result.messages.find((message) => message.fatal);
    if (fatal) throw new Error(`${file}:${fatal.line}: ${fatal.message}`);
    // The rules count nodes a disable comment hides, so count them here too.
    for (const { ruleId } of [...result.messages, ...result.suppressedMessages]) {
      const rule = RATCHET_IDS.get(ruleId);
      if (!rule) continue;
      counts[file] ??= {};
      counts[file][rule] = (counts[file][rule] ?? 0) + 1;
    }
  }
  return counts;
}

async function main(args) {
  const unknown = args.filter((arg) => !['--check', '--allow-raise'].includes(arg));
  if (unknown.length > 0) throw new Error(`Unknown argument: ${unknown.join(' ')}`);
  const current = fs.existsSync(BASELINE_FILE) ? JSON.parse(fs.readFileSync(BASELINE_FILE, 'utf8')) : {};

  if (args.includes('--check')) {
    const problems = checkTree({ root: ROOT, baseline: current, inScopeFiles: await listInScopeFiles() });
    if (problems.length > 0) {
      console.error(`Page-chrome baseline check failed:\n  ${problems.join('\n  ')}`);
      return 1;
    }
    console.log(`Page-chrome baseline check passed (${Object.keys(current).length} files).`);
    return 0;
  }

  const { baseline, raises, closed, blocked } = nextBaseline(current, await countOccurrences(), {
    allowRaise: args.includes('--allow-raise'),
  });
  if (blocked) {
    if (closed.length > 0) {
      console.error(
        `Nothing written: a spacing ceiling never rises.\n  ${closed.join('\n  ')}\n` +
        'Use the named steps (docs/ui/design_guidelines.md#sizes-and-spacing).',
      );
    }
    if (raises.length > 0) {
      console.error(
        `Nothing written: these ceilings would rise.\n  ${raises.join('\n  ')}\n` +
        'Use the shared control, or pass -- --allow-raise for a moved file or a reviewed exception.',
      );
    }
    return 1;
  }
  fs.writeFileSync(BASELINE_FILE, `${JSON.stringify(baseline, null, 2)}\n`);
  const totals = RATCHETS.map(
    (rule) => `${rule} ${Object.values(baseline).reduce((sum, entry) => sum + (entry[rule] ?? 0), 0)}`,
  );
  console.log(`Wrote ${Object.keys(baseline).length} files (${totals.join(', ')}).`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2));
}
