import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('../../../../../', import.meta.url));
const factory = 'packages/core/src/lib/rendering/isolatedRendering.ts';

describe('production Chromium page lifecycle', () => {
  it('loads HTML through the shared factory and retains isolated launch arguments', () => {
    const files = execFileSync('git', ['ls-files', 'packages', 'server/src', 'ee/server/src'], {
      cwd: root, encoding: "utf8", maxBuffer: 8 * 1024 * 1024,
    }).trim().split('\n');
    const loaders = files.filter((file) => {
      if (!/\.[cm]?tsx?$/.test(file) || /(?:test|spec|fixture|dist)[./]/i.test(file)) return false;
      const source = readFileSync(root + file, 'utf8');
      return /\.(?:newPage|createBrowserContext)\s*\(/.test(source) && /puppeteer|isolatedRendering/.test(source);
    });
    expect(loaders).toEqual([factory]);
    expect(existsSync(root + 'server/src/services/browser-pool.service.ts')).toBe(false);
    expect(readFileSync(root + 'packages/billing/src/services/browserPoolService.ts', 'utf8'))
      .toMatch(/args: ISOLATED_RENDERER_BROWSER_ARGS/);
  });
});
