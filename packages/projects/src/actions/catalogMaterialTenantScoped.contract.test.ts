import { describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';

const serviceCatalogSource = readFileSync(resolve(__dirname, 'serviceCatalogActions.ts'), 'utf8');
const sharedCatalogSource = readFileSync(resolve(__dirname, '../../../authorization/src/catalogQuery.ts'), 'utf8');

describe('project catalog and material tenant-scoped query contract', () => {
  it('uses structural tenant scoping for service catalog roots', () => {
    expect(serviceCatalogSource).toContain("queryAuthorizedCatalog(trx, tenant, user, 'choice'");
    expect(sharedCatalogSource).toContain('const scope = tenantDb(trx, tenant);');
    expect(sharedCatalogSource).toContain("scope.table('service_catalog as sc')");
    for (const source of [serviceCatalogSource, sharedCatalogSource]) {
      expect(source).not.toContain("'sc.tenant': tenant");
    }
  });
});
