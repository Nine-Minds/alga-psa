import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const createClient = vi.hoisted(() => vi.fn(() => ({ on: vi.fn(), connect: vi.fn(async () => undefined) })));
vi.mock('redis', () => ({ createClient }));

let secretDir: string;

// The secret provider is cached per module instance, so each case loads a fresh one.
async function connectionOptions(): Promise<{ password?: string }> {
  vi.resetModules();
  const { createDebugStreamClient } = await import('./redis');
  await createDebugStreamClient();
  return (createClient.mock.calls.at(-1) as unknown as [{ password?: string }])[0];
}

describe('debug stream Redis password', () => {
  beforeEach(() => {
    secretDir = mkdtempSync(path.join(tmpdir(), 'debug-redis-secret-'));
    vi.stubEnv('SECRET_FS_BASE_PATH', secretDir);
    vi.stubEnv('SECRET_READ_CHAIN', 'filesystem');
    vi.stubEnv('DEBUG_STREAM_REDIS_PASSWORD', '');
    vi.stubEnv('REDIS_PASSWORD', undefined);
    createClient.mockClear();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(secretDir, { recursive: true, force: true });
  });

  it('reads the mounted redis_password secret', async () => {
    writeFileSync(path.join(secretDir, 'redis_password'), 'from-secret-file\n');
    expect((await connectionOptions()).password).toBe('from-secret-file');
  });

  it('prefers DEBUG_STREAM_REDIS_PASSWORD over the secret file', async () => {
    writeFileSync(path.join(secretDir, 'redis_password'), 'from-secret-file');
    vi.stubEnv('DEBUG_STREAM_REDIS_PASSWORD', 'override');
    expect((await connectionOptions()).password).toBe('override');
  });

  it('falls back to REDIS_PASSWORD when no secret file is mounted', async () => {
    vi.stubEnv('REDIS_PASSWORD', 'from-environment');
    expect((await connectionOptions()).password).toBe('from-environment');
  });

  it.each([undefined, ''])('sends no password when none is configured (REDIS_PASSWORD=%j)', async (value) => {
    vi.stubEnv('REDIS_PASSWORD', value);
    expect((await connectionOptions()).password).toBeUndefined();
  });
});
