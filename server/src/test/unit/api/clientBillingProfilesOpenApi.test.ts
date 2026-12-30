import { describe, expect, it } from 'vitest';
import { createRegistry } from '../../../lib/api/openapi/registry';
import { registerClientBillingProfileRoutes } from '../../../lib/api/openapi/routes/clientsBillingProfiles';
import { createClientBillingProfileSchema, updateClientBillingProfileObjectSchema } from '../../../lib/api/schemas/client';
import { buildBaseRegistry } from '../../../lib/api/openapi';

const PATHS = [
  '/api/v1/clients/{id}/billing-profiles',
  '/api/v1/clients/{id}/billing-profiles/{profileId}',
];

describe('client billing profiles OpenAPI', () => {
  it('registers reads with client read, writes with client update, and the generated spec builds', () => {
    const registry = createRegistry();
    registerClientBillingProfileRoutes(registry);
    const routes = registry.getRegisteredRoutes();
    expect(routes.map((r) => `${r.method} ${r.path}`)).toEqual([
      `get ${PATHS[0]}`, `get ${PATHS[1]}`, `post ${PATHS[0]}`,
      `patch ${PATHS[1]}`, `put ${PATHS[1]}`, `delete ${PATHS[1]}`,
    ]);
    for (const route of routes) {
      expect(route.extensions?.['x-rbac-resource']).toBe('client');
      expect(route.extensions?.['x-rbac-action']).toBe(route.method === 'get' ? 'read' : 'update');
    }
    const doc = registry.buildDocument({ title: 't', version: 'test', edition: 'ee' }) as any;
    for (const p of PATHS) {
      expect(Object.keys(doc.paths[p].get.responses)).toEqual(expect.arrayContaining(['200', '401', '403', '404']));
    }
  });

  it('publishes strict bodies that name every accepted field', () => {
    const registry = createRegistry();
    registerClientBillingProfileRoutes(registry);
    const doc = registry.buildDocument({ title: 't', version: 'test', edition: 'ee' }) as any;
    const bodyOf = (method: string, path: string) => {
      const schema = doc.paths[path][method].requestBody.content['application/json'].schema;
      return schema.$ref ? doc.components.schemas[schema.$ref.split('/').pop()] : schema;
    };
    const create = bodyOf('post', PATHS[0]);
    const update = bodyOf('patch', PATHS[1]);
    expect(create.additionalProperties).toBe(false);
    expect(update.additionalProperties).toBe(false);
    expect(create.required).toEqual(['name']);
    expect(Object.keys(create.properties).sort()).toEqual(Object.keys(createClientBillingProfileSchema.shape).sort());
    expect(Object.keys(update.properties).sort()).toEqual(Object.keys(updateClientBillingProfileObjectSchema.shape).sort());
  });

  it('is wired into the base registry', () => {
    const doc = buildBaseRegistry().buildDocument({ title: 't', version: 'test', edition: 'ee' }) as any;
    for (const p of PATHS) expect(doc.paths[p]?.get).toBeTruthy();
  });
});
