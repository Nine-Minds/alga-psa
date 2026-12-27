import { beforeEach, describe, expect, it, vi } from 'vitest';

/** Durable (V2) path of an owner reply whose ticket does not exist yet. */
const state = vi.hoisted(() => ({ attemptCount: 1, maxAttempts: 5, transitions: [] as any[], outcomes: [] as any[], result: {} as any }));

const row = () => ({
  tenant: 'tenant-1', inbox_id: 'inbox-1', provider_id: 'p1', provider_type: 'microsoft', source_object_key: 'k', source_sha256: 'x',
  attempt_count: state.attemptCount, lease_token: 't', lease_version: 1, status: 'processing',
});

vi.mock('@alga-psa/db/admin', () => ({ getAdminConnection: async () => ({}) }));
vi.mock('@alga-psa/db', () => ({ tenantDb: vi.fn(), withAdminTransaction: async (callback: any) => callback({}) }));
vi.mock('../inboundEmailDurableStore', () => ({
  claimInbox: async () => ({ claimed: true, row: row() }),
  lockInboxForUpdate: async () => row(),
  getEffectsForInbox: async () => [],
  getDurableMaxAttempts: () => state.maxAttempts,
  transitionInbox: async (_db: unknown, patch: any) => { state.transitions.push(patch); return true; },
}));
vi.mock('../inboundEmailSourceStager', () => ({
  readStagedSourceMime: async () => Buffer.from(''),
  parseStagedMimeIntoEmailDetails: async () => ({ emailData: { id: 'm1', from: { email: 'support@example.test' } } }),
}));
vi.mock('../inboundAuthTrust', () => ({ resolveInboundAuthTrust: async () => null }));
vi.mock('../processInboundEmailInApp', () => ({ processInboundEmailInApp: async () => state.result }));
vi.mock('../../../workflow/adapters/inboundEmailOutboxEventPublisher', () => ({ InboundEmailOutboxEventPublisher: class {} }));
vi.mock('../inboundEmailMetrics', () => ({ recordMessageOutcome: (event: any) => { state.outcomes.push(event); } }));

async function runInbox() {
  const { processInboundInbox } = await import('../inboundEmailCoreProcessor');
  return processInboundInbox({ tenantId: 'tenant-1', inboxId: 'inbox-1', owner: 'o', leaseTtlMs: 1000 });
}

describe('processInboundInbox: owner reply that matched no ticket yet', () => {
  beforeEach(() => {
    Object.assign(state, {
      attemptCount: 1, maxAttempts: 5, transitions: [], outcomes: [],
      result: { outcome: 'skipped', reason: 'self_notification', ticketMayFollow: true },
    });
  });

  it.each([[1, 30_000], [2, 180_000]])('look %i: is put aside for %i ms without counting an outcome', async (attemptCount, delayMs) => {
    state.attemptCount = attemptCount;
    const before = Date.now();

    const disposition: any = await runInbox();

    expect(disposition).toMatchObject({ disposition: 'defer', reason: 'waiting_for_ticket' });
    const waited = new Date(disposition.untilIso).getTime() - before;
    expect(waited).toBeGreaterThanOrEqual(delayMs);
    expect(waited).toBeLessThan(delayMs + 5_000);
    // The row is due at the same time, so the recovery sweep does not wake it up earlier.
    expect(state.transitions).toMatchObject([{ status: 'retryable_failed', nextAttemptAt: new Date(disposition.untilIso) }]);
    expect(state.transitions[0].error).toBeUndefined();
    expect(state.outcomes).toEqual([]);
  });

  it.each([
    ['after the last look', { attemptCount: 3 }],
    ['when another claim would dead-letter the row', { attemptCount: 1, maxAttempts: 1 }],
    ['for every other skip', { result: { outcome: 'skipped', reason: 'self_notification' } }],
  ])('ends as a skip %s', async (_label, overrides) => {
    Object.assign(state, overrides);

    expect(await runInbox()).toEqual({ disposition: 'ack', outcome: 'skipped', reason: 'self_notification' });
    expect(state.transitions).toMatchObject([{ status: 'skipped', outcome_reason: 'self_notification' }]);
    expect(state.outcomes).toHaveLength(1);
  });
});
