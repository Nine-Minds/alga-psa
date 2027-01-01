import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const input = {
  tenantId: 'tenant-1', boardId: 'board-1', ticketId: 'ticket-1', subject: 'Re: done', text: 'PRIVATE thanks',
};

async function load(isEnterprise: boolean) {
  vi.doMock('@alga-psa/core/features', () => ({ isEnterprise }));
  const seam = await import('../inboundReplyAcknowledgementDecider');
  const policy = await import('../inboundReplyReopen');
  const limit = await import('../inboundReplyAcknowledgementLimit');
  return { ...seam, ...policy, ...limit };
}

describe('classifyInboundReplyAcknowledgement', () => {
  beforeEach(() => {
    vi.resetModules();
  });
  afterEach(() => {
    delete (globalThis as any)[Symbol.for('alga-psa.inbound-email.reply-acknowledgement-decider')];
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('answers NOT_ACK when the decider throws, without logging the message or the error', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const m = await load(true);
    m.registerInboundReplyAcknowledgementDecider({
      decide: async () => { throw new Error('PRIVATE-PROVIDER-ERROR'); },
    });

    await expect(m.classifyInboundReplyAcknowledgement(input))
      .resolves.toMatchObject({ decision: 'NOT_ACK', reason: 'ai_failed' });
    expect(warn).toHaveBeenCalledOnce();
    expect(JSON.stringify(warn.mock.calls)).not.toContain('PRIVATE');
  });

  it('answers NOT_ACK at the time limit when the decider hangs', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const m = await load(true);
    m.registerInboundReplyAcknowledgementDecider({ decide: () => new Promise(() => {}) });

    let settled = false;
    const result = m.classifyInboundReplyAcknowledgement(input).finally(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(m.INBOUND_REPLY_ACK_TIMEOUT_MS - 1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toMatchObject({ decision: 'NOT_ACK', reason: 'ai_timed_out' });
  });

  it('ignores a registered decider in CE', async () => {
    const m = await load(false);
    const decide = vi.fn();
    m.registerInboundReplyAcknowledgementDecider({ decide });

    await expect(m.classifyInboundReplyAcknowledgement(input)).resolves.toMatchObject({ reason: 'default_non_ai' });
    expect(decide).not.toHaveBeenCalled();
  });
});
