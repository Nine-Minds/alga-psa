import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_CREDIT_EXPIRATION_DAYS,
  DEFAULT_CREDIT_EXPIRATION_NOTIFICATION_DAYS,
  DEFAULT_ENABLE_CREDIT_EXPIRATION,
  getDefaultCreditExpirationNotificationDays,
} from '@alga-psa/shared/billingClients/billingSettingsDefaults';

type SettingsRow = Record<string, unknown>;

const mockState: {
  clientSettings: SettingsRow | undefined;
  defaultSettings: SettingsRow | undefined;
} = {
  clientSettings: undefined,
  defaultSettings: undefined,
};

function createMockKnex() {
  const knex = ((table: string) => {
    const query = {
      where() {
        return query;
      },
      async first() {
        if (table === 'client_billing_settings') {
          return mockState.clientSettings;
        }
        if (table === 'default_billing_settings') {
          return mockState.defaultSettings;
        }
        return undefined;
      },
    };
    return query;
  }) as any;

  return knex;
}

const mockKnex = createMockKnex();

vi.mock('@alga-psa/db', () => ({
  createTenantKnex: vi.fn(async () => ({ knex: mockKnex, tenant: 'tenant-1' })),
  tenantDb: (conn: any, tenant: string) => ({
    table: (table: string) => conn(table).where({ tenant }),
  }),
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: unknown) => fn,
}));

vi.mock('@alga-psa/auth/rbac', () => ({
  hasPermission: vi.fn(async () => true),
}));

import { resolveCreditExpirationDate } from '../src/lib/creditExpirationDate';
import { getCreditExpirationSettings } from '../src/actions/creditExpirationSettingsActions';

const testUser = { user_id: 'user-1', tenant: 'tenant-1', user_type: 'internal' as const };

describe('shared billing settings defaults', () => {
  it('returns fresh mutable copies of default credit expiration notification days', () => {
    expect(DEFAULT_CREDIT_EXPIRATION_NOTIFICATION_DAYS).toEqual([30, 7, 1]);
    expect(Object.isFrozen(DEFAULT_CREDIT_EXPIRATION_NOTIFICATION_DAYS)).toBe(true);

    const copyA = getDefaultCreditExpirationNotificationDays();
    copyA.push(99);
    const copyB = getDefaultCreditExpirationNotificationDays();

    expect(copyB).toEqual([30, 7, 1]);
    expect(DEFAULT_CREDIT_EXPIRATION_NOTIFICATION_DAYS).toEqual([30, 7, 1]);
  });
});

describe('resolveCreditExpirationDate fallback and precedence', () => {
  beforeEach(() => {
    mockState.clientSettings = undefined;
    mockState.defaultSettings = undefined;
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-01T12:00:00.000Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('applies the canonical 365-day default when neither client nor tenant settings row exists', async () => {
    const result = await resolveCreditExpirationDate(mockKnex, 'tenant-1', 'client-1');

    const expected = new Date('2026-06-01T12:00:00.000Z');
    expected.setDate(expected.getDate() + DEFAULT_CREDIT_EXPIRATION_DAYS);
    expect(result).toBe(expected.toISOString());
  });

  it('returns undefined when enable_credit_expiration is explicitly false on default_billing_settings', async () => {
    mockState.defaultSettings = {
      enable_credit_expiration: false,
      credit_expiration_days: 365,
    };

    const result = await resolveCreditExpirationDate(mockKnex, 'tenant-1', 'client-1', '2027-01-01T00:00:00.000Z');
    expect(result).toBeUndefined();
  });

  it('returns undefined when enable_credit_expiration is explicitly false on client_billing_settings even if tenant enables it', async () => {
    mockState.defaultSettings = {
      enable_credit_expiration: true,
      credit_expiration_days: 180,
    };
    mockState.clientSettings = {
      enable_credit_expiration: false,
      credit_expiration_days: 90,
    };

    const result = await resolveCreditExpirationDate(mockKnex, 'tenant-1', 'client-1');
    expect(result).toBeUndefined();
  });

  it('preserves explicit null credit_expiration_days configured on default_billing_settings', async () => {
    mockState.defaultSettings = {
      enable_credit_expiration: true,
      credit_expiration_days: null,
    };

    const result = await resolveCreditExpirationDate(mockKnex, 'tenant-1', 'client-1');
    expect(result).toBeUndefined();
  });

  it('returns undefined when credit_expiration_days is explicitly 0', async () => {
    mockState.clientSettings = {
      enable_credit_expiration: true,
      credit_expiration_days: 0,
    };
    mockState.defaultSettings = {
      enable_credit_expiration: true,
      credit_expiration_days: 180,
    };

    const result = await resolveCreditExpirationDate(mockKnex, 'tenant-1', 'client-1');
    expect(result).toBeUndefined();
  });

  it('uses manualExpirationDate when expiration is enabled and no rows exist', async () => {
    const manualDate = '2026-09-15T00:00:00.000Z';
    const result = await resolveCreditExpirationDate(mockKnex, 'tenant-1', 'client-1', manualDate);
    expect(result).toBe(manualDate);
  });

  it('prefers client_billing_settings over default_billing_settings and inherits null client columns', async () => {
    mockState.defaultSettings = {
      enable_credit_expiration: true,
      credit_expiration_days: 180,
    };
    mockState.clientSettings = {
      enable_credit_expiration: true,
      credit_expiration_days: 45,
    };

    const clientOverride = await resolveCreditExpirationDate(mockKnex, 'tenant-1', 'client-1');
    const expectedClient = new Date('2026-06-01T12:00:00.000Z');
    expectedClient.setDate(expectedClient.getDate() + 45);
    expect(clientOverride).toBe(expectedClient.toISOString());

    mockState.clientSettings = {
      enable_credit_expiration: null,
      credit_expiration_days: null,
    };

    const inheritedTenant = await resolveCreditExpirationDate(mockKnex, 'tenant-1', 'client-1');
    const expectedTenant = new Date('2026-06-01T12:00:00.000Z');
    expectedTenant.setDate(expectedTenant.getDate() + 180);
    expect(inheritedTenant).toBe(expectedTenant.toISOString());

    mockState.defaultSettings = undefined;

    const inheritedCanonical = await resolveCreditExpirationDate(mockKnex, 'tenant-1', 'client-1');
    const expectedCanonical = new Date('2026-06-01T12:00:00.000Z');
    expectedCanonical.setDate(expectedCanonical.getDate() + DEFAULT_CREDIT_EXPIRATION_DAYS);
    expect(inheritedCanonical).toBe(expectedCanonical.toISOString());
  });
});

describe('getCreditExpirationSettings fallback and precedence', () => {
  beforeEach(() => {
    mockState.clientSettings = undefined;
    mockState.defaultSettings = undefined;
  });

  it('returns canonical defaults when neither client nor tenant row exists', async () => {
    const result = await (getCreditExpirationSettings as any)(testUser, { tenant: 'tenant-1' }, 'client-1');

    expect(result).toEqual({
      enable_credit_expiration: DEFAULT_ENABLE_CREDIT_EXPIRATION,
      credit_expiration_days: DEFAULT_CREDIT_EXPIRATION_DAYS,
      credit_expiration_notification_days: [30, 7, 1],
    });

    // Mutating the returned array must not corrupt subsequent fallback reads.
    result.credit_expiration_notification_days.push(999);
    const secondRead = await (getCreditExpirationSettings as any)(testUser, { tenant: 'tenant-1' }, null);
    expect(secondRead.credit_expiration_notification_days).toEqual([30, 7, 1]);
  });

  it('preserves explicit false, 0, and empty array [] overrides on client and tenant rows', async () => {
    mockState.defaultSettings = {
      enable_credit_expiration: true,
      credit_expiration_days: 180,
      credit_expiration_notification_days: [14, 7],
    };
    mockState.clientSettings = {
      enable_credit_expiration: false,
      credit_expiration_days: 0,
      credit_expiration_notification_days: [],
    };

    const clientResult = await (getCreditExpirationSettings as any)(testUser, { tenant: 'tenant-1' }, 'client-1');
    expect(clientResult).toEqual({
      enable_credit_expiration: false,
      credit_expiration_days: 0,
      credit_expiration_notification_days: [],
    });

    mockState.clientSettings = undefined;
    mockState.defaultSettings = {
      enable_credit_expiration: false,
      credit_expiration_days: 0,
      credit_expiration_notification_days: [],
    };

    const tenantResult = await (getCreditExpirationSettings as any)(testUser, { tenant: 'tenant-1' }, null);
    expect(tenantResult).toEqual({
      enable_credit_expiration: false,
      credit_expiration_days: 0,
      credit_expiration_notification_days: [],
    });
  });

  it('inherits null client override columns from tenant defaults and then canonical defaults', async () => {
    mockState.defaultSettings = {
      enable_credit_expiration: false,
      credit_expiration_days: 90,
      credit_expiration_notification_days: [15, 5],
    };
    mockState.clientSettings = {
      enable_credit_expiration: null,
      credit_expiration_days: null,
      credit_expiration_notification_days: null,
    };

    const fromTenant = await (getCreditExpirationSettings as any)(testUser, { tenant: 'tenant-1' }, 'client-1');
    expect(fromTenant).toEqual({
      enable_credit_expiration: false,
      credit_expiration_days: 90,
      credit_expiration_notification_days: [15, 5],
    });

    mockState.defaultSettings = undefined;

    const fromCanonical = await (getCreditExpirationSettings as any)(testUser, { tenant: 'tenant-1' }, 'client-1');
    expect(fromCanonical).toEqual({
      enable_credit_expiration: true,
      credit_expiration_days: 365,
      credit_expiration_notification_days: [30, 7, 1],
    });
  });
});
