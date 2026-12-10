/**
 * `alga-migrate pull` — the generic command (FR49). The pull itself is tested
 * in `@alga-psa/migration-sources`; what matters here is that any registered
 * source can be named, that the connection comes from the environment without a
 * terminal, and that the old `mspmanager pull` invocation still resolves to the
 * same puller.
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { getPuller } from '@alga-psa/migration-sources';
import { listPullSources, resolveCliConnection, runCliPull } from '../src/pull';

const temporary: string[] = [];
afterEach(async () => {
  await Promise.all(temporary.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe('alga-migrate pull', () => {
  it('lists every registered source, which is what the usage text offers', () => {
    expect(listPullSources()).toContain('mspmanager-odata');
    for (const source of listPullSources()) expect(getPuller(source)).not.toBeNull();
  });

  it('reads the connection from ALGA_PULL_* and the historical MSPMANAGER_* names', async () => {
    const puller = getPuller('mspmanager-odata')!;
    expect(await resolveCliConnection(puller, { ALGA_PULL_API_KEY: 'key-from-alga-env' }))
      .toEqual({ apiKey: 'key-from-alga-env' });
    expect(await resolveCliConnection(puller, { MSPMANAGER_API_KEY: 'key-from-old-env' }))
      .toEqual({ apiKey: 'key-from-old-env' });
  });

  it('refuses an unknown source by name rather than pulling nothing', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'cli-pull-'));
    temporary.push(directory);
    await expect(runCliPull({ source: 'halopsa', outDir: directory, connection: { apiKey: 'x' } }))
      .rejects.toThrowError(/Unknown migration source "halopsa"/);
  });

  it('refuses a since date the source cannot apply before it connects', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'cli-pull-'));
    temporary.push(directory);
    await expect(runCliPull({
      source: 'mspmanager-odata',
      outDir: directory,
      since: 'the day before yesterday',
      connection: { apiKey: 'key-abcdef123456' },
    })).rejects.toThrowError(/not a date/);
    // Nothing was written: the options are checked before the first request.
    await expect(readFile(join(directory, 'Customers.json'), 'utf8')).rejects.toThrowError();
  });
});
