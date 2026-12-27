import { readFileSync } from 'node:fs';
import { dirname, resolve, relative } from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * Prove that a job the worker runs natively can load in plain Node.
 *
 * Walks the emitted graph, transitive and dynamic imports included, and refuses
 * server actions, `server/src` modules and Next.js dependencies; then imports
 * each entry and checks its exports. Type-only imports are erased here, just as
 * they are in production.
 */
export async function verifyRuntimeGraph({ distDir, entries, label }) {
  const seen = new Set();
  function inspect(file) {
    if (seen.has(file)) return;
    seen.add(file);
    const source = readFileSync(file, 'utf8');
    if (/^\s*['"]use server['"]/m.test(source)) throw new Error(`Server action in ${label} runtime: ${file}`);
    if (/(?:^|\/)server\/src\//.test(relative(distDir, file))) {
      throw new Error(`Server source in ${label} runtime: ${file}`);
    }
    for (const match of source.matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*)(['"])([^'"\n]+)\1/g)) {
      const specifier = match[2];
      if (/^(?:next(?:\/|$)|server-only$)/.test(specifier)) {
        throw new Error(`Next dependency in ${label} runtime: ${file} -> ${specifier}`);
      }
      if (specifier.startsWith('.') && /\.[cm]?js$/.test(specifier)) inspect(resolve(dirname(file), specifier));
    }
  }
  for (const [entry, exports] of Object.entries(entries)) {
    const file = resolve(distDir, entry);
    inspect(file);
    const module = await import(pathToFileURL(file).href);
    for (const name of exports) {
      if (typeof module[name] !== 'function') throw new Error(`${entry} is missing ${name}`);
    }
    console.log(`Plain Node ${label} import passed: ${entry}`);
  }
  console.log(`${label[0].toUpperCase()}${label.slice(1)} runtime graph passed: ${seen.size} emitted modules; no Next/server actions.`);
}
