import { describe, expect, it } from 'vitest';
import { buildEntityWebhookPayload } from '../webhookEntityPayload';
import { WEBHOOK_CHECKOUT_PAYLOAD_FIELDS } from '../../../../webhooks/payloadFields';

const base = {
  tenantId: 'tenant-1',
  checkoutId: 'co-1',
  itemKind: 'asset',
  itemId: 'asset-1',
  assetId: 'asset-1',
  clientId: 'client-1',
  holderKind: 'contact',
  holderId: 'contact-1',
  holderName: 'Pat Jones',
  expectedCheckinAt: '2026-12-20T00:00:00.000Z',
  daysUntilDue: 0,
};

describe('checkout.overdue payload (ASSET_CHECKIN_DUE)', () => {
  it('maps the overdue-phase event to the checkout webhook fields', () => {
    const data = buildEntityWebhookPayload('checkout', 'ASSET_CHECKIN_DUE', 'checkout.overdue', { ...base, phase: 'overdue' });
    expect(data).toEqual({
      checkout_id: 'co-1',
      client_id: 'client-1',
      asset_id: 'asset-1',
      item_kind: 'asset',
      item_id: 'asset-1',
      holder_kind: 'contact',
      holder_id: 'contact-1',
      holder_name: 'Pat Jones',
      expected_checkin_at: '2026-12-20T00:00:00.000Z',
    });
    // Every delivered key is an allowlist-selectable checkout field (or the always-included id).
    const selectable = new Set<string>(WEBHOOK_CHECKOUT_PAYLOAD_FIELDS);
    for (const key of Object.keys(data!)) expect(key === 'checkout_id' || selectable.has(key), key).toBe(true);
  });

  it('omits holder_name when the event carries none, and delivers only picker-selectable keys', () => {
    const { holderName: _h, ...noName } = base;
    const data = buildEntityWebhookPayload('checkout', 'ASSET_CHECKIN_DUE', 'checkout.overdue', { ...noName, phase: 'overdue' });
    expect(data).not.toHaveProperty('holder_name');
    expect([...WEBHOOK_CHECKOUT_PAYLOAD_FIELDS].sort()).toEqual([
      'asset_id', 'client_id', 'expected_checkin_at', 'holder_id', 'holder_kind', 'holder_name', 'item_id', 'item_kind',
    ]);
  });

  it('does not deliver the reminder or the due-date phase (a checkout is not overdue on its due date)', () => {
    expect(buildEntityWebhookPayload('checkout', 'ASSET_CHECKIN_DUE', 'checkout.overdue', { ...base, phase: 'reminder', daysUntilDue: 3 })).toBeNull();
    expect(buildEntityWebhookPayload('checkout', 'ASSET_CHECKIN_DUE', 'checkout.overdue', { ...base, phase: 'due' })).toBeNull();
    expect(buildEntityWebhookPayload('checkout', 'ASSET_CHECKIN_DUE', 'checkout.overdue', { ...base })).toBeNull();
  });

  it('omits asset_id for non-asset checkouts and ignores events without a checkout id', () => {
    const { assetId: _a, ...loaner } = base;
    expect(buildEntityWebhookPayload('checkout', 'ASSET_CHECKIN_DUE', 'checkout.overdue', { ...loaner, itemKind: 'product', phase: 'overdue' })).not.toHaveProperty('asset_id');
    const { checkoutId: _c, ...noId } = base;
    expect(buildEntityWebhookPayload('checkout', 'ASSET_CHECKIN_DUE', 'checkout.overdue', { ...noId, phase: 'overdue' })).toBeNull();
  });
});
