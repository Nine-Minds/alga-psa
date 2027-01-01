/* @vitest-environment node */

import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createRegistry } from '../../../lib/api/openapi/registry';
import { registerContactGroupRoutes } from '../../../lib/api/openapi/routes/contactGroups';
import { buildBaseRegistry } from '../../../lib/api/openapi';
import { resolveProductApiBehavior } from '../../../lib/productSurfaceRegistry';
import { chatApiRegistry as ceRegistry } from '../../../lib/mcp/registry.generated';
import { chatApiRegistry as eeRegistry } from '../../../../../ee/server/src/chat/registry/apiRegistry.generated';

const GROUPS = '/api/v1/clients/{id}/contact-groups';
const OF_CONTACT = '/api/v1/contacts/{id}/contact-groups';
const OPERATIONS = [
  `get ${GROUPS}`, `post ${GROUPS}`,
  `get ${GROUPS}/{groupId}`, `put ${GROUPS}/{groupId}`, `delete ${GROUPS}/{groupId}`,
  `get ${GROUPS}/{groupId}/members`, `post ${GROUPS}/{groupId}/members`, `put ${GROUPS}/{groupId}/members`,
  `delete ${GROUPS}/{groupId}/members/{contactId}`,
  `get ${OF_CONTACT}`, `put ${OF_CONTACT}`,
];

describe('contact groups OpenAPI', () => {
  it('registers the eleven operations under contact:read and contact:update', () => {
    const registry = createRegistry();
    registerContactGroupRoutes(registry);
    const routes = registry.getRegisteredRoutes();
    expect(routes.map((route) => `${route.method} ${route.path}`).sort()).toEqual([...OPERATIONS].sort());
    for (const route of routes) {
      expect(route.extensions).toMatchObject({ 'x-rbac-resource': 'contact', 'x-rbac-action': route.method === 'get' ? 'read' : 'update' });
    }
  });

  it('documents a route file for every operation', () => {
    for (const operation of OPERATIONS) {
      const [method, route] = operation.split(' ');
      const file = path.resolve(__dirname, '../../../app', `.${route.replace(/\{(\w+)\}/g, '[$1]')}`, 'route.ts');
      expect(fs.readFileSync(file, 'utf8')).toContain(`export const ${method.toUpperCase()} = `);
    }
  });

  it('is in the served document, with groups on contact responses', () => {
    const doc = buildBaseRegistry().buildDocument({ title: 't', version: 'test', edition: 'ee' }) as any;
    for (const operation of OPERATIONS) {
      const [method, route] = operation.split(' ');
      expect(doc.paths[route]?.[method], operation).toBeTruthy();
    }
    expect(Object.keys(doc.paths[`${GROUPS}/{groupId}`].delete.responses)).toEqual(expect.arrayContaining(['204', '404', '409']));
    expect(doc.components.schemas.ContactResource.properties).toHaveProperty('contact_groups');
  });

  it.each([['ce', ceRegistry], ['ee', eeRegistry]] as const)('is in the generated %s artifacts', (edition, registry) => {
    const spec = JSON.parse(fs.readFileSync(path.resolve(__dirname, `../../../../../sdk/docs/openapi/alga-openapi.${edition}.json`), 'utf8'));
    for (const operation of OPERATIONS) {
      const [method, route] = operation.split(' ');
      expect(spec.paths[route]?.[method], operation).toBeTruthy();
      expect((registry as any[]).some((entry) => entry.method === method && entry.path === route), operation).toBe(true);
    }
  });

  // ee/docs/api-registry replaces the generated ticket parameters and bodies, so a field missing there is dropped silently.
  it.each([['ce', ceRegistry], ['ee', eeRegistry]] as const)('offers the ticket field to the assistant in %s', (_edition, registry) => {
    const entry = (method: string, route: string) => (registry as any[]).find((item) => item.method === method && item.path === route);
    expect(entry('get', '/api/v1/tickets').parameters.map((item: any) => item.name)).toContain('contact_group_id');
    expect(entry('post', '/api/v1/tickets').requestBodySchema.properties).toHaveProperty('contact_group_id');
    expect(entry('put', '/api/v1/tickets/{id}').requestBodySchema.properties).toHaveProperty('contact_group_id');
  });

  it.each([['ce', ceRegistry], ['ee', eeRegistry]] as const)('documents the default group in %s', (edition, registry) => {
    const entry = (method: string, route: string) => (registry as any[]).find((item) => item.method === method && item.path === route);
    expect(entry('post', '/api/v1/tickets').requestBodySchema.properties.contact_group_id.description).toMatch(/default group/);
    for (const [method, route] of [['post', GROUPS], ['put', `${GROUPS}/{groupId}`]]) {
      expect(entry(method, route).requestBodySchema.properties).toHaveProperty('is_client_default');
    }
    const { schemas } = JSON.parse(fs.readFileSync(path.resolve(__dirname, `../../../../../sdk/docs/openapi/alga-openapi.${edition}.json`), 'utf8')).components;
    expect(schemas.ContactGroupResource.properties).toHaveProperty('is_client_default');
    expect(schemas.WorkV1CreateTicketBody.properties.contact_group_id.description).toMatch(/null means no group/);
    expect(JSON.stringify(schemas.ClientEnvelope)).toContain('default_contact_group_id');
  });

  it('is allowed for every product that has contacts', () => {
    for (const product of ['psa', 'algadesk'] as const) {
      for (const route of [GROUPS, OF_CONTACT]) {
        expect(resolveProductApiBehavior(product, route.replace('{id}', 'x'))).toBe('allowed');
      }
    }
  });
});
