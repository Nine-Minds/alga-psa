import { describe, expect, it } from 'vitest';
import { ApiOpenApiRegistry } from '../../../lib/api/openapi/registry';
import { registerInventoryV1Routes } from '../../../lib/api/openapi/routes/inventoryV1';

describe('vendor bill OpenAPI', () => {
  it('T009 registers six operations with RBAC and concrete request schemas', () => {
    const registry = new ApiOpenApiRegistry();
    registerInventoryV1Routes(registry);
    const routes = registry.getRegisteredRoutes().filter((route) =>
      route.extensions?.['x-rbac-resource'] === 'vendor_bill');
    const root = '/api/v1/inventory';
    expect(routes.map(({ method, path, extensions }) => [method, path, extensions?.['x-rbac-action']]))
      .toEqual([
        ['get', `${root}/vendor-bills`, 'read'],
        ['get', `${root}/vendor-bills/{billId}`, 'read'],
        ['post', `${root}/vendor-bills`, 'create'],
        ['post', `${root}/purchase-orders/{poId}/vendor-bills`, 'create'],
        ['post', `${root}/vendor-bills/{billId}/status`, 'update'],
        ['get', `${root}/vendor-bills/aging`, 'read'],
      ]);

    const document = registry.buildDocument({ title: 'Inventory API', version: '1.0.0', edition: 'ce' });
    const schemas = document.components?.schemas;
    expect(document.paths[`${root}/vendor-bills`]?.get?.parameters).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'status', in: 'query' }),
      expect.objectContaining({ name: 'vendor_id', in: 'query' }),
      expect.objectContaining({ name: 'po_id', in: 'query' }),
    ]));

    for (const [path, schemaName, required] of [
      [`${root}/vendor-bills`, 'InventoryVendorBillCreateV1', ['bill_number', 'vendor_id']],
      [`${root}/purchase-orders/{poId}/vendor-bills`, 'InventoryVendorBillFromPoV1', ['bill_number']],
      [`${root}/vendor-bills/{billId}/status`, 'InventoryVendorBillStatusV1', ['status']],
    ] as const) {
      expect(document.paths[path]?.post?.requestBody).toMatchObject({
        required: true,
        content: { 'application/json': { schema: { $ref: `#/components/schemas/${schemaName}` } } },
      });
      expect(schemas?.[schemaName]).toMatchObject({ type: 'object', required });
    }

    expect(schemas?.InventoryVendorBillCreateV1).toMatchObject({
      properties: {
        lines: {
          type: 'array',
          items: {
            properties: {
              quantity: { type: 'integer', maximum: 2_147_483_647 },
              unit_cost: { type: 'integer', minimum: 0 },
            },
          },
        },
      },
    });
  });
});
