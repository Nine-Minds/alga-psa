import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { pullSnipeItFeedsCli, snipeItTokenFromEnv } from '../src/snipeitPull';

const workDir = mkdtempSync(join(tmpdir(), 'amp-cli-snipeit-'));

afterAll(() => {
  rmSync(workDir, { recursive: true, force: true });
});

describe('alga-migrate snipeit pull', () => {
  it('reads SNIPEIT_API_TOKEN from environment and returns null when blank', () => {
    expect(snipeItTokenFromEnv({ SNIPEIT_API_TOKEN: '  tok-123  ' })).toBe('tok-123');
    expect(snipeItTokenFromEnv({ SNIPEIT_API_TOKEN: '   ' })).toBeNull();
    expect(snipeItTokenFromEnv({})).toBeNull();
  });

  it('pulls Snipe-IT JSON feeds into outDir without persisting the token', async () => {
    const token = 'cli-secret-token-4455';
    const outDir = join(workDir, 'dump');
    const seenAuth: string[] = [];

    const mockFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      seenAuth.push(headers.get('authorization') ?? '');
      return new Response(JSON.stringify({ total: 0, rows: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;

    const result = await pullSnipeItFeedsCli({
      outDir,
      baseUrl: 'https://snipeit.cli.test',
      apiToken: token,
      fetchImpl: mockFetch,
    });

    expect(result.outDir).toBe(outDir);
    // Part 1 (reference data, hardware, activity) plus part 2 (licenses with seats, accessories,
    // consumables, components and their child feeds): 18 feeds, written even when empty.
    expect(result.feeds).toHaveLength(18);
    expect(seenAuth.every((header) => header === `Bearer ${token}`)).toBe(true);

    const files = readdirSync(outDir).sort();
    expect(files).toContain('hardware.json');
    expect(files).toContain('activity.json');
    expect(files).toContain('licenses.json');
    expect(files).toContain('license_seats.json');
    expect(files).toContain('component_assets.json');
    for (const file of files) {
      expect(readFileSync(join(outDir, file), 'utf8')).not.toContain(token);
    }
  });
});
