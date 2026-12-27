import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { expect, it } from 'vitest';

it('T022 requires a committed destination decision at every UniFi client construction site', () => {
  const root = join(import.meta.dirname, '../../../lib');
  const sites = readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((file) => file.isFile() && file.name.endsWith('.ts'))
    .flatMap((file) => {
      const path = join(file.parentPath, file.name);
      return Array.from(readFileSync(path, 'utf8').matchAll(/\bnew\s+UniFiApiClient\s*\(/g), () => relative(root, path));
    }).sort();
  expect(sites).toEqual([
    'integrations/unifi/credentials/credentialService.ts',
    'integrations/unifi/fleetClient.ts',
  ]);
});
