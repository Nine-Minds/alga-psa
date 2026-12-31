#!/usr/bin/env node
/**
 * Ratchet for page-chrome labels (docs/ui/design_guidelines.md#page-chrome).
 *
 * Save, Cancel and Back wording belongs in common.json. Every other English
 * namespace may keep the copies it already has, counted per class in
 * chrome-labels-baseline.json, but may not gain any. A count below its ceiling
 * fails too, so the ceiling follows every cleanup down.
 *
 * Buttons that start something new read "New ticket" or "Add line"
 * (docs/ui/design_guidelines.md#create-buttons). A typed "+", "Add new …",
 * "Create new …" and "Create a …" are counted the same way, common.json included.
 *
 * The field draws its own required mark (docs/ui/design_guidelines.md#dialogs-and-forms),
 * so a label that ends with a typed "*" is counted too, common.json included.
 *
 *   node tools/i18n/check-chrome-labels.cjs
 *   node tools/i18n/check-chrome-labels.cjs --write-baseline   # deliberate, reviewed
 */
const fs = require('node:fs');
const path = require('node:path');

const LOCALE_DIR = path.join(__dirname, '../../server/public/locales/en');
const BASELINE_FILE = path.join(__dirname, 'chrome-labels-baseline.json');

// Matching ignores case: "Save Changes" is the same label as "Save changes".
const CLASSES = {
  save: { test: (value) => value === 'save', use: 'common:actions.save' },
  saveChanges: { test: (value) => value === 'save changes', use: 'common:actions.saveChanges' },
  saving: { test: (value) => value === 'saving...' || value === 'saving…', use: 'common:actions.saving' },
  cancel: { test: (value) => value === 'cancel', use: 'common:actions.cancel' },
  // "Back" as a whole word: "Background color" is not a back label.
  back: { test: (value) => /^back(?![\p{L}\p{N}])/u.test(value), use: 'common:actions.back or common:backTo.*' },
  arrow: { test: (value) => value.includes('←'), use: 'the arrow icon of the shared back control' },
  typedPlus: { test: (value) => /^\+\s/.test(value), use: 'the plus icon of CreateButton', common: true },
  addNew: { test: (value) => /^add new\b/.test(value), use: '"New <thing>" or "Add <thing>"', common: true },
  createNew: { test: (value) => /^create new\b/.test(value), use: '"New <thing>"', common: true },
  createA: { test: (value) => /^create an?\b/.test(value), use: '"New <thing>"', common: true },
  requiredStar: { test: (value) => value.endsWith('*'), use: '`required` on the field, which draws the mark,', common: true },
};

function classify(value) {
  const normalized = value.trim().toLowerCase();
  return Object.keys(CLASSES).filter((name) => CLASSES[name].test(normalized));
}

function* leaves(node, prefix = '') {
  if (typeof node === 'string') {
    yield [prefix, node];
  } else if (node && typeof node === 'object') {
    for (const [key, child] of Object.entries(node)) {
      yield* leaves(child, prefix ? `${prefix}.${key}` : key);
    }
  }
}

/** namespace -> class -> [{ key, value }]; common only for the classes that read it. */
function collectLabels(localeDir = LOCALE_DIR) {
  const labels = {};
  const files = fs.readdirSync(localeDir, { recursive: true })
    .map((file) => file.split(path.sep).join('/'))
    .filter((file) => file.endsWith('.json'))
    .sort();
  for (const file of files) {
    const namespace = file.slice(0, -'.json'.length);
    for (const [key, value] of leaves(JSON.parse(fs.readFileSync(path.join(localeDir, file), 'utf8')))) {
      for (const name of classify(value)) {
        if (namespace === 'common' && !CLASSES[name].common) continue;
        ((labels[namespace] ??= {})[name] ??= []).push({ key, value });
      }
    }
  }
  return labels;
}

function toBaseline(labels) {
  return Object.fromEntries(Object.entries(labels).map(([namespace, byClass]) => [
    namespace,
    Object.fromEntries(Object.keys(CLASSES)
      .filter((name) => byClass[name])
      .map((name) => [name, byClass[name].length])),
  ]));
}

function compareLabels(labels, baseline) {
  const problems = [];
  for (const namespace of [...new Set([...Object.keys(baseline), ...Object.keys(labels)])].sort()) {
    for (const [name, { use }] of Object.entries(CLASSES)) {
      const found = labels[namespace]?.[name] ?? [];
      const ceiling = baseline[namespace]?.[name] ?? 0;
      if (found.length > ceiling) {
        problems.push([
          `${namespace}: ${found.length} "${name}" labels, baseline allows ${ceiling}. Use ${use} instead of a new key. Candidates:`,
          ...found.map(({ key, value }) => `    ${key} = ${JSON.stringify(value)}`),
        ].join('\n'));
      } else if (found.length < ceiling) {
        problems.push(`${namespace}: baseline says ${ceiling} "${name}" labels, now ${found.length}. Lower the baseline: node tools/i18n/check-chrome-labels.cjs --write-baseline`);
      }
    }
  }
  return problems;
}

function main(args) {
  const labels = collectLabels();
  if (args.includes('--write-baseline')) {
    fs.writeFileSync(BASELINE_FILE, `${JSON.stringify(toBaseline(labels), null, 2)}\n`);
    console.log(`Wrote ${path.relative(process.cwd(), BASELINE_FILE)}; review the diff, ceilings should only fall.`);
    return 0;
  }
  const problems = compareLabels(labels, JSON.parse(fs.readFileSync(BASELINE_FILE, 'utf8')));
  if (problems.length > 0) {
    console.error(`Page-chrome label check failed (docs/ui/design_guidelines.md#page-chrome):\n\n  ${problems.join('\n\n  ')}`);
    return 1;
  }
  console.log('Page-chrome label check passed.');
  return 0;
}

module.exports = { classify, collectLabels, compareLabels, toBaseline };

if (require.main === module) {
  process.exitCode = main(process.argv.slice(2));
}
