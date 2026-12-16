import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

let mockTenantContext: string | null = null;
let allowTenantKnex = false;
let tenantSettingsRow: any = null;

const knexWhereMock = vi.fn();
const knexFromMock = vi.fn();
const knexSelectMock = vi.fn();
const createTenantKnexMock = vi.fn();
const featureFlagIsEnabledMock = vi.fn();

const getCurrentUserMock = vi.fn();
const getCurrentUserPermissionsMock = vi.fn();
const hasPermissionMock = vi.fn();
const getConnectionMock = vi.fn();
const tenantConnectionMock = Object.assign(vi.fn(), { tenant: 'tenant-test' });

const tenantKnexTableMock = vi.fn();
const knexInsertMock = vi.fn();
const knexOnConflictMock = vi.fn();
const knexMergeMock = vi.fn();

vi.mock('next/headers.js', () => ({
  headers: async () => new Headers(),
}));

vi.mock('server-only', () => ({}));

vi.mock('@alga-psa/auth', () => ({
  hasPermission: hasPermissionMock,
  withAuth: (fn: any) => async (...args: any[]) =>
    fn({ user_id: 'user-test', tenant: 'tenant-test', user_type: 'internal', roles: [] }, { tenant: 'tenant-test' }, ...args),
  withOptionalAuth: (fn: any) => async (...args: any[]) =>
    fn({ user_id: 'user-test', tenant: 'tenant-test', user_type: 'internal', roles: [] }, { tenant: 'tenant-test' }, ...args),
}));

vi.mock('@alga-psa/db', () => ({
  getConnection: getConnectionMock,
  getTenantContext: () => mockTenantContext,
  createTenantKnex: createTenantKnexMock,
  withTransaction: (knex: any, fn: any) => fn(knex),
  // The facade scopes tenant_settings by tenant; the SUT no longer issues its own
  // .where({ tenant }) so the mock applies it here, keeping the tenant-isolation
  // assertions (knexWhereMock called with { tenant }) meaningful.
  tenantDb: (conn: any, tenant: string) => ({
    table: (t: string) => conn(t).where({ tenant }),
    unscoped: (t: string) => conn(t),
    tenantJoin: (q: any, t: string, _l?: any, _r?: any, o: any = {}) =>
      o?.type === 'left' ? (q.leftJoin?.(t) ?? q) : (q.join?.(t) ?? q),
  }),
}));

// The facade turns every tenant_settings access into knex('tenant_settings')
// .where({ tenant }) and then chains .select()/.first()/.insert(); wire the shared
// builder mocks to match that shape.
function wireTenantSettingsChain() {
  knexWhereMock.mockImplementation(() => ({
    select: knexSelectMock,
    first: vi.fn(async () => tenantSettingsRow),
    insert: knexInsertMock,
  }));
  knexSelectMock.mockImplementation(() => ({
    first: vi.fn(async () => tenantSettingsRow),
  }));
  knexInsertMock.mockImplementation(() => ({
    onConflict: knexOnConflictMock,
  }));
  knexOnConflictMock.mockImplementation(() => ({
    merge: knexMergeMock,
  }));
  knexMergeMock.mockResolvedValue(undefined);
}

vi.mock('@alga-psa/user-composition/actions', () => ({
  getCurrentUser: getCurrentUserMock,
  getCurrentUserPermissions: getCurrentUserPermissionsMock,
}));

vi.mock('@alga-psa/user-composition/actions/userQueryActions', () => ({
  getCurrentUser: getCurrentUserMock,
  getCurrentUserPermissions: getCurrentUserPermissionsMock,
}));

vi.mock('@alga-psa/core/server', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/core/server')>();
  return {
    ...actual,
    featureFlags: {
      isEnabled: featureFlagIsEnabledMock,
    },
  };
});

describe('tenantSettingsActions.getExperimentalFeatures', () => {
  beforeEach(() => {
    mockTenantContext = null;
    allowTenantKnex = true;
    tenantSettingsRow = null;

    getCurrentUserMock.mockReset();
    getCurrentUserPermissionsMock.mockReset();
    hasPermissionMock.mockReset();
    getConnectionMock.mockReset();

    tenantKnexTableMock.mockReset();
    knexInsertMock.mockReset();
    knexOnConflictMock.mockReset();
    knexMergeMock.mockReset();

    knexWhereMock.mockReset();
    knexFromMock.mockReset();
    knexSelectMock.mockReset();
    createTenantKnexMock.mockReset();
    featureFlagIsEnabledMock.mockReset();
    featureFlagIsEnabledMock.mockResolvedValue(true);
    getConnectionMock.mockResolvedValue(tenantConnectionMock);
    hasPermissionMock.mockResolvedValue(false);

    wireTenantSettingsChain();

    createTenantKnexMock.mockImplementation(async () => {
      if (!allowTenantKnex) {
        throw new Error(
          'createTenantKnex should not be called when tenant is unresolved'
        );
      }

      return {
        knex: vi.fn((_table: string) => ({ where: knexWhereMock })),
      };
    });
  });

  it('returns defaults when tenant settings are unavailable', async () => {
    const { getExperimentalFeatures } = await import(
      '../../../../packages/tenancy/src/actions/tenant-settings-actions/tenantSettingsActions'
    );

    await expect(getExperimentalFeatures()).resolves.toEqual({ aiAssistant: false });
    expect(createTenantKnexMock).toHaveBeenCalled();
  });

  it('does not evaluate the rollout flag for a tenant that has not enabled the feature', async () => {
    const { getExperimentalFeatures } = await import(
      '../../../../packages/tenancy/src/actions/tenant-settings-actions/tenantSettingsActions'
    );
    featureFlagIsEnabledMock.mockClear();

    await expect(getExperimentalFeatures()).resolves.toEqual({ aiAssistant: false });
    expect(featureFlagIsEnabledMock).not.toHaveBeenCalled();
  });

  it('returns saved experimental features from tenant_settings', async () => {
    allowTenantKnex = true;
    tenantSettingsRow = {
      settings: {
        experimentalFeatures: {
          aiAssistant: true,
        },
      },
    };

    const { getExperimentalFeatures } = await import(
      '../../../../packages/tenancy/src/actions/tenant-settings-actions/tenantSettingsActions'
    );

    await expect(getExperimentalFeatures()).resolves.toEqual({ aiAssistant: true });
    expect(knexWhereMock).toHaveBeenCalledWith({ tenant: 'tenant-test' });
    expect(featureFlagIsEnabledMock).toHaveBeenCalledWith('ai-assistant-activation', {
      tenantId: 'tenant-test',
      userId: 'user-test',
    });
  });

  it('forces aiAssistant off when tenant is not whitelisted by the feature flag', async () => {
    featureFlagIsEnabledMock.mockResolvedValue(false);
    tenantSettingsRow = {
      settings: {
        experimentalFeatures: {
          aiAssistant: true,
        },
      },
    };

    const { getExperimentalFeatures } = await import(
      '../../../../packages/tenancy/src/actions/tenant-settings-actions/tenantSettingsActions'
    );

    await expect(getExperimentalFeatures()).resolves.toEqual({ aiAssistant: false });
  });
});

describe('tenantSettingsActions.updateExperimentalFeatures', () => {
  beforeEach(() => {
    allowTenantKnex = true;
    tenantSettingsRow = null;

    getCurrentUserMock.mockReset();
    getCurrentUserPermissionsMock.mockReset();
    hasPermissionMock.mockReset();
    getConnectionMock.mockReset();

    tenantKnexTableMock.mockReset();
    knexInsertMock.mockReset();
    knexOnConflictMock.mockReset();
    knexMergeMock.mockReset();

    knexWhereMock.mockReset();
    knexFromMock.mockReset();
    knexSelectMock.mockReset();
    createTenantKnexMock.mockReset();
    featureFlagIsEnabledMock.mockReset();
    featureFlagIsEnabledMock.mockResolvedValue(true);
    getConnectionMock.mockResolvedValue(tenantConnectionMock);
    hasPermissionMock.mockResolvedValue(false);

    getCurrentUserMock.mockResolvedValue({
      id: 'user-test',
      tenant: 'tenant-test',
      roles: [],
    } as any);
    getCurrentUserPermissionsMock.mockResolvedValue(['settings:update']);

    wireTenantSettingsChain();

    // The callable knex returns the where-scoped builder; the facade applies
    // .where({ tenant }) before the SUT chains .select()/.insert().
    tenantKnexTableMock.mockImplementation((_table: string) => ({
      where: knexWhereMock,
    }));

    createTenantKnexMock.mockImplementation(async () => {
      if (!allowTenantKnex) {
        throw new Error('createTenantKnex should not be called');
      }

      return {
        knex: tenantKnexTableMock,
      };
    });
  });

  it('creates settings entry when none exists', async () => {
    hasPermissionMock.mockResolvedValue(true);
    const { updateExperimentalFeatures } = await import(
      '../../../../packages/tenancy/src/actions/tenant-settings-actions/tenantSettingsActions'
    );

    await expect(
      updateExperimentalFeatures({ aiAssistant: true })
    ).resolves.toBeUndefined();

    expect(tenantKnexTableMock).toHaveBeenCalledWith('tenant_settings');
    expect(knexInsertMock).toHaveBeenCalledTimes(1);

    const [insertArg] = knexInsertMock.mock.calls[0] ?? [];
    expect(insertArg).toEqual(
      expect.objectContaining({
        tenant: 'tenant-test',
      })
    );

    const parsedSettings = JSON.parse(insertArg.settings);
    expect(parsedSettings).toEqual({
      experimentalFeatures: {
        aiAssistant: true,
      },
    });

    expect(knexOnConflictMock).toHaveBeenCalledWith('tenant');
    expect(knexMergeMock).toHaveBeenCalledTimes(1);
    expect(getConnectionMock).toHaveBeenCalledWith('tenant-test');
    expect(hasPermissionMock).toHaveBeenCalledWith(
      expect.objectContaining({ tenant: 'tenant-test' }),
      'settings',
      'update',
      tenantConnectionMock,
    );
  });

  it('merges with existing settings without overwriting other keys', async () => {
    hasPermissionMock.mockResolvedValue(true);
    tenantSettingsRow = {
      settings: {
        analytics: {
          enabled: true,
          sampleRate: 0.5,
        },
        experimentalFeatures: {
          aiAssistant: false,
        },
      },
    };

    const { updateExperimentalFeatures } = await import(
      '../../../../packages/tenancy/src/actions/tenant-settings-actions/tenantSettingsActions'
    );

    await expect(
      updateExperimentalFeatures({ aiAssistant: true })
    ).resolves.toBeUndefined();

    expect(knexInsertMock).toHaveBeenCalledTimes(1);
    const [insertArg] = knexInsertMock.mock.calls[0] ?? [];
    const parsedSettings = JSON.parse(insertArg.settings);

    expect(parsedSettings).toEqual({
      analytics: {
        enabled: true,
        sampleRate: 0.5,
      },
      experimentalFeatures: {
        aiAssistant: true,
      },
    });
    expect(getConnectionMock).toHaveBeenCalledWith('tenant-test');
    expect(hasPermissionMock).toHaveBeenCalledWith(
      expect.objectContaining({ tenant: 'tenant-test' }),
      'settings',
      'update',
      tenantConnectionMock,
    );
  });

  it('does not create or modify settings when the tenant-scoped permission check denies the save', async () => {
    getCurrentUserPermissionsMock.mockResolvedValue(['settings:update']);
    hasPermissionMock.mockResolvedValue(false);
    tenantSettingsRow = {
      settings: {
        analytics: { enabled: true },
        experimentalFeatures: { aiAssistant: false },
      },
    };
    const originalSettings = structuredClone(tenantSettingsRow.settings);
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const { updateExperimentalFeatures } = await import(
      '../../../../packages/tenancy/src/actions/tenant-settings-actions/tenantSettingsActions'
    );

    await expect(updateExperimentalFeatures({ aiAssistant: true })).resolves.toMatchObject({
      permissionError: 'Permission denied: Cannot update settings',
    });

    expect(getConnectionMock).toHaveBeenCalledWith('tenant-test');
    expect(hasPermissionMock).toHaveBeenCalledWith(
      expect.objectContaining({ tenant: 'tenant-test' }),
      'settings',
      'update',
      tenantConnectionMock,
    );
    expect(knexInsertMock).not.toHaveBeenCalled();
    expect(knexOnConflictMock).not.toHaveBeenCalled();
    expect(knexMergeMock).not.toHaveBeenCalled();
    expect(tenantSettingsRow.settings).toEqual(originalSettings);
    consoleErrorSpy.mockRestore();
  });

  it('requires settings:update permission', async () => {
    allowTenantKnex = false;
    getCurrentUserPermissionsMock.mockResolvedValue([]);
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const { updateExperimentalFeatures } = await import(
      '../../../../packages/tenancy/src/actions/tenant-settings-actions/tenantSettingsActions'
    );

    await expect(updateExperimentalFeatures({ aiAssistant: true })).resolves.toEqual({
      permissionError: 'Permission denied: Cannot update settings',
      messageKey: 'msp/settings:errors.tenantSettings.permissions.update',
    });
    consoleErrorSpy.mockRestore();

    expect(createTenantKnexMock).not.toHaveBeenCalled();
    expect(tenantKnexTableMock).not.toHaveBeenCalled();
  });

  it('rejects enabling aiAssistant when tenant is not whitelisted by the feature flag', async () => {
    hasPermissionMock.mockResolvedValue(true);
    featureFlagIsEnabledMock.mockResolvedValue(false);
    allowTenantKnex = false;
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const { updateExperimentalFeatures } = await import(
      '../../../../packages/tenancy/src/actions/tenant-settings-actions/tenantSettingsActions'
    );

    await expect(updateExperimentalFeatures({ aiAssistant: true })).resolves.toEqual({
      permissionError: 'Permission denied: Cannot enable AI Assistant for this tenant',
      messageKey: 'msp/settings:errors.tenantSettings.permissions.enableAiAssistant',
    });
    consoleErrorSpy.mockRestore();

    expect(createTenantKnexMock).not.toHaveBeenCalled();
    expect(tenantKnexTableMock).not.toHaveBeenCalled();
  });
});

describe('tenantSettingsActions.canEnableAiAssistant', () => {
  beforeEach(() => {
    featureFlagIsEnabledMock.mockReset();
  });

  it('returns true when the tenant is whitelisted by the feature flag', async () => {
    featureFlagIsEnabledMock.mockResolvedValue(true);

    const { canEnableAiAssistant } = await import(
      '../../../../packages/tenancy/src/actions/tenant-settings-actions/tenantSettingsActions'
    );

    await expect(canEnableAiAssistant()).resolves.toBe(true);
    expect(featureFlagIsEnabledMock).toHaveBeenCalledWith('ai-assistant-activation', {
      tenantId: 'tenant-test',
      userId: 'user-test',
    });
  });

  it('returns false when the tenant is not whitelisted by the feature flag', async () => {
    featureFlagIsEnabledMock.mockResolvedValue(false);

    const { canEnableAiAssistant } = await import(
      '../../../../packages/tenancy/src/actions/tenant-settings-actions/tenantSettingsActions'
    );

    await expect(canEnableAiAssistant()).resolves.toBe(false);
  });
});

describe('tenantSettingsActions.isExperimentalFeatureEnabled', () => {
  beforeEach(() => {
    allowTenantKnex = true;
    tenantSettingsRow = null;

    getCurrentUserMock.mockReset();
    getCurrentUserPermissionsMock.mockReset();

    tenantKnexTableMock.mockReset();
    knexInsertMock.mockReset();
    knexOnConflictMock.mockReset();
    knexMergeMock.mockReset();

    knexWhereMock.mockReset();
    knexFromMock.mockReset();
    knexSelectMock.mockReset();
    createTenantKnexMock.mockReset();
    featureFlagIsEnabledMock.mockReset();
    featureFlagIsEnabledMock.mockResolvedValue(true);

    wireTenantSettingsChain();

    createTenantKnexMock.mockImplementation(async () => {
      if (!allowTenantKnex) {
        throw new Error('createTenantKnex should not be called');
      }

      return {
        knex: vi.fn((_table: string) => ({ where: knexWhereMock })),
      };
    });
  });

  it('returns false for unknown feature keys', async () => {
    tenantSettingsRow = {
      settings: {
        experimentalFeatures: {
          aiAssistant: true,
        },
      },
    };

    const { isExperimentalFeatureEnabled } = await import(
      '../../../../packages/tenancy/src/actions/tenant-settings-actions/tenantSettingsActions'
    );

    await expect(isExperimentalFeatureEnabled('notAFeature')).resolves.toBe(false);
    expect(knexWhereMock).toHaveBeenCalledWith({ tenant: 'tenant-test' });
  });

  it("returns false for aiAssistant when it's not set", async () => {
    tenantSettingsRow = {
      settings: {},
    };

    const { isExperimentalFeatureEnabled } = await import(
      '../../../../packages/tenancy/src/actions/tenant-settings-actions/tenantSettingsActions'
    );

    await expect(isExperimentalFeatureEnabled('aiAssistant')).resolves.toBe(false);
    expect(knexWhereMock).toHaveBeenCalledWith({ tenant: 'tenant-test' });
  });

  it('returns true for aiAssistant when enabled', async () => {
    tenantSettingsRow = {
      settings: {
        experimentalFeatures: {
          aiAssistant: true,
        },
      },
    };

    const { isExperimentalFeatureEnabled } = await import(
      '../../../../packages/tenancy/src/actions/tenant-settings-actions/tenantSettingsActions'
    );

    await expect(isExperimentalFeatureEnabled('aiAssistant')).resolves.toBe(true);
    expect(knexWhereMock).toHaveBeenCalledWith({ tenant: 'tenant-test' });
  });
});

afterAll(() => {
  vi.restoreAllMocks();
});
