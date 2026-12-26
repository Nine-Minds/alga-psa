import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ result: undefined as any }));

vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: any) => (...args: any[]) =>
    fn({ user_id: 'user-1', user_type: 'client', contact_id: 'contact-1' }, { tenant: 'tenant-1' }, ...args),
  hasPermission: vi.fn(async () => true),
}));

vi.mock('@alga-psa/db', () => ({
  createTenantKnex: vi.fn(async () => ({ knex: {} })),
  withTransaction: vi.fn(async (_knex: unknown, callback: (trx: unknown) => Promise<unknown>) => callback({})),
}));

vi.mock('next/headers', () => ({
  headers: vi.fn(async () => new Headers({ 'user-agent': 'vitest' })),
}));

vi.mock('./visibilityResolver', () => ({
  getClientContactVisibilityContext: vi.fn(async () => ({ contactId: 'contact-1' })),
}));

vi.mock('../../lib/portalEquipment', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/portalEquipment')>();
  return { ...actual, decidePortalCheckoutAcceptance: vi.fn(async () => h.result) };
});

import { registerCheckoutAcceptanceReceiptEnqueuer } from '@alga-psa/shared/utils/checkoutAcceptanceEmailSeam';
import { decideMyCheckoutAcceptance } from './client-equipment';

const input = { signerName: 'Dorothy' } as any;

describe('decideMyCheckoutAcceptance receipt enqueue (PRD D6)', () => {
  const enqueue = vi.fn(async (_tenant: string, _decisionId: string) => undefined);

  beforeEach(() => {
    enqueue.mockClear();
    registerCheckoutAcceptanceReceiptEnqueuer(enqueue);
  });
  afterEach(() => registerCheckoutAcceptanceReceiptEnqueuer(undefined));

  it('queues the receipt once for a newly created accepted decision', async () => {
    h.result = { created: true, decision: { decision: 'accepted', decision_id: 'dec-1' } };
    await expect(decideMyCheckoutAcceptance('co-1', 'accepted', input)).resolves.toEqual({ decision: 'accepted' });
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(enqueue).toHaveBeenCalledWith('tenant-1', 'dec-1');
  });

  it('does not queue a receipt for a decline', async () => {
    h.result = { created: true, decision: { decision: 'declined', decision_id: 'dec-2' } };
    await expect(decideMyCheckoutAcceptance('co-1', 'declined', input)).resolves.toEqual({ decision: 'declined' });
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('does not queue for a replayed decision', async () => {
    h.result = { created: false, decision: { decision: 'accepted', decision_id: 'dec-1' } };
    await decideMyCheckoutAcceptance('co-1', 'accepted', input);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('still succeeds when queueing fails', async () => {
    h.result = { created: true, decision: { decision: 'accepted', decision_id: 'dec-1' } };
    registerCheckoutAcceptanceReceiptEnqueuer(async () => { throw new Error('queue down'); });
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await expect(decideMyCheckoutAcceptance('co-1', 'accepted', input)).resolves.toEqual({ decision: 'accepted' });
    spy.mockRestore();
  });
});
