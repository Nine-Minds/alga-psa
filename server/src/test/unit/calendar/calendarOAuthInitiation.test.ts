import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ getProvider: vi.fn(), store: vi.fn() }));

vi.mock('@alga-psa/core/secrets', () => ({
  getSecretProviderInstance: vi.fn(async () => ({ getAppSecret: async () => null, getTenantSecret: async () => 'client-id' })),
}));
vi.mock('@alga-psa/db', () => ({
  createTenantKnex: vi.fn(),
  runWithTenant: vi.fn(),
  tenantDb: vi.fn(),
  withTransaction: vi.fn(),
}));
vi.mock('@alga-psa/ee-calendar/lib/services/calendar/CalendarProviderService', () => ({
  CalendarProviderService: class {
    getProvider = mocks.getProvider;
  },
}));
vi.mock('@alga-psa/ee-calendar/lib/services/calendar/providers/GoogleCalendarAdapter', () => ({ GoogleCalendarAdapter: vi.fn() }));
vi.mock('@alga-psa/ee-calendar/lib/services/calendar/providers/MicrosoftCalendarAdapter', () => ({ MicrosoftCalendarAdapter: vi.fn() }));
vi.mock('@alga-psa/ee-calendar/lib/services/calendar/CalendarSyncService', () => ({ CalendarSyncService: vi.fn() }));
vi.mock('@alga-psa/ee-calendar/lib/services/calendar/CalendarWebhookMaintenanceService', () => ({
  CalendarWebhookMaintenanceService: vi.fn(),
}));
vi.mock('../../../../../ee/packages/calendar/src/lib/microsoftConsumerProfileResolution', () => ({
  resolveMicrosoftConsumerProfileConfig: vi.fn(async () => ({ status: 'ready', clientId: 'client-id' })),
}));
vi.mock('../../../../../ee/packages/calendar/src/lib/utils/calendar/oauthStateStore', () => ({
  storeCalendarOAuthState: mocks.store,
}));

import { initiateCalendarOAuthImpl } from '../../../../../ee/packages/calendar/src/lib/actions/integrations/calendarActions';

const user = { user_id: 'owner', user_type: 'internal', tenant: 't1' } as any;

describe.each(['google', 'microsoft'] as const)('%s calendar OAuth initiation', (provider) => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getProvider.mockResolvedValue({ id: 'cal1', tenant: 't1', user_id: 'owner', provider_type: provider });
  });

  it('stores the initiating user with the state', async () => {
    const result = await initiateCalendarOAuthImpl(user, { tenant: 't1' }, { provider, calendarProviderId: 'cal1' });
    expect(result.success).toBe(true);
    expect(mocks.store).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ tenant: 't1', userId: 'owner', calendarProviderId: 'cal1' }),
      600
    );
  });

  it('refuses a request with no calendar provider ID', async () => {
    const result = await initiateCalendarOAuthImpl(user, { tenant: 't1' }, { provider });
    expect(result.success).toBe(false);
    expect(mocks.store).not.toHaveBeenCalled();
  });
});
