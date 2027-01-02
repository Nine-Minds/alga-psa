/**
 * `alga-migrate pull` — the generic command (FR49). The pull itself is tested
 * in `@alga-psa/migration-sources`; what matters here is that any registered
 * source can be named, that the connection comes from the environment without a
 * terminal, and that the old `mspmanager pull` invocation still resolves to the
 * same puller.
 */
import { spawnSync } from 'node:child_process';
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
  it('combines repeated --exclude-type flags before validation', () => {
    const result = spawnSync(process.execPath, [join(__dirname, '../bin/alga-migrate.mjs'),
      'pull', 'mspmanager-odata', '.', '--exclude-type', 'tickets', '--exclude-type', 'ticket_comments'],
    { encoding: 'utf8', env: { ...process.env, ALGA_PULL_API_KEY: 'key-for-validation', ALGA_PULL_BASE_URL: 'https://127.0.0.1/odata' } });
    expect(result.stderr).toMatch(/tickets.*time_entries/);
  });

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

  it('takes a field from a flag instead of the environment or a prompt', async () => {
    const puller = getPuller('mspmanager-odata')!;
    // The overridden field is neither read from the environment nor prompted
    // for, which is what makes the flag usable in a script with no terminal.
    expect(await resolveCliConnection(
      puller,
      { ALGA_PULL_BASE_URL: 'https://from-env.example/odata', ALGA_PULL_API_KEY: 'key-abcdef123456' },
      { baseUrl: 'https://from-flag.example/odata' },
    )).toEqual({ apiKey: 'key-abcdef123456' });

    const directory = await mkdtemp(join(tmpdir(), 'cli-pull-'));
    temporary.push(directory);
    await expect(runCliPull({
      source: 'mspmanager-odata',
      outDir: directory,
      connection: { apiKey: 'key-abcdef123456' },
      overrides: { nonsense: 'x' },
    })).rejects.toThrowError(/no connection field nonsense/);
  });

  it('leaves no half-written feed behind when a pull fails', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'cli-pull-'));
    temporary.push(directory);
    // A private destination is refused by the outbound policy, and the first
    // feed's file has already been opened by then.
    await expect(runCliPull({
      source: 'mspmanager-odata',
      outDir: directory,
      connection: { apiKey: 'key-abcdef123456', baseUrl: 'https://127.0.0.1/odata' },
    })).rejects.toThrowError();
    await expect(readFile(join(directory, 'Customers.json'), 'utf8')).rejects.toThrowError(/ENOENT/);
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
