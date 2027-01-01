import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { invalidateCapability, registerCapabilityParticipation } from '@alga-psa/core/capability';
import { registerFeatureFlagChecker } from '@alga-psa/core/features';
import { getEmailConversationReopenAvailability } from '../../components/settings/boards/boardReopenActions';

const { user, hasPermission, isPro } = vi.hoisted(() => ({
  user: { user_type: 'internal', tenant: 'tenant-board-reopen' },
  hasPermission: vi.fn(),
  isPro: vi.fn(),
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth: (action: (actor: typeof user, context: { tenant: string }) => Promise<boolean>) =>
    () => action(user, { tenant: user.tenant }),
  hasPermission,
}));
vi.mock('@alga-psa/licensing', () => ({ isTicketConversationsProAvailable: isPro }));

const rollout = vi.fn();

beforeEach(() => {
  user.user_type = 'internal';
  hasPermission.mockReset().mockResolvedValue(true);
  isPro.mockReset().mockResolvedValue(true);
  rollout.mockReset().mockResolvedValue(true);
  vi.stubEnv('FORCE_CAPABILITIES', '');
  registerFeatureFlagChecker(rollout);
  invalidateCapability('ticket-conversations');
});

afterEach(() => {
  vi.unstubAllEnvs();
  delete (globalThis as Record<symbol, unknown>)[Symbol.for('alga.core.featureFlagChecker')];
  registerCapabilityParticipation('ticket-conversations', null);
  invalidateCapability('ticket-conversations');
});

describe('getEmailConversationReopenAvailability', () => {
  it.each(['create', 'update'])('admits an eligible user with only ticket_settings:%s', async (grant) => {
    hasPermission.mockImplementation(async (_actor, resource, action) =>
      resource === 'ticket_settings' && action === grant
    );

    await expect(getEmailConversationReopenAvailability()).resolves.toBe(true);
    expect(hasPermission).toHaveBeenCalledWith(user, 'ticket_settings', grant);
    expect(isPro).toHaveBeenCalledWith(user.tenant);
  });

  it('refuses an internal user without either board permission', async () => {
    hasPermission.mockResolvedValue(false);

    await expect(getEmailConversationReopenAvailability()).resolves.toBe(false);
    expect(hasPermission).toHaveBeenCalledWith(user, 'ticket_settings', 'create');
    expect(hasPermission).toHaveBeenCalledWith(user, 'ticket_settings', 'update');
    expect(isPro).not.toHaveBeenCalled();
  });

  it('refuses a non-internal user before checking board permissions', async () => {
    user.user_type = 'client';

    await expect(getEmailConversationReopenAvailability()).resolves.toBe(false);
    expect(hasPermission).not.toHaveBeenCalled();
    expect(isPro).not.toHaveBeenCalled();
  });

  it('refuses an authorized user with rollout off even if the tenant participates', async () => {
    registerCapabilityParticipation('ticket-conversations', async ({ tenantIds }) => tenantIds);
    rollout.mockResolvedValue(false);

    await expect(getEmailConversationReopenAvailability()).resolves.toBe(false);
    expect(isPro).not.toHaveBeenCalled();
  });

  it('refuses an authorized user when the kill switch is active', async () => {
    vi.stubEnv('FORCE_CAPABILITIES', 'ticket-conversations:off');

    await expect(getEmailConversationReopenAvailability()).resolves.toBe(false);
    expect(isPro).not.toHaveBeenCalled();
  });

  it('requires Pro eligibility even when the capability is forced on', async () => {
    vi.stubEnv('FORCE_CAPABILITIES', 'ticket-conversations:on');
    isPro.mockResolvedValue(false);

    await expect(getEmailConversationReopenAvailability()).resolves.toBe(false);
    expect(isPro).toHaveBeenCalledWith(user.tenant);
  });
});
