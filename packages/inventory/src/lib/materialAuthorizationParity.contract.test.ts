/**
 * Source-contract tests (T007/T008 static half): the material mutation wrappers and the
 * inventory master-data actions must keep their permission gates, and every material
 * entry point must delegate to the canonical service (F048-F050). The behavioral halves
 * run in materials.test.ts against the real DB.
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const read = (rel: string) => fs.readFileSync(path.resolve(__dirname, rel), 'utf8');

describe('material action wrappers delegate to the canonical service with permission gates', () => {
  it.each([
    ['tickets', 'materialCatalogActions.ts', 'ticket', ['read', 'update']],
    ['projects', 'materialCatalogActions.ts', 'project', ['read', 'update']],
    ['billing', 'materialActions.ts', 'billing', ['read', 'create', 'delete']],
  ])('%s uses the shared MSP and material-owner authorization boundary', (pkg, file, resource, actions) => {
    const source = read(`../../../${pkg}/src/actions/${file}`);
    for (const action of actions) {
      expect(source).toContain(`hasMspMaterialPermission(user, tenant, '${resource}', '${action}')`);
    }
    expect(source).toMatch(/authorizeMaterialParent\(trx,/);
    expect(source).toMatch(/authorizeMaterialParentById\(trx,/);
    expect(source).toMatch(/addMaterial\(/);
    expect(source).toMatch(/deleteMaterial\(/);
    expect(source).not.toMatch(/^\s*client_id\??:\s*string/m);
  });

  it('requires an MSP principal before evaluating coarse permissions', () => {
    const source = read('./materialAuthorization.ts');
    expect(source).toContain('isMspPrincipalUserType(user.user_type) && hasPermission');
    expect(source).toContain('tenantDb(trx, tenant).table');
  });

  it('REST API TicketService delegates to the canonical service (F051)', () => {
    const src = read('../../../../server/src/lib/api/services/TicketService.ts');
    expect(src).toMatch(/addMaterial\(/);
    expect(src).toContain('MaterialValidationError');
    expect(src).toContain('InsufficientStockError');
    expect(src).not.toMatch(/knex\('ticket_materials'\)\s*\.insert/);
  });
});

describe('inventory master-data actions keep their seeded permission gates (F053-F055)', () => {
  it.each([
    ['vendorActions.ts', 'vendor'],
    ['transferActions.ts', 'stock_transfer'],
    ['stockLocationActions.ts', 'stock_location'],
  ])('%s gates on %s', (file, resource) => {
    const src = read(`../actions/${file}`);
    expect(src).toContain(`hasPermission(user, '${resource}', action)`);
  });
});

describe('serialized restock authorizes its consuming material parent', () => {
  it('requires parent update permission and ticket/project record access before removing the line', () => {
    const src = read('../actions/restockReturnActions.ts');
    expect(src).toContain("hasPermission(user, parentType, 'update')");
    expect(src).toContain('authorizeTicketRecordAccess');
    expect(src).toContain("createProjectReadAuthorizer(trx, tenant, user, 'update')");
    expect(src).toContain('tenantDb(trx, tenant)');
  });
});
