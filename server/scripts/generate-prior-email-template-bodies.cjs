#!/usr/bin/env node
/**
 * Generates the catalogue of every system email template body the derived-provenance backfill
 * matches old tenant rows against:
 *
 *   packages/email/src/priorSystemBodies.generated.ts   (the bodies, brotli-compressed)
 *   packages/email/src/priorSystemBodies.manifest.txt   (one readable line per body, for review)
 *
 * A tenant row written before provenance existed is a byte-exact copy of whatever
 * `system_email_templates` held the day it was copied, and that is whatever the template modules
 * (server/migrations/utils/templates, incl. _shared/emailLayout.cjs) rendered at some commit.
 * Rendering today's modules cannot recover it (a layout change alters 53 templates at once), so
 * the catalogue is built from the git history of that directory:
 *
 *   1. every commit on main that touched the templates tree is materialised (`git archive`), so a
 *      revision's `_shared/` helpers come from the same revision;
 *   2. every module under email/ is required and `getTemplate()` called, for every language;
 *   3. bodies are deduped by content hash and labelled with the earliest commit/date that rendered them;
 *   4. the bodies today's working-tree modules render are added too: today's body is tomorrow's prior one.
 *
 * The committed file is the source of truth and only ever grows: regeneration is the union of what is
 * committed, the history, and the current modules. History needs a full clone. In a shallow clone
 * (typical CI checkout) the history step is skipped with a notice and the run still verifies/adds
 * everything the current modules render; the guard test then enforces that rule at every commit,
 * so each body that was ever current got in the file when it was.
 *
 * Eras: modules exist from 1a172c094c (2026-02-16, "Extract email templates into source-of-truth
 * modules"). Before it, templates were inline migration HTML; every tenant copy dates from 2026-09
 * onward and the first revision here renders the same bodies the inline migrations wrote.
 *
 *   node server/scripts/generate-prior-email-template-bodies.cjs          # rewrite the files
 *   node server/scripts/generate-prior-email-template-bodies.cjs --check  # exit 1 if either is stale
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

const REPO = path.resolve(__dirname, '../..');
const TEMPLATES = 'server/migrations/utils/templates';
const TEMPLATES_DIR = path.join(REPO, TEMPLATES);
const OUTPUT = path.join(REPO, 'packages/email/src/priorSystemBodies.generated.ts');
const MANIFEST = path.join(REPO, 'packages/email/src/priorSystemBodies.manifest.txt');
const OUTPUT_REL = path.relative(REPO, OUTPUT);
const REGENERATE_COMMAND = 'node server/scripts/generate-prior-email-template-bodies.cjs';
const UNRELEASED = 'unreleased';

/**
 * Revisions that are NOT on main but whose bodies a deployed database provably held (a tenant copy
 * of one was found in a real tenant's tenant_email_templates). Reading all branches would pull in
 * every work-in-progress body and make the guard test depend on which refs a clone has, so a
 * revision is listed here only with that evidence. Skipped where the commit is not available.
 */
const EXTRA_REVISIONS = [
  // origin/fix/outlook-ticket-confirmation, 2026-11-16: ticket-created-client rendered `{{{ticket.description}}}`
  // with the "omit inbound description" copy; its main counterpart (bc8e19f7a6) already has descriptionHtml.
  'defbe3214b',
];

const git = (args, options = {}) => execFileSync('git', args, { cwd: REPO, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], ...options });

function bodyHash({ subject, html_content, text_content }) {
  return crypto.createHash('sha256').update(JSON.stringify([subject, html_content, text_content])).digest('hex');
}

/** Every `email/**` module's rendered bodies from a templates directory: [{name, language, body}]. */
function renderTemplatesDir(templatesDir, { onError } = {}) {
  const out = [];
  const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name))
    .flatMap((entry) => (entry.isDirectory() ? walk(path.join(dir, entry.name)) : [path.join(dir, entry.name)]));
  const emailDir = path.join(templatesDir, 'email');
  if (!fs.existsSync(emailDir)) return out;
  for (const file of walk(emailDir).filter((f) => f.endsWith('.cjs'))) {
    try {
      const mod = require(file);
      if (typeof mod.getTemplate !== 'function') continue;
      for (const definition of [].concat(mod.getTemplate())) {
        for (const t of definition.translations) {
          out.push({
            name: definition.templateName,
            language: t.language,
            body: { subject: t.subject, html_content: t.htmlContent, text_content: t.textContent },
          });
        }
      }
    } catch (error) {
      if (!onError) throw error;
      onError(path.relative(templatesDir, file), error);
    }
  }
  return out;
}

function isShallow() {
  try { return git(['rev-parse', '--is-shallow-repository']).trim() === 'true'; } catch { return true; }
}

/** The commit whose history counts: where this checkout meets main (main itself, or HEAD on main). */
function historyTip() {
  for (const ref of ['origin/main', 'main']) {
    try { return git(['merge-base', 'HEAD', ref]).trim(); } catch { /* try the next */ }
  }
  return null;
}

/**
 * Bodies rendered by every revision of the templates tree on main, oldest first.
 * Returns `{ rendered: [{name, language, body, label}], revisions, unavailable }`; `unavailable` says
 * why no history could be read (shallow clone, no main), in which case `rendered` is empty.
 */
function collectHistory({ log = () => {} } = {}) {
  if (isShallow()) return { rendered: [], revisions: 0, unavailable: 'shallow clone' };
  const tip = historyTip();
  if (!tip) return { rendered: [], revisions: 0, unavailable: 'no main branch to read history from' };

  const revisions = git(['log', '--format=%H %cs', '--reverse', tip, '--', TEMPLATES])
    .trim().split('\n').filter(Boolean).map((line) => line.split(' '));
  for (const extra of EXTRA_REVISIONS) {
    try {
      const [commit, date] = git(['log', '-1', '--format=%H %cs', extra]).trim().split(' ');
      if (!revisions.some(([known]) => known === commit)) revisions.push([commit, date]);
    } catch { log(`  extra revision ${extra} is not available in this clone; skipped`); }
  }
  const rendered = [];
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'email-template-history-'));
  try {
    for (const [commit, date] of revisions) {
      const dir = path.join(scratch, commit);
      fs.mkdirSync(dir);
      execFileSync('tar', ['-x', '-C', dir], {
        input: execFileSync('git', ['archive', '--format=tar', commit, TEMPLATES], { cwd: REPO, maxBuffer: 1 << 30 }),
      });
      const label = `${date} ${commit.slice(0, 10)}`;
      const found = renderTemplatesDir(path.join(dir, TEMPLATES), {
        // An intermediate commit may have been broken; the bodies of the others still count.
        onError: (file, error) => log(`  skipped ${file} at ${commit.slice(0, 10)}: ${String(error.message).split('\n')[0]}`),
      });
      for (const item of found) rendered.push({ ...item, label });
      fs.rmSync(dir, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
  return { rendered, revisions: revisions.length, unavailable: null };
}

/** The catalogue encoded in a generated file's text (or null if there is none). */
function decodeGenerated(text) {
  if (!text) return null;
  const chunks = [...text.matchAll(/^ {2}'([A-Za-z0-9+/=]+)',$/gm)].map((m) => m[1]);
  return JSON.parse(zlib.brotliDecompressSync(Buffer.from(chunks.join(''), 'base64')).toString('utf8'));
}

function readCommitted() {
  return fs.existsSync(OUTPUT) ? decodeGenerated(fs.readFileSync(OUTPUT, 'utf8')) : null;
}

/** The catalogue as committed at a git revision, or null when that revision has none (or git cannot say). */
function readCommittedAt(revision) {
  try { return decodeGenerated(git(['show', `${revision}:${OUTPUT_REL}`], { maxBuffer: 1 << 30 })); } catch { return null; }
}

/** Revisions the committed file may be compared with to prove nothing disappeared. */
function baselineRevisions() {
  const revisions = ['HEAD'];
  const tip = historyTip();
  if (tip) revisions.push(tip);
  return revisions;
}

function* entriesOf(catalogue) {
  for (const [name, byLanguage] of Object.entries(catalogue ?? {})) {
    for (const [language, bodies] of Object.entries(byLanguage)) {
      for (const body of bodies) yield { name, language, body };
    }
  }
}

/** Keys of every body in a catalogue: `name|language|hash`. */
const keyOf = (name, language, body) => `${name}|${language}|${bodyHash(body)}`;
const keysOf = (catalogue) => new Set([...entriesOf(catalogue)].map(({ name, language, body }) => keyOf(name, language, body)));

/**
 * The union of the given sources, in order of precedence for labels (an `unreleased` label is
 * replaced by a real one): name -> language -> bodies, newest first, ties by hash. Deterministic.
 */
function mergeCatalogues(...sources) {
  const byKey = new Map();
  for (const source of sources) {
    for (const { name, language, body, label } of source) {
      const key = keyOf(name, language, body);
      const known = byKey.get(key);
      if (!known) byKey.set(key, { name, language, hash: bodyHash(body), body: { label: label ?? body.label, subject: body.subject, html_content: body.html_content, text_content: body.text_content } });
      else if (known.body.label === UNRELEASED && (label ?? body.label) !== UNRELEASED) known.body.label = label ?? body.label;
    }
  }
  const catalogue = {};
  const sorted = [...byKey.values()].sort((a, b) =>
    a.name.localeCompare(b.name) || a.language.localeCompare(b.language)
    || (a.body.label === b.body.label ? 0 : a.body.label === UNRELEASED ? -1 : b.body.label === UNRELEASED ? 1 : (a.body.label < b.body.label ? 1 : -1))
    || a.hash.localeCompare(b.hash));
  for (const { name, language, body } of sorted) ((catalogue[name] ??= {})[language] ??= []).push(body);
  return catalogue;
}

/** What the current modules render, as sources for mergeCatalogues. */
function collectCurrent() {
  return renderTemplatesDir(TEMPLATES_DIR).map((item) => ({ ...item, label: UNRELEASED }));
}

/** Every body the catalogue must hold: history (when readable) plus the current modules. */
function collectRequired({ log } = {}) {
  const history = collectHistory({ log });
  return { history, required: [...history.rendered, ...collectCurrent()] };
}

function render(catalogue) {
  const blob = zlib.brotliCompressSync(Buffer.from(JSON.stringify(catalogue)), {
    params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11, [zlib.constants.BROTLI_PARAM_LGWIN]: 24 },
  }).toString('base64');
  const chunks = blob.match(/.{1,100}/g).map((chunk) => `  '${chunk}',`).join('\n');
  return `/* eslint-disable */
// GENERATED by ${path.relative(REPO, __filename)} — do not edit by hand.
// Every body the system email templates have rendered (template modules, git history of
// server/migrations/utils/templates on main, plus the current modules), brotli-compressed JSON of
// template name -> language -> [{ label, subject, html_content, text_content }], newest first.
// The catalogue only grows. See priorSystemBodies.manifest.txt for a readable index, and
// priorSystemBodies.ts for the decoder the backfill uses.

export const PRIOR_SYSTEM_BODIES_COMPRESSED: string = [
${chunks}
].join('');
`;
}

function renderManifest(catalogue) {
  const lines = [...entriesOf(catalogue)].map(({ name, language, body }) =>
    `${name}\t${language}\t${bodyHash(body).slice(0, 16)}\t${body.label}`);
  return `# GENERATED by ${path.relative(REPO, __filename)} — do not edit by hand.\n# template\tlanguage\tsha256[:16] of subject+html+text\tfirst rendered (date commit)\n${lines.join('\n')}\n`;
}

function summarize(catalogue) {
  const bodies = [...entriesOf(catalogue)].length;
  return `${Object.keys(catalogue).length} templates, ${bodies} bodies`;
}

/** What the files should be now: committed ∪ history ∪ current modules. */
function build({ log } = {}) {
  const committed = readCommitted();
  const { history, required } = collectRequired({ log });
  const catalogue = mergeCatalogues([...entriesOf(committed)].map((e) => ({ ...e, label: e.body.label })), required);
  return { catalogue, history, committed };
}

function main() {
  const check = process.argv.includes('--check');
  const log = (line) => console.error(line);
  const { catalogue, history, committed } = build({ log });
  if (history.unavailable) {
    log(`note: git history not read (${history.unavailable}); only the bodies the current modules render were verified/added.`);
  }

  const content = render(catalogue);
  const manifest = renderManifest(catalogue);
  if (check) {
    // Logical comparison: compressed bytes may differ between Node/zlib builds.
    const have = keysOf(committed);
    const missing = [...keysOf(catalogue)].filter((key) => !have.has(key));
    const staleManifest = !fs.existsSync(MANIFEST) || fs.readFileSync(MANIFEST, 'utf8') !== renderManifest(committed ?? {});
    if (!committed || missing.length || staleManifest) {
      console.error(`${OUTPUT_REL} is stale: ${missing.length} body(ies) that templates rendered are missing${staleManifest ? ' (or the manifest is out of date)' : ''}.`);
      for (const key of missing.slice(0, 20)) console.error(`  missing ${key.slice(0, key.lastIndexOf('|') + 17)}`);
      console.error(`Regenerate with: ${REGENERATE_COMMAND}`);
      process.exit(1);
    }
    console.log(`${OUTPUT_REL} is up to date (${summarize(committed)}).`);
    return;
  }
  fs.writeFileSync(OUTPUT, content);
  fs.writeFileSync(MANIFEST, manifest);
  console.log(`Wrote ${OUTPUT_REL} and ${path.relative(REPO, MANIFEST)} (${summarize(catalogue)}; ${history.revisions} template revisions read).`);
}

module.exports = {
  REGENERATE_COMMAND, OUTPUT, MANIFEST,
  EXTRA_REVISIONS, collectHistory, collectCurrent, collectRequired, readCommitted, readCommittedAt, baselineRevisions,
  decodeGenerated, mergeCatalogues, entriesOf, keysOf, keyOf, build, render, renderManifest, isShallow,
};

if (require.main === module) main();
