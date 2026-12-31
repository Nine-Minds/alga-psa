import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AmpSqliteReader, checkProducerConformance } from '@alga-psa/migration-sdk';
import { HALOPSA_FILES, HALOPSA_REQUIRED_FILES, HALOPSA_UNCONFIRMED, haloPsaConnector, haloPsaDescriptor, listConnectors } from '../src/index';

const fixtures = join(dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'halopsa');
const readme = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'halopsa', 'README.md');

const EXPECTED_COUNTS = {
  organizations: 2, locations: 2,
  // "General User" has no email address, which a contact needs.
  contacts: 2,
  tickets: 3, ticket_comments: 5, time_entries: 3, assets: 2,
  products: 2, catalog_prices: 2, vendor_products: 2, contracts: 2,
};

let workDir: string;
let run = 0;
beforeAll(async () => { workDir = await mkdtemp(join(tmpdir(), 'amp-halopsa-test-')); });
afterAll(async () => { await rm(workDir, { recursive: true, force: true }); });

/** Convert the fixtures with some files replaced, or removed when null. */
async function convert(changes: Record<string, string | null> = {}, currency: string | null = 'USD', excludeRecordTypes?: string[]) {
  const inputDir = join(workDir, `input-${++run}`);
  await cp(fixtures, inputDir, { recursive: true });
  for (const [name, content] of Object.entries(changes)) {
    if (content === null) await rm(join(inputDir, name));
    else await writeFile(join(inputDir, name), content);
  }
  const outputPath = join(workDir, `out-${run}.amp`);
  const result = await haloPsaConnector.produce({ inputDir, outputPath, namespace: 'example', excludeRecordTypes, ...(currency ? { defaultCurrency: currency } : {}) });
  const reader = new AmpSqliteReader(outputPath);
  const tables = Object.fromEntries([...Object.keys(EXPECTED_COUNTS), 'external_identifiers', 'custom_field_values', 'exclusions', 'attachments']
    .map((table) => [table, reader.allRows(table as 'tickets') as unknown as Record<string, any>[]]));
  reader.close();
  const byId = (table: string, id: string) => tables[table].find((row) => row.source_record_id === id)!;
  return { ...result, outputPath, tables, byId, diagnostics: result.diagnostics as Array<Record<string, any>> };
}

const append = async (file: string, ...rows: string[]) => `${await readFile(join(fixtures, file), 'utf8')}${rows.join('\n')}\n`;

describe('halopsa-rest', () => {
  it('is registered, and says what it leaves behind', () => {
    expect(listConnectors().map((connector) => connector.descriptor.name)).toContain('halopsa-rest');
    expect(Object.keys(haloPsaDescriptor.entityCoverage).sort()).toEqual(Object.keys(EXPECTED_COUNTS).sort());
    const omissions = haloPsaDescriptor.knownOmissions.join(' ');
    for (const word of [/opportunities/i, /quotes/i, /purchase orders/i, /stock levels/i, /invoices/i, /knowledge base/i,
      /agents and teams/i, /projects/i, /password/i]) expect(omissions).toMatch(word);
    expect(haloPsaDescriptor.sourceSystemVersions).toMatch(/not yet run against a HaloPSA account/i);
  });

  it('lists every unconfirmed API claim and every column in the README', async () => {
    const text = await readFile(readme, 'utf8');
    for (const claim of HALOPSA_UNCONFIRMED) expect(text).toContain(claim);
    for (const file of HALOPSA_FILES) {
      expect(text).toContain(file.fileName);
      for (const column of file.columns) expect(text, `${file.fileName} ${column}`).toContain(`\`${column}\``);
    }
  });

  it('keeps first-column lookups for repeated columns in Items.csv', async () => {
    const { byId } = await convert({
      'Items.csv': 'id,name,baseprice,sales_currency_code_name,name,baseprice\n51,First label,13.40,USD,Last label,99.00\n',
      'ItemSuppliers.csv': null,
    });
    expect(byId('products', '51')).toMatchObject({ name: 'First label' });
    expect(byId('catalog_prices', '51')).toMatchObject({ rate_minor: 1340, currency: 'USD' });
  });

  it('produces a conforming package with the expected rows', async () => {
    const { outputPath, rowCounts, tables } = await convert();
    expect(rowCounts).toMatchObject(EXPECTED_COUNTS);
    const report = checkProducerConformance(outputPath, { expectedCounts: EXPECTED_COUNTS });
    expect(report.countMismatches).toEqual([]);
    expect(report.conformant).toBe(true);
    expect(tables.attachments).toHaveLength(0);
    expect(tables.exclusions).toMatchObject([{ entity_package_record_id: 'tickets-1001', detail: expect.stringContaining('jam.jpg (20480 bytes)') }]);
  });

  it.each([
    [['assets', 'contracts'], ['Assets.csv', 'Contracts.csv'], ['assets', 'contracts']],
    [['products'], ['Items.csv', 'ItemSuppliers.csv'], ['products', 'catalog_prices', 'vendor_products']],
    [['ticket_comments', 'time_entries'], ['Actions.csv'], ['ticket_comments', 'time_entries']],
    [['time_entries'], [], ['time_entries']],
    [['tickets', 'ticket_comments', 'time_entries', 'attachments'], ['Tickets.csv', 'Actions.csv', 'Attachments.csv'],
      ['tickets', 'ticket_comments', 'time_entries', 'exclusions']],
  ])('leaves out %j whether or not the files are there', async (excluded, files, empty) => {
    for (const changes of [{}, Object.fromEntries(files.map((file) => [file, null]))]) {
      const { tables, outputPath, diagnostics } = await convert(changes, 'USD', excluded);
      for (const [table, count] of Object.entries({ ...EXPECTED_COUNTS, exclusions: 1 })) {
        expect(tables[table].length, table).toBe(empty.includes(table) ? 0 : count);
      }
      expect(checkProducerConformance(outputPath, { expectedCounts: {} }).conformant).toBe(true);
      expect(diagnostics.filter((item) => item.code === 'RECORD_TYPE_EXCLUDED').map((item) => item.params.type)).toEqual([...excluded].sort());
    }
  });

  it('refuses a selection that leaves a record without its parent', async () => {
    await expect(convert({}, 'USD', ['ticket_comments'])).rejects.toThrow(/ticket_comments while time_entries/);
    await expect(convert({}, 'USD', ['contacts'])).rejects.toThrow(/contacts/);
  });

  it('clears links to excluded records and keeps other custom fields', async () => {
    const fields = JSON.stringify({ asset_id: '41', contract_id: '71', item_id: '51', Rack: 'B2' }).replaceAll('"', '""');
    const tickets = (await readFile(join(fixtures, 'Tickets.csv'), 'utf8')).split('\n');
    const row = `1004,12,21,31,Ada Byron,Linked,Text,New,Low,,,,,2026-06-01T09:00:00Z,,,Incident,1st Line,Tess Tech,"${fields}"`;
    const { tables } = await convert({ 'Tickets.csv': `${tickets.join('\n').trimEnd()}\n${row}\n` }, 'USD', ['assets', 'contracts', 'products']);
    const kept = tables.custom_field_values.filter((value) => value.entity_package_record_id === 'tickets-1004');
    const text = JSON.stringify(kept);
    expect(text).toContain('Rack');
    expect(text).not.toMatch(/asset_id|contract_id|item_id/);
  });

  it('converts the same files to the same content', async () => {
    expect((await convert()).manifest.content_sha256).toBe((await convert()).manifest.content_sha256);
  });

  it('resolves references across files', async () => {
    const { byId } = await convert();
    // Halo types site.client_id as a decimal.
    expect(byId('locations', '21')).toMatchObject({ organization_package_record_id: 'organizations-12', city: 'Portland', region: 'OR', postal_code: '97201', country_code: 'US' });
    expect(byId('contacts', '31')).toMatchObject({ organization_package_record_id: 'organizations-12', location_package_record_id: 'locations-21', first_name: 'Ada', last_name: 'Byron', phone: '555-0199' });
    // No client on the user, so the site's client.
    expect(byId('contacts', '32')).toMatchObject({ organization_package_record_id: 'organizations-13', first_name: 'Grace', last_name: 'Hopper' });
    expect(byId('tickets', '1001')).toMatchObject({
      organization_package_record_id: 'organizations-12', requester_package_record_id: 'contacts-31', source_ticket_number: '1001',
      description: 'Tray 2 jams', category_name: 'Hardware / Printer', status_name: 'Closed', priority_name: 'Low',
      created_at: '2026-01-05T09:00:00Z', closed_at: '2026-01-06T10:00:00Z',
    });
    // No offset is read as UTC, and 1900 is an empty date.
    expect(byId('tickets', '1002')).toMatchObject({ created_at: '2026-06-01T09:00:00Z', closed_at: null });
  });

  it('keeps visibility and the author of every action, under an id that includes the ticket', async () => {
    const { tables, byId, diagnostics } = await convert();
    expect(tables.ticket_comments.map((row) => [row.source_record_id, row.is_internal, row.author_name])).toEqual([
      ['1001-1', 0, 'Tess Tech'], ['1001-2', 1, 'Tess Tech'], ['1001-3', 1, 'Tess Tech'], ['1002-1', 0, 'Ada Byron'], ['1003-1', 0, 'Omar Former'],
    ]);
    expect(byId('ticket_comments', '1002-1')).toMatchObject({
      author_package_record_id: 'contacts-31', author_organization: 'Northwind Example', body: 'Thanks! <ada@northwind.example>',
    });
    expect(byId('ticket_comments', '1001-3').body).toBe('Closed');
    expect(byId('ticket_comments', '1003-1').body).toBe('Quota raised\n\nPlease retry');
    expect(diagnostics.filter((item) => item.code === 'HALO_RICH_TEXT_FLATTENED').map((item) => item.params.feed).sort()).toEqual(['Actions.csv', 'Tickets.csv']);
  });

  it.each(['', 'maybe'])('treats an action with visibility "%s" as internal and says so', async (hidden) => {
    const { byId, diagnostics } = await convert({ 'Actions.csv': await append('Actions.csv', `1003,2,2026-06-04T09:00:00Z,Password is swordfish,Note,${hidden},Omar,0,8,8,,,,`) });
    expect(byId('ticket_comments', '1003-2').is_internal).toBe(1);
    expect(diagnostics).toContainEqual(expect.objectContaining({ code: 'HALO_VISIBILITY_UNKNOWN', sourceRow: 7, params: expect.objectContaining({ feed: 'Actions.csv' }) }));
  });

  it('takes time from actions: the visit when it spans the time, else the action', async () => {
    const { tables } = await convert({ 'Actions.csv': await append('Actions.csv',
      // Open for two days with one hour logged.
      '1003,2,2026-06-05T16:00:00Z,On site,Visit,false,Omar,0,8,8,1,true,2026-06-03T09:00:00Z,2026-06-05T16:00:00Z') });
    expect(tables.time_entries).toMatchObject([
      { source_record_id: '1001-1', duration_minutes: 15, billable: 1, starts_at: '2026-01-05T09:30:00Z', ends_at: '2026-01-05T09:45:00.000Z',
        technician_email: 'tess@msp.example', technician_external_identifier: '7', technician_name: 'Tess Tech', ticket_package_record_id: 'tickets-1001' },
      { source_record_id: '1001-2', duration_minutes: 90, starts_at: '2026-01-06T08:30:00Z', ends_at: '2026-01-06T10:00:00.000Z' },
      { source_record_id: '1003-1', duration_minutes: 30, billable: 0, technician_email: 'omar@msp.example' },
      { source_record_id: '1003-2', duration_minutes: 60, starts_at: '2026-06-05T16:00:00Z', ends_at: '2026-06-05T17:00:00.000Z' },
    ]);
  });

  it('maps assets by their key field names', async () => {
    const { byId } = await convert();
    expect(byId('assets', '41')).toMatchObject({
      name: 'NW-LAP-1', asset_tag: 'AT-041', serial_number: 'SN-41', model: 'X1 Gen 9', manufacturer: 'Contoso', asset_type_name: 'Laptop',
      purchase_date: '2025-03-01', warranty_ends_on: '2028-02-29', organization_package_record_id: 'organizations-12',
    });
    expect(byId('assets', '42').name).toBe('AT-042');
  });

  it('carries the asset status, and never an inactive asset under an active name', async () => {
    const { byId } = await convert({ 'Assets.csv': await append('Assets.csv',
      '43,12,21,AT-043,Laptop,,,,,,,,,,,,true,', '44,12,21,AT-044,Laptop,,,,,,,,,,,,false,') });
    const status = (id: string) => [byId('assets', id).status, JSON.parse(byId('assets', id).extension_json ?? '{}').status_kind];
    expect(status('41')).toEqual(['Active', undefined]);
    expect(status('42')).toEqual(['Active (inactive)', 'archived']);
    expect(status('43')).toEqual(['Inactive', 'archived']);
    expect(status('44')).toEqual([null, undefined]);
  });

  it('reports inactive clients, sites and users, which import as active', async () => {
    const { byId, diagnostics } = await convert({ 'Users.csv': await append('Users.csv',
      '34,12,21,Left One,Left,One,,one@northwind.example,,,,,true,', '35,12,21,Left Two,Left,Two,,two@northwind.example,,,,,true,') });
    expect(JSON.parse(byId('organizations', '13').extension_json).inactive).toBe('true');
    expect(diagnostics.filter((item) => item.code === 'HALO_INACTIVE_AS_ACTIVE').map((item) => [item.entityType, item.params])).toEqual([
      ['organizations', { feed: 'Clients.csv', count: 1 }], ['contacts', { feed: 'Users.csv', count: 2 }],
    ]);
    expect(haloPsaDescriptor.knownOmissions.join(' ')).toMatch(/inactive state of clients, sites and users/i);
  });

  it('carries costs, prices and supplier offers, and records an assumed currency', async () => {
    const { byId } = await convert();
    expect(byId('products', '51')).toMatchObject({ cost_minor: 12050, sku: null, category_name: 'Network' });
    expect(JSON.parse(byId('products', '51').extension_json)).toEqual({ __assumed_currency: 'USD' });
    expect(byId('products', '52')).toMatchObject({ cost_minor: 525, cost_currency: 'GBP' });
    expect(byId('catalog_prices', '51')).toMatchObject({ rate_minor: 19999, item_kind: 'product', product_package_record_id: 'products-51' });
    expect(byId('catalog_prices', '52')).toMatchObject({ rate_minor: 800, currency: 'GBP' });
    expect(byId('vendor_products', '61')).toMatchObject({
      product_package_record_id: 'products-51', vendor_name: 'Example Distribution', vendor_sku: 'ED-CR1', unit_cost_minor: 11875, is_preferred: 1,
    });
  });

  it('maps contracts with their known cadence and reports the others', async () => {
    const { byId, diagnostics } = await convert();
    expect(byId('contracts', '71')).toMatchObject({
      name: 'NW-SUPPORT', organization_package_record_id: 'organizations-12', starts_on: '2026-01-01', ends_on: '2026-12-31', billing_frequency: 'monthly',
    });
    expect(JSON.parse(byId('contracts', '71').extension_json)).toMatchObject({ periodchargeamount: '950.5', rate_minor: '95050' });
    expect(byId('contracts', '72')).toMatchObject({ name: 'Backup only', billing_frequency: null });
    expect(diagnostics).toContainEqual(expect.objectContaining({ code: 'CSV_INVALID_BILLING_FREQUENCY', params: expect.objectContaining({ value: 'Every 6 Months' }) }));
  });

  it('keeps what AMP has no column for', async () => {
    const { tables, byId } = await convert();
    const custom = (entity: string) => tables.custom_field_values.filter((row) => row.entity_package_record_id === entity)
      .map((row) => [row.field_name, JSON.parse(row.value_json)]);
    expect(JSON.parse(byId('organizations', '12').extension_json)).toMatchObject({ ref: 'NW-1', toplevel_name: 'Managed clients' });
    expect(custom('organizations-12')).toEqual([['Service tier', 'Gold']]);
    expect(custom('tickets-1001')).toEqual(expect.arrayContaining([['team', '1st Line'], ['agent_name', 'Tess Tech'], ['tickettype_name', 'Incident'], ['Cost centre', 'OPS']]));
    expect(custom('assets-42')).toContainEqual(['Firmware', '4.2']);
  });

  it('writes external identifiers for five record types, and only for rows that were kept', async () => {
    const { tables, manifest } = await convert();
    const ids = tables.external_identifiers;
    expect([...new Set(ids.map((row) => row.entity_type))].sort()).toEqual(['assets', 'contacts', 'locations', 'organizations', 'products']);
    expect(ids).toContainEqual(expect.objectContaining({ entity_package_record_id: 'organizations-12', namespace: 'halopsa:example', value: '12' }));
    expect(ids.map((row) => row.entity_package_record_id)).not.toContain('contacts-33');
    expect(ids).toHaveLength(10);
    expect(manifest.source_system).toBe('halopsa');
  });

  it('converts without the optional files', async () => {
    const { rowCounts } = await convert({ 'Attachments.csv': null, 'Items.csv': null, 'ItemSuppliers.csv': null, 'Contracts.csv': null });
    expect(rowCounts).toMatchObject({ tickets: 3, ticket_comments: 5 });
    expect(rowCounts.products ?? 0).toBe(0);
  });

  it('names the required files that are missing', async () => {
    await expect(convert({ 'Agents.csv': null, 'Sites.csv': null })).rejects.toThrow(/Sites\.csv, Agents\.csv/);
    expect(HALOPSA_REQUIRED_FILES).toHaveLength(7);
  });

  it('accepts files with a header and no rows', async () => {
    const empty = Object.fromEntries(HALOPSA_FILES.filter((file) => file.feed !== 'Clients').map((file) => [file.fileName, `${file.columns.join(',')}\n`]));
    expect((await convert(empty)).rowCounts).toMatchObject({ organizations: 2, tickets: 0 });
  });

  it('turns malformed rows and missing records into diagnostics, and still validates', async () => {
    const { tables, byId, diagnostics } = await convert({
      'Sites.csv': await append('Sites.csv', '23,999,Orphan site,,,,,,,,,,false,'),
      'Users.csv': await append('Users.csv', '34,12,23,Site Orphan,Site,Orphan,,site@northwind.example,,,,,false,'),
      'Tickets.csv': await append('Tickets.csv',
        '1004,999,21,888,Gone,Left behind,x,New,Low,,,,,2026-02-30T09:00:00Z,yesterday,,Incident,,,',
        ',12,21,31,Ada,No id,x,New,Low,,,,,2026-01-01T09:00:00Z,,,Incident,,,'),
      'Actions.csv': await append('Actions.csv',
        '7777,1,2026-01-01T09:00:00Z,Other ticket,Note,false,Tess,0,7,7,1,true,,',
        '1003,9,2026-01-01T09:00:00Z,Bad time,Note,false,Tess,0,7,7,soon,true,,'),
      'ItemSuppliers.csv': await append('ItemSuppliers.csv', '63,555,Example Distribution,X,1,USD,false'),
      'Contracts.csv': await append('Contracts.csv', '73,12,Backwards,,,Active,2026-05-01T00:00:00,2026-01-01T00:00:00,Monthly,1,,,',
        '74,999,No client,,,Active,,,Monthly,1,,,'),
    });
    expect(tables.locations).toHaveLength(2);
    expect(byId('contacts', '34')).toMatchObject({ organization_package_record_id: 'organizations-12', location_package_record_id: null });
    expect(byId('tickets', '1004')).toMatchObject({ organization_package_record_id: null, requester_package_record_id: null, created_at: null });
    expect(tables.tickets).toHaveLength(4);
    expect(tables.ticket_comments.map((row) => row.source_record_id)).not.toContain('7777-1');
    expect(tables.time_entries.map((row) => row.source_record_id)).not.toContain('7777-1');
    expect(tables.vendor_products).toHaveLength(2);
    expect(byId('contracts', '73')).toMatchObject({ starts_on: '2026-05-01', ends_on: null });
    expect(tables.contracts).toHaveLength(3);
    const found = (code: string, params: Record<string, unknown>) => expect(diagnostics)
      .toContainEqual(expect.objectContaining({ code, params: expect.objectContaining(params) }));
    found('HALO_REFERENCE_MISSING', { feed: 'Sites.csv', column: 'client_id', value: '999', record: '23' });
    found('HALO_REFERENCE_MISSING', { feed: 'Tickets.csv', column: 'user_id', value: '888' });
    found('HALO_REFERENCE_MISSING', { feed: 'Actions.csv', column: 'ticket_id', value: '7777' });
    found('HALO_REFERENCE_MISSING', { feed: 'ItemSuppliers.csv', column: 'item_id', value: '555' });
    found('HALO_INVALID_DATE', { feed: 'Tickets.csv', column: 'dateoccurred' });
    found('HALO_INVALID_DATE', { feed: 'Tickets.csv', column: 'last_update', value: 'yesterday' });
    found('HALO_INVALID_DATE', { feed: 'Contracts.csv', column: 'end_date' });
    found('CSV_INVALID_NUMBER', { feed: 'Actions.csv', column: 'timetaken' });
    expect(diagnostics).toContainEqual(expect.objectContaining({ code: 'CSV_MISSING_REQUIRED', sourceRow: 6, params: expect.objectContaining({ feed: 'Tickets.csv', columns: 'id' }) }));
  });

  it('reports the row in the file, not the row among those that had time', async () => {
    const { diagnostics } = await convert({ 'Actions.csv': await append('Actions.csv', '1003,2,,No date,Note,false,Omar,0,8,8,1,true,,') });
    expect(diagnostics).toContainEqual(expect.objectContaining({ code: 'CSV_MISSING_REQUIRED', entityType: 'time_entries', sourceRow: 7 }));
  });

  it('drops an amount rather than guess its currency', async () => {
    const { byId, diagnostics } = await convert({}, null);
    expect(byId('products', '51').cost_minor).toBeNull();
    expect(byId('products', '52').cost_minor).toBe(525);
    expect(diagnostics).toContainEqual(expect.objectContaining({ code: 'CSV_MISSING_CURRENCY' }));
  });
});
