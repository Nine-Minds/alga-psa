import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AMP_210_COLUMNS,
  AMP_211_COLUMNS,
  AMP_212_COLUMNS,
  AMP_213_COLUMNS,
  AMP_215_COLUMNS,
  AMP_216_COLUMNS,
  AMP_217_COLUMNS,
  columnsRequiringAmp217,
  AMP_218_COLUMNS,
  AMP_219_COLUMNS,
  AMP_220_COLUMNS,
  columnsRequiringAmp218,
  packageFormatVersion,
  AMP_28_COLUMNS,
  AMP_29_COLUMNS,
  AMP_ADDITIVE_COLUMNS,
  AMP_BILLING_TABLES,
  AMP_ENTITY_REFERENCES,
  AMP_ENTITY_TABLES,
  AMP_FORMAT_VERSION,
  AMP_MONEY_CURRENCY_SOURCES,
  AMP_OPTIONAL_DOMAIN_TABLES,
  AMP_SCHEMA_SQL,
  AMP_TENANT_OWNER_TABLES,
  AMP_WORKSPACE_TABLES,
  isSupportedFormatVersion,
  moneyFields,
  tablesRequiringAmp27,
  tablesRequiringAmp28,
  tablesRequiringAmp29,
  tablesRequiringAmp210,
  tablesRequiringAmp211,
  tablesRequiringAmp212,
  tablesRequiringAmp213,
  workspaceFields,
  type AmpEntityType,
  type AmpPackageRows,
} from '@alga-psa/migration-spec';
import { AmpPackageBuilder, sampleEntityRows, sampleManifest, validateAmpPackage } from '../src/index';
import fixture from './fixtures/workspace.json';

const BILLING_ENTITIES = AMP_BILLING_TABLES;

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
    expect(edge('client_contracts', 'contract_package_record_id')).toMatchObject({ targetTable: 'billing_contracts', required: true });
    // Without this edge a package carries a detached list of line names and
    // rates: nothing else says which contract a line belongs to.
    expect(edge('contract_lines', 'contract_package_record_id')).toMatchObject({ targetTable: 'billing_contracts' });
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
        expect(AMP_MONEY_CURRENCY_SOURCES[edge!.targetTable]).toBeDefined();
        let parent = edge!.targetTable;
        const visited = new Set<string>([entity]);
        while (!AMP_MONEY_CURRENCY_SOURCES[parent]?.own) {
          expect(visited.has(parent), 'currency inheritance has no cycles').toBe(false);
          visited.add(parent);
          const next = AMP_ENTITY_REFERENCES[parent].find(candidate => candidate.column === AMP_MONEY_CURRENCY_SOURCES[parent]?.through);
          expect(next?.required).toBe(parent !== 'contract_lines');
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
    expect(workspaceFields('contract_line_services').custom_rate_minor).toMatchObject({ kind: 'money' });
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

describe('the origin of a stock movement', () => {
  it('refuses a movement that names a record of another kind than it says', () => {
    const rows = workspace();
    rows.inventory_movements![0].source_kind = 'sales_order';
    expect(validate(rows).diagnostics).toEqual([expect.objectContaining({
      code: 'AMP_INVALID_REFERENCE', table: 'inventory_movements', field: 'purchase_order_package_record_id',
    })]);
  });

  it('accepts a kind the format has no record for, and a movement of nothing', () => {
    const rows = workspace();
    Object.assign(rows.inventory_movements![0], { source_kind: 'checkout', purchase_order_package_record_id: null, quantity: 0 });
    expect(validate(rows)).toMatchObject({ valid: true, diagnostics: [] });
  });
});

describe('format version after the marketplace pricing addition', () => {
  it('writes 2.13.0', () => {
    expect(AMP_FORMAT_VERSION).toBe('2.13.0');
  });

  it('keeps what each minor introduced apart', () => {
    expect(tablesRequiringAmp27('2.6.0')).toHaveLength(46);
    expect(tablesRequiringAmp27('2.7.0')).toEqual([]);
    expect(tablesRequiringAmp28('2.7.0')).toHaveLength(33);
    expect(tablesRequiringAmp28('2.8.0')).toEqual([]);
    expect(tablesRequiringAmp29('2.8.0')).toHaveLength(23);
    expect(tablesRequiringAmp29('2.9.0')).toEqual([]);
    expect(tablesRequiringAmp210('2.9.0')).toHaveLength(6);
    expect(tablesRequiringAmp210('2.10.0')).toEqual([]);
    expect(tablesRequiringAmp211('2.10.0')).toHaveLength(23);
    expect(tablesRequiringAmp211('2.11.0')).toEqual([]);
    expect(tablesRequiringAmp212('2.11.0')).toHaveLength(14);
    expect(tablesRequiringAmp212('2.12.0')).toEqual([]);
    expect(tablesRequiringAmp213('2.12.0')).toEqual(['audit_entries']);
    expect(tablesRequiringAmp213('2.13.0')).toEqual([]);
    expect(columnsRequiringAmp218('2.17.0', 'quote_decisions')).toEqual(['snapshot_id', 'snapshot_version', 'snapshot_content', 'snapshot_hash', 'snapshot_standard_layout_code']);
    expect(columnsRequiringAmp218('2.18.0', 'quote_decisions')).toEqual([]);
    // Only signed content raises the stamp, and it outranks the lower minors.
    expect(packageFormatVersion({ quote_decisions: [{ decision: 'accepted', snapshot_content: null }] })).toBe('2.13.0');
    expect(packageFormatVersion({ quote_decisions: [{ snapshot_content: '{}' }] })).toBe('2.18.0');
    expect(packageFormatVersion({ quote_decisions: [{ snapshot_content: '{}' }], quote_items: [{ catalog_description_edited: 1 }], invoices: [{ tax_provider: 'avalara' }], documents: [{ audience: 'shared_it' }] })).toBe('2.18.0');
    // Only these may be missing from an installation that imports them.
    expect(AMP_OPTIONAL_DOMAIN_TABLES).toEqual(tablesRequiringAmp212('2.11.0'));
    // The audit log, tags and invoice fields of a workspace are its own, but they are not billing.
    expect(AMP_BILLING_TABLES.filter(table => (AMP_TENANT_OWNER_TABLES as readonly string[]).includes(table))).toEqual([]);
    expect(AMP_TENANT_OWNER_TABLES).toEqual([...tablesRequiringAmp210('2.9.0'), ...tablesRequiringAmp213('2.12.0')]);
    expect(AMP_BILLING_TABLES).toEqual([...tablesRequiringAmp27('2.6.0'), ...tablesRequiringAmp28('2.7.0'), ...tablesRequiringAmp29('2.8.0'), ...tablesRequiringAmp211('2.10.0'), ...tablesRequiringAmp212('2.11.0')]);
    for (const [table, columns] of [...Object.entries(AMP_28_COLUMNS), ...Object.entries(AMP_29_COLUMNS), ...Object.entries(AMP_210_COLUMNS), ...Object.entries(AMP_211_COLUMNS), ...Object.entries(AMP_212_COLUMNS), ...Object.entries(AMP_213_COLUMNS), ...Object.entries(AMP_215_COLUMNS), ...Object.entries(AMP_216_COLUMNS), ...Object.entries(AMP_217_COLUMNS), ...Object.entries(AMP_218_COLUMNS), ...Object.entries(AMP_219_COLUMNS), ...Object.entries(AMP_220_COLUMNS)]) {
      expect(AMP_ADDITIVE_COLUMNS[table], table).toEqual(expect.arrayContaining([...columns]));
    }
  });

  it('still accepts every 2.x package up to its own minor and refuses newer majors', () => {
    expect(isSupportedFormatVersion('2.0.0')).toBe(true);
    expect(isSupportedFormatVersion('2.1.0')).toBe(true);
    expect(isSupportedFormatVersion('2.2.0')).toBe(true);
    expect(isSupportedFormatVersion('2.3.0')).toBe(true);
    expect(isSupportedFormatVersion('2.4.0')).toBe(true);
    expect(isSupportedFormatVersion('2.5.0')).toBe(true);
    expect(isSupportedFormatVersion('2.6.0')).toBe(true);
    expect(isSupportedFormatVersion('2.7.0')).toBe(true);
    expect(isSupportedFormatVersion('2.8.0')).toBe(true);
    expect(isSupportedFormatVersion('2.9.0')).toBe(true);
    expect(isSupportedFormatVersion('2.10.0')).toBe(true);
    expect(isSupportedFormatVersion('2.11.0')).toBe(true);
    expect(isSupportedFormatVersion('2.12.0')).toBe(true);
    expect(isSupportedFormatVersion('2.13.0')).toBe(true);
    expect(isSupportedFormatVersion('2.14.0')).toBe(true);
    expect(isSupportedFormatVersion('2.15.0')).toBe(true);
    expect(isSupportedFormatVersion('2.16.0')).toBe(true);
    expect(isSupportedFormatVersion('2.17.0')).toBe(true);
    expect(isSupportedFormatVersion('2.18.0')).toBe(true);
    expect(isSupportedFormatVersion('2.19.0')).toBe(true);
    expect(isSupportedFormatVersion('2.20.0')).toBe(true);
    expect(isSupportedFormatVersion('2.21.0')).toBe(false);
    expect(isSupportedFormatVersion('3.0.0')).toBe(false);
  });

  it('stamps 2.20 only on a package in which a draw names its prepaid funding line', () => {
    expect(AMP_220_COLUMNS).toEqual({ hour_block_allocations: ['prepaid_contract_line_package_record_id'] });
    expect(packageFormatVersion({ hour_block_allocations: [{ prepaid_contract_line_package_record_id: null }, {}] })).toBe('2.13.0');
    expect(packageFormatVersion({ hour_block_allocations: [{}, { prepaid_contract_line_package_record_id: 'line-1' }] })).toBe('2.20.0');
    expect(packageFormatVersion({ hour_block_allocations: [{ prepaid_contract_line_package_record_id: 'line-1' }], quote_items: [{ catalog_description_edited: 1 }] })).toBe('2.20.0');
    expect(packageFormatVersion({ hour_block_allocations: [{ prepaid_contract_line_package_record_id: 'line-1' }], time_sheets: [{ reversal_reason: 'Wrong week' }] })).toBe('2.20.0');
  });

  it('refuses a draw that names its funding line in an older package and drops the empty column', () => {
    const draw = (line: string | null) => ({ hour_block_allocations: [{ package_record_id: 'draw-1', source_record_id: 'draw-1', external_identifier_namespace: 'fixture',
      block_package_record_id: 'block-1', time_package_record_id: 'time-1', minutes: 30, prepaid_contract_line_package_record_id: line }] }) as unknown as AmpPackageRows;
    const build = (rows: AmpPackageRows) => {
      const directory = mkdtempSync(join(tmpdir(), 'amp-funding-line-'));
      try {
        new AmpPackageBuilder(join(directory, 'package.amp')).write({ ...sampleManifest(), format_version: '2.19.0' }, { ...sampleEntityRows(), ...rows });
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    };
    expect(() => build(draw('line-1'))).toThrow('Column "hour_block_allocations.prepaid_contract_line_package_record_id" requires AMP 2.20.0 or later.');
    expect(() => build(draw(null))).not.toThrow();
  });
});
