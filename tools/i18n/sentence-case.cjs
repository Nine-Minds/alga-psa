#!/usr/bin/env node
/**
 * Sentence case for UI text (docs/ui/design_guidelines.md#capitalisation).
 *
 * Finds title-case values in locale files and in-code defaults that
 * no longer read like the value of their key, and rewrites both.
 *
 *   node tools/i18n/sentence-case.cjs --check                 # the CI gate
 *   node tools/i18n/sentence-case.cjs --report [language] [namespace…]   # dry run
 *   node tools/i18n/sentence-case.cjs --write [language] <namespace…>    # rewrite values and defaults
 *   node tools/i18n/sentence-case.cjs --write-defaults [namespace…]     # copy current English labels
 *   node tools/i18n/sentence-case.cjs --write-baseline        # deliberate, reviewed
 *   node tools/i18n/sentence-case.cjs --locales es,pt,it,fr   # count copies of English title case
 *
 * Shared names and language-specific exceptions live in sentence-case-names.json.
 */
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

const ROOT = path.join(__dirname, '../..');
const LOCALES_DIR = path.join(ROOT, 'server/public/locales');
const BASELINE_FILE = path.join(__dirname, 'sentence-case-baseline.json');
const NAMES_FILE = path.join(__dirname, 'sentence-case-names.json');
// German nouns need human review. Pseudo-locales are generated from English.
const LANGUAGES = ['en', ...Object.keys(require('./locales.registry.json')).filter((code) => code !== 'de').sort()];
const CODE_ROOTS = ['server/src', 'packages', 'ee/server/src'];
const SKIPPED_DIRS = new Set(['node_modules', 'dist', 'build', 'out', 'coverage', '.next', '__tests__', '__mocks__', 'test', 'tests']);
const PLURAL_SUFFIX = /_(zero|one|two|few|many|other)$/;

// ---------------------------------------------------------------------------
// Detector and rewriter
// ---------------------------------------------------------------------------

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Whole-word, case-sensitive matcher for a list of phrases, longest first. */
function phraseMatcher(phrases) {
  if (phrases.length === 0) return null;
  const alternatives = [...phrases].sort((a, b) => b.length - a.length).map(escapeRegExp).join('|');
  return new RegExp(`(?<![\\p{L}\\p{N}])(?:${alternatives})(?![\\p{L}\\p{N}])`, 'gu');
}

// In order: placeholders, tags, words, abbreviations' dots and everything else.
const TOKEN = /(\{\{.*?\}\}|\$\{.*?\})|(<\/?[^<>]*>)|(\p{L}[\p{L}\p{M}\p{N}]*(?:['’]\p{L}+)*|\p{N}+)|([\s\S])/gu;
const TITLE_WORD = /^\p{Lu}\p{Ll}+(?:['’]\p{L}+)?$/u;
const SEPARATOR = /[→>|·•—–+:!?…\n]/u;
const NO_SENTENCE_END = new Set(['vs']);

/**
 * Positions of the letters to lower-case, plus the standalone "A"s a person has
 * to judge ("Plan A" or "Send A Ticket").
 */
function findTitleCase(value, names, keep = [], language = 'en') {
  const kept = [];
  for (const matcher of [names, phraseMatcher(keep)]) {
    if (matcher) for (const match of value.matchAll(matcher)) kept.push([match.index, match.index + match[0].length]);
  }
  const isKept = (index) => kept.some(([from, to]) => index >= from && index < to);

  const flagged = [];
  const standaloneA = [];
  let atStart = true;
  let previousWord = '';
  for (const match of value.matchAll(TOKEN)) {
    const [text, placeholder, tag, word] = match;
    const { index } = match;
    if (tag) continue;
    if (placeholder || word) {
      // The article ’n at the beginning of an Afrikaans sentence leaves
      // the first full word capitalised, as in “’n Fout het voorgekom”.
      if (language === 'af' && atStart && word === 'n' && /['’]/.test(value[index - 1])) continue;
      if (word && !atStart && !isKept(index)) {
        if (word === 'A') standaloneA.push(index);
        else if (TITLE_WORD.test(word)) flagged.push(index);
      }
      atStart = false;
      previousWord = word ?? '';
      continue;
    }
    const before = value[index - 1] ?? ' ';
    const after = value[index + 1] ?? ' ';
    if (isKept(index)) continue;
    if (SEPARATOR.test(text)) atStart = true;
    else if (text === '.') atStart ||= !/[\p{L}\p{N}]/u.test(after) && !NO_SENTENCE_END.has(previousWord.toLowerCase());
    else if (text === '-') atStart ||= /\s/.test(before) && /\s/.test(after);
    // An opening quote starts a label of its own; an apostrophe or a closing quote does not.
    else if (text === '«') atStart = true; // French spacing inside guillemets
    else if (/["'“‘„”]/u.test(text)) atStart ||= /[\s([]/.test(before) && /\S/.test(after);
  }
  return { flagged, standaloneA };
}

function lowerAt(value, positions) {
  const chars = [...Array(value.length).keys()].map((index) => value[index]);
  for (const position of positions) chars[position] = chars[position].toLowerCase();
  return chars.join('');
}

function toSentenceCase(value, names, keep = []) {
  return lowerAt(value, findTitleCase(value, names, keep).flagged);
}

// ---------------------------------------------------------------------------
// Names and per-key exceptions
// ---------------------------------------------------------------------------

function compileNames({ names = [], keep = {}, translationKeep = {}, localizedNames = {}, localizedKeep = {} }, language = 'en') {
  if (!LANGUAGES.includes(language)) throw new Error(`Unsupported sentence-case language: ${language}`);
  const exceptions = { ...(language === 'en' ? keep : translationKeep) };
  const translatedNames = language === 'en' ? [] : localizedNames.all ?? [];
  for (const [namespace, entries] of Object.entries(localizedKeep[language] ?? {})) {
    exceptions[namespace] = { ...exceptions[namespace], ...entries };
  }
  return {
    language,
    matcher: phraseMatcher([...names, ...translatedNames, ...(localizedNames[language] ?? [])]),
    keep: exceptions,
  };
}

/** The phrases kept for one key; '*' keeps the whole value. */
function keptPhrases(rules, namespace, key, value) {
  const phrases = [];
  for (const [pattern, kept] of Object.entries(rules.keep[namespace] ?? {})) {
    if (!matchesKey(pattern, key)) continue;
    if (kept === '*') phrases.push(value);
    else phrases.push(...kept);
  }
  return phrases;
}

function matchesKey(pattern, key) {
  if (pattern.endsWith('.*')) return key.startsWith(pattern.slice(0, -1));
  return pattern === key || pattern === key.replace(PLURAL_SUFFIX, '');
}

/** `keep` entries that match no key, or whose phrase left the text. */
function staleKeeps(locale, rules) {
  const problems = [];
  for (const [namespace, patterns] of Object.entries(rules.keep)) {
    for (const [pattern, kept] of Object.entries(patterns)) {
      const values = [...(locale[namespace]?.entries() ?? [])]
        .filter(([key]) => matchesKey(pattern, key)).map(([, value]) => value);
      const missing = kept === '*' ? [] : kept.filter((phrase) => {
        const matcher = phraseMatcher([phrase]);
        return !values.some((value) => value.search(matcher) !== -1);
      });
      if (values.length === 0) problems.push(`${namespace}: "keep" lists ${pattern}, which has no value. Remove it from sentence-case-names.json.`);
      else if (missing.length > 0) problems.push(`${namespace}: "keep" lists ${missing.map((phrase) => JSON.stringify(phrase)).join(', ')} for ${pattern}, but the text no longer has it. Update sentence-case-names.json.`);
    }
  }
  return problems;
}

// ---------------------------------------------------------------------------
// Locale files
// ---------------------------------------------------------------------------

function* leaves(node, prefix = '') {
  if (typeof node === 'string') {
    yield [prefix, node];
  } else if (node && typeof node === 'object') {
    for (const [key, child] of Object.entries(node)) yield* leaves(child, prefix ? `${prefix}.${key}` : key);
  }
}

/** namespace -> Map(key -> value) */
function readLocale(localeDir) {
  const files = fs.readdirSync(localeDir, { recursive: true })
    .map((file) => file.split(path.sep).join('/')).filter((file) => file.endsWith('.json')).sort();
  return Object.fromEntries(files.map((file) => [
    file.slice(0, -'.json'.length),
    new Map(leaves(JSON.parse(fs.readFileSync(path.join(localeDir, file), 'utf8')))),
  ]));
}

/** Every title-case value: { namespace, key, value, rewrite }. */
function findTitleCaseValues(locale, rules) {
  const found = [];
  for (const [namespace, values] of Object.entries(locale)) {
    for (const [key, value] of values) {
      const { flagged } = findTitleCase(value, rules.matcher, keptPhrases(rules, namespace, key, value), rules.language);
      if (flagged.length > 0) found.push({ namespace, key, value, rewrite: lowerAt(value, flagged) });
    }
  }
  return found;
}

/** The texts i18next can show for a key: its own value, or the plural forms of a counted key. */
function lookup(values, key) {
  return [key, `${key}_other`, `${key}_one`].filter((form) => values.has(form)).map((form) => values.get(form));
}

// ---------------------------------------------------------------------------
// Defaults in code
// ---------------------------------------------------------------------------

function* sourceFiles(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIPPED_DIRS.has(entry.name)) yield* sourceFiles(full);
    } else if (/\.tsx?$/.test(entry.name) && !/\.(test|spec|stories|d)\.tsx?$/.test(entry.name)) {
      yield full;
    }
  }
}

/** t(…), tCommon(…), i18n.t(…): a call that translates, whatever its `t` is bound to. */
function isTranslateCall(call) {
  const callee = ts.isPropertyAccessExpression(call.expression) ? call.expression.name : call.expression;
  return ts.isIdentifier(callee) && /^t(?:[A-Z]\w*)?$/.test(callee.text);
}

const isText = (node) => Boolean(node) && ts.isStringLiteralLike(node);

function unwrap(node) {
  while (node && (ts.isAwaitExpression(node) || ts.isParenthesizedExpression(node) || ts.isAsExpression(node))) node = node.expression;
  return node;
}

function bindsName(pattern, name) {
  if (ts.isIdentifier(pattern)) return pattern.text === name;
  return pattern.elements.some((element) => !ts.isOmittedExpression(element) && bindsName(element.name, name));
}

/** The variable or parameter that `name` refers to at `node`. */
function findDeclaration(node, name) {
  for (let scope = node.parent; scope; scope = scope.parent) {
    if (ts.isFunctionLike(scope)) {
      const parameter = scope.parameters.find((candidate) => bindsName(candidate.name, name));
      if (parameter) return parameter;
    }
    for (const statement of scope.statements ?? []) {
      if (!ts.isVariableStatement(statement)) continue;
      const declaration = statement.declarationList.declarations.find((candidate) => bindsName(candidate.name, name));
      if (declaration) return declaration;
    }
  }
  return undefined;
}

/**
 * What the callee of `t('key')` is bound to: { namespace, prefix }, or undefined
 * when the code does not say. Follows useTranslation, getServerTranslation and
 * wrappers such as `const formT = (key, text) => t(`form.${key}`, …)`.
 */
function bindingOf(call, constants) {
  if (!ts.isIdentifier(call.expression)) return undefined;
  let source = unwrap(findDeclaration(call, call.expression.text)?.initializer);
  if (source && ts.isCallExpression(source) && source.expression.getText() === 'useCallback') source = unwrap(source.arguments[0]);
  if (source && ts.isArrowFunction(source)) return wrapperBinding(source, constants);
  if (source && ts.isPropertyAccessExpression(source) && source.name.text === 't') source = unwrap(source.expression);
  if (!source || !ts.isCallExpression(source) || !ts.isIdentifier(source.expression)) return undefined;
  let argument;
  if (source.expression.text === 'useTranslation') argument = source.arguments[0];
  else if (source.expression.text === 'getServerTranslation') argument = source.arguments[1];
  else return undefined;
  if (!argument) return { namespace: 'common', prefix: '' };
  argument = unwrap(argument);
  // react-i18next binds `t` to the first namespace of a list.
  if (ts.isArrayLiteralExpression(argument)) argument = unwrap(argument.elements[0]);
  const namespace = isText(argument) ? argument.text : argument && ts.isIdentifier(argument) && constants.get(argument.text);
  return namespace ? { namespace, prefix: '' } : undefined;
}

function wrapperBinding(wrapper, constants) {
  const parameter = wrapper.parameters[0]?.name.getText();
  let found;
  const visit = (node) => {
    if (found) return;
    const key = ts.isCallExpression(node) && node.arguments[0];
    if (key && ts.isTemplateExpression(key) && key.templateSpans.length === 1
      && key.templateSpans[0].expression.getText() === parameter && key.templateSpans[0].literal.text === '') {
      const binding = bindingOf(node, constants);
      found = binding && { ...binding, prefix: binding.prefix + key.head.text };
    }
    ts.forEachChild(node, visit);
  };
  visit(wrapper.body);
  return found;
}

const propertyName = (property) => (property.name && (ts.isIdentifier(property.name) || isText(property.name)) ? property.name.text : '');

/** [key, default node] pairs written as t('key', 'Default') or t('key', { defaultValue: 'Default' }). */
function callDefaults(call) {
  const pairs = [];
  const pair = (key, value) => {
    key = unwrap(key);
    value = unwrap(value);
    if (!key || !value) return;
    if (ts.isConditionalExpression(key) && ts.isConditionalExpression(value)) {
      pair(key.whenTrue, value.whenTrue);
      pair(key.whenFalse, value.whenFalse);
    } else if (ts.isConditionalExpression(value)) {
      pair(key, value.whenTrue); // count === 1 ? '{{count}} ticket' : '{{count}} tickets'
      pair(key, value.whenFalse);
    } else if (isText(key) && isText(value)) {
      pairs.push([key.text, value]);
    }
  };
  const [key, ...rest] = call.arguments;
  for (const argument of rest) {
    if (!ts.isObjectLiteralExpression(argument)) {
      pair(key, argument);
      continue;
    }
    for (const property of argument.properties) {
      const name = propertyName(property);
      if (!ts.isPropertyAssignment(property) || !/^defaultValue(_\w+)?$/.test(name)) continue;
      if (name === 'defaultValue') pair(key, property.initializer);
      else if (isText(unwrap(key)) && isText(property.initializer)) {
        pairs.push([unwrap(key).text + name.slice('defaultValue'.length), property.initializer]);
      }
    }
  }
  const { parent } = call;
  if (rest.length === 0 && ts.isBinaryExpression(parent) && parent.left === call
    && [ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken].includes(parent.operatorToken.kind)) {
    pair(key, parent.right);
  }
  return pairs;
}

// Properties that hold text. `type: 'ticket'` or `dataIndex: 'title'` beside a key is data.
const TEXT_PROPERTY = /^(?:name|title|label|text|description|message|placeholder|fallback|default|defaultValue)$|(?:Default|Fallback|Label|Text)$/;

/** Pairs written as { label: 'Default', translationKey: 'key' } or <X i18nKey="key" defaultValue="Default" />. */
function siblingDefaults(node) {
  const entries = [];
  for (const property of node.properties) {
    const value = property.initializer && unwrap(property.initializer);
    if (isText(value)) entries.push([propertyName(property), value]);
  }
  const keys = entries.filter(([name]) => /key$/i.test(name));
  return keys.flatMap(([, key]) => entries
    .filter(([name]) => TEXT_PROPERTY.test(name)).map(([, value]) => [key.text, value]));
}

/**
 * Defaults that differ from the English value of their key.
 *
 * `certain` means the code names the namespace. Without that, the default counts
 * only when a namespace has the same key with the same words and first letter, so
 * a coincidence is not reported or rewritten.
 */
function findDefaults(files, locale) {
  const sources = files.map((file) => [file, fs.readFileSync(file, 'utf8')]);

  const constants = new Map();
  for (const [, text] of sources) {
    for (const [, name, value] of text.matchAll(/\bconst (\w*(?:NAMESPACE|NS))\b[^=\n]*= ['"]([\w/-]+)['"]/g)) {
      constants.set(name, constants.has(name) && constants.get(name) !== value ? undefined : value);
    }
  }
  const byKey = new Map();
  for (const [namespace, values] of Object.entries(locale)) {
    for (const [key, value] of values) {
      for (const alias of new Set([key, key.replace(/_(?:one|other)$/, '')])) {
        if (!byKey.has(alias)) byKey.set(alias, []);
        byKey.get(alias).push({ namespace, value });
      }
    }
  }

  const result = { drift: [], unresolved: [], checked: 0 };
  const inspect = (file, sourceFile, [rawKey, node], { boundTo, translates = false } = {}) => {
    const separator = rawKey.indexOf(':');
    const prefix = separator > 0 && locale[rawKey.slice(0, separator)] ? rawKey.slice(0, separator) : undefined;
    const key = prefix ? rawKey.slice(separator + 1) : (boundTo?.prefix ?? '') + rawKey;
    const namespace = translates && prefix ? prefix : boundTo?.namespace;
    const entry = { file, line: sourceFile.getLineAndCharacterOfPosition(node.getStart()).line + 1, start: node.getStart(), end: node.end, key, text: node.text };
    if (namespace && locale[namespace]) {
      const values = lookup(locale[namespace], key);
      if (values.length === 0) return;
      result.checked += 1;
      if (values.includes(node.text)) return;
      const sameWords = values.find((value) => value.toLowerCase() === node.text.toLowerCase());
      result.drift.push({ ...entry, namespace, value: sameWords ?? values[0], caseOnly: sameWords !== undefined, pluralOnly: !locale[namespace].has(key) });
      return;
    }
    const sameWords = (byKey.get(key) ?? []).filter((candidate) => (!prefix || candidate.namespace === prefix)
      && candidate.value[0] === node.text[0] && candidate.value.toLowerCase() === node.text.toLowerCase());
    if (sameWords.length === 0) {
      if (translates && byKey.has(key)) result.unresolved.push({ ...entry, candidates: byKey.get(key) });
      return;
    }
    result.checked += 1;
    if (!sameWords.some(({ value }) => value === node.text)) result.drift.push({ ...entry, ...sameWords[0], caseOnly: true });
  };

  for (const [file, text] of sources) {
    if (!/\bt\w*\(|Key\b/.test(text)) continue;
    const sourceFile = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    const visit = (node) => {
      if (ts.isCallExpression(node) && node.arguments.length > 0) {
        const pairs = callDefaults(node);
        const boundTo = pairs.length > 0 ? bindingOf(node, constants) : undefined;
        for (const pair of pairs) inspect(file, sourceFile, pair, { boundTo, translates: isTranslateCall(node) });
      } else if (ts.isObjectLiteralExpression(node) || ts.isJsxAttributes(node)) {
        for (const pair of siblingDefaults(node)) inspect(file, sourceFile, pair);
      }
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);
  }
  return result;
}

// ---------------------------------------------------------------------------
// Rewriting
// ---------------------------------------------------------------------------

/**
 * Gives a string literal's source the letter case of `target`, which has the same
 * words. Quotes, escapes and everything else stay as written.
 */
function recaseLiteral(raw, target) {
  let out = raw[0];
  let position = 0;
  for (const [piece, codePoint] of raw.slice(1, -1).matchAll(/\\u\{([\da-f]+)\}|\\u[\da-f]{4}|\\x[\da-f]{2}|\\\r\n|\\?[\s\S]/gi)) {
    out += piece.length === 1 ? target[position] : piece;
    if (codePoint) position += String.fromCodePoint(parseInt(codePoint, 16)).length;
    else if (!/^\\[\r\n]/.test(piece)) position += 1; // an escaped line break adds no character
  }
  return out + raw[raw.length - 1];
}

function replacementLiteral(quote, target) {
  let text = target.replaceAll('\\', '\\\\').replaceAll(quote, '\\' + quote)
    .replaceAll('\r', '\\r').replaceAll('\n', '\\n');
  if (quote === '`') text = text.replaceAll('${', '\\${');
  return quote + text + quote;
}

function applyEdits(file, edits) {
  let text = fs.readFileSync(file, 'utf8');
  for (const { start, end, target, replace } of [...edits].sort((a, b) => b.start - a.start)) {
    const literal = replace ? replacementLiteral(text[start], target) : recaseLiteral(text.slice(start, end), target);
    text = text.slice(0, start) + literal + text.slice(end);
  }
  fs.writeFileSync(file, text);
}

/** Rewrites the title-case values of one locale file in place; key order and layout stay. */
function rewriteLocaleFile(file, rewrites) {
  const targets = new Map(rewrites.map(({ key, rewrite }) => [key, rewrite]));
  const sourceFile = ts.parseJsonText(file, fs.readFileSync(file, 'utf8'));
  const edits = [];
  const visit = (node, key) => {
    if (ts.isObjectLiteralExpression(node)) {
      for (const property of node.properties) visit(property.initializer, key ? `${key}.${property.name.text}` : property.name.text);
    } else if (ts.isArrayLiteralExpression(node)) {
      node.elements.forEach((element, index) => visit(element, key ? `${key}.${index}` : String(index)));
    } else if (targets.has(key)) {
      edits.push({ start: node.getStart(sourceFile), end: node.end, target: targets.get(key) });
    }
  };
  visit(sourceFile.statements[0].expression, '');
  applyEdits(file, edits);
}

function variables(text) {
  return new Set([...text.matchAll(/{{-?\s*([^},]+)(?:,[^}]*)?}}/g)].map((match) => match[1].trim()));
}

function needsReview({ text, value, pluralOnly }) {
  const before = variables(text);
  const after = variables(value);
  return pluralOnly || before.size !== after.size || [...before].some((name) => !after.has(name));
}

/** Only copy a label when the call can use it without changing its arguments. */
function planDefaultEdits(drift, namespaces) {
  const edits = new Map();
  const manual = [];
  for (const entry of drift) {
    if (!namespaces.includes(entry.namespace)) continue;
    if (needsReview(entry)) {
      manual.push(entry);
      continue;
    }
    if (!edits.has(entry.file)) edits.set(entry.file, []);
    edits.get(entry.file).push({ start: entry.start, end: entry.end, target: entry.value, replace: !entry.caseOnly });
  }
  return { edits, manual };
}

// ---------------------------------------------------------------------------
// Baseline
// ---------------------------------------------------------------------------

const MEASURES = {
  titleCase: {
    label: 'title-case values',
    fix: () => 'Write them in sentence case, or add a name to tools/i18n/sentence-case-names.json',
    describe: ({ key, value, rewrite }) => `${key} = ${JSON.stringify(value)} -> ${JSON.stringify(rewrite)}`,
  },
  defaults: {
    label: 'in-code defaults that differ from the English value',
    fix: (namespace) => `Run node tools/i18n/sentence-case.cjs --write-defaults ${namespace} or, if the code is correct, change server/public/locales/en/${namespace}.json`,
    describe: (entry) => {
      const { file, line, key, text, value } = entry;
      return `${path.relative(ROOT, file)}:${line} ${key}: code ${JSON.stringify(text)}, label ${JSON.stringify(value)}`
        + (needsReview(entry) ? ' (check variables or plural forms by hand)' : '');
    },
  },
};

/** namespace -> { titleCase: [...], defaults: [...] } */
function groupFindings(titleCase, drift) {
  const findings = {};
  for (const [measure, entries] of Object.entries({ titleCase, defaults: drift })) {
    for (const entry of entries) {
      findings[entry.namespace] ??= { titleCase: [], defaults: [] };
      findings[entry.namespace][measure].push(entry);
    }
  }
  return findings;
}

function toBaseline(findings) {
  return Object.fromEntries(Object.keys(findings).sort().map((namespace) => [
    namespace,
    { titleCase: findings[namespace].titleCase.length, defaults: findings[namespace].defaults.length },
  ]));
}

function compareFindings(findings, baseline) {
  const problems = [];
  for (const namespace of [...new Set([...Object.keys(baseline), ...Object.keys(findings)])].sort()) {
    for (const [measure, { label, fix, describe }] of Object.entries(MEASURES)) {
      const found = findings[namespace]?.[measure] ?? [];
      const ceiling = baseline[namespace]?.[measure] ?? 0;
      if (found.length > ceiling) {
        problems.push([
          `${namespace}: ${found.length} ${label}, baseline allows ${ceiling}. ${fix(namespace)}. Candidates:`,
          ...found.map((entry) => `    ${describe(entry)}`),
        ].join('\n'));
      } else if (found.length < ceiling) {
        problems.push(`${namespace}: baseline says ${ceiling} ${label}, now ${found.length}. Lower the baseline: node tools/i18n/sentence-case.cjs --write-baseline`);
      }
    }
  }
  return problems;
}

// ---------------------------------------------------------------------------
// Other languages
// ---------------------------------------------------------------------------

/** Translations with a capital in mid-label where the English value has one too. Counted, never changed. */
function countTitleCaseCopies(english, translated, rules) {
  let count = 0;
  for (const { namespace, key } of findTitleCaseValues(english, rules)) {
    const value = translated[namespace]?.get(key);
    if (value && findTitleCase(value, rules.matcher).flagged.length > 0) count += 1;
  }
  return count;
}

// ---------------------------------------------------------------------------
// Command line
// ---------------------------------------------------------------------------

const USAGE = `Usage: node tools/i18n/sentence-case.cjs <command>
  --check                  compare with sentence-case-baseline.json
  --report [language] [namespace…]    show what --write would change, and what needs a person
  --write [language] <namespace…>     rewrite values (and code defaults for English)
  --write-defaults [namespace…]      copy current English labels into code only
  --write-baseline         record the current counts
  --locales <code,…>       count translations that copy English title case`;

function scan(names, language) {
  const rules = compileNames(names, language);
  const locale = readLocale(path.join(LOCALES_DIR, language));
  const files = () => CODE_ROOTS.flatMap((root) => [...sourceFiles(path.join(ROOT, root))]);
  return { rules, locale, files, titleCase: findTitleCaseValues(locale, rules) };
}

/** What a person has to read after a rewrite. */
function printReviewList({ locale, rules }, titleCase, defaults, namespaces, manual) {
  const inScope = ({ namespace }) => namespaces.includes(namespace);
  const print = (title, lines) => {
    if (lines.length > 0) console.log(`\n${title} (${lines.length})\n${lines.map((line) => `  ${line}`).join('\n')}`);
  };
  print('Sentences that changed, read them', titleCase.filter(inScope)
    .filter(({ value }) => value.split(/\s+/).length >= 6)
    .map(({ namespace, key, value, rewrite }) => `${namespace}:${key}\n      ${value}\n      ${rewrite}`));
  print('A standalone "A", left alone', namespaces.flatMap((namespace) => [...(locale[namespace] ?? [])]
    .filter(([key, value]) => findTitleCase(value, rules.matcher, keptPhrases(rules, namespace, key, value), rules.language).standaloneA.length > 0)
    .map(([key, value]) => `${namespace}:${key} = ${value}`)));
  const describe = (entry) => `${entry.namespace} ${MEASURES.defaults.describe(entry)}`;
  print('Defaults with other words than the value, automatic', defaults.drift.filter(inScope)
    .filter((entry) => !entry.caseOnly && !needsReview(entry)).map(describe));
  print('Different variables or plural forms, by hand', manual.map(describe));
  print('Defaults whose namespace the code does not say', defaults.unresolved
    .filter(({ candidates }) => candidates.some(inScope))
    .map(({ file, line, key, text, candidates }) => `${path.relative(ROOT, file)}:${line} ${key}: code ${JSON.stringify(text)}, `
      + candidates.map(({ namespace, value }) => `${namespace} label ${JSON.stringify(value)}`).join(', ')));
}

function languageFindings({ rules, locale, titleCase, files }) {
  const drift = rules.language === 'en' ? findDefaults(files(), locale).drift : [];
  return groupFindings(titleCase, drift);
}

function main(args) {
  const [command, ...operands] = args;
  const relative = (file) => path.relative(process.cwd(), file);
  if (!['--check', '--report', '--write', '--write-defaults', '--write-baseline', '--locales'].includes(command)
    || (['--write', '--locales'].includes(command) && operands.length === 0)) {
    console.error(USAGE);
    return 2;
  }

  const names = JSON.parse(fs.readFileSync(NAMES_FILE, 'utf8'));
  const editing = command === '--report' || command === '--write';
  const language = editing && /^[a-z]{2}$/.test(operands[0]) ? operands.shift() : 'en';
  if (!LANGUAGES.includes(language) || (command === '--write' && !operands.length)) {
    console.error(`Choose a language (${LANGUAGES.join(', ')}) and specify namespaces to write.\n${USAGE}`);
    return 2;
  }
  const state = scan(names, language);
  const { rules, locale, titleCase } = state;

  if (command === '--locales') {
    for (const code of operands.flatMap((operand) => operand.split(','))) {
      console.log(`${code}: ${countTitleCaseCopies(locale, readLocale(path.join(LOCALES_DIR, code)), rules)}`);
    }
    return 0;
  }

  if (editing || command === '--write-defaults') {
    const namespaces = operands.length > 0 ? operands : Object.keys(locale);
    const unknown = namespaces.filter((namespace) => !locale[namespace]);
    if (unknown.length > 0) {
      console.error(`No ${language} namespace: ${unknown.join(', ')}`);
      return 2;
    }
    const changes = command === '--write-defaults' ? [] : titleCase.filter(({ namespace }) => namespaces.includes(namespace));
    if (command === '--write') {
      for (const namespace of namespaces) {
        const rewrites = changes.filter((change) => change.namespace === namespace);
        if (!rewrites.length) continue;
        rewriteLocaleFile(path.join(LOCALES_DIR, language, `${namespace}.json`), rewrites);
      }
    } else {
      for (const change of changes) console.log(`${change.namespace} ${MEASURES.titleCase.describe(change)}`);
    }
    // Preview and write must compare defaults against the same proposed labels.
    for (const { namespace, key, rewrite } of changes) locale[namespace].set(key, rewrite);
    const defaults = language === 'en' ? findDefaults(state.files(), locale) : { drift: [], unresolved: [] };
    const { edits, manual } = planDefaultEdits(defaults.drift, namespaces);
    if (command !== '--report') {
      for (const [file, fileEdits] of edits) applyEdits(file, fileEdits);
    } else {
      for (const entry of defaults.drift) {
        if (entry.caseOnly && !needsReview(entry) && namespaces.includes(entry.namespace)) {
          console.log(`${entry.namespace} ${MEASURES.defaults.describe(entry)}`);
        }
      }
    }
    printReviewList(state, changes, defaults, namespaces, manual);
    const editCount = [...edits.values()].reduce((sum, fileEdits) => sum + fileEdits.length, 0);
    console.log(`\n${command !== '--report' ? 'Rewrote' : 'Would rewrite'} ${changes.length} values and ${editCount} defaults in ${edits.size} code files.`);
    if (command === '--write' && language === 'en') console.log('Next: npm run generate:pseudo-locales, then --write-baseline.');
    return 0;
  }

  const writing = command === '--write-baseline';
  const baseline = writing ? {} : JSON.parse(fs.readFileSync(BASELINE_FILE, 'utf8'));
  const problems = [];
  for (const code of LANGUAGES) {
    const current = code === 'en' ? state : scan(names, code);
    const findings = languageFindings(current);
    problems.push(...staleKeeps(current.locale, current.rules).map((message) => `${code}/${message}`));
    if (writing) baseline[code] = toBaseline(findings);
    else problems.push(...compareFindings(findings, baseline[code] ?? {}).map((message) => `${code}/${message}`));
  }
  if (writing && !problems.length) {
    fs.writeFileSync(BASELINE_FILE, `${JSON.stringify(baseline, null, 2)}\n`);
    console.log(`Wrote ${relative(BASELINE_FILE)}; review the diff, ceilings should only fall.`);
    return 0;
  }
  if (problems.length > 0) {
    console.error(`Sentence case check failed (docs/ui/design_guidelines.md#capitalisation):\n\n  ${problems.join('\n\n  ')}`);
    return 1;
  }
  console.log('Sentence case check passed.');
  return 0;
}

module.exports = {
  compareFindings, compileNames, countTitleCaseCopies, findDefaults, findTitleCase, findTitleCaseValues,
  groupFindings, planDefaultEdits, applyEdits, readLocale, recaseLiteral, rewriteLocaleFile, staleKeeps, toBaseline, toSentenceCase,
};

if (require.main === module) {
  process.exitCode = main(process.argv.slice(2));
}
