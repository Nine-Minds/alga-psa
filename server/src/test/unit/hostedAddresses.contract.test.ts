/**
 * One image serves every hosted region and every self-hosted install, so
 * runtime code must take addresses from settings (@alga-psa/core/deploymentUrls).
 * This fails when a hosted address is written into code.
 */
import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const repoRoot = path.resolve(__dirname, '../../../..');
const ROOTS = ['server/src', 'ee/server/src', 'ee/packages', 'ee/temporal-workflows/src', 'packages', 'services', 'shared'];
const SKIP_DIRS = new Set(['node_modules', 'dist', '.next', 'build', 'coverage', 'test', 'tests', '__tests__', 'migrations', 'seeds']);
const HOSTED_ADDRESS = /(?:https?:\/\/|['"`])(?:(?:www|app|apps|portal)\.)?algapsa\.com|\.(?:apps|portal)\.algapsa\.com/;

/** Fixed on purpose: each of these is the same in every region. */
const ALLOWED: Record<string, string> = {
  'packages/analytics/src/terminal-notice.ts': 'privacy policy link',
  'server/src/lib/analytics/terminal-notice.ts': 'privacy policy link',
  'packages/n8n-nodes-alga-psa/credentials/AlgaPsaApi.credentials.ts': 'input placeholder',
  'packages/notifications/src/lib/templateVariables/seed.ts': 'sample values in the template editor',
};

function* sourceFiles(dir: string): Generator<string> {
  for (const entry of readdirSync(dir)) {
    if (SKIP_DIRS.has(entry)) continue;
    const full = path.join(dir, entry);
    const stats = lstatSync(full);
    if (stats.isDirectory()) yield* sourceFiles(full);
    else if (stats.isFile() && /\.(ts|tsx|js|mjs)$/.test(entry) && !/\.(test|spec|stories|d)\.[jt]sx?$/.test(entry)) yield full;
  }
}

function findHostedAddresses(source: string): string[] {
  return source
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => !/^(\/\/|\*|\/\*)/.test(line) && HOSTED_ADDRESS.test(line));
}

describe('hosted addresses', () => {
  it('recognises the ways an address gets written into code', () => {
    expect(findHostedAddresses("url.startsWith('https://algapsa.com')")).toHaveLength(1);
    expect(findHostedAddresses('return `${prefix}.portal.algapsa.com`;')).toHaveLength(1);
    expect(findHostedAddresses("domain === 'apps.algapsa.com'")).toHaveLength(1);
    expect(findHostedAddresses("  // e.g. https://algapsa.com")).toHaveLength(0);
    expect(findHostedAddresses("from: 'support@algapsa.com'")).toHaveLength(0);
  });

  it('appear in no runtime code outside the reviewed list', () => {
    const found: string[] = [];
    for (const root of ROOTS) {
      for (const file of sourceFiles(path.join(repoRoot, root))) {
        const relative = path.relative(repoRoot, file).split(path.sep).join('/');
        if (relative in ALLOWED) continue;
        for (const line of findHostedAddresses(readFileSync(file, 'utf8'))) found.push(`${relative}: ${line}`);
      }
    }
    expect(found, 'Use @alga-psa/core/deploymentUrls instead of a fixed address').toEqual([]);
  });
});
