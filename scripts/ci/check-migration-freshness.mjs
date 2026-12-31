#!/usr/bin/env node
// Merge-time migration freshness check (alga-2026-0003907). A PR's CI can be weeks
// old, so this asks again, against current main: would any migration the PR adds
// break migration-lint rule 6 if it merged now (too old, or stamped before a
// migration on main that touches the same table)? It also refuses a PR that
// renames a merged migration to any other filename, because databases record
// migrations by filename. Only a move between the CE and EE folders that keeps
// the exact filename is allowed, and `allow 6` does not waive the refusal.
//
//   node scripts/ci/check-migration-freshness.mjs [--base <ref>] [--head <ref>] [--repo <path>]
//
// Reads git objects only, never the working tree, and does not fetch: the caller
// fetches the base and head first. Base defaults to origin/main, head to HEAD.
//
// Exit 0 clean or no new migrations, 1 stale, out of order, duplicate or renamed,
// 2 could not decide.
//
// Needs node_modules next to this script (scripts/lib/migration-lint.mjs imports
// typescript). The lint is imported lazily so that a missing dependency exits 2,
// not node's default 1, which would read as "stale".

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const MIGRATION_DIRS = ['server/migrations', 'ee/server/migrations'];
const MIGRATION_FILE = /^\d{8,14}_.+\.(cjs|js)$/;

const DEFAULT_REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

const isMigration = (file) => MIGRATION_DIRS.includes(path.posix.dirname(file)) && MIGRATION_FILE.test(path.posix.basename(file));
const basename = (file) => path.posix.basename(file);
const description = (file) => basename(file).replace(/^\d+_/, '');

function runGit(repo, args) {
  const res = spawnSync('git', args, { cwd: repo, encoding: 'utf8', maxBuffer: 1 << 28 });
  if (res.error) throw new Error(`cannot run git in ${repo}: ${res.error.message}`);
  return res;
}

function git(repo, args) {
  const res = runGit(repo, args);
  if (res.status !== 0) throw new Error(`git ${args[0]} failed: ${res.stderr.trim()}`);
  return res.stdout;
}

function resolveCommit(repo, label, ref) {
  const res = runGit(repo, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`]);
  if (res.status !== 0) throw new Error(`${label} ref ${ref} not found in ${repo} (fetch it first)`);
  return { ref, sha: res.stdout.trim() };
}

/** `--name-status -z` output as { status, from, file }; `from` is set for renames only. */
function parseChanges(output) {
  const fields = output.split('\0').filter(Boolean);
  const changes = [];
  for (let i = 0; i < fields.length;) {
    const status = fields[i++][0];
    const from = status === 'R' ? fields[i++] : null;
    changes.push({ status, from, file: fields[i++] });
  }
  return changes;
}

/** Tables a migration touches, as the lint sees them. Keyed by blob: a sweep over PRs re-reads the same base. */
const tablesByBlob = new Map();
function tablesTouched(repo, blob, file, { analyzeMigration, deriveSchemaFacts }) {
  if (!tablesByBlob.has(blob)) {
    const source = git(repo, ['cat-file', 'blob', blob]);
    const { parseError } = analyzeMigration(source, file);
    if (parseError) throw new Error(`cannot parse ${file}: ${parseError}`);
    tablesByBlob.set(blob, deriveSchemaFacts([{ name: file, source }]).touches[0].tables);
  }
  return tablesByBlob.get(blob);
}

/**
 * Judge the migrations `head` adds (since its merge base with `base`) against the
 * migrations at the tip of `base` (the newest one, and any later one touching the
 * same table), and refuse renames of migrations the merge base already has.
 * Throws when it cannot decide.
 *
 * Returns { base: {ref, sha}, head: {ref, sha}, newestOnBase: {file, timestamp} | null,
 *           checked: [file], problems: [...], allowed: [...] }
 * where a problem is { kind: 'stale' | 'duplicate', file, timestamp, alsoUsedBy? },
 * { kind: 'same-table', file, timestamp, clashes: [{ file, tables }] }
 * or { kind: 'rename', file, timestamp, renamedFrom }.
 */
export async function checkMigrationFreshness({ repo = DEFAULT_REPO, base = 'origin/main', head = 'HEAD' } = {}) {
  const lint = await import('../lib/migration-lint.mjs');
  const { R6_GRACE_DAYS, parseAnnotations, shiftTimestamp, timestampOf } = lint;

  const baseCommit = resolveCommit(repo, 'base', base);
  const headCommit = resolveCommit(repo, 'head', head);
  const mergeBase = runGit(repo, ['merge-base', baseCommit.sha, headCommit.sha]);
  if (mergeBase.status !== 0) {
    throw new Error(`no common commit between base ${base} (${baseCommit.sha}) and head ${head} (${headCommit.sha}); a shallow clone needs more history`);
  }

  // path -> blob
  const onBase = new Map(
    git(repo, ['ls-tree', '-r', '-z', '--full-tree', baseCommit.sha, '--', ...MIGRATION_DIRS])
      .split('\0').filter(Boolean)
      .map((entry) => { const [meta, file] = entry.split('\t'); return [file, meta.split(' ')[2]]; })
      .filter(([file]) => isMigration(file)),
  );
  let newestOnBase = null;
  for (const file of onBase.keys()) {
    const timestamp = timestampOf(file);
    if (!newestOnBase || timestamp > newestOnBase.timestamp) newestOnBase = { file, timestamp };
  }

  const changes = parseChanges(git(repo, [
    'diff', '--name-status', '-z', '-M', '--no-relative', '--diff-filter=ADR',
    mergeBase.stdout.trim(), headCommit.sha, '--', ...MIGRATION_DIRS.map((dir) => `:(top)${dir}`),
  ]));
  // Migrations run by filename, so a filename that only changed folders (CE/EE)
  // is a move, whatever git paired it with. `gone` is what really disappeared.
  const removed = changes.map((c) => (c.status === 'D' ? c.file : c.from)).filter((file) => file && isMigration(file));
  const arriving = changes.filter((c) => c.status !== 'D' && isMigration(c.file));
  const removedNames = new Set(removed.map(basename));
  const arrivingNames = new Set(arriving.map((c) => basename(c.file)));
  const gone = removed.filter((old) => !arrivingNames.has(basename(old)));

  const added = [];
  const renamed = [];
  for (const { from, file } of arriving) {
    if (onBase.has(file) || removedNames.has(basename(file))) continue;
    const timestamp = timestampOf(file);
    // A rename rewritten too heavily for git to pair shows up as delete + add,
    // so also match what is gone by description, then by timestamp.
    const original = gone.includes(from) ? from
      : gone.find((old) => description(old) === description(file))
        ?? gone.find((old) => timestampOf(old) === timestamp);
    if (original) renamed.push({ file, timestamp, renamedFrom: original });
    else added.push({ file, timestamp });
  }

  const floor = newestOnBase && shiftTimestamp(newestOnBase.timestamp, -R6_GRACE_DAYS);
  const findings = [];
  const firstWith = new Map();
  for (const m of added) {
    if (floor && m.timestamp < floor) findings.push({ kind: 'stale', ...m });
    else if (newestOnBase && m.timestamp < newestOnBase.timestamp) {
      const tables = tablesTouched(repo, git(repo, ['rev-parse', `${headCommit.sha}:${m.file}`]).trim(), m.file, lint);
      const clashes = [...onBase]
        .filter(([file]) => timestampOf(file) > m.timestamp)
        .map(([file, blob]) => ({ file, tables: tablesTouched(repo, blob, file, lint).filter((t) => tables.includes(t)) }))
        .filter((c) => c.tables.length)
        .sort((a, b) => (timestampOf(a.file) < timestampOf(b.file) ? -1 : 1));
      if (clashes.length) findings.push({ kind: 'same-table', ...m, clashes });
    }
    const other = firstWith.get(m.timestamp);
    if (other) findings.push({ kind: 'duplicate', ...m, alsoUsedBy: other });
    else firstWith.set(m.timestamp, m);
  }

  // Same suppression as the lint: a rule 6 finding sits on line 1.
  // Renames are refused outright: the annotation waives timestamp order only.
  const problems = renamed.map((m) => ({ kind: 'rename', ...m }));
  const allowed = [];
  for (const finding of findings) {
    const annotation = parseAnnotations(git(repo, ['cat-file', 'blob', `${headCommit.sha}:${finding.file}`]))
      .find((a) => a.line === 1 && a.rule === '6' && !a.problems.length);
    if (annotation) allowed.push({ ...finding, reason: annotation.reason });
    else problems.push(finding);
  }

  return { base: baseCommit, head: headCommit, newestOnBase, graceDays: R6_GRACE_DAYS, checked: [...added, ...renamed].map((m) => m.file), problems, allowed };
}

function toDate(ts) {
  const n = (a, b) => Number(ts.slice(a, b));
  return Date.UTC(n(0, 4), n(4, 6) - 1, n(6, 8), n(8, 10), n(10, 12), n(12, 14));
}

/** Exact, so that "one second over the limit" does not read as "14 days behind". */
function age(from, to) {
  let seconds = Math.round((toDate(to) - toDate(from)) / 1000);
  const parts = [];
  for (const [unit, size] of [['day', 86400], ['hour', 3600], ['minute', 60], ['second', 1]]) {
    const n = Math.floor(seconds / size);
    seconds -= n * size;
    if (n) parts.push(`${n} ${unit}${n === 1 ? '' : 's'}`);
  }
  return parts.join(', ');
}

export function formatReport({ base, head, newestOnBase, graceDays, checked, problems, allowed }) {
  const lines = [
    `check-migration-freshness: head ${head.ref} (${head.sha}) judged against base ${base.ref} (${base.sha})`,
    newestOnBase ? `newest migration on base: ${newestOnBase.file}` : 'newest migration on base: none',
  ];
  for (const a of allowed) lines.push(`${a.file}: ${a.kind} timestamp ALLOWED by migration-lint annotation - ${a.reason}`);

  for (const p of problems) {
    lines.push('', p.file);
    if (p.kind === 'rename') {
      lines.push(`  RENAMED: this PR renames ${p.renamedFrom}, a migration that is already on ${base.ref}.`);
      lines.push(`  Fix: restore the original name, ${p.renamedFrom}, and put any further schema change in a new migration. Databases that already ran it would break.`);
      continue;
    }
    if (p.kind === 'stale') {
      lines.push(`  STALE: ${age(p.timestamp, newestOnBase.timestamp)} behind ${newestOnBase.file}, the newest migration on ${base.ref} (limit ${graceDays} days).`);
    } else if (p.kind === 'same-table') {
      const list = p.clashes.map((c) => `${path.posix.basename(c.file)} (${c.tables.join(', ')})`).join('; ');
      lines.push(`  OUT OF ORDER: sorts before a migration on ${base.ref} that touches the same table: ${list}. New databases would run them in the opposite order to existing ones.`);
    } else {
      lines.push(`  DUPLICATE: timestamp ${p.timestamp} is also used by ${p.alsoUsedBy.file}, added by this same PR.`);
    }
    const target = newestOnBase ? `later than ${newestOnBase.timestamp} (${path.posix.basename(newestOnBase.file)}, the newest on ${base.ref})` : 'that no other migration in this PR uses';
    lines.push(`  Fix: before merging, rename it to a timestamp ${target}. That is safe because it has not run on main yet. Update anything that refers to the old filename.`);
  }

  if (problems.length) {
    lines.push('', 'Never rename a migration that has already merged: databases that ran it would break.');
    lines.push(`${problems.length} problem(s) in ${checked.length} new migration(s). Do not merge.`);
  } else {
    lines.push(checked.length ? `OK: ${checked.length} new migration(s), none stale, out of order, duplicated or renamed from a merged one.` : 'OK: no new migrations.');
  }
  return lines.join('\n');
}

function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (!['--base', '--head', '--repo'].includes(flag)) throw new Error(`unknown argument ${flag}`);
    const value = argv[++i];
    if (!value || value.startsWith('--')) throw new Error(`${flag} needs a value`);
    opts[flag.slice(2)] = flag === '--repo' ? path.resolve(value) : value;
  }
  return opts;
}

// realpath: invoked through a symlink, the check must not silently exit 0.
if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const result = await checkMigrationFreshness(parseArgs(process.argv.slice(2)));
    console.log(formatReport(result));
    process.exitCode = result.problems.length ? 1 : 0;
  } catch (err) {
    console.error(`check-migration-freshness: could not decide: ${err.message}`);
    process.exitCode = 2;
  }
}
