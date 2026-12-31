import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const cleanupExpiredAiKeys = vi.hoisted(() => vi.fn(async () => 2));
vi.mock('@enterprise/services/temporaryApiKeyService', () => ({
  TemporaryApiKeyService: { cleanupExpiredAiKeys },
}));

import { cleanupAiSessionKeysHandler } from '../../../lib/jobs/handlers/cleanupAiSessionKeysHandler';

describe('cleanupAiSessionKeysHandler', () => {
  beforeEach(() => cleanupExpiredAiKeys.mockClear());
  afterEach(() => vi.unstubAllEnvs());

  it('sweeps expired keys on Enterprise', async () => {
    vi.stubEnv('EDITION', 'enterprise');
    await cleanupAiSessionKeysHandler();
    expect(cleanupExpiredAiKeys).toHaveBeenCalledTimes(1);
  });

  it('does nothing on Community', async () => {
    vi.stubEnv('EDITION', 'community');
    await cleanupAiSessionKeysHandler();
    expect(cleanupExpiredAiKeys).not.toHaveBeenCalled();
  });
});
