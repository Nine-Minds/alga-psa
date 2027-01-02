import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerInboundReplyAckAtBoot } from './inboundReplyAckBoot';

const m = vi.hoisted(() => ({ register: vi.fn(), error: vi.fn() }));

vi.mock('@alga-psa/core/logger', () => ({ default: { error: m.error, info: vi.fn(), warn: vi.fn() } }));

// The emitted `.js` entry exists only in the EE image, where verify-email-conversation-runtime.mjs loads it.
const loadEntry = vi.fn(async () => ({ registerInboundReplyAcknowledgementRuntime: m.register }));

describe('inbound reply acknowledgment boot', () => {
  beforeEach(() => {
    m.register.mockReset();
    m.error.mockClear();
    loadEntry.mockClear();
  });
  afterEach(() => vi.unstubAllEnvs());

  it.each(['ee', 'enterprise'])('registers the check when EDITION is %s', async (edition) => {
    vi.stubEnv('EDITION', edition);
    await registerInboundReplyAckAtBoot(loadEntry);
    expect(m.register).toHaveBeenCalledOnce();
    expect(m.error).not.toHaveBeenCalled();
  });

  it('logs and keeps booting when the registration fails', async () => {
    vi.stubEnv('EDITION', 'enterprise');
    m.register.mockImplementation(() => { throw new Error('cannot load'); });
    await expect(registerInboundReplyAckAtBoot(loadEntry)).resolves.toBeUndefined();
    expect(m.error).toHaveBeenCalledWith(
      'Failed to register the inbound reply acknowledgment check:', new Error('cannot load'),
    );
  });

  it('never loads the entry in CE', async () => {
    vi.stubEnv('EDITION', 'community');
    await registerInboundReplyAckAtBoot(loadEntry);
    expect(loadEntry).not.toHaveBeenCalled();
  });
});
