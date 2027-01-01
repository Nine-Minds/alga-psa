import path from 'node:path';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const permissions = path.resolve(__dirname, '../../../../migrations/utils/permissions');
const catalog = require(path.join(permissions, 'catalog.cjs'));
const { collectCatalogErrors } = require(path.join(permissions, 'catalogValidation.cjs'));

describe('mcp_event:subscribe catalog entry', () => {
  it.each(['algadesk', 'psa', 'co_managed'])('is MSP-only and granted to Admin alone on %s', (product) => {
    const entries = catalog.getProductPermissions(product).filter((p: any) => p.resource === 'mcp_event');
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ action: 'subscribe', msp: true, client: false });
    expect(entries[0].defaultGrants[product]).toEqual(['msp:Admin']);
  });

  it('is an Enterprise contribution and the catalog stays valid', () => {
    expect(catalog.loadContributions(['/nonexistent'])).toEqual([]);
    expect(require('../../../../../ee/server/permission-catalog/mcp-events.cjs')).toHaveLength(1);
    expect(collectCatalogErrors()).toEqual([]);
  });
});
