// Registration verifiers enumerate the entire index, even when the runner
// only reads test sources (inventory) or names (full integration).
import { execFileSync } from 'node:child_process';
import { lstatSync } from 'node:fs';
import { repositoryTestFiles } from './lib/test-discovery.mjs';

const profile = process.argv[2];
if (!['inventory', 'integration'].includes(profile)) throw new Error('Unknown verification checkout');
const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
git('diff', '--cached', '--quiet', '--no-renames', 'HEAD', '--');
const tests = new Set(repositoryTestFiles(process.cwd()));
if (!tests.size) throw new Error('No tests found in checkout');
const manifest = 'server/src/test/integration/tier1.manifest.json';
const required = profile === 'inventory' ? new Set(tests) : new Set([manifest]);
let linked = false;
for (const entry of git('ls-files', '--stage', '-z').split('\0')) {
  if (!entry) continue;
  const file = entry.slice(entry.indexOf('\t') + 1);
  if (file.startsWith('scripts/')) required.add(file);
  // Symlink targets can live outside the sparse patterns. Preserve the
  // original realpath semantics for tests referenced in execution evidence.
  if (entry.startsWith('120000 ') && (required.has(file) || tests.has(file))) linked = true;
}
const missing = () => [...required].find(file => !lstatSync(file, { throwIfNoEntry: false }));
if (linked || missing()) {
  console.log('Restoring full checkout for linked or missing verifier inputs');
  git('sparse-checkout', 'disable');
  const file = missing();
  if (file) throw new Error('Missing verifier input: ' + file);
}
console.log(`Verified index with ${tests.size} tests and ${required.size} on-disk inputs`);
