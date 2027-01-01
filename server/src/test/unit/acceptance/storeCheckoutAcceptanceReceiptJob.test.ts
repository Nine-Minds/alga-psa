import { beforeEach, describe, expect, it, vi } from 'vitest';

const store = vi.fn();
const scheduleJob = vi.fn();

vi.mock('@alga-psa/billing/services', () => ({
  storeCheckoutAcceptanceReceipt: (...a: unknown[]) => store(...a),
}));
vi.mock('@alga-psa/core/logger', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('../../../lib/jobs/JobRunnerFactory', () => ({
  getJobRunner: async () => ({ scheduleJob: (...a: unknown[]) => scheduleJob(...a) }),
}));

import {
  STORE_CHECKOUT_ACCEPTANCE_RECEIPT_JOB,
  enqueueCheckoutAcceptanceReceipt,
  storeCheckoutAcceptanceReceiptHandler,
} from '../../../lib/jobs/handlers/storeCheckoutAcceptanceReceiptHandler';

const data = { tenantId: 't-1', decisionId: 'd-1' };

describe('store-checkout-acceptance-receipt job', () => {
  beforeEach(() => vi.clearAllMocks());

  it('queues one job per decision, keyed by tenant and decision', async () => {
    await enqueueCheckoutAcceptanceReceipt('t-1', 'd-1');
    expect(scheduleJob).toHaveBeenCalledWith(
      STORE_CHECKOUT_ACCEPTANCE_RECEIPT_JOB,
      { tenantId: 't-1', decisionId: 'd-1' },
      { singletonKey: `${STORE_CHECKOUT_ACCEPTANCE_RECEIPT_JOB}:t-1:d-1` },
    );
  });

  it('returns quietly when the receipt is stored, already exists, or is not applicable', async () => {
    for (const result of [
      { status: 'stored', documentId: 'doc' },
      { status: 'exists', documentId: 'doc' },
      { status: 'skipped', reason: 'not_accepted' },
      { status: 'skipped', reason: 'not_an_asset_checkout' },
      { status: 'skipped', reason: 'decision_not_found' },
    ]) {
      store.mockResolvedValueOnce(result);
      await expect(storeCheckoutAcceptanceReceiptHandler(data)).resolves.toBeUndefined();
    }
    expect(store).toHaveBeenCalledWith('t-1', 'd-1');
  });

  it('throws on a failure and on retryable skips so the runner retries', async () => {
    store.mockResolvedValueOnce({ status: 'failed', error: 'browser pool unavailable' });
    await expect(storeCheckoutAcceptanceReceiptHandler(data)).rejects.toThrow(/browser pool unavailable/);
    for (const reason of ['no_actor_user', 'asset_not_found']) {
      store.mockResolvedValueOnce({ status: 'skipped', reason });
      await expect(storeCheckoutAcceptanceReceiptHandler(data)).rejects.toThrow(new RegExp(reason));
    }
  });

  it('ignores a job with no tenant or decision', async () => {
    await storeCheckoutAcceptanceReceiptHandler({ tenantId: '', decisionId: '' });
    expect(store).not.toHaveBeenCalled();
  });
});
