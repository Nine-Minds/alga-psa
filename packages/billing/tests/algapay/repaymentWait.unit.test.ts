import { describe, expect, it } from 'vitest';
import { mapRepaymentWaitReason, pickRepaymentWait } from '../../src/services/algapay/repaymentWait';

const ready = { status: 'ready', capabilities: {}, revoked_at: null } as const;
const pending = (last_error_code: string | null) => ({ status: 'pending', last_error_code });

describe('repayment wait reasons', () => {
  it.each([
    [null, 'queued', false],
    ['repayment_closing_request', 'closing_request', false],
    ['repayment_provider_withdrawal_required', 'closing_request', false],
    ['repayment_waiting_active_payment', 'active_payment', false],
    ['repayment_request_mismatch', 'request_mismatch', true],
    ['repayment_close_not_permitted', 'close_not_permitted', true],
    ['missing_grant', 'close_not_permitted', true],
    ['repayment_release_unresolved', 'needs_review', true],
    ['transport_timeout', 'connection_unavailable', false],
    ['capability_disabled', 'connection_unavailable', true],
    ['some_unmapped_provider_code', 'queued', false],
    ['constructor', 'queued', false],
  ] as const)('maps %s to %s', (code, reason, needsAttention) => {
    expect(mapRepaymentWaitReason(pending(code), ready as never)).toEqual({ reason, needsAttention });
  });

  it('needs review once the command stops, and reports an unusable connection', () => {
    for (const status of ['failed', 'cancelled']) {
      expect(mapRepaymentWaitReason({ status, last_error_code: 'raw' }, ready as never))
        .toEqual({ reason: 'needs_review', needsAttention: true });
    }
    expect(mapRepaymentWaitReason(pending(null), { ...ready, status: 'offline' } as never))
      .toEqual({ reason: 'connection_unavailable', needsAttention: false });
    expect(mapRepaymentWaitReason(pending(null), { ...ready, status: 'disconnected' } as never))
      .toEqual({ reason: 'connection_unavailable', needsAttention: true });
  });

  it('shows the wait that needs staff before an older one', () => {
    const wait = { amountMinor: 1, waitingSince: '', nextCheckAt: null };
    expect(pickRepaymentWait([
      { ...wait, adjustmentId: 'a', reason: 'queued', needsAttention: false },
      { ...wait, adjustmentId: 'b', reason: 'request_mismatch', needsAttention: true },
    ])).toEqual({ ...wait, reason: 'request_mismatch', needsAttention: true });
    expect(pickRepaymentWait([])).toBeNull();
  });
});
