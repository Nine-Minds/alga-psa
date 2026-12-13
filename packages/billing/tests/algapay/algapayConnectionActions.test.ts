// EE/CE-independent: AlgaPay connection actions are shared code (Essentials and Pro).
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: any) => (input?: any) => fn({ user_id: 'user-1' }, { tenant: 'tenant-test' }, input),
}));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: vi.fn(async () => true) }));
vi.mock('@alga-psa/core/server', () => ({ featureFlags: { isEnabled: vi.fn(async () => true) } }));

const service = {
  start: vi.fn(),
  poll: vi.fn(),
  getStatus: vi.fn(),
  refreshState: vi.fn(),
  reauthorize: vi.fn(),
  revoke: vi.fn(),
  retryRemoteRevoke: vi.fn(),
  listMerchantMappings: vi.fn(),
  setDefaultMerchant: vi.fn(),
  initiateTransfer: vi.fn(),
  reconcileTransfer: vi.fn(),
};
const createService = vi.fn(async () => service);
vi.mock('../../src/services/algapay/serverFactory', () => ({
  createServerAlgaPayConnectionService: () => createService(),
}));

import { hasPermission } from '@alga-psa/auth/rbac';
import { featureFlags } from '@alga-psa/core/server';
import {
  getAlgaPayConnectionStatusAction,
  initiateAlgaPayTransferAction,
  listAlgaPayMerchantMappingsAction,
  pollAlgaPayConnectionAction,
  reauthorizeAlgaPayConnectionAction,
  reconcileAlgaPayTransferAction,
  refreshAlgaPayConnectionAction,
  retryAlgaPayRemoteRevokeAction,
  revokeAlgaPayConnectionAction,
  setDefaultAlgaPayMerchantAction,
  startAlgaPayConnectionAction,
} from '../../src/actions/algapayConnectionActions';
import { AlgaPayConnectionError } from '../../src/services/algapay/connectionService';

const ID = '33333333-3333-4333-8333-333333333333';
const MAPPING_ID = '44444444-4444-4444-8444-444444444444';
const calls: Array<[string, () => Promise<any>]> = [
  ['start', () => (startAlgaPayConnectionAction as any)({})],
  ['poll', () => (pollAlgaPayConnectionAction as any)({ connectionId: ID })],
  ['status', () => (getAlgaPayConnectionStatusAction as any)({ connectionId: ID })],
  ['refresh', () => (refreshAlgaPayConnectionAction as any)({ connectionId: ID })],
  ['reauthorize', () => (reauthorizeAlgaPayConnectionAction as any)({ connectionId: ID })],
  ['revoke', () => (revokeAlgaPayConnectionAction as any)({ connectionId: ID, confirm: true })],
  ['retryRemoteRevoke', () => (retryAlgaPayRemoteRevokeAction as any)({ connectionId: ID })],
  ['listMerchantMappings', () => (listAlgaPayMerchantMappingsAction as any)({})],
  ['setDefaultMerchant', () => (setDefaultAlgaPayMerchantAction as any)({ mappingId: MAPPING_ID })],
  ['initiateTransfer', () => (initiateAlgaPayTransferAction as any)({ connectionId: ID, reason: 'transfer' })],
  ['reconcileTransfer', () => (reconcileAlgaPayTransferAction as any)({ connectionId: ID })],
];

describe('algapayConnectionActions gating', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (hasPermission as any).mockResolvedValue(true);
    (featureFlags.isEnabled as any).mockResolvedValue(true);
    const view = { connectionId: ID, status: 'ready' };
    const mappingView = { mappingId: MAPPING_ID, connectionId: ID, isDefault: true, status: 'active' };
    service.start.mockResolvedValue({ view, approval: { approvalUrl: 'https://a.example/x', expiresAt: 'z' } });
    for (const k of ['poll', 'getStatus', 'refreshState', 'revoke', 'retryRemoteRevoke']) (service as any)[k].mockResolvedValue(view);
    service.reauthorize.mockResolvedValue({ view, approval: { approvalUrl: 'https://a.example/y', expiresAt: 'z' } });
    service.listMerchantMappings.mockResolvedValue([mappingView]);
    service.setDefaultMerchant.mockResolvedValue(mappingView);
    service.initiateTransfer.mockResolvedValue({ view, approval: { approvalUrl: 'https://a.example/t', expiresAt: 'z' } });
    service.reconcileTransfer.mockResolvedValue({
      view,
      writerGeneration: 2,
      snapshotId: 'snap_1',
      highWaterCursor: 'cur_2',
      highWaterSequence: 2,
      reconciledDelegationCount: 1,
    });
  });

  it.each(calls)('%s refuses when the alga-pay flag is off, before any other work', async (_n, call) => {
    (featureFlags.isEnabled as any).mockResolvedValue(false);
    const result = await call();
    expect(result).toHaveProperty('actionError');
    expect(featureFlags.isEnabled).toHaveBeenCalledWith('alga-pay', { userId: 'user-1', tenantId: 'tenant-test' });
    expect(hasPermission).not.toHaveBeenCalled();
    expect(createService).not.toHaveBeenCalled();
  });

  it.each(calls)('%s refuses without algapay:manage_connection', async (_n, call) => {
    (hasPermission as any).mockResolvedValue(false);
    const result = await call();
    expect(result).toHaveProperty('permissionError');
    expect(hasPermission).toHaveBeenCalledWith(expect.anything(), 'algapay', 'manage_connection');
    expect(createService).not.toHaveBeenCalled();
  });

  it.each(calls)('%s works when flag and permission pass', async (_n, call) => {
    const result = await call();
    expect(result).not.toHaveProperty('actionError');
    expect(result).not.toHaveProperty('permissionError');
  });

  it('passes the caller tenant to the service and never anything from the client', async () => {
    await (pollAlgaPayConnectionAction as any)({ connectionId: ID });
    expect(service.poll).toHaveBeenCalledWith('tenant-test', ID);
    await (startAlgaPayConnectionAction as any)({});
    expect(service.start).toHaveBeenCalledWith('tenant-test');
    await (listAlgaPayMerchantMappingsAction as any)({});
    expect(service.listMerchantMappings).toHaveBeenCalledWith('tenant-test');
    await (setDefaultAlgaPayMerchantAction as any)({ mappingId: MAPPING_ID });
    expect(service.setDefaultMerchant).toHaveBeenCalledWith('tenant-test', MAPPING_ID);
    await (initiateAlgaPayTransferAction as any)({ connectionId: ID, reason: 'writer_rotation' });
    expect(service.initiateTransfer).toHaveBeenCalledWith('tenant-test', ID, { reason: 'writer_rotation' });
    await (reconcileAlgaPayTransferAction as any)({ connectionId: ID });
    expect(service.reconcileTransfer).toHaveBeenCalledWith('tenant-test', ID);
  });

  it("another tenant's connection or mapping reads as not found", async () => {
    service.getStatus.mockResolvedValue(null);
    expect(await (getAlgaPayConnectionStatusAction as any)({ connectionId: ID })).toHaveProperty('actionError');
    service.revoke.mockRejectedValue(new AlgaPayConnectionError('not_found', 'x'));
    expect(await (revokeAlgaPayConnectionAction as any)({ connectionId: ID, confirm: true })).toHaveProperty('actionError');
    expect(service.revoke).toHaveBeenCalledWith('tenant-test', ID);
    service.setDefaultMerchant.mockRejectedValue(new AlgaPayConnectionError('not_found', 'x'));
    expect(await (setDefaultAlgaPayMerchantAction as any)({ mappingId: MAPPING_ID })).toHaveProperty('actionError');
  });

  it.each([
    ['merchant', { merchantId: 'm_other' }],
    ['merchant_ref', { merchant_ref: 'merch_other' }],
    ['tier', { tier: 'pro' }],
    ['scope', { scope: 'payments:write' }],
    ['tenant', { tenant: 'other-tenant' }],
    ['installation', { installationRef: 'x' }],
    ['installation_ref', { installation_ref: 'inst_other' }],
    ['targetInstallationId', { targetInstallationId: 'install-other' }],
  ])('rejects client-supplied %s fields', async (_n, extra) => {
    for (const action of [
      pollAlgaPayConnectionAction,
      getAlgaPayConnectionStatusAction,
      refreshAlgaPayConnectionAction,
      reauthorizeAlgaPayConnectionAction,
      retryAlgaPayRemoteRevokeAction,
      reconcileAlgaPayTransferAction,
    ]) {
      expect(await (action as any)({ connectionId: ID, ...extra })).toHaveProperty('actionError');
    }
    expect(await (startAlgaPayConnectionAction as any)({ ...extra })).toHaveProperty('actionError');
    expect(await (listAlgaPayMerchantMappingsAction as any)({ ...extra })).toHaveProperty('actionError');
    expect(await (setDefaultAlgaPayMerchantAction as any)({ mappingId: MAPPING_ID, ...extra })).toHaveProperty('actionError');
    expect(await (initiateAlgaPayTransferAction as any)({ connectionId: ID, ...extra })).toHaveProperty('actionError');
    expect(await (revokeAlgaPayConnectionAction as any)({ connectionId: ID, confirm: true, ...extra })).toHaveProperty('actionError');
    for (const fn of Object.values(service)) expect(fn).not.toHaveBeenCalled();
  });

  it('retry takes tenant from the session and the connection id from the client only', async () => {
    await (retryAlgaPayRemoteRevokeAction as any)({ connectionId: ID });
    expect(service.retryRemoteRevoke).toHaveBeenCalledWith('tenant-test', ID);
    await (retryAlgaPayRemoteRevokeAction as any)({});
    expect(service.retryRemoteRevoke).toHaveBeenCalledWith('tenant-test', undefined);
  });

  it('revoke needs explicit confirmation', async () => {
    expect(await (revokeAlgaPayConnectionAction as any)({ connectionId: ID })).toHaveProperty('actionError');
    expect(service.revoke).not.toHaveBeenCalled();
  });

  it('does not leak remote error detail to the client', async () => {
    const { AlgaPayError } = await import('@alga-psa/shared/lib/algapay');
    service.poll.mockRejectedValue(new AlgaPayError({ status: 500, code: 'internal_error' as any, message: 'secret-detail ap_sandbox_abcdef123', retryable: false }));
    const result = await (pollAlgaPayConnectionAction as any)({});
    expect(JSON.stringify(result)).not.toContain('secret-detail');
  });

  it('maps S4 stale_writer_generation and immutable_routing errors cleanly', async () => {
    service.reconcileTransfer.mockRejectedValue(new AlgaPayConnectionError('stale_writer_generation', 'stale'));
    const stale = await (reconcileAlgaPayTransferAction as any)({ connectionId: ID });
    expect(stale).toMatchObject({ actionError: expect.any(String), messageKey: 'msp/billing-settings:algapay.errors.stale_writer_generation' });

    service.setDefaultMerchant.mockRejectedValue(new AlgaPayConnectionError('mapping_not_active', 'Mapping is transferring.'));
    const transferring = await (setDefaultAlgaPayMerchantAction as any)({ mappingId: MAPPING_ID });
    expect(transferring).toMatchObject({ messageKey: 'msp/billing-settings:algapay.errors.mapping_not_active' });
  });
});
