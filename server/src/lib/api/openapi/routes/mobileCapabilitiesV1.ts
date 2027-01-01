import { ApiOpenApiRegistry, zOpenApi } from '../registry';

/** The 15 seed tokens a theme pair is authored in; the app derives its ramps from them. */
const SeedTokenKeys = [
  'background',
  'card',
  'surface',
  'textPrimary',
  'textSecondary',
  'textMuted',
  'border',
  'borderStrong',
  'primary',
  'secondary',
  'accent',
  'sidebarBg',
  'sidebarText',
  'sidebarHover',
  'headerBg',
] as const;

export function registerMobileCapabilitiesV1Routes(registry: ApiOpenApiRegistry) {
  const SeedTokens = registry.registerSchema(
    'MobileThemeSeedTokensV1',
    zOpenApi.object(
      Object.fromEntries(
        SeedTokenKeys.map((key) => [key, zOpenApi.string().describe('6-digit hex color, e.g. #8a4dea')]),
      ) as unknown as Record<(typeof SeedTokenKeys)[number], ReturnType<typeof zOpenApi.string>>,
    ),
  );
  const CapabilitiesSuccess = registry.registerSchema(
    'MobileCapabilitiesSuccessV1',
    zOpenApi.object({
      data: zOpenApi.object({
        features: zOpenApi.object({
          inventory: zOpenApi.boolean(),
          opportunities: zOpenApi.boolean(),
          opportunitiesCreate: zOpenApi.boolean(),
          projects: zOpenApi.boolean().describe('Project tasks on mobile (project:read; PSA product only).'),
          assets: zOpenApi.boolean().describe('Asset browsing on mobile (asset:read; PSA product only).'),
          assetAudit: zOpenApi.boolean().describe('Site audits on mobile (asset:read AND asset:update; PSA product only).'),
          assetsUpdate: zOpenApi.boolean().describe('Check an asset in by scan on mobile (asset:read AND asset:update; PSA product only; never for operational-only sessions).'),
          clientsCreate: zOpenApi.boolean(),
          clientsUpdate: zOpenApi.boolean(),
          contactsCreate: zOpenApi.boolean(),
          contactsUpdate: zOpenApi.boolean(),
          dontNotifyCustomerDefault: zOpenApi.boolean().describe('Tenant setting: every "Don\'t notify the customer" checkbox starts ticked.'),
        }),
        // Date shape resolved from the user's country, so the device locale
        // never decides how a tenant's dates read.
        formatting: zOpenApi.object({
          country: zOpenApi.string().nullable(),
          order: zOpenApi.array(zOpenApi.enum(['day', 'month', 'year'])),
          separator: zOpenApi.string(),
          hour12: zOpenApi.boolean(),
          datePattern: zOpenApi.string(),
          dateTimePattern: zOpenApi.string(),
        }),
        theme: zOpenApi.object({
          pairId: zOpenApi.string().describe("Tenant theme pair id, e.g. 'forest' or 'custom'."),
          label: zOpenApi.string().describe("English pair name; 'Custom' for a tenant-authored pair."),
          light: SeedTokens,
          dark: SeedTokens,
          version: zOpenApi.string().describe('Stable hash of pairId plus both token sets.'),
        }).describe('Tenant theme pair the mobile app renders; always present, defaults to Alga.'),
      }),
    }),
  );
  const ApiError = registry.registerSchema(
    'MobileCapabilitiesApiErrorV1',
    zOpenApi.object({
      error: zOpenApi.object({
        code: zOpenApi.string(),
        message: zOpenApi.string(),
        details: zOpenApi.unknown().optional(),
      }),
    }),
  );

  registry.registerRoute({
    method: 'get',
    path: '/api/v1/mobile/me/capabilities',
    summary: 'Get current mobile feature capabilities',
    description: 'Returns tenant-product and RBAC-derived mobile feature availability, plus the country-derived date format, for the authenticated API-key user.',
    tags: ['Mobile v1'],
    security: [{ ApiKeyAuth: [] }],
    responses: {
      200: { description: 'Current mobile feature capabilities.', schema: CapabilitiesSuccess },
      401: { description: 'API key missing or invalid.', schema: ApiError },
      500: { description: 'Unexpected controller or service failure.', schema: ApiError },
    },
    extensions: {
      'x-tenant-scoped': true,
      'x-auth-mechanism': 'x-api-key validated in ApiBaseController.authenticate()',
      'x-rbac-resource': 'inventory/read, opportunities/read/create, project/read and asset/read/update',
    },
    edition: 'both',
  });
}
