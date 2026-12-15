import { beforeEach, describe, expect, it, vi } from 'vitest';
import { builtWorkflowPayload } from '@alga-psa/event-schemas';
import { publishWorkflowEvent } from './index';

const { publish } = vi.hoisted(() => ({ publish: vi.fn() }));
vi.mock('../index', () => ({ getEventBus: () => ({ publish }) }));

// S31 / F042: the internal notification subscriber listens on the `internal-notifications` channel only,
// so the events it handles for asset checkouts must be fanned out there, not just to `global`.
describe('asset checkout notification routing', () => {
  beforeEach(() => publish.mockReset());

  it.each(['CHECKOUT_DECLINED', 'ASSET_CHECKIN_DUE'] as const)(
    'delivers %s to the internal-notifications channel',
    async (eventType) => {
      await publishWorkflowEvent({
        eventType,
        payload: builtWorkflowPayload(eventType, { checkoutId: 'checkout' } as never),
        ctx: { tenantId: 'tenant', actor: { actorType: 'USER', actorUserId: 'actor' } },
      });

      // ASSET_CHECKIN_DUE is also an email event (S34: holder reminder / overdue mail), so it adds the email channel.
      expect(publish.mock.calls.map(([, options]) => options.channel ?? 'global')).toEqual([
        'global',
        'internal-notifications',
        ...(eventType === 'ASSET_CHECKIN_DUE' ? ['emailservice::v7'] : []),
      ]);
    },
  );

  it('keeps CHECKOUT_ACCEPTED off the internal-notifications channel (no in-app notification for accepts)', async () => {
    await publishWorkflowEvent({
      eventType: 'CHECKOUT_ACCEPTED',
      payload: builtWorkflowPayload('CHECKOUT_ACCEPTED', { checkoutId: 'checkout' } as never),
      ctx: { tenantId: 'tenant', actor: { actorType: 'USER', actorUserId: 'actor' } },
    });

    expect(publish.mock.calls.map(([, options]) => options.channel ?? 'global')).toEqual(['global']);
  });
});
