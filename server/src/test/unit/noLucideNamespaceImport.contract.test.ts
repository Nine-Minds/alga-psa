import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(__dirname, '../../../..');
const SCAN_DIRS = ['server/src', 'packages', 'ee/server/src'];
const LUCIDE_NAMESPACE_IMPORT = /import\s+\*\s+as\s+[A-Za-z_$][\w$]*\s+from\s+['"]lucide-react['"]/;

function collectSourceFiles(dir: string, out: string[] = []): string[] {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (entry === 'node_modules' || entry === 'dist' || entry === '.next' || entry === 'coverage') continue;
    const full = join(dir, entry);
    let st;
    try {
      st = statSync(full);
    } catch {
      continue;
    }
    if (st.isDirectory()) {
      collectSourceFiles(full, out);
    } else if (/\.(ts|tsx|js|jsx|mjs|cjs)$/.test(entry) && !entry.includes('.test.') && !entry.includes('.spec.')) {
      out.push(full);
    }
  }
  return out;
}

describe('lucide-react namespace import guard (W5b)', () => {
  it('forbids `import * as ... from "lucide-react"` across server/src, packages, and ee/server/src', () => {
    const offenders: string[] = [];
    for (const relDir of SCAN_DIRS) {
      const files = collectSourceFiles(join(REPO_ROOT, relDir));
      for (const file of files) {
        const content = readFileSync(file, 'utf8');
        if (LUCIDE_NAMESPACE_IMPORT.test(content)) {
          offenders.push(file.slice(REPO_ROOT.length + 1));
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});
