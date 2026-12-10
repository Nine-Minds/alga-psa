import { describe, expect, it } from 'vitest';

import { generateBaseDocument } from '@/lib/api/openapi';

// S6 / F012 / T006: the ticket materials routes document billing_mode, contract_id, asset_ownership.
// Sits beside projectMaterialsOpenApi.contract.test.ts, which covers the project routes.
describe('ticket materials OpenAPI registry', () => {
  const document = generateBaseDocument({ title: 'AlgaPSA API', version: '0.1.0-test', description: 'Test document', edition: 'ee' });
  const paths = document.paths as Record<string, Record<string, any>>;
  const schemas = (document.components?.schemas ?? {}) as Record<string, any>;
  const resolve = (schema: any) => (schema?.$ref ? schemas[schema.$ref.split('/').pop() as string] : schema);
  const route = paths['/api/v1/tickets/{id}/materials'];

  it('POST body documents the new request fields and enums', () => {
    const body = resolve(route.post.requestBody.content['application/json'].schema);
    expect(Object.keys(body.properties)).toEqual(expect.arrayContaining(['unit_id', 'billing_mode', 'contract_id', 'asset_ownership']));
    expect(body.properties.billing_mode.enum).toEqual(['billable', 'non_billable', 'contract_covered']);
    expect(body.properties.asset_ownership.enum).toEqual(['client', 'msp', null]);
    expect(body.properties.rate.minimum).toBe(0);
    expect(body.required).not.toContain('billing_mode');
    expect(body.properties.billing_mode.description).toBeTruthy();
  });

  it('POST documents the created material and the 400', () => {
    const created = resolve(resolve(route.post.responses['201'].content['application/json'].schema).properties.data);
    expect(Object.keys(created.properties)).toEqual(expect.arrayContaining(['billing_mode', 'contract_id', 'contract_name', 'asset_ownership']));
    expect(created.properties.billing_mode.enum).toEqual(['billable', 'non_billable', 'contract_covered']);
    expect(route.post.description).toMatch(/after the transaction commits/);
    expect(created.properties.asset_ownership.description).toMatch(/after the transaction commits.*POST response can return null.*later GET/);
    expect(created.properties).not.toHaveProperty('catalog_unit_cost');
    expect(route.post.responses['400'].description).toMatch(/contract_id|rate/);
  });

  it('GET documents rows with the new response fields', () => {
    const item = resolve(resolve(route.get.responses['200'].content['application/json'].schema).properties.data.items);
    expect(Object.keys(item.properties)).toEqual(expect.arrayContaining(['billing_mode', 'contract_id', 'contract_name', 'asset_ownership']));
    expect(item.properties.asset_ownership.enum ?? item.properties.asset_ownership.anyOf).toBeTruthy();
  });
});
