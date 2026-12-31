import { describe, expect, it } from 'vitest';
import { AMP_ENTITY_REFERENCES, AMP_SOURCE_REFERENCES, type AmpEntityType } from '@alga-psa/migration-spec';
import { MIGRATION_PHASE_ORDER } from './types';
import { IMMUTABLE_ENTITIES } from './workspaceJsonReferences';

describe('licenses and stock apply order (S21)', () => {
  const index = (entity: (typeof MIGRATION_PHASE_ORDER)[number]) => MIGRATION_PHASE_ORDER.indexOf(entity);

  it('applies agreements and technician work after their owners', () => {
    expect(index('contracts')).toBeGreaterThan(index('organizations'));
    expect(index('time_entries')).toBeGreaterThan(index('tickets'));
  });

  it('applies owners, locations and products before the stock and licenses that reference them', () => {
    expect(index('licenses')).toBeGreaterThan(index('organizations'));
    expect(index('stock_locations')).toBeGreaterThan(index('locations'));
    expect(index('product_stock')).toBeGreaterThan(index('products'));
    expect(index('product_stock')).toBeGreaterThan(index('stock_locations'));
  });

  it('applies checkouts last: licenses and opening stock exist before seats and stock checkouts', () => {
    for (const entity of ['assets', 'licenses', 'products', 'stock_locations', 'product_stock'] as const) {
      expect(index('checkouts')).toBeGreaterThan(index(entity));
    }
  });
});

describe('history that cannot be changed after it is written (AMP 2.8)', () => {
  const index = (entity: AmpEntityType) => MIGRATION_PHASE_ORDER.indexOf(entity);

  it('is written after everything it names, and defers nothing', () => {
    for (const entity of IMMUTABLE_ENTITIES as ReadonlySet<AmpEntityType>) {
      for (const edge of AMP_ENTITY_REFERENCES[entity]) {
        expect(edge.deferred, `${entity}.${edge.column}`).toBe(false);
        expect(index(entity), `${entity}.${edge.column}`).toBeGreaterThan(index(edge.targetTable));
      }
    }
    // Named inside the documents of a return event, which no reference column shows.
    for (const target of ['documents', 'assets', 'tickets', 'suppliers'] as const) expect(index('return_events'), target).toBeGreaterThan(index(target));
  });

  it('has a reference for each kind of origin the format knows', () => {
    const { columns } = AMP_SOURCE_REFERENCES.inventory_movements!;
    const edges = AMP_ENTITY_REFERENCES.inventory_movements.map(edge => edge.column);
    expect(Object.values(columns).filter(column => !edges.includes(column))).toEqual([]);
  });
});

describe('contract templates (AMP 2.11)', () => {
  const index = (entity: AmpEntityType) => MIGRATION_PHASE_ORDER.indexOf(entity);

  it('writes parents that only the database asks for before their children', () => {
    // The configuration of a service hangs on its line service, and a price on its price set; no reference says so.
    expect(index('contract_template_service_configs')).toBeGreaterThan(index('contract_template_line_services'));
    expect(index('contract_template_prices')).toBeGreaterThan(index('contract_template_price_sets'));
    // The contract line whose identity a template line takes, and the template a contract names.
    expect(index('contract_template_lines')).toBeGreaterThan(index('contract_lines'));
    expect(index('client_contracts')).toBeGreaterThan(index('contract_templates'));
  });
});
