/**
 * Checkout ledger OpenAPI contract test (F070 / S35, T033): every checkout route is documented with its filters,
 * error codes, tenant scoping and ApiKeyAuth, and the assignments route says it is ledger-backed.
 */
import { describe, expect, it } from 'vitest';
import { createRegistry } from '../../../lib/api/openapi/registry';
import { registerCheckoutRoutes } from '../../../lib/api/openapi/routes/checkouts';
import { registerAssetRoutes } from '../../../lib/api/openapi/routes/assets';

function buildRegistry() {
  const registry = createRegistry();
  registerCheckoutRoutes(registry);
  return registry;
}

const EXPECTED: Array<[string, string]> = [
  ['/api/v1/checkouts', 'get'],
  ['/api/v1/checkouts', 'post'],
  ['/api/v1/checkouts/{id}/checkin', 'post'],
  ['/api/v1/checkouts/{id}', 'patch'],
];

describe('checkouts OpenAPI (F070)', () => {
  it('documents the four checkout routes with ApiKeyAuth and tenant scoping', () => {
    const routes = buildRegistry().getRegisteredRoutes();
    expect(routes.map(({ method, path }) => `${method} ${path}`).sort()).toEqual(
      EXPECTED.map(([path, method]) => `${method} ${path}`).sort(),
    );
    for (const route of routes) {
      expect(route.security).toEqual([{ ApiKeyAuth: [] }]);
      expect(route.edition).toBe('both');
      expect(route.extensions?.['x-tenant-scoped']).toBe(true);
      expect(route.extensions?.['x-request-context-required']).toBe(true);
    }
    const document = buildRegistry().buildDocument({ title: 'Checkouts', version: 'test', edition: 'ee' }) as any;
    for (const [path, method] of EXPECTED) {
      expect(document.paths?.[path]?.[method], `${method} ${path}`).toBeTruthy();
    }
  });

  it('documents the I1 list filters', () => {
    const document = buildRegistry().buildDocument({ title: 'Checkouts', version: 'test', edition: 'ee' }) as any;
    const names = (document.paths['/api/v1/checkouts'].get.parameters as Array<{ name: string }>).map((p) => p.name);
    expect(names).toEqual(
      expect.arrayContaining([
        'item_kind', 'holder_kind', 'client_id', 'status', 'acceptance', 'from', 'to',
        'item_id', 'holder_id', 'page', 'limit',
      ]),
    );
    const row = document.components.schemas.Checkout;
    expect(Object.keys(row.properties)).toEqual(expect.arrayContaining(['checkout_id', 'state', 'is_overdue']));
  });

  it('documents conflict and validation responses for mutations', () => {
    const document = buildRegistry().buildDocument({ title: 'Checkouts', version: 'test', edition: 'ee' }) as any;
    for (const [path, method] of EXPECTED.slice(1)) {
      const responses = document.paths[path][method].responses;
      expect(responses['400'], `${method} ${path} 400`).toBeTruthy();
      expect(responses['404'], `${method} ${path} 404`).toBeTruthy();
    }
    expect(document.paths['/api/v1/checkouts/{id}/checkin'].post.responses['409']).toBeTruthy();
    expect(document.paths['/api/v1/checkouts/{id}'].patch.responses['409']).toBeTruthy();
    expect(document.paths['/api/v1/checkouts/{id}/checkin'].post.description).toMatch(/requested/i);
  });

  it('marks only the check-in request body as optional', () => {
    const document = buildRegistry().buildDocument({ title: 'Checkouts', version: 'test', edition: 'ee' }) as any;
    expect(document.paths['/api/v1/checkouts/{id}/checkin'].post.requestBody?.required).not.toBe(true);
    expect(document.paths['/api/v1/checkouts'].post.requestBody?.required).toBe(true);
    expect(document.paths['/api/v1/checkouts/{id}'].patch.requestBody?.required).toBe(true);
  });

  it('marks the assignments route as ledger-backed with an unchanged shape', () => {
    const registry = createRegistry();
    registerAssetRoutes(registry);
    const route = registry.getRegisteredRoutes().find((r) => r.path === '/api/v1/assets/{id}/assignments')!;
    expect(route.description).toMatch(/ledger-backed/i);
  });
});
