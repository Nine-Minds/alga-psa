import { createRequire } from 'node:module';
import { describe, expect, it, vi } from 'vitest';

const migration = createRequire(import.meta.url)(
  '../20261221100000_add_limits_portal_visibility_to_visibility_groups.cjs',
);

describe('contact group portal limit migration', () => {
  it('adds one NOT NULL column that defaults to limiting, with no backfill', async () => {
    const raw = vi.fn(async (_sql: string) => undefined);
    await migration.up({ raw });

    expect(migration.config).toEqual({ transaction: false });
    expect(raw).toHaveBeenCalledTimes(1);
    const sql = raw.mock.calls[0][0].replace(/\s+/g, ' ').trim();
    expect(sql).toBe(
      'ALTER TABLE client_portal_visibility_groups ADD COLUMN IF NOT EXISTS limits_portal_visibility boolean NOT NULL DEFAULT true',
    );
  });
});
