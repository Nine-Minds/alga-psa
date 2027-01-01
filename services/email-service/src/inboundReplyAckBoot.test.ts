import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerInboundReplyAckAtBoot } from './inboundReplyAckBoot';

const m = vi.hoisted(() => ({ register: vi.fn(), error: vi.fn(), loads: vi.fn() }));

vi.mock('@alga-psa/core/logger', () => ({ default: { error: m.error, info: vi.fn(), warn: vi.fn() } }));

// The entry is named as the emitted `.js`; the EE build puts that file beside the worker.
const ENTRY = '../../../ee/server/src/services/email/inboundReplyAcknowledgementRegistration.js';

describe('inbound reply acknowledgment boot', () => {
  beforeEach(() => {
    vi.resetModules();
    m.register.mockReset();
    m.error.mockClear();
    m.loads.mockClear();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.doUnmock(ENTRY);
  });

  const mockEntry = () => vi.doMock(ENTRY, () => {
    m.loads();
    return { registerInboundReplyAcknowledgementRuntime: m.register };
  });

  it.each(['ee', 'enterprise'])('registers the check when EDITION is %s', async (edition) => {
    vi.stubEnv('EDITION', edition);
    mockEntry();
    await registerInboundReplyAckAtBoot();
    expect(m.register).toHaveBeenCalledOnce();
    expect(m.error).not.toHaveBeenCalled();
  });

  it('logs and keeps booting when the registration fails', async () => {
    vi.stubEnv('EDITION', 'enterprise');
    mockEntry();
    m.register.mockImplementation(() => { throw new Error('cannot load'); });
    await expect(registerInboundReplyAckAtBoot()).resolves.toBeUndefined();
    expect(m.error).toHaveBeenCalledWith(
      'Failed to register the inbound reply acknowledgment check:', expect.any(Error),
    );
  });

  it('never loads the entry in CE', async () => {
    vi.stubEnv('EDITION', 'community');
    mockEntry();
    await registerInboundReplyAckAtBoot();
    expect(m.loads).not.toHaveBeenCalled();
  });
});
