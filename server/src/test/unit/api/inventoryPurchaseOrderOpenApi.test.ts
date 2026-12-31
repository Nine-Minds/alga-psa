import { describe, expect, it } from 'vitest';
import { generateBaseDocument } from '../../../lib/api/openapi';
import { createRegistry } from '../../../lib/api/openapi/registry';
import { registerInventoryV1Routes } from '../../../lib/api/openapi/routes/inventoryV1';
import { chatApiRegistry as ceRegistry } from '../../../lib/mcp/registry.generated';
import { chatApiRegistry as eeRegistry } from '../../../../../ee/server/src/chat/registry/apiRegistry.generated';

const root = '/api/v1/inventory/purchase-orders';
const operations = [
  ['post', '', 'create', 201, 'InventoryPurchaseOrderCreateV1'],
  ['post', '/{poId}/lines', 'update', 201, 'InventoryPurchaseOrderLineAddV1'],
  ['put', '/{poId}/lines/{lineId}', 'update', 200, 'InventoryPurchaseOrderLineUpdateV1'],
  ['delete', '/{poId}/lines/{lineId}', 'update', 200, null],
  ['post', '/{poId}/submit', 'update', 200, null],
  ['post', '/{poId}/cancel', 'update', 200, null],
  ['delete', '/{poId}', 'delete', 204, null],
] as const;

describe('purchase order write OpenAPI', () => {
  it('T008: registers all seven API-key operations with concrete body and parameter contracts', () => {
    const registry = createRegistry();
    registerInventoryV1Routes(registry);
    const document = generateBaseDocument({ title: 'API test', version: '1.0.0', edition: 'ce' });

    for (const [method, suffix, action, status, body] of operations) {
      const path = root + suffix;
      const route = registry.getRegisteredRoutes().find((entry) => entry.method === method && entry.path === path);
      expect(route).toMatchObject({
        extensions: { 'x-rbac-resource': 'purchase_order', 'x-rbac-action': action },
        security: [{ ApiKeyAuth: [] }],
      });
      const operation = document.paths?.[path]?.[method];
      expect(operation?.parameters ?? []).toMatchObject(
        [...suffix.matchAll(/\{(\w+)\}/g)].map(([, name]) => ({ in: 'path', name, required: true })),
      );
      if (body) {
        expect(operation?.requestBody).toMatchObject({
          required: true,
          content: { 'application/json': { schema: { $ref: `#/components/schemas/${body}` } } },
        });
      } else {
        expect(operation?.requestBody).toBeUndefined();
      }
      expect(operation?.responses).toHaveProperty('400');
      expect(operation?.responses).toHaveProperty('403');
      expect(operation?.responses).toHaveProperty('404');
      expect(operation?.responses).toHaveProperty('409');
      if (status === 204) {
        expect(operation?.responses[status]).toEqual({ description: 'Purchase order deleted.' });
      } else {
        expect(operation?.responses[status]).toMatchObject({
          content: { 'application/json': { schema: { $ref: '#/components/schemas/InventoryPurchaseOrderResponseV1' } } },
        });
      }
    }

    const schemas = document.components?.schemas;
    expect(schemas?.InventoryPurchaseOrderCreateV1).toMatchObject({
      required: ['vendor_id'],
      properties: {
        vendor_id: { type: 'string' },
        lines: { type: 'array' },
      },
    });
    expect(schemas?.InventoryPurchaseOrderLineAddV1).toMatchObject({
      required: expect.arrayContaining(['service_id', 'quantity_ordered']),
      properties: {
        quantity_ordered: { type: 'integer' },
        unit_cost: { type: ['integer', 'null'] },
      },
    });
    expect(schemas?.InventoryPurchaseOrderLineUpdateV1).toMatchObject({
      properties: {
        quantity_ordered: { type: 'integer' },
        unit_cost: { type: 'integer' },
        cost_currency: { type: 'string' },
      },
      additionalProperties: false,
    });
  });

  it.each([['CE', ceRegistry], ['EE', eeRegistry]] as const)('exposes all seven write operations to the %s MCP registry', (_edition, entries) => {
    for (const [method, suffix, , , body] of operations) {
      const entry = entries.find((candidate) => candidate.method === method && candidate.path === root + suffix);
      expect(entry, `${method.toUpperCase()} ${root}${suffix}`).toBeDefined();
      if (body) {
        const field = method === 'put' ? 'unit_cost' : suffix ? 'service_id' : 'vendor_id';
        expect(entry?.requestBodySchema).toMatchObject({
          type: 'object',
          properties: { [field]: expect.anything() },
        });
      } else {
        expect(entry?.requestBodySchema).toBeUndefined();
      }
    }
  });

});
