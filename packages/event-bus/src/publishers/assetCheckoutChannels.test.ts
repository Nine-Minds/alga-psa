import { beforeEach, describe, expect, it, vi } from 'vitest';
import { builtWorkflowPayload } from '@alga-psa/event-schemas';
import { publishWorkflowEvent } from './index';

const { publish } = vi.hoisted(() => ({ publish: vi.fn() }));
vi.mock('../index', () => ({ getEventBus: () => ({ publish }) }));

// Plan 2026-11-09-asset-checkout-parity S32: assetEmailSubscriber listens on the email channel,
// so checkout and check-in events must fan out there or holder receipts are never sent.
describe('asset checkout notification routing', () => {
  beforeEach(() => publish.mockReset());

  it.each(['ASSET_CHECKED_OUT', 'ASSET_CHECKED_IN'] as const)(
    'delivers %s to the global and email channels',
    async (eventType) => {
      await publishWorkflowEvent({
        eventType,
        payload: builtWorkflowPayload(eventType, {
          assetId: 'asset',
          itemKind: 'asset',
          itemId: 'asset',
          holderKind: 'contact',
          holderId: 'contact',
          notifyHolder: true,
        }),
        ctx: { tenantId: 'tenant', actor: { actorType: 'USER', actorUserId: 'tech' } },
      });

      expect(publish.mock.calls.map(([, options]) => options.channel ?? 'global')).toEqual([
        'global',
        'emailservice::v7',
      ]);
      for (const [event] of publish.mock.calls) {
        expect(event).toMatchObject({ eventType, payload: { tenantId: 'tenant', notifyHolder: true } });
      }
    }
  );

  it('delivers ASSET_CHECKIN_DUE to the global, internal-notifications and email channels', async () => {
    await publishWorkflowEvent({
      eventType: 'ASSET_CHECKIN_DUE',
      payload: builtWorkflowPayload('ASSET_CHECKIN_DUE', {
        checkoutId: 'checkout',
        itemKind: 'asset',
        itemId: 'asset',
        assetId: 'asset',
        clientId: 'client',
        holderKind: 'contact',
        holderId: 'contact',
        expectedCheckinAt: '2026-12-20T00:00:00.000Z',
        phase: 'reminder',
        daysUntilDue: 3,
      }),
      ctx: { tenantId: 'tenant', actor: { actorType: 'SYSTEM' } },
    });

    expect(publish.mock.calls.map(([, options]) => options.channel ?? 'global')).toEqual([
      'global',
      'internal-notifications',
      'emailservice::v7',
    ]);
  });
});
