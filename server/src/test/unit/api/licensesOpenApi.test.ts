/**
 * Software licenses OpenAPI contract test (F045, F046, F051 / S15):
 * verifies every license REST route is documented with its RBAC requirement,
 * masked key contract, reveal gating, and conflict responses.
 */
import { describe, expect, it } from 'vitest';
import { createRegistry } from '../../../lib/api/openapi/registry';
import { registerLicenseRoutes } from '../../../lib/api/openapi/routes/licenses';

function buildRegistry() {
  const registry = createRegistry();
  registerLicenseRoutes(registry);
  return registry;
}

function buildDocument() {
  return buildRegistry().buildDocument({ title: 'Licenses', version: 'test', edition: 'ee' }) as any;
}

const EXPECTED: Array<[string, string, 'create' | 'read' | 'update' | 'delete']> = [
  ['/api/v1/licenses', 'get', 'read'],
  ['/api/v1/licenses', 'post', 'create'],
  ['/api/v1/licenses/{id}', 'get', 'read'],
  ['/api/v1/licenses/{id}', 'patch', 'update'],
  ['/api/v1/licenses/{id}', 'put', 'update'],
  ['/api/v1/licenses/{id}', 'delete', 'delete'],
  ['/api/v1/licenses/{id}/product-key', 'get', 'update'],
  ['/api/v1/licenses/{id}/seats', 'get', 'read'],
  ['/api/v1/licenses/{id}/seats/checkout', 'post', 'update'],
  ['/api/v1/licenses/{id}/seats/{checkoutId}/checkin', 'post', 'update'],
];

describe('licenses OpenAPI (F051)', () => {
  it('documents all ten software license routes with license RBAC and ApiKeyAuth', () => {
    const routes = buildRegistry().getRegisteredRoutes();

    expect(routes.map(({ method, path }) => `${method} ${path}`)).toEqual(
      EXPECTED.map(([path, method]) => `${method} ${path}`),
    );

    for (const [path, method, action] of EXPECTED) {
      const route = routes.find((candidate) => candidate.path === path && candidate.method === method)!;
      expect(route.extensions?.['x-rbac-resource'], `${method} ${path}`).toBe('license');
      expect(route.extensions?.['x-rbac-action'], `${method} ${path}`).toBe(action);
      expect(route.extensions?.['x-tenant-scoped'], `${method} ${path}`).toBe(true);
      expect(route.extensions?.['x-request-context-required'], `${method} ${path}`).toBe(true);
      expect(route.edition, `${method} ${path}`).toBe('both');
      expect(route.security).toEqual([{ ApiKeyAuth: [] }]);
    }

    const document = buildDocument();
    for (const [path, method] of EXPECTED) {
      expect(document.paths?.[path]?.[method], `${method} ${path} missing from OpenAPI document`).toBeTruthy();
    }
  });

  it('exposes masked product key metadata on SoftwareLicense and never plaintext product_key', () => {
    const document = buildDocument();
    const licenseSchema = document.components.schemas.SoftwareLicense;

    expect(Object.keys(licenseSchema.properties)).toEqual(
      expect.arrayContaining([
        'license_id',
        'name',
        'seats',
        'seats_used',
        'seats_available',
        'has_product_key',
        'product_key_masked',
        'client_name',
        'software_name',
        'vendor_name',
      ]),
    );
    expect(Object.keys(licenseSchema.properties)).not.toContain('product_key');

    const revealSchema = document.components.schemas.LicenseProductKeyRevealResponse;
    expect(Object.keys(revealSchema.properties.data.properties)).toEqual(['license_id', 'product_key']);
  });

  it('documents 201 on create and checkout, and 409 on conflict-prone mutations', () => {
    const document = buildDocument();

    expect(Object.keys(document.paths['/api/v1/licenses'].post.responses)).toContain('201');
    expect(Object.keys(document.paths['/api/v1/licenses/{id}/seats/checkout'].post.responses)).toContain('201');

    for (const [path, method] of [
      ['/api/v1/licenses/{id}', 'patch'],
      ['/api/v1/licenses/{id}', 'put'],
      ['/api/v1/licenses/{id}', 'delete'],
      ['/api/v1/licenses/{id}/seats/checkout', 'post'],
      ['/api/v1/licenses/{id}/seats/{checkoutId}/checkin', 'post'],
    ] as const) {
      expect(Object.keys(document.paths[path][method].responses), `${method} ${path}`).toContain('409');
    }
  });

  it('documents all list query filters and seat holder kinds', () => {
    const document = buildDocument();
    const listQuery = document.components.schemas.LicenseListQuery;
    expect(Object.keys(listQuery.properties)).toEqual([
      'page',
      'limit',
      'client_id',
      'software_id',
      'vendor_id',
      'search',
      'reassignable',
    ]);

    const checkoutBody = document.components.schemas.CheckOutLicenseSeatRequest;
    expect(checkoutBody.properties.holder.properties.kind.enum).toEqual(['contact', 'user', 'asset']);
  });
});
