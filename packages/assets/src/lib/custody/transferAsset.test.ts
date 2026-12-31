import { describe, expect, it, vi } from 'vitest';
import { assetNeedsClientTransfer, reconcileAssetClientForTicket } from './transferAsset';

const ticket = { ticket_id: 't1', ticket_number: 'T-1', client_id: 'A' };
const trx = {} as any;

describe('assetNeedsClientTransfer (matches the delivery rule in inventory assetLink)', () => {
  it('accepts MSP-owned assets whatever their client, including none or another client', () => {
    expect(assetNeedsClientTransfer({ ownership: 'msp', client_id: null }, 'A')).toBe(false);
    expect(assetNeedsClientTransfer({ ownership: 'msp', client_id: 'B' }, 'A')).toBe(false);
    expect(assetNeedsClientTransfer({ ownership: 'msp', client_id: 'A' }, 'A')).toBe(false);
  });
  it('accepts client-owned assets on the same client or with no client', () => {
    expect(assetNeedsClientTransfer({ ownership: 'client', client_id: 'A' }, 'A')).toBe(false);
    expect(assetNeedsClientTransfer({ ownership: 'client', client_id: null }, 'A')).toBe(false);
  });
  it('flags a client-owned asset on another client', () => {
    expect(assetNeedsClientTransfer({ ownership: 'client', client_id: 'B' }, 'A')).toBe(true);
    expect(assetNeedsClientTransfer({ client_id: 'B' }, 'A')).toBe(true);
  });
});

describe('reconcileAssetClientForTicket refusals (nothing touches the database)', () => {
  it('refuses without the flag, naming the asset and that a transfer is possible', async () => {
    await expect(
      reconcileAssetClientForTicket(trx, 't', 'u', { asset_id: 'x', client_id: 'B', ownership: 'client' }, ticket, {})
    ).rejects.toMatchObject({ code: 'client_mismatch', details: { assetId: 'x', transferable: true } });
  });
  it('fails closed with permission_denied when the flag is set but no authorizer is supplied', async () => {
    await expect(
      reconcileAssetClientForTicket(trx, 't', 'u', { asset_id: 'x', client_id: 'B', ownership: 'client' }, ticket, { transfer: true })
    ).rejects.toMatchObject({ code: 'permission_denied' });
  });
  it('does nothing for an MSP asset with no client', async () => {
    const authorize = vi.fn();
    await expect(
      reconcileAssetClientForTicket(trx, 't', 'u', { asset_id: 'x', client_id: null, ownership: 'msp' }, ticket, { transfer: true, authorize })
    ).resolves.toEqual({ transferred: false });
    expect(authorize).not.toHaveBeenCalled();
  });
});
