import { beforeEach, describe, expect, it, vi } from 'vitest';

type Row = Record<string, any>;

const h = vi.hoisted(() => {
  const state = {
    readable: true,
    updatable: true,
    approve: true,
    checkouts: [] as Row[],
    assets: [] as Row[],
  };
  const trx: any = (tableSpec: string) => {
    let rows = tableSpec === 'checkouts' ? [...state.checkouts] : [...state.assets];
    const query: any = {
      where(filters: Row) {
        rows = rows.filter((row) => Object.entries(filters).every(([key, value]) => row[key] === value));
        return query;
      },
      first() { return Promise.resolve(rows[0]); },
    };
    return query;
  };
  return { state, trx };
});

vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: any) => (...args: any[]) => fn({ user_id: 'user-1', user_type: 'internal' }, { tenant: 'tenant-1' }, ...args),
  hasPermission: vi.fn(async (_user: unknown, resource: string, action: string) =>
    resource === 'asset_checkout' && action === 'approve' ? h.state.approve : true),
}));

vi.mock('@alga-psa/db', () => ({
  createTenantKnex: vi.fn(async () => ({ knex: h.trx })),
  withTransaction: vi.fn(async (_knex: unknown, callback: (trx: unknown) => Promise<unknown>) => callback(h.trx)),
  tenantDb: (conn: any) => ({ table: (table: string) => conn(table), tenantJoin: () => undefined }),
}));

vi.mock('@alga-psa/authorization/assetReadAuthorization', () => ({
  createAssetReadContext: vi.fn(async () => ({ subject: { userId: 'user-1' } })),
  isAssetReadAllowed: vi.fn(async () => h.state.readable),
  isAssetMutationAllowed: vi.fn(async () => h.state.readable && h.state.updatable),
  loadReadableAssetById: vi.fn(),
}));

vi.mock('@alga-psa/shared/models/assetCheckoutModel', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/shared/models/assetCheckoutModel')>();
  return {
    ...actual,
    resendCheckoutAcceptance: vi.fn(async () => ({
      checkout: { checkout_id: 'co-1' },
      requestId: 'req-1',
      linkId: 'link-1',
      linkExpiresAt: '2027-01-01T00:00:00.000Z',
      token: 'raw-secret-token',
    })),
    markCheckoutAccepted: vi.fn(async () => ({ created: true, decision: { decision: 'accepted', decision_id: 'dec-1' }, checkout: { checkout_id: 'co-1' } })),
  };
});

import { markCheckoutAccepted, resendCheckoutAcceptance } from '@alga-psa/shared/models/assetCheckoutModel';
import { registerCheckoutAcceptanceEmailSender, registerCheckoutAcceptanceReceiptEnqueuer } from '@alga-psa/shared/utils/checkoutAcceptanceEmailSeam';
import { markAssetCheckoutAccepted, resendAssetCheckoutAcceptance } from './assetCheckoutActions';

beforeEach(() => {
  h.state.readable = true;
  h.state.updatable = true;
  h.state.approve = true;
  h.state.assets = [{ tenant: 'tenant-1', asset_id: 'asset-1', client_id: 'client-1' }];
  h.state.checkouts = [{ tenant: 'tenant-1', checkout_id: 'co-1', item_kind: 'asset', item_id: 'asset-1', state: 'open' }];
  vi.clearAllMocks();
});

describe('checkout acceptance actions: authorization (S31 / F035)', () => {
  it('requires asset_checkout:approve, like approve and reject', async () => {
    h.state.approve = false;
    expect(await resendAssetCheckoutAcceptance('co-1')).toMatchObject({ permissionError: expect.stringContaining('approve') });
    expect(await markAssetCheckoutAccepted('co-1', 'note')).toMatchObject({ permissionError: expect.stringContaining('approve') });
    expect(resendCheckoutAcceptance).not.toHaveBeenCalled();
    expect(markCheckoutAccepted).not.toHaveBeenCalled();
  });

  it('fails closed with not-found when the asset is outside the record-level read scope', async () => {
    h.state.readable = false;
    expect(await resendAssetCheckoutAcceptance('co-1')).toMatchObject({ actionError: expect.stringMatching(/not found/i) });
    expect(await markAssetCheckoutAccepted('co-1', 'note')).toMatchObject({ actionError: expect.stringMatching(/not found/i) });
    expect(resendCheckoutAcceptance).not.toHaveBeenCalled();
    expect(markCheckoutAccepted).not.toHaveBeenCalled();
  });

  it('refuses when record-level update is denied, and for unknown or non-asset checkouts', async () => {
    h.state.updatable = false;
    expect(await resendAssetCheckoutAcceptance('co-1')).toMatchObject({ permissionError: expect.stringContaining('Cannot update assets') });
    expect(await markAssetCheckoutAccepted('co-1', 'note')).toMatchObject({ permissionError: expect.stringContaining('Cannot update assets') });
    h.state.updatable = true;
    expect(await resendAssetCheckoutAcceptance('missing')).toMatchObject({ actionError: expect.stringMatching(/not found/i) });
    h.state.checkouts = [{ tenant: 'tenant-1', checkout_id: 'co-2', item_kind: 'license', item_id: 'lic-1', state: 'open' }];
    expect(await markAssetCheckoutAccepted('co-2', 'note')).toMatchObject({ actionError: expect.stringMatching(/not found/i) });
    expect(resendCheckoutAcceptance).not.toHaveBeenCalled();
    expect(markCheckoutAccepted).not.toHaveBeenCalled();
  });

  it('hands Resend to the registered email sender (which mints and emails the link) instead of resending itself', async () => {
    const sender = vi.fn(async () => ({
      sent: true as const,
      checkout: { checkout_id: 'co-1' } as any,
      requestId: 'req-9',
      linkExpiresAt: '2027-01-01T00:00:00.000Z',
    }));
    registerCheckoutAcceptanceEmailSender(sender);
    try {
      expect(await resendAssetCheckoutAcceptance('co-1')).toEqual({
        checkout: { checkout_id: 'co-1' }, requestId: 'req-9', linkExpiresAt: '2027-01-01T00:00:00.000Z', emailed: true,
      });
      expect(sender).toHaveBeenCalledWith('tenant-1', 'co-1', 'user-1');
      expect(resendCheckoutAcceptance).not.toHaveBeenCalled();

      registerCheckoutAcceptanceEmailSender(async () => ({ sent: false, reason: 'acceptance_already_decided' }));
      expect(await resendAssetCheckoutAcceptance('co-1')).toHaveProperty('actionError');
      registerCheckoutAcceptanceEmailSender(async () => ({ sent: false, reason: 'notifications_disabled' }));
      expect(await resendAssetCheckoutAcceptance('co-1')).toMatchObject({ actionError: expect.stringContaining('notifications disabled') });
    } finally {
      registerCheckoutAcceptanceEmailSender(undefined);
    }
  });

  it('queues the receipt after Mark accepted commits, and a queue failure does not fail the action', async () => {
    const enqueue = vi.fn(async () => undefined);
    registerCheckoutAcceptanceReceiptEnqueuer(enqueue);
    try {
      await markAssetCheckoutAccepted('co-1', 'Signed on paper');
      expect(enqueue).toHaveBeenCalledWith('tenant-1', 'dec-1');
      registerCheckoutAcceptanceReceiptEnqueuer(async () => { throw new Error('queue down'); });
      expect(await markAssetCheckoutAccepted('co-1', 'again')).toMatchObject({ created: true });
    } finally {
      registerCheckoutAcceptanceReceiptEnqueuer(undefined);
    }
  });

  it('calls the engine as the signed-in user and never returns the raw link token to the browser', async () => {
    const resent = await resendAssetCheckoutAcceptance('co-1');
    expect(resendCheckoutAcceptance).toHaveBeenCalledWith(expect.anything(), 'tenant-1', 'co-1', { actorUserId: 'user-1' });
    expect(resent).toEqual({
      checkout: { checkout_id: 'co-1' },
      requestId: 'req-1',
      linkExpiresAt: '2027-01-01T00:00:00.000Z',
      emailed: false,
    });
    expect(JSON.stringify(resent)).not.toContain('raw-secret-token');

    await markAssetCheckoutAccepted('co-1', 'Signed on paper');
    expect(markCheckoutAccepted).toHaveBeenCalledWith(h.trx, 'tenant-1', 'co-1', {
      actorUserId: 'user-1',
      note: 'Signed on paper',
    });
  });
});
