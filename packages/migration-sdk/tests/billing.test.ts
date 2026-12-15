import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AMP_ENTITY_REFERENCES,
  AMP_ENTITY_TABLES,
  AMP_FORMAT_VERSION,
  AMP_MONEY_CURRENCY_SOURCES,
  AMP_SCHEMA_SQL,
  AMP_WORKSPACE_TABLES,
  isSupportedFormatVersion,
  moneyFields,
  workspaceFields,
  type AmpEntityType,
  type AmpPackageRows,
} from '@alga-psa/migration-spec';
import { AmpPackageBuilder, sampleEntityRows, sampleManifest, validateAmpPackage } from '../src/index';
import fixture from './fixtures/workspace.json';

const BILLING_ENTITIES = [
  'contracts',
  'client_contracts',
  'contract_lines',
  'contract_line_services',
  'contract_line_service_configs',
  'tax_regions',
  'tax_rates',
  'tax_rate_components',
  'service_prices',
  'invoices',
  'invoice_charges',
  'invoice_charge_details',
  'quotes',
  'quote_items',
] as const;

function workspace(): AmpPackageRows {
  return { ...sampleEntityRows(), ...structuredClone(fixture) } as AmpPackageRows;
}

function validate(rows: AmpPackageRows) {
  const directory = mkdtempSync(join(tmpdir(), 'amp-billing-'));
  try {
    const content = Buffer.from('conforming file content');
    const sha256 = createHash('sha256').update(content).digest('hex');
    const filePath = join(directory, 'file');
    writeFileSync(filePath, content);
    rows.attachments = [{ package_record_id: 'attachment-example', entity_type: 'files', entity_package_record_id: 'files-example', sha256, size: content.length }];
    const path = join(directory, 'billing.amp');
    new AmpPackageBuilder(path).write(sampleManifest(), rows, [{ filePath, sha256, size: content.length }]);
    return validateAmpPackage(path);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

describe('billing entities in the spec', () => {
  it('declares every billing entity in the catalog, the DDL and the reference graph', () => {
    for (const entity of BILLING_ENTITIES) {
      expect(AMP_WORKSPACE_TABLES, entity).toContain(entity);
      expect(AMP_ENTITY_TABLES as readonly string[], entity).toContain(entity);
      expect(AMP_SCHEMA_SQL, entity).toContain(`CREATE TABLE ${entity} (`);
      expect(AMP_ENTITY_REFERENCES[entity as AmpEntityType], entity).toBeDefined();
      for (const edge of AMP_ENTITY_REFERENCES[entity as AmpEntityType]) {
        expect(AMP_ENTITY_TABLES as readonly string[], `${entity}.${edge.column}`).toContain(edge.targetTable);
      }
    }
  });

  it('reconciles billing records back to clients, services, contracts and quotes', () => {
    const edge = (entity: string, column: string) =>
      AMP_ENTITY_REFERENCES[entity as AmpEntityType].find(candidate => candidate.column === column);
    expect(edge('invoices', 'organization_package_record_id')).toMatchObject({ targetTable: 'organizations', required: true });
    expect(edge('invoice_charges', 'invoice_package_record_id')).toMatchObject({ targetTable: 'invoices', required: true });
    expect(edge('invoice_charges', 'service_package_record_id')).toMatchObject({ targetTable: 'services' });
    expect(edge('quote_items', 'quote_package_record_id')).toMatchObject({ targetTable: 'quotes', required: true });
    expect(edge('client_contracts', 'contract_package_record_id')).toMatchObject({ targetTable: 'contracts', required: true });
    // Without this edge a package carries a detached list of line names and
    // rates: nothing else says which contract a line belongs to.
    expect(edge('contract_lines', 'contract_package_record_id')).toMatchObject({ targetTable: 'contracts' });
    expect(edge('contract_line_services', 'contract_line_package_record_id')).toMatchObject({ targetTable: 'contract_lines', required: true });
    expect(edge('time_records', 'contract_line_package_record_id')).toMatchObject({ targetTable: 'contract_lines' });
    expect(edge('time_records', 'tax_rate_package_record_id')).toMatchObject({ targetTable: 'tax_rates' });
  });

  // An applied entity may only point into the carried billing domain through a
  // deferred edge: a plain reference whose target was never created fails the
  // record at apply time.
  it('defers every edge from an applied entity into the billing domain', () => {
    const billing = new Set<string>(BILLING_ENTITIES);
    for (const entity of AMP_WORKSPACE_TABLES) {
      if (billing.has(entity)) continue;
      for (const edge of AMP_ENTITY_REFERENCES[entity as AmpEntityType]) {
        if (!billing.has(edge.targetTable)) continue;
        expect(workspaceFields(entity)[edge.column]?.deferred, `${entity}.${edge.column}`).toBe(true);
        expect(edge.required, `${entity}.${edge.column}`).not.toBe(true);
      }
    }
  });

  // Minor units are only meaningful next to a currency, so every money-bearing
  // entity either declares one or inherits it through a required reference.
  it('gives every money field a currency to be denominated in', () => {
    for (const entity of AMP_WORKSPACE_TABLES) {
      const money = moneyFields(entity);
      if (money.length === 0) continue;
      const source = AMP_MONEY_CURRENCY_SOURCES[entity];
      expect(source, `${entity} declares a currency source`).toBeDefined();
      if (source!.own) {
        expect(workspaceFields(entity)[source!.own!].kind).toBe('currency');
      } else {
        const edge = AMP_ENTITY_REFERENCES[entity as AmpEntityType].find(candidate => candidate.column === source!.through);
        expect(edge?.required, `${entity} inherits its currency through a required reference`).toBe(true);
        expect(moneyFields(edge!.targetTable).length, `${edge!.targetTable} is money-bearing`).toBeGreaterThan(0);
        let parent = edge!.targetTable;
        const visited = new Set<string>([entity]);
        while (!AMP_MONEY_CURRENCY_SOURCES[parent]?.own) {
          expect(visited.has(parent), 'currency inheritance has no cycles').toBe(false);
          visited.add(parent);
          const next = AMP_ENTITY_REFERENCES[parent].find(candidate => candidate.column === AMP_MONEY_CURRENCY_SOURCES[parent]?.through);
          expect(next?.required).toBe(true);
          parent = next!.targetTable;
        }
        expect(workspaceFields(parent)[AMP_MONEY_CURRENCY_SOURCES[parent].own!].kind).toBe('currency');
      }
    }
  });

  it('stores money as integer minor units in the package database', () => {
    expect(AMP_SCHEMA_SQL).toContain('"total_minor" INTEGER');
    expect(AMP_SCHEMA_SQL).toContain('"currency_code" TEXT');
  });

  // The two contract rate columns are stored in different units natively, so
  // they carry different names: one `custom_rate` for both would publish 15000
  // and 150.00 as the same field.
  it('names the contract rate columns by the units they travel in', () => {
    expect(workspaceFields('contract_line_services').custom_rate_minor).toMatchObject({ kind: 'integer' });
    expect(workspaceFields('contract_line_services').custom_rate).toBeUndefined();
    expect(workspaceFields('contract_line_service_configs').custom_rate).toMatchObject({ kind: 'number' });
  });
});

describe('billing values in a package', () => {
  it('accepts the conformance fixture with every billing entity', () => {
    const result = validate(workspace());
    expect(result).toMatchObject({ valid: true, diagnostics: [] });
    for (const entity of BILLING_ENTITIES) expect(result.rowCounts[entity], entity).toBe(1);
  });

  it('refuses a fractional money amount and a malformed currency', () => {
    const rows = workspace();
    rows.invoices![0].total_minor = 10.5;
    rows.quotes![0].currency_code = 'dollars';
    const result = validate(rows);
    expect(result.valid).toBe(false);
    expect(result.diagnostics).toContainEqual(expect.objectContaining({ code: 'AMP_INVALID_VALUE', table: 'invoices', field: 'total_minor' }));
    expect(result.diagnostics).toContainEqual(expect.objectContaining({ code: 'AMP_INVALID_VALUE', table: 'quotes', field: 'currency_code' }));
  });

  // A required currency is NOT NULL in the package DDL, so a producer cannot
  // even write the row: the refusal happens before validation.
  it('refuses a price with no currency at all', () => {
    const rows = workspace();
    rows.service_prices![0].currency_code = null;
    expect(() => validate(rows)).toThrow(/NOT NULL constraint failed: service_prices.currency_code/);
  });
});

describe('format version after the billing addition', () => {
  it('distinguishes extended exports as 2.3.0', () => {
    expect(AMP_FORMAT_VERSION).toBe('2.3.0');
  });

  it('still accepts every 2.x package up to its own minor and refuses newer majors', () => {
    expect(isSupportedFormatVersion('2.0.0')).toBe(true);
    expect(isSupportedFormatVersion('2.1.0')).toBe(true);
    expect(isSupportedFormatVersion('2.2.0')).toBe(true);
    expect(isSupportedFormatVersion('2.3.0')).toBe(true);
    expect(isSupportedFormatVersion('2.4.0')).toBe(false);
    expect(isSupportedFormatVersion('3.0.0')).toBe(false);
  });
});
