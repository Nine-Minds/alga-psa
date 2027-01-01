import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AmpSqliteReader, checkProducerConformance } from '@alga-psa/migration-sdk';
import { listConnectors } from '../src/index';
import { connectwisePsaCsvConnector, connectwisePsaCsvDescriptor } from '../src/connectwise/index';

const fixturesDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'connectwise');

const RFC3339_SECONDS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

const EXPECTED_COUNTS = {
  organizations: 3,
  locations: 4,
  contacts: 5,
  tickets: 6,
  ticket_comments: 8,
  assets: 5,
};

let workDir: string;

beforeAll(async () => {
  workDir = await mkdtemp(join(tmpdir(), 'amp-connectwise-test-'));
});

afterAll(async () => {
  await rm(workDir, { recursive: true, force: true });
});

describe('connectwise-psa-csv', () => {
  it('is discoverable through the connector registry', () => {
    const names = listConnectors().map((connector) => connector.descriptor.name);
    expect(names).toContain('connectwise-psa-csv');
  });

  it('documents omissions and prerequisites', () => {
    const omissions = connectwisePsaCsvDescriptor.knownOmissions.join(' ');
    expect(omissions).toMatch(/time entries/i);
    expect(omissions).toMatch(/agreements/i);
    expect(omissions).toMatch(/invoices/i);
    expect(omissions).toMatch(/attachments/i);
    expect(connectwisePsaCsvDescriptor.prerequisites.join(' ')).toMatch(/CSV export/i);
    expect(Object.keys(connectwisePsaCsvDescriptor.entityCoverage).sort()).toEqual(
      [...Object.keys(EXPECTED_COUNTS), 'products', 'contracts', 'time_entries', 'catalog_prices'].sort()
    );
  });

  it('projects products, prices, agreements, ticket work and file exclusions with stable IDs', async () => {
    const inputDir = join(workDir, 'expanded');
    await cp(fixturesDir, inputDir, { recursive: true });
    await writeFile(join(inputDir, 'products.csv'), 'IV_Item_RecID,Item_ID,Description,Unit_Cost,Unit_Price,Description,Unit_Price\n1,R-1,Router,5.20,13.40,Other label,99.00\n');
    await writeFile(join(inputDir, 'agreements.csv'), 'AGR_Header_RecID,Company_RecID,AGR_Name,Date_Start,Billing_Frequency,Rate,Hour_Limit\n2,101,Support,1/1/2025,Yearly,20.25,30\n5,101,Backup,1/1/2025,Semi-Annual,,\n');
    await writeFile(join(inputDir, 'time_entries.csv'), 'Time_RecID,SR_Service_RecID,Member_RecID,Member_Email,Member_Name,Time_Start_UTC,Hours_Actual,Billable_Flag\n3,401,42,a@example.org,Ada,1/5/2026 10:00,1.25,Y\n');
    await writeFile(join(inputDir, 'attachments.csv'), 'Doc_Attach_RecID,SR_Service_RecID,File_Name,File_Size\n4,401,result.txt,128\n');
    const hashes = [];
    for (const pass of [1, 2]) {
      const outputPath = join(workDir, `expanded-${pass}.amp`);
      const result = await connectwisePsaCsvConnector.produce({ inputDir, outputPath, namespace: 'example', defaultCurrency: 'USD' });
      hashes.push(result.manifest.content_sha256);
      const reader = new AmpSqliteReader(outputPath);
      try {
        expect(reader.allRows('products')[0]).toMatchObject({ sku: 'R-1', name: 'Router', cost_minor: 520 });
        expect(reader.allRows('catalog_prices')[0]).toMatchObject({ product_package_record_id: 'products-1', rate_minor: 1340 });
        const agreement = reader.allRows('contracts')[0];
        expect(agreement).toMatchObject({ organization_package_record_id: 'organizations-101', starts_on: '2025-01-01', billing_frequency: 'annually' });
        expect(JSON.parse(String(agreement.extension_json))).toMatchObject({ rate_minor: '2025', Hour_Limit: '30', __billing_frequency_text: 'Yearly' });
        const unsupported = reader.allRows('contracts')[1];
        expect(unsupported.billing_frequency).toBeNull();
        expect(JSON.parse(String(unsupported.extension_json))).toEqual({ __billing_frequency_text: 'Semi-Annual' });
        expect(result.diagnostics).toContainEqual(expect.objectContaining({
          code: 'CSV_INVALID_BILLING_FREQUENCY', params: expect.objectContaining({ column: 'Billing_Frequency', value: 'Semi-Annual' }),
        }));
        expect(reader.allRows('time_entries')[0]).toMatchObject({ ticket_package_record_id: 'tickets-401',
          technician_external_identifier: '42', technician_email: 'a@example.org', technician_name: 'Ada', duration_minutes: 75, billable: 1 });
        expect(reader.allRows('exclusions')).toMatchObject([{ entity_package_record_id: 'tickets-401',
          reason: 'attachment_unreadable', detail: expect.stringContaining('result.txt (128 bytes)') }]);
        expect(reader.rowCount('attachments')).toBe(0);
      } finally { reader.close(); }
    }
    expect(hashes[0]).toBe(hashes[1]);
  });

  it('reads hours and rates with the decimal mark of their file, and reports one with two meanings on its row', async () => {
    const inputDir = join(workDir, 'decimal-commas');
    await cp(fixturesDir, inputDir, { recursive: true });
    await writeFile(join(inputDir, 'time_entries.csv'), [
      'Time_RecID;SR_Service_RecID;Member_RecID;Time_Start_UTC;Hours_Actual',
      '1;401;42;05.01.2026 10:00;1,25', '', '2;401;42;05.01.2026 11:00;1.234', '3;401;42;05.01.2026 12:00;one',
    ].join('\n'));
    await writeFile(join(inputDir, 'agreements.csv'), 'AGR_Header_RecID;Company_RecID;AGR_Name;Rate\n1;101;Support;20,25\n2;101;Backup;1.234\n');
    const outputPath = join(workDir, 'decimal-commas.amp');
    const { diagnostics } = await connectwisePsaCsvConnector.produce({ inputDir, outputPath, namespace: 'example', defaultCurrency: 'EUR' });
    const reader = new AmpSqliteReader(outputPath);
    try {
      expect(reader.allRows('time_entries').map((row) => row.duration_minutes)).toEqual([75, null, null]);
      expect(reader.allRows('contracts').map((row) => JSON.parse(String(row.extension_json)).rate_minor)).toEqual(['2025', undefined]);
    } finally { reader.close(); }
    expect(diagnostics?.filter(({ code }) => /AMBIGUOUS|INVALID/.test(code)).map(({ code, sourceRow, params }: any) => [code, sourceRow, params?.feed, params?.column])).toEqual(
      expect.arrayContaining([
        ['CSV_AMBIGUOUS_VALUE', 4, 'time_entries.csv', 'Hours_Actual'],
        ['CSV_INVALID_NUMBER', 5, 'time_entries.csv', 'Hours_Actual'],
        ['CSV_AMBIGUOUS_VALUE', 3, 'agreements.csv', 'Rate'],
      ]),
    );
  });

  it('produces a conformant package from a directory of CSV exports', async () => {
    const outputPath = join(workDir, 'connectwise.amp');
    const { manifest, rowCounts } = await connectwisePsaCsvConnector.produce({
      inputDir: fixturesDir,
      outputPath,
      namespace: 'fixture.example',
    });

    expect(rowCounts).toEqual(EXPECTED_COUNTS);
    expect(manifest.producer_name).toBe('connectwise-psa-csv');
    expect(manifest.source_system).toBe('connectwise-psa');
    expect(manifest.created_at).toMatch(RFC3339_SECONDS);

    const report = checkProducerConformance(outputPath, { expectedCounts: EXPECTED_COUNTS });
    expect(report.validation.diagnostics).toEqual([]);
    expect(report.countMismatches).toEqual([]);
    expect(report.conformant).toBe(true);

    const reader = new AmpSqliteReader(outputPath);
    try {
      const organizations = reader.allRows('organizations');
      const northwind = organizations.find(
        (row) => row.package_record_id === 'organizations-101'
      );
      expect(northwind?.name).toBe('Northwind Dental');
      expect(northwind?.external_identifier_namespace).toBe('connectwise:fixture.example');

      const tickets = reader.allRows('tickets');
      const bootTicket = tickets.find((row) => row.package_record_id === 'tickets-401');
      expect(bootTicket).toMatchObject({
        status_name: 'New',
        priority_name: 'High',
        category_name: 'Service Desk',
        organization_package_record_id: 'organizations-101',
        requester_package_record_id: 'contacts-301',
      });
      expect(bootTicket?.created_at).toBe('2026-01-05T09:30:00Z');
      expect(bootTicket?.updated_at).toBe('2026-01-05T10:15:00Z');
      // ConnectWise's service record id is the number its users quote, so it
      // travels as the source ticket number as well as the import identity.
      expect(bootTicket?.source_ticket_number).toBe('401');
      expect(tickets.every((row) => typeof row.source_ticket_number === 'string')).toBe(true);

      const onboarding = tickets.find((row) => row.package_record_id === 'tickets-404');
      expect(onboarding?.closed_at).toBe('2026-01-14T16:30:00Z');
      const posTicket = tickets.find((row) => row.package_record_id === 'tickets-405');
      expect(posTicket?.priority_name).toBe('Priority 1');

      const comments = reader.allRows('ticket_comments');
      const internalNote = comments.find(
        (row) => row.package_record_id === 'ticket_comments-502'
      );
      expect(internalNote).toMatchObject({
        ticket_package_record_id: 'tickets-401',
        is_internal: 1,
      });
      const publicNote = comments.find(
        (row) => row.package_record_id === 'ticket_comments-501'
      );
      expect(publicNote).toMatchObject({
        is_internal: 0,
        author_package_record_id: 'contacts-301',
      });
      const numericFlagNote = comments.find(
        (row) => row.package_record_id === 'ticket_comments-504'
      );
      expect(numericFlagNote?.is_internal).toBe(1);

      const assets = reader.allRows('assets');
      const workstation = assets.find((row) => row.package_record_id === 'assets-601');
      expect(workstation).toMatchObject({
        purchase_date: '2023-03-15',
        organization_package_record_id: 'organizations-101',
        asset_type_name: 'Workstation',
      });
      const nas = assets.find((row) => row.package_record_id === 'assets-604');
      expect(nas?.purchase_date).toBe('2024-05-06');

      const locations = reader.allRows('locations');
      const roastery = locations.find((row) => row.package_record_id === 'locations-204');
      expect(roastery?.organization_package_record_id).toBe('organizations-103');
    } finally {
      reader.close();
    }
  });

  it('clears excluded agreement and product references on retained tickets', async () => {
    const inputDir = join(workDir, 'ticket-links');
    await cp(fixturesDir, inputDir, { recursive: true });
    await writeFile(join(inputDir, 'service_tickets.csv'), [
      'SR_Service_RecID,Company_RecID,Contact_RecID,Summary,Detail_Description,Status_Description,Urgency,SR_Board_Name,Date_Entered_UTC,Last_Update_UTC,Date_Closed_UTC,AGR_Header_RecID,IV_Item_RecID',
      '401,101,,Router offline,,,,,,,,2,3',
    ].join('\n'));
    const outputPath = join(workDir, 'ticket-links.amp');
    const result = await connectwisePsaCsvConnector.produce({
      inputDir, outputPath, namespace: 'example', excludeRecordTypes: ['contracts', 'products', 'ticket_comments'],
    });
    expect(result.diagnostics?.filter(note => note.code === 'EXCLUDED_REFERENCE_CLEARED')).toMatchObject([
      { severity: 'warning', params: { column: 'AGR_Header_RecID', target: 'contracts' } },
      { severity: 'warning', params: { column: 'IV_Item_RecID', target: 'products' } },
    ]);
    const reader = new AmpSqliteReader(outputPath);
    try {
      expect(reader.rowCount('tickets')).toBe(1);
      expect(reader.allRows('custom_field_values').map(row => row.field_name))
        .not.toContain('AGR_Header_RecID');
    } finally { reader.close(); }
  });

  it('accepts just the core files when the ticket tree and assets are excluded', async () => {
    const inputDir = join(workDir, 'core');
    await mkdir(inputDir);
    for (const name of ['companies.csv', 'contacts.csv', 'sites.csv']) await cp(join(fixturesDir, name), join(inputDir, name));
    const result = await connectwisePsaCsvConnector.produce({
      inputDir, outputPath: join(workDir, 'core.amp'), namespace: 'fixture.example',
      excludeRecordTypes: ['tickets', 'ticket_comments', 'time_entries', 'attachments', 'assets'],
    });
    expect(result.rowCounts).toEqual({ organizations: 3, contacts: 5, locations: 4 });
  });

  it('fails fast when a required export file is missing', async () => {
    await expect(
      connectwisePsaCsvConnector.produce({
        inputDir: workDir,
        outputPath: join(workDir, 'never.amp'),
        namespace: 'fixture.example',
      })
    ).rejects.toThrow(/missing required file/);
  });

  it('keeps the package valid when rows point at records the converter skipped', async () => {
    const inputDir = join(workDir, 'skipped-references');
    await mkdir(inputDir);
    const write = (name: string, lines: string[]) => writeFile(join(inputDir, name), `${lines.join('\n')}\n`);
    await write('companies.csv', ['Company_RecID,Company_Name,Website_URL,PhoneNbr', '1,Acme,,']);
    await write('sites.csv', [
      'Site_RecID,Company_RecID,Site_Name,Address_Line1,Address_Line2,City,State_ID,Zip,Country',
      '1,1,Main,,,,,,',
    ]);
    await write('contacts.csv', [
      'Contact_RecID,Company_RecID,First_Name,Last_Name,Email,Phone,Title',
      '10,1,Ada,Lovelace,ada@example.com,,',
      '11,1,No,Email,,,',
    ]);
    await write('service_tickets.csv', [
      'SR_Service_RecID,Company_RecID,Contact_RecID,Summary,Detail_Description,Status_Description,Urgency,SR_Board_Name,Date_Entered_UTC,Last_Update_UTC,Date_Closed_UTC',
      '100,1,10,Printer jam,,,,,,,',
      '101,1,11,Requester has no email,,,,,,,',
      '102,1,10,,,,,,,,',
    ]);
    await write('ticket_notes.csv', [
      'SR_Detail_RecID,SR_Service_RecID,Contact_RecID,Detail_Notes,Internal_Flag,Date_Created_UTC',
      '1000,100,11,Author has no email,,',
      '1001,102,10,Ticket has no title,,',
      '1002,100,10,Ends with a NUL\u0000,,',
      `1003,100,10,${'é'.repeat(40000)},,`,
    ]);
    await write('configurations.csv', [
      'Config_RecID,Company_RecID,Config_Name,Config_Type,Serial_Nbr,Manufacturer_Name,Model_Nbr,Purchase_Date',
      '1,1,Laptop,,,,,',
    ]);

    const outputPath = join(workDir, 'skipped-references.amp');
    const { rowCounts, diagnostics } = await connectwisePsaCsvConnector.produce({
      inputDir,
      outputPath,
      namespace: 'skipped',
    });

    expect(rowCounts).toMatchObject({ contacts: 1, tickets: 2, ticket_comments: 3 });
    const codes = (diagnostics ?? []).map((diagnostic) => diagnostic.code);
    expect(codes.filter((code) => code === 'CSV_REFERENCE_CLEARED')).toHaveLength(2);
    expect(codes.filter((code) => code === 'CSV_REFERENCED_ROW_SKIPPED')).toHaveLength(1);
    expect(codes).not.toContain('CSV_UNRESOLVED_REFERENCE');
    expect(codes.filter((code) => code === 'CSV_TEXT_TRUNCATED')).toHaveLength(1);

    const reader = new AmpSqliteReader(outputPath);
    try {
      const tickets = reader.allRows('tickets');
      expect(tickets.find((row) => row.source_record_id === '101')?.requester_package_record_id ?? null).toBeNull();
      const comments = reader.allRows('ticket_comments');
      expect(comments.map((row) => row.source_record_id).sort()).toEqual(['1000', '1002', '1003']);
      // 80,000 bytes of two-byte characters: cut to the 64 KiB limit on a character boundary.
      expect(comments.find((row) => row.source_record_id === '1003')?.body).toBe('é'.repeat(32768));
      expect(comments.find((row) => row.source_record_id === '1000')?.author_package_record_id ?? null).toBeNull();
      expect(comments.find((row) => row.source_record_id === '1002')?.body).toBe('Ends with a NUL');
    } finally {
      reader.close();
    }
  });
});
