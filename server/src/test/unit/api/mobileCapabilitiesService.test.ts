import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getTenantProduct: vi.fn(),
  hasPermission: vi.fn(),
  resolveDateFormatCountry: vi.fn(),
  getTenantThemeByTenantId: vi.fn(),
  readDontNotifyCustomerDefault: vi.fn(async () => false),
  loadProductPrincipal: vi.fn(async () => ({ rawProductCode: 'psa', surfaceKind: null as string | null })),
  resolveAuthorizationSubject: vi.fn(),
  clientRow: { client_name: 'Acme Co' } as Record<string, unknown> | undefined,
}));

vi.mock('@shared/services/productPrincipal', () => ({
  loadProductPrincipal: mocks.loadProductPrincipal,
}));

vi.mock('@alga-psa/authorization/subject', () => ({
  resolveAuthorizationSubject: mocks.resolveAuthorizationSubject,
}));

vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...(await importOriginal() as Record<string, unknown>),
  tenantDb: () => ({
    table: () => {
      const builder: any = { where: () => builder, first: async () => mocks.clientRow };
      return builder;
    },
  }),
}));

vi.mock('@/lib/productAccess', () => ({
  getTenantProduct: mocks.getTenantProduct,
}));

vi.mock('@/lib/auth/rbac', () => ({
  hasPermission: mocks.hasPermission,
}));

vi.mock('@alga-psa/users/actions', () => ({
  findUserByIdForApi: vi.fn(async (userId: string) => ({ user_id: userId, user_type: 'internal', tenant: 'tenant-1' })),
}));

vi.mock('@alga-psa/tenancy/lib/tenantDefaultCountry', () => ({
  resolveDateFormatCountry: mocks.resolveDateFormatCountry,
}));

vi.mock('@alga-psa/tenancy/actions/tenant-actions/tenantThemeActions', () => ({
  getTenantThemeByTenantId: mocks.getTenantThemeByTenantId,
}));

vi.mock('@alga-psa/notifications/notifications/notificationPolicy', () => ({
  readDontNotifyCustomerDefault: mocks.readDontNotifyCustomerDefault,
}));

import { countryDateFormat, SYSTEM_DATE_FORMAT } from '@alga-psa/core/i18n/countryDateFormat';
import { CUSTOM_THEME_PRESETS, CUSTOM_THEME_TOKEN_KEYS } from '@alga-psa/tenancy/lib/customTheme';
import { PREDEFINED_THEME_PAIR_IDS, getThemePairMeta } from '@alga-psa/tenancy/lib/themePairs';
import { MobileCapabilitiesService } from '../../../lib/api/services/MobileCapabilitiesService';

const db = {} as any;
const user = {
  user_id: 'user-1',
  user_type: 'internal' as const,
  tenant: 'tenant-1',
};
const context = {
  tenant: 'tenant-1',
  userId: 'user-1',
  user,
  db,
};

const CRM_ALL = { clientsCreate: true, clientsUpdate: true, contactsCreate: true, contactsUpdate: true, operationalOnly: false };
const ASSETS_ALL = { assets: true, assetAudit: true, assetsUpdate: true };

const customTokens = (overrides: Record<string, string> = {}) => ({
  ...CUSTOM_THEME_PRESETS.forest.light,
  primary: '#123456',
  ...overrides,
});

describe('MobileCapabilitiesService', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getTenantProduct.mockResolvedValue('psa');
    mocks.hasPermission.mockResolvedValue(true);
    mocks.resolveDateFormatCountry.mockResolvedValue(null);
    mocks.getTenantThemeByTenantId.mockResolvedValue({ pairId: 'alga' });
    mocks.loadProductPrincipal.mockResolvedValue({ rawProductCode: 'psa', surfaceKind: null });
    mocks.clientRow = { client_name: 'Acme Co' };
  });

  describe('a co-managed seat technician', () => {
    const seatFacts = {
      'co-managed-seat': {
        assignments: [{ arrangement_id: 'a1', state: 'active' }],
        arrangements: [{ arrangement_id: 'a1', client_id: 'client-9', state: 'active' }],
        boards: [{ arrangement_id: 'a1', board_id: 'board-1', can_create: true }, { arrangement_id: 'a1', board_id: 'board-2', can_create: false }],
        projects: [],
      },
    };

    beforeEach(() => {
      mocks.loadProductPrincipal.mockResolvedValue({ rawProductCode: 'psa', surfaceKind: 'co_managed_seat' });
      mocks.resolveAuthorizationSubject.mockResolvedValue({ tenant: 'tenant-1', userId: 'user-1', resolverFacts: seatFacts });
    });

    it('gets the operational surface only, whatever RBAC grants', async () => {
      const result = await new MobileCapabilitiesService().getMyCapabilities(context);

      expect(result.features).toEqual({
        inventory: false,
        opportunities: false,
        opportunitiesCreate: false,
        projects: true,
        assets: true,
        assetAudit: false,
        assetsUpdate: false,
        clientsCreate: false,
        clientsUpdate: false,
        contactsCreate: false,
        contactsUpdate: false,
        dontNotifyCustomerDefault: false,
        operationalOnly: true,
      });
    });

    it('is told its own client and the boards it may open tickets on', async () => {
      const result = await new MobileCapabilitiesService().getMyCapabilities(context);

      expect(result.operationalScope).toEqual({
        client: { clientId: 'client-9', clientName: 'Acme Co' },
        creatableBoardIds: ['board-1'],
      });
    });

    it('gets no client when its seat is not live', async () => {
      mocks.resolveAuthorizationSubject.mockResolvedValue({
        tenant: 'tenant-1', userId: 'user-1',
        resolverFacts: { 'co-managed-seat': { ...seatFacts['co-managed-seat'], assignments: [{ arrangement_id: 'a1', state: 'revoked' }] } },
      });

      const result = await new MobileCapabilitiesService().getMyCapabilities(context);

      expect(result.features.operationalOnly).toBe(true);
      expect(result.operationalScope).toEqual({ client: null, creatableBoardIds: [] });
    });
  });

  it('T050 enables inventory and opportunities for a PSA user with both read permissions', async () => {
    const service = new MobileCapabilitiesService();

    const result = await service.getMyCapabilities(context);
    expect(result.features).toEqual({
      inventory: true,
      opportunities: true,
      opportunitiesCreate: true,
      projects: true,
      ...ASSETS_ALL,
      dontNotifyCustomerDefault: false,
      ...CRM_ALL,
    });
    expect(result.formatting).toEqual(SYSTEM_DATE_FORMAT);
    expect(mocks.hasPermission).toHaveBeenCalledWith(user, 'inventory', 'read', db);
    expect(mocks.hasPermission).toHaveBeenCalledWith(user, 'project', 'read', db);
    expect(mocks.hasPermission).toHaveBeenCalledWith(user, 'opportunities', 'read', db);
    expect(mocks.hasPermission).toHaveBeenCalledWith(user, 'opportunities', 'create', db);
  });

  it('requires the delegating identity to hold the new asset permissions too', async () => {
    mocks.hasPermission.mockImplementation(async (subject, resource) => (
      subject.user_id !== 'delegating-user' || resource !== 'asset'
    ));
    const service = new MobileCapabilitiesService();
    const result = await service.getMyCapabilities({ ...context, viaPrincipalUserId: 'delegating-user' });
    expect(result.features.assets).toBe(false);
    expect(result.features.assetAudit).toBe(false);
    expect(result.features.assetsUpdate).toBe(false);
    expect(result.features.projects).toBe(true);
  });

  it('T050 disables both features for an AlgaDesk tenant regardless of RBAC', async () => {
    mocks.getTenantProduct.mockResolvedValue('algadesk');
    const service = new MobileCapabilitiesService();

    const result = await service.getMyCapabilities(context);
    expect(result.features).toEqual({
      inventory: false,
      opportunities: false,
      opportunitiesCreate: false,
      projects: false,
      assets: false,
      assetAudit: false,
      assetsUpdate: false,
      dontNotifyCustomerDefault: false,
      ...CRM_ALL,
    });
    expect(result.formatting).toEqual(SYSTEM_DATE_FORMAT);
    expect(mocks.hasPermission).not.toHaveBeenCalledWith(user, 'inventory', 'read', db);
    expect(mocks.hasPermission).not.toHaveBeenCalledWith(user, 'project', 'read', db);
    expect(mocks.hasPermission).not.toHaveBeenCalledWith(user, 'opportunities', 'read', db);
    expect(mocks.hasPermission).not.toHaveBeenCalledWith(user, 'asset', 'read', db);
    expect(mocks.hasPermission).not.toHaveBeenCalledWith(user, 'asset', 'update', db);
  });

  it('T001 enables assets and assetAudit for a PSA user with asset read and update', async () => {
    const service = new MobileCapabilitiesService();

    const result = await service.getMyCapabilities(context);
    expect(result.features.assets).toBe(true);
    expect(result.features.assetAudit).toBe(true);
    expect(result.features.assetsUpdate).toBe(true);
    expect(mocks.hasPermission).toHaveBeenCalledWith(user, 'asset', 'read', db);
    expect(mocks.hasPermission).toHaveBeenCalledWith(user, 'asset', 'update', db);
  });

  it('T002 leaves assetAudit off for a PSA user with asset read only', async () => {
    mocks.hasPermission.mockImplementation(async (_user, resource, action) => (
      !(resource === 'asset' && action === 'update')
    ));
    const service = new MobileCapabilitiesService();

    const result = await service.getMyCapabilities(context);
    expect(result.features.assets).toBe(true);
    expect(result.features.assetAudit).toBe(false);
    expect(result.features.assetsUpdate).toBe(false);
  });

  it('T002 leaves assetAudit off when asset read is missing but update is granted', async () => {
    mocks.hasPermission.mockImplementation(async (_user, resource, action) => (
      !(resource === 'asset' && action === 'read')
    ));
    const service = new MobileCapabilitiesService();

    const result = await service.getMyCapabilities(context);
    expect(result.features.assets).toBe(false);
    expect(result.features.assetAudit).toBe(false);
    expect(result.features.assetsUpdate).toBe(false);
  });

  it('T003 keeps assets and assetAudit off for an AlgaDesk tenant with asset permissions', async () => {
    mocks.getTenantProduct.mockResolvedValue('algadesk');
    const service = new MobileCapabilitiesService();

    const result = await service.getMyCapabilities(context);
    expect(result.features.assets).toBe(false);
    expect(result.features.assetAudit).toBe(false);
    expect(result.features.assetsUpdate).toBe(false);
  });

  it('reads the dont-notify-customer default from the tenant notification settings', async () => {
    mocks.readDontNotifyCustomerDefault.mockResolvedValueOnce(true);

    const result = await new MobileCapabilitiesService().getMyCapabilities(context);
    expect(result.features.dontNotifyCustomerDefault).toBe(true);
    expect(mocks.readDontNotifyCustomerDefault).toHaveBeenCalledWith(db, 'tenant-1');
  });

  it('falls back to unticked when the notification settings read fails', async () => {
    mocks.readDontNotifyCustomerDefault.mockRejectedValueOnce(new Error('db down'));

    const result = await new MobileCapabilitiesService().getMyCapabilities(context);
    expect(result.features.dontNotifyCustomerDefault).toBe(false);
  });

  it('reports client and contact write permissions for every product', async () => {
    mocks.getTenantProduct.mockResolvedValue('algadesk');
    mocks.hasPermission.mockImplementation(async (_user, resource, action) => (
      !(resource === 'client' && action === 'create') && !(resource === 'contact' && action === 'update')
    ));
    const service = new MobileCapabilitiesService();

    const result = await service.getMyCapabilities(context);
    expect(result.features).toMatchObject({
      clientsCreate: false,
      clientsUpdate: true,
      contactsCreate: true,
      contactsUpdate: false,
    });
    expect(mocks.hasPermission).toHaveBeenCalledWith(user, 'client', 'create', db);
    expect(mocks.hasPermission).toHaveBeenCalledWith(user, 'client', 'update', db);
    expect(mocks.hasPermission).toHaveBeenCalledWith(user, 'contact', 'create', db);
    expect(mocks.hasPermission).toHaveBeenCalledWith(user, 'contact', 'update', db);
  });

  it.each([
    ['inventory', false, true],
    ['opportunities', true, false],
  ] as const)('T050 disables only %s when that read permission is missing', async (
    missingResource,
    expectedInventory,
    expectedOpportunities,
  ) => {
    mocks.hasPermission.mockImplementation(async (_user, resource) => resource !== missingResource);
    const service = new MobileCapabilitiesService();

    const result = await service.getMyCapabilities(context);
    expect(result.features).toEqual({
      inventory: expectedInventory,
      opportunities: expectedOpportunities,
      opportunitiesCreate: expectedOpportunities,
      projects: true,
      ...ASSETS_ALL,
      dontNotifyCustomerDefault: false,
      ...CRM_ALL,
    });
  });

  it('exposes opportunity create permission separately from read access', async () => {
    mocks.hasPermission.mockImplementation(async (_user, resource, action) => (
      resource !== 'opportunities' || action !== 'create'
    ));
    const service = new MobileCapabilitiesService();

    const result = await service.getMyCapabilities(context);
    expect(result.features).toEqual({
      inventory: true,
      opportunities: true,
      opportunitiesCreate: false,
      projects: true,
      ...ASSETS_ALL,
      dontNotifyCustomerDefault: false,
      ...CRM_ALL,
    });
  });

  describe('theme block', () => {
    it('T001 returns the Forest preset and label for a tenant on the forest pair', async () => {
      mocks.getTenantThemeByTenantId.mockResolvedValue({ pairId: 'forest' });
      const service = new MobileCapabilitiesService();

      const { theme } = await service.getMyCapabilities(context);
      expect(theme.pairId).toBe('forest');
      expect(theme.label).toBe('Forest');
      expect(theme.light).toEqual(CUSTOM_THEME_PRESETS.forest.light);
      expect(theme.dark).toEqual(CUSTOM_THEME_PRESETS.forest.dark);
    });

    it.each(PREDEFINED_THEME_PAIR_IDS)('T060 pins the %s pair to CUSTOM_THEME_PRESETS', async (pairId) => {
      mocks.getTenantThemeByTenantId.mockResolvedValue({ pairId });
      const service = new MobileCapabilitiesService();

      const { theme } = await service.getMyCapabilities(context);
      expect(theme.pairId).toBe(pairId);
      expect(theme.label).toBe(getThemePairMeta(pairId)?.label);
      expect(theme.light).toEqual(CUSTOM_THEME_PRESETS[pairId].light);
      expect(theme.dark).toEqual(CUSTOM_THEME_PRESETS[pairId].dark);
      expect(Object.keys(theme.light)).toEqual([...CUSTOM_THEME_TOKEN_KEYS]);
    });

    it('T002 falls back to the Alga pair when the tenant has no saved theme', async () => {
      mocks.getTenantThemeByTenantId.mockResolvedValue({ pairId: 'alga' });
      const service = new MobileCapabilitiesService();

      const { theme } = await service.getMyCapabilities(context);
      expect(theme.pairId).toBe('alga');
      expect(theme.label).toBe('Alga');
      expect(theme.light).toEqual(CUSTOM_THEME_PRESETS.alga.light);
    });

    it('T003 returns the saved custom tokens for a custom pair', async () => {
      const light = customTokens();
      const dark = customTokens({ background: '#010203' });
      mocks.getTenantThemeByTenantId.mockResolvedValue({
        pairId: 'custom',
        customTheme: { light, dark },
      });
      const service = new MobileCapabilitiesService();

      const { theme } = await service.getMyCapabilities(context);
      expect(theme.pairId).toBe('custom');
      expect(theme.label).toBe('Custom');
      expect(theme.light).toEqual(light);
      expect(theme.dark).toEqual(dark);
    });

    it('T004 falls back to Alga when a custom token is not a valid hex', async () => {
      mocks.getTenantThemeByTenantId.mockResolvedValue({
        pairId: 'custom',
        customTheme: { light: customTokens({ border: 'rebeccapurple' }), dark: customTokens() },
      });
      const service = new MobileCapabilitiesService();

      const { theme } = await service.getMyCapabilities(context);
      expect(theme.pairId).toBe('alga');
      expect(theme.light).toEqual(CUSTOM_THEME_PRESETS.alga.light);
    });

    it('T005 keeps the version stable for unchanged tokens and changes it on edit', async () => {
      const service = new MobileCapabilitiesService();
      mocks.getTenantThemeByTenantId.mockResolvedValue({ pairId: 'vice' });

      const first = await service.getMyCapabilities(context);
      const second = await service.getMyCapabilities(context);
      expect(first.theme.version).toBe(second.theme.version);

      mocks.getTenantThemeByTenantId.mockResolvedValue({
        pairId: 'custom',
        customTheme: { light: customTokens(), dark: customTokens() },
      });
      const custom = await service.getMyCapabilities(context);
      mocks.getTenantThemeByTenantId.mockResolvedValue({
        pairId: 'custom',
        customTheme: { light: customTokens({ primary: '#123457' }), dark: customTokens() },
      });
      const edited = await service.getMyCapabilities(context);
      expect(edited.theme.version).not.toBe(custom.theme.version);
    });

    it('T006 leaves the features block untouched when the theme is added', async () => {
      mocks.getTenantThemeByTenantId.mockResolvedValue({ pairId: 'sunset' });
      const service = new MobileCapabilitiesService();

      const result = await service.getMyCapabilities(context);
      expect(Object.keys(result).sort()).toEqual(['features', 'formatting', 'theme']);
      expect(result.features).toEqual({
        inventory: true,
        opportunities: true,
        opportunitiesCreate: true,
        projects: true,
        ...ASSETS_ALL,
        dontNotifyCustomerDefault: false,
        ...CRM_ALL,
      });
    });

    it('T008 still answers with features and the Alga pair when the theme lookup throws', async () => {
      mocks.getTenantThemeByTenantId.mockRejectedValue(new Error('tenant_settings unreachable'));
      const service = new MobileCapabilitiesService();

      const result = await service.getMyCapabilities(context);
      expect(result.features.inventory).toBe(true);
      expect(result.theme.pairId).toBe('alga');
      expect(result.theme.light).toEqual(CUSTOM_THEME_PRESETS.alga.light);
    });
  });

  describe('date formatting block', () => {
    it("answers the resolved country's date shape so the device locale cannot decide it", async () => {
      mocks.resolveDateFormatCountry.mockResolvedValue({ code: 'AU', name: 'Australia' });
      const service = new MobileCapabilitiesService();

      const capabilities = await service.getMyCapabilities(context);
      expect(capabilities.formatting).toEqual(countryDateFormat('AU'));
      expect(capabilities.formatting.datePattern).toBe('dd/MM/yyyy');
    });

    it('answers the fixed system default when the country cannot be resolved', async () => {
      mocks.resolveDateFormatCountry.mockRejectedValue(new Error('no connection'));
      const service = new MobileCapabilitiesService();

      await expect(service.getMyCapabilities(context)).resolves.toMatchObject({
        formatting: SYSTEM_DATE_FORMAT,
      });
    });
  });

  it('turns projects off without project:read on a PSA tenant', async () => {
    mocks.hasPermission.mockImplementation(async (_user, resource) => resource !== 'project');
    const service = new MobileCapabilitiesService();

    const result = await service.getMyCapabilities(context);
    expect(result.features.projects).toBe(false);
    expect(result.features.inventory).toBe(true);
  });
});
