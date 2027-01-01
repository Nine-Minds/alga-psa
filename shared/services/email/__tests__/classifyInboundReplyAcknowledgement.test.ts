import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
// Imported once at file level: loading this graph takes seconds, which must not count against a test.
import { registerInboundReplyAcknowledgementDecider } from '../inboundReplyAcknowledgementDecider';
import { INBOUND_REPLY_ACK_TIMEOUT_MS } from '../inboundReplyAcknowledgementLimit';
import { classifyInboundReplyAcknowledgement } from '../inboundReplyReopen';

const edition = vi.hoisted(() => ({ isEnterprise: true }));
vi.mock('@alga-psa/core/features', () => ({
  get isEnterprise() {
    return edition.isEnterprise;
  },
}));

const input = {
  tenantId: 'tenant-1', boardId: 'board-1', ticketId: 'ticket-1', subject: 'Re: done', text: 'PRIVATE thanks',
};

describe('classifyInboundReplyAcknowledgement', () => {
  beforeEach(() => {
    edition.isEnterprise = true;
  });
  afterEach(() => {
    delete (globalThis as any)[Symbol.for('alga-psa.inbound-email.reply-acknowledgement-decider')];
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('answers NOT_ACK when the decider throws, without logging the message or the error', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    registerInboundReplyAcknowledgementDecider({
      decide: async () => { throw new Error('PRIVATE-PROVIDER-ERROR'); },
    });

    await expect(classifyInboundReplyAcknowledgement(input))
      .resolves.toMatchObject({ decision: 'NOT_ACK', reason: 'ai_failed' });
    expect(warn).toHaveBeenCalledOnce();
    expect(JSON.stringify(warn.mock.calls)).not.toContain('PRIVATE');
  });

  it('answers NOT_ACK at the time limit when the decider hangs', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    registerInboundReplyAcknowledgementDecider({ decide: () => new Promise(() => {}) });

    let settled = false;
    const result = classifyInboundReplyAcknowledgement(input).finally(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(INBOUND_REPLY_ACK_TIMEOUT_MS - 1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toMatchObject({ decision: 'NOT_ACK', reason: 'ai_timed_out' });
  });

  it('ignores a registered decider in CE', async () => {
    edition.isEnterprise = false;
    const decide = vi.fn();
    registerInboundReplyAcknowledgementDecider({ decide });

    await expect(classifyInboundReplyAcknowledgement(input)).resolves.toMatchObject({ reason: 'default_non_ai' });
    expect(decide).not.toHaveBeenCalled();
  });
});
