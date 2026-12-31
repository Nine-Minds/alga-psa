import ExcelJS from 'exceljs';
import { cp, mkdtemp, rm, writeFile, readFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AmpSqliteReader, checkProducerConformance } from '@alga-psa/migration-sdk';
import { listConnectors } from '../src/index';
import { mspManagerODataConnector, mspManagerODataDescriptor } from '../src/mspmanager/index';
import { htmlToPlainText, looksLikeHtml, odataDatePart } from '../src/mspmanager/values';

const fixturesDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'mspmanager');

/**
 * Three tickets and three contacts are exported; one ticket has no title and
 * one contact has no email, so both are skipped with a diagnostic. Comments
 * are four notes plus two responses, minus the one empty note body.
 */
const EXPECTED_COUNTS = {
  organizations: 2,
  locations: 2,
  contacts: 2,
  tickets: 2,
  ticket_comments: 5,
  assets: 2,
};

let workDir: string;

beforeAll(async () => {
  workDir = await mkdtemp(join(tmpdir(), 'amp-mspmanager-test-mc5-'));
});

afterAll(async () => {
  await rm(workDir, { recursive: true, force: true });
});

async function produce(inputDir: string, name: string) {
  const outputPath = join(workDir, `${name}.amp`);
  const produced = await mspManagerODataConnector.produce({
    inputDir,
    outputPath,
    namespace: 'fixture.example',
  });
  return { outputPath, ...produced };
}

describe('mspmanager-odata', () => {
  it('reports malformed rates without quoting source JSON or the working path', async () => {
    const inputDir = join(workDir, 'malformed-rates');
    await cp(fixturesDir, inputDir, { recursive: true });
    await writeFile(join(inputDir, 'ServiceItemRates.json'), '[{"Rate": $142.56}]');
    const error = await produce(inputDir, 'malformed-rates').catch(reason => reason);
    expect(error.message).toBe('MSP Manager feed ServiceItemRates.json is not valid JSON.');
    expect(error.message).not.toContain('142.56');
    expect(error.message).not.toContain(inputDir);
  });

  it.each(['json', 'xlsx'])('retains subsecond chronology from %s history', async (format) => {
    const inputDir = join(workDir, `fractional-history-${format}`);
    await mkdir(inputDir);
    for (const feed of ['Customers', 'Locations', 'Contacts', 'AssetsView', 'TicketsView', 'TicketsNotes', 'TicketsResponses', 'Users']) {
      const data = JSON.parse(await readFile(join(fixturesDir, `${feed}.json`), 'utf8'));
      if (feed === 'TicketsView') data.value[0].CreatedDate = '2026-03-02T14:00:00.050Z';
      if (feed === 'TicketsNotes') {
        data.value[0].CreatedDate = '2026-03-02T09:00:00.100-05:00';
        data.value[1].CreatedDate = '2026-03-02T09:00:00.900-05:00';
      }
      if (format === 'xlsx') {
        const workbook = new ExcelJS.Workbook();
        const sheet = workbook.addWorksheet(feed);
        const headers = [...new Set(data.value.flatMap((row: any) => Object.keys(row)))];
        sheet.addRow(headers);
        for (const row of data.value) sheet.addRow(headers.map(key => key === 'CreatedDate' && row[key as string]
          ? new Date(row[key as string]) : row[key as string] ?? ''));
        await workbook.xlsx.writeFile(join(inputDir, `${feed}.xlsx`));
      } else await writeFile(join(inputDir, `${feed}.json`), JSON.stringify(data));
    }
    const { outputPath } = await produce(inputDir, `fractional-history-${format}`);
    const reader = new AmpSqliteReader(outputPath);
    try {
      const ticket = reader.allRows('tickets').find(row => row.source_ticket_number === '10421')!;
      const comments = reader.allRows('ticket_comments')
        .filter(row => row.ticket_package_record_id === ticket.package_record_id)
        .sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
      expect(comments.slice(0, 2).map(row => row.created_at)).toEqual([
        '2026-03-02T14:00:00.100Z', '2026-03-02T14:00:00.900Z',
      ]);
      expect(Date.parse(String(comments[0].created_at))).toBeGreaterThan(Date.parse(String(ticket.created_at)));
      expect(checkProducerConformance(outputPath, { expectedCounts: EXPECTED_COUNTS }).conformant).toBe(true);
    } finally { reader.close(); }
  });

  it('skips an impossible offset start date instead of importing work in March', async () => {
    const inputDir = join(workDir, 'invalid-start');
    await cp(fixturesDir, inputDir, { recursive: true });
    await writeFile(join(inputDir, 'TicketTimeEntriesView.json'), JSON.stringify({ value: [{
      TicketTimeEntryId: 'work', TicketId: 'e1111111-1111-4111-8111-111111111111',
      StartTime: '2026-02-30T09:00:00-05:00', TimeActualHrs: 1,
    }] }));
    const result = await produce(inputDir, 'invalid-start');
    expect(result.rowCounts.time_entries ?? 0).toBe(0);
    expect(result.diagnostics).toContainEqual(expect.objectContaining({ code: 'MSPM_INVALID_TIMESTAMP' }));
  });

  it('uses the Users lookup and preserves customer agreements, rates and attachment omissions', async () => {
    const inputDir = join(workDir, 'expanded');
    await cp(fixturesDir, inputDir, { recursive: true });
    const TicketId = 'e1111111-1111-4111-8111-111111111111';
    const UserId = 'u1111111-1111-4111-8111-111111111111';
    const CustomerId = '11111111-1111-4111-8111-111111111111';
    for (const [feed, row] of Object.entries({
      ServiceItems: { ServiceItemId: 'agr', ServiceItemName: 'Support', CustomerId, IsActive: true,
        HourlyRate: '15.25', HourLimit: 40, RenewalPeriodName: 'Monthly', Currency: 'EUR', StartDate: '2025-01-01T00:00:00Z' },
      ServiceItemRates: { ServiceItemRateId: 'rate', RateName: 'Travel', Rate: '12.50', Currency: 'EUR' },
      TicketTimeEntriesView: { TicketTimeEntryId: 'work', TicketId, UserId, IsBilled: true,
        StartTime: '2026-02-01T12:00:00+02:00', TimeActualHrs: 1.5, Description: 'Fix' },
      TicketsAttachments: { TicketAttachmentId: 'file', TicketId, FileName: 'report.txt', Size: 200 },
    })) await writeFile(join(inputDir, feed + '.json'), JSON.stringify({ value: [row] }));
    const result = await produce(inputDir, 'expanded');
    expect((await produce(inputDir, 'repeat')).manifest.content_sha256).toBe(result.manifest.content_sha256);
    const reader = new AmpSqliteReader(result.outputPath);
    try {
      const contract = reader.allRows('contracts')[0];
      expect(contract).toMatchObject({ organization_package_record_id: 'organizations-' + CustomerId, status: 'active', starts_on: '2025-01-01', billing_frequency: 'monthly' });
      expect(JSON.parse(String(contract.extension_json))).toMatchObject({ rate_minor: '1525', HourLimit: '40', __billing_frequency_text: 'Monthly' });
      expect(reader.allRows('catalog_prices')[0]).toMatchObject({ item_kind: 'service', name: 'Travel', currency: 'EUR', rate_minor: 1250 });
      expect(reader.allRows('time_entries')[0]).toMatchObject({ ticket_package_record_id: 'tickets-' + TicketId, technician_external_identifier: UserId,
        technician_email: 'tech1@example-msp.example', technician_name: 'Alex Burke', starts_at: '2026-02-01T10:00:00Z', duration_minutes: 90, billable: 1 });
      expect(reader.allRows('exclusions')).toMatchObject([{ entity_package_record_id: 'tickets-' + TicketId,
        reason: 'attachment_unreadable', detail: expect.stringContaining('report.txt (200 bytes)') }]);
      expect(reader.rowCount('attachments')).toBe(0);
    } finally { reader.close(); }
  });

  it('is discoverable through the connector registry', () => {
    const names = listConnectors().map((connector) => connector.descriptor.name);
    expect(names).toContain('mspmanager-odata');
  });

  it('declares its omissions plainly, including never exporting credentials', () => {
    const omissions = mspManagerODataDescriptor.knownOmissions.join(' ');
    expect(omissions).toMatch(/time entries/i);
    expect(omissions).toMatch(/attachments/i);
    expect(omissions).toMatch(/knowledge base/i);
    expect(omissions).toMatch(/password|credential/i);
    expect(omissions).toMatch(/service items/i);
    expect(omissions).toMatch(/invoices/i);
    expect(omissions).toMatch(/projects/i);
    expect(omissions).toMatch(/queues/i);
    expect(mspManagerODataDescriptor.prerequisites.join(' ')).toMatch(/Read data via Public API/i);
    expect(Object.keys(mspManagerODataDescriptor.entityCoverage).sort()).toEqual(
      [...Object.keys(EXPECTED_COUNTS), 'contracts', 'time_entries', 'catalog_prices'].sort()
    );
  });

  it('produces a conformant package from a directory of OData JSON dumps', async () => {
    const { outputPath, manifest, rowCounts } = await produce(fixturesDir, 'json');

    expect(rowCounts).toEqual(EXPECTED_COUNTS);
    expect(manifest.producer_name).toBe('mspmanager-odata');
    expect(manifest.source_system).toBe('nable-msp-manager');

    const report = checkProducerConformance(outputPath, { expectedCounts: EXPECTED_COUNTS });
    expect(report.validation.diagnostics).toEqual([]);
    expect(report.conformant).toBe(true);
  });

  it('matches a UserId-only author through an exported user email to a contact', async () => {
    const inputDir = join(workDir, 'user-contact');
    await mkdir(inputDir);
    for (const feed of ['Customers', 'Locations', 'Contacts', 'AssetsView', 'TicketsView', 'TicketsNotes', 'TicketsResponses', 'Users']) {
      const data = JSON.parse(await readFile(join(fixturesDir, `${feed}.json`), 'utf8'));
      if (feed === 'Users') data.value.push({ UserId: 'contact-user', EmailAddress: 'DANA.REYES@northwind-dental.example', DisplayName: 'Lookup identity' });
      if (feed === 'TicketsNotes') { data.value[1].UserId = 'contact-user'; data.value[1].FromAddress = null; }
      await writeFile(join(inputDir, `${feed}.json`), JSON.stringify(data));
    }
    const { outputPath } = await produce(inputDir, 'user-contact');
    const reader = new AmpSqliteReader(outputPath);
    try {
      const note = reader.allRows('ticket_comments').find((row) => row.body === 'It did it again this morning, around 8:40.');
      expect(note?.author_package_record_id).toBe('contacts-c1111111-1111-4111-8111-111111111111');
      expect(note?.author_name).toBe('Dana Reyes');
      expect(reader.allRows('contacts')).toHaveLength(2);
    } finally { reader.close(); }
  });

  it.each([
    ['sender', false], ['sender', true],
    ['user', false], ['user', true],
    ['sender-with-unique-user', false], ['sender-with-unique-user', true],
  ] as const)('keeps text authors for ambiguous %s emails (reversed contacts: %s)', async (source, reverse) => {
    const name = `ambiguous-${source}-${reverse}`;
    const inputDir = join(workDir, name);
    await mkdir(inputDir);
    for (const feed of ['Customers', 'Locations', 'Contacts', 'AssetsView', 'TicketsView', 'TicketsNotes', 'TicketsResponses', 'Users']) {
      const data = JSON.parse(await readFile(join(fixturesDir, `${feed}.json`), 'utf8'));
      if (feed === 'Contacts') {
        // Distinct customers share an address; a third occurrence must not
        // restore a match after the index has marked the address ambiguous.
        data.value[0].EmailAddress = ' SHARED@example.test ';
        data.value[1].EmailAddress = 'shared@example.test';
        data.value.push({ ...data.value[0] });
        data.value[2].EmailAddress = 'unique@example.test';
        if (reverse) data.value.reverse();
      }
      if (feed === 'Users') data.value.push({
        UserId: 'ambiguous-user',
        EmailAddress: source === 'sender-with-unique-user' ? 'unique@example.test' : 'shared@example.test',
        DisplayName: 'Recorded Writer',
      });
      if (feed === 'TicketsResponses') {
        data.value[1].FromAddress = source === 'user' ? null : 'Shared@EXAMPLE.test';
        data.value[1].UserId = source === 'sender' ? null : 'ambiguous-user';
        data.value[1].FromDisplay = 'Recorded Sender';
      }
      await writeFile(join(inputDir, `${feed}.json`), JSON.stringify(data));
    }
    const { outputPath } = await produce(inputDir, name);
    const reader = new AmpSqliteReader(outputPath);
    try {
      const response = reader.allRows('ticket_comments').find(row => String(row.body).startsWith('Thanks for the report'));
      expect(response).toMatchObject({
        author_package_record_id: null,
        author_name: source === 'sender' ? 'Recorded Sender' : 'Recorded Writer',
        is_internal: 0,
        created_at: '2026-04-18T13:30:00Z',
      });
      expect(reader.allRows('tickets').find(row => row.package_record_id === response?.ticket_package_record_id)
        ?.source_ticket_number).toBe('10488');
    } finally { reader.close(); }
  });

  it('names the customer an unmatched sender wrote from, and only on their own domain', async () => {
    const inputDir = join(workDir, 'author-organization');
    await mkdir(inputDir);
    for (const feed of ['Customers', 'Locations', 'Contacts', 'AssetsView', 'TicketsView', 'TicketsNotes', 'TicketsResponses', 'Users']) {
      const data = JSON.parse(await readFile(join(fixturesDir, `${feed}.json`), 'utf8'));
      if (feed === 'TicketsNotes') {
        // Nobody's contact, nobody's technician: a colleague on the customer's
        // own email domain, and an outside party on someone else's.
        data.value[1].FromAddress = 'Front.Desk@Northwind-Dental.example';
        data.value[1].FromDisplay = 'Front Desk';
        data.value.push({
          ...data.value[1],
          TicketNoteId: 'b5555555-5555-4555-8555-555555555555',
          Description: 'Our supplier says the sensor needs a firmware update.',
          FromAddress: 'rep@supplier.example',
          FromDisplay: 'Supplier Rep',
        });
      }
      await writeFile(join(inputDir, `${feed}.json`), JSON.stringify(data));
    }
    const { outputPath } = await produce(inputDir, 'author-organization');
    const reader = new AmpSqliteReader(outputPath);
    try {
      const comments = reader.allRows('ticket_comments');
      const colleague = comments.find((row) => row.body === 'It did it again this morning, around 8:40.');
      expect(colleague).toMatchObject({
        author_package_record_id: null,
        author_name: 'Front Desk',
        author_organization: 'Northwind Example Dental',
      });
      const outsider = comments.find((row) => String(row.body).startsWith('Our supplier'));
      expect(outsider).toMatchObject({ author_name: 'Supplier Rep', author_organization: null });
    } finally { reader.close(); }
  });

  it.each(['json', 'csv', 'xlsx'])('preserves customer extensions in PascalCase and camelCase %s feeds', async (format) => {
    for (const casing of ['pascal', 'camel']) {
      const name = `extensions-${format}-${casing}`;
      const inputDir = join(workDir, name);
      await mkdir(inputDir);
      for (const feed of ['Customers', 'Locations', 'Contacts', 'AssetsView', 'TicketsView', 'TicketsNotes', 'TicketsResponses', 'Users']) {
        const data = JSON.parse(await readFile(join(fixturesDir, `${feed}.json`), 'utf8'));
        if (feed !== 'Customers') {
          await writeFile(join(inputDir, `${feed}.json`), JSON.stringify(data));
          continue;
        }
        const rows = data.value.map((row: Record<string, unknown>) => Object.fromEntries(
          Object.entries(row).map(([key, value]) => [casing === 'camel' ? key[0].toLowerCase() + key.slice(1) : key, value])
        ));
        if (format === 'json') await writeFile(join(inputDir, `${feed}.json`), JSON.stringify({ value: rows }));
        else {
          const workbook = new ExcelJS.Workbook();
          const sheet = workbook.addWorksheet(feed);
          const headers = Object.keys(rows[0]);
          sheet.addRow(headers);
          for (const row of rows) sheet.addRow(headers.map(key => row[key] ?? ''));
          if (format === 'csv') await workbook.csv.writeFile(join(inputDir, `${feed}.csv`));
          else await workbook.xlsx.writeFile(join(inputDir, `${feed}.xlsx`));
        }
      }
      const { outputPath } = await produce(inputDir, name);
      const reader = new AmpSqliteReader(outputPath);
      try {
        const organization = reader.allRows('organizations').find(row => row.name === 'Northwind Example Dental');
        expect(JSON.parse(String(organization?.extension_json))).toEqual({
          EmailDomain: 'northwind-dental.example', ReferenceId: 'CUST-0001', AccountingRefName: 'NW-DENTAL',
        });
        expect(reader.allRows('custom_field_values').filter(row => row.entity_type === 'organizations')).toEqual([]);
        expect(checkProducerConformance(outputPath, { expectedCounts: EXPECTED_COUNTS }).conformant).toBe(true);
      } finally { reader.close(); }
    }
  });

  it('wires customers, locations, contacts, tickets, comments and assets together', async () => {
    const { outputPath } = await produce(fixturesDir, 'wiring');
    const reader = new AmpSqliteReader(outputPath);
    try {
      const organizations = reader.allRows('organizations');
      expect(JSON.parse(organizations[0].extension_json as string)).toMatchObject({ ReferenceId: 'CUST-0001' });
      const locations = reader.allRows('locations');
      const contacts = reader.allRows('contacts');
      const tickets = reader.allRows('tickets');
      const comments = reader.allRows('ticket_comments');
      const assets = reader.allRows('assets');

      // Every reference resolves to a package_record_id inside the package.
      const organizationIds = new Set(organizations.map((row) => row.package_record_id));
      const locationIds = new Set(locations.map((row) => row.package_record_id));
      const contactIds = new Set(contacts.map((row) => row.package_record_id));
      const ticketIds = new Set(tickets.map((row) => row.package_record_id));
      for (const row of [...locations, ...assets]) {
        expect(organizationIds.has(row.organization_package_record_id)).toBe(true);
      }
      for (const row of assets) {
        expect(locationIds.has(row.location_package_record_id)).toBe(true);
      }
      for (const row of comments) {
        expect(ticketIds.has(row.ticket_package_record_id)).toBe(true);
      }

      const dental = organizations.find((row) => row.name === 'Northwind Example Dental');
      // StartDate becomes the organization's created_at, normalized to UTC.
      expect(dental?.created_at).toBe('2019-04-01T00:00:00Z');
      const logistics = organizations.find((row) => row.name === 'Riverbend Example Logistics');
      expect(logistics?.created_at).toBe('2021-11-15T05:00:00Z');

      const workstation = assets.find((row) => row.name === 'DENTAL-FRONT-01');
      expect(workstation?.asset_type_name).toBe('Workstation');
      expect(workstation?.serial_number).toBe('SN-EX-0001');
      expect(workstation?.manufacturer).toBe('ExampleCorp');
      expect(workstation?.model).toBe('EX-7000');
      expect(workstation?.purchase_date).toBe('2023-02-14');
      expect(workstation?.warranty_ends_on).toBe('2026-02-14');
      // A date-only column keeps the calendar date as written, never shifted.
      const firewall = assets.find((row) => row.name === 'DEPOT-EDGE-FW');
      expect(firewall?.purchase_date).toBe('2024-06-30');

      // Inventory columns ride along as custom field values for configuration.
      const customFields = reader.allRows('custom_field_values');
      const workstationFields = customFields
        .filter((row) => row.entity_package_record_id === workstation?.package_record_id)
        .map((row) => row.field_name);
      expect(workstationFields).not.toContain('WarrantyExpiryDate');
      expect(workstationFields).toEqual(
        expect.arrayContaining(['IpAddress', 'MacAddress', 'OperatingSystem', 'Cpu', 'RamMb'])
      );
      // A contact's second phone number is preserved rather than dropped.
      const contactFields = customFields
        .filter((row) => row.entity_type === 'contacts')
        .map((row) => row.field_name);
      expect(contactFields).toContain('PhoneMobile');

      const closed = tickets.find((row) => row.source_ticket_number === '10421');
      expect(closed?.title).toBe('Chairside workstation reboots during x-rays');
      // The tenant's own status name wins over the built-in one.
      expect(closed?.status_name).toBe('Resolved - Monitoring');
      expect(closed?.priority_name).toBe('High');
      expect(closed?.category_name).toBe('Hardware / Workstation');
      expect(closed?.created_at).toBe('2026-03-02T15:14:00Z');
      expect(closed?.closed_at).toBe('2026-03-05T22:40:00Z');
      expect(contactIds.has(closed?.requester_package_record_id as string)).toBe(true);
      // The HTML description is flattened to text, paragraph breaks kept.
      expect(closed?.description).toBe(
        'The front surgery PC restarts whenever the sensor software starts.\n\nHappens two or three times a day.'
      );

      const open = tickets.find((row) => row.source_ticket_number === '10488');
      // No custom status: the built-in name is carried.
      expect(open?.status_name).toBe('In Progress');
      // No sub issue type: the category is the issue type alone.
      expect(open?.category_name).toBe('Network');
      expect(open?.closed_at).toBeNull();

      // A note from the customer's own address is attributed to the contact,
      // and carries the customer that contact belongs to, so the attribution
      // survives even if the contact itself cannot be imported.
      const customerNote = comments.find((row) => row.body === 'It did it again this morning, around 8:40.');
      expect(customerNote?.author_package_record_id).toBe('contacts-c1111111-1111-4111-8111-111111111111');
      expect(customerNote?.author_name).toBe('Dana Reyes');
      expect(customerNote?.author_organization).toBe('Northwind Example Dental');
      expect(customerNote?.is_internal).toBe(0);
      expect(customerNote?.created_at).toBe('2026-03-03T14:45:00Z');

      // A technician's private note keeps their name as text, with no contact.
      // No feed states who a technician works for, so the connector claims no
      // organization for them rather than guessing one.
      const techNote = comments.find((row) => row.body === 'Replaced the PSU. Watching for 48 hours before closing.');
      expect(techNote?.is_internal).toBe(1);
      expect(techNote?.author_package_record_id).toBeNull();
      expect(techNote?.author_name).toBe('Alex Burke');
      expect(techNote?.author_organization).toBeNull();

      // A response is what the customer saw, so it is never internal, and its
      // HTML entities are decoded.
      const response = comments.find((row) => String(row.body).startsWith('We’ve swapped'));
      expect(response?.is_internal).toBe(0);
      expect(response?.body).toBe('We’ve swapped the power supply & will keep an eye on it.');
      expect(response?.author_name).toBe('Alex Burke');

      // A user absent from the Users feed falls back to the sender display name.
      const dispatch = comments.find((row) => String(row.body).startsWith('Thanks for the report'));
      expect(dispatch?.author_name).toBe('Dispatch Desk');
    } finally {
      reader.close();
    }
  });

  it('records a skipped-row diagnostic for a ticket with no title and a contact with no email', async () => {
    const { outputPath } = await produce(fixturesDir, 'diagnostics');
    const reader = new AmpSqliteReader(outputPath);
    try {
      const diagnostics = reader.allRows('package_diagnostics');
      const skipped = diagnostics.filter((row) => row.code === 'CSV_MISSING_REQUIRED');
      expect(skipped.length).toBeGreaterThanOrEqual(2);
      expect(skipped.map((row) => row.entity_type)).toEqual(
        expect.arrayContaining(['tickets', 'contacts'])
      );
      expect(skipped.some((row) => String(row.message).includes('title'))).toBe(true);
      expect(skipped.some((row) => String(row.message).includes('email'))).toBe(true);
      // Rich text is flagged once per feed, so an operator knows formatting went.
      expect(diagnostics.some((row) => row.code === 'MSPM_RICH_TEXT_FLATTENED')).toBe(true);
    } finally {
      reader.close();
    }
  });

  it('reads the same feeds saved as CSV from Excel, with any header casing', async () => {
    const csvDir = join(workDir, 'csv-dump');
    await mkdir(csvDir, { recursive: true });
    for (const feed of ['Customers', 'Locations', 'Contacts', 'AssetsView', 'TicketsView', 'TicketsNotes', 'TicketsResponses', 'Users']) {
      const payload = JSON.parse(await readFile(join(fixturesDir, `${feed}.json`), 'utf8')) as {
        value: Array<Record<string, unknown>>;
      };
      const headers = [...new Set(payload.value.flatMap((row) => Object.keys(row)))];
      // Excel exports rarely match the OData casing; the reader re-spells them.
      const csvHeaders = headers.map((header) => header.replace(/([a-z])([A-Z])/g, '$1 $2'));
      const cell = (value: unknown): string => {
        const text = value === null || value === undefined ? '' : typeof value === 'object' ? JSON.stringify(value) : String(value);
        return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
      };
      const lines = [
        csvHeaders.join(','),
        ...payload.value.map((row) => headers.map((header) => cell(row[header])).join(',')),
      ];
      await writeFile(join(csvDir, `${feed.toUpperCase()}.CSV`), `${lines.join('\n')}\n`, 'utf8');
    }

    const { outputPath, rowCounts } = await produce(csvDir, 'csv');
    expect(rowCounts).toEqual(EXPECTED_COUNTS);
    const report = checkProducerConformance(outputPath, { expectedCounts: EXPECTED_COUNTS });
    expect(report.validation.diagnostics).toEqual([]);

    const reader = new AmpSqliteReader(outputPath);
    try {
      const tickets = reader.allRows('tickets');
      expect(tickets.map((row) => row.source_ticket_number).sort()).toEqual(['10421', '10488']);
    } finally {
      reader.close();
    }
  });

  it('reads mixed-case JSON filenames and rejects ambiguous feed exports', async () => {
    const inputDir = join(workDir, 'mixed-case');
    await mkdir(inputDir);
    for (const feed of ['Customers', 'Locations', 'Contacts', 'AssetsView', 'TicketsView', 'TicketsNotes', 'TicketsResponses', 'Users']) {
      await writeFile(join(inputDir, `${feed.toUpperCase()}.JsOn`), await readFile(join(fixturesDir, `${feed}.json`)));
    }
    expect((await produce(inputDir, 'mixed-case')).rowCounts).toEqual(EXPECTED_COUNTS);
    await writeFile(join(inputDir, 'customers.csv'), 'CustomerId,CustomerName\n');
    await expect(produce(inputDir, 'duplicates')).rejects.toThrow(/Customers has duplicate files.*Keep one export per feed/);
  });

  /** The Excel route: every feed pulled into one workbook, one worksheet each. */
  async function writeWorkbook(dir: string, options: { sheetName?: (feed: string, index: number) => string; omit?: string | string[]; extraSheet?: boolean; extraSheets?: Record<string, string[]> } = {}) {
    await mkdir(dir, { recursive: true });
    const workbook = new ExcelJS.Workbook();
    if (options.extraSheet) workbook.addWorksheet('Summary').addRows([['CustomerId', 'Total'], ['n/a', 3]]);
    // Reverse order, so nothing depends on sheet position.
    const feeds = ['Users', 'TicketsResponses', 'TicketsNotes', 'TicketsView', 'AssetsView', 'Contacts', 'Locations', 'Customers'];
    for (const [index, feed] of feeds.entries()) {
      if ([options.omit].flat().includes(feed)) continue;
      const payload = JSON.parse(await readFile(join(fixturesDir, `${feed}.json`), 'utf8')) as { value: Array<Record<string, unknown>> };
      const headers = [...new Set(payload.value.flatMap((row) => Object.keys(row)))];
      const sheet = workbook.addWorksheet(options.sheetName ? options.sheetName(feed, index) : feed);
      sheet.addRow(headers.map((header) => header.replace(/([a-z])([A-Z])/g, '$1 $2')));
      for (const row of payload.value) {
        sheet.addRow(headers.map((header) => {
          const value = row[header];
          return value === null || value === undefined ? '' : typeof value === 'object' ? JSON.stringify(value) : String(value);
        }));
      }
    }
    for (const [name, headers] of Object.entries(options.extraSheets ?? {})) {
      workbook.addWorksheet(name).addRows([headers, headers.map(() => 'x')]);
    }
    await workbook.xlsx.writeFile(join(dir, 'mspmanagerdata1.xlsx'));
  }

  it('allows omitted worksheets and ignores present worksheets for excluded types', async () => {
    const inputDir = join(workDir, 'selected-workbook');
    await writeWorkbook(inputDir, { omit: ['AssetsView', 'TicketsNotes'] });
    const result = await mspManagerODataConnector.produce({
      inputDir, outputPath: join(workDir, 'selected-workbook.amp'), namespace: 'fixture.example',
      excludeRecordTypes: ['assets', 'ticket_comments'],
    });
    expect(result.rowCounts).toEqual({ organizations: 2, contacts: 2, locations: 2, tickets: 2 });
  });

  it('reads times and rates with the decimal mark of their file, and reports one with two meanings once, on its row', async () => {
    const inputDir = join(workDir, 'decimal-commas');
    await cp(fixturesDir, inputDir, { recursive: true });
    const TicketId = 'e1111111-1111-4111-8111-111111111111';
    await writeFile(join(inputDir, 'TicketTimeEntriesView.csv'), [
      'TicketTimeEntryId;TicketId;UserId;StartTime;EndTime;TimeActualHrs;TimeActual',
      `1;${TicketId};u;2026-03-02T15:00:00Z;2026-03-02T17:00:00Z;1,25;75`, '',
      `2;${TicketId};u;2026-03-02T15:00:00Z;2026-03-02T17:00:00Z;1.234;75`,
      `3;${TicketId};u;2026-03-02T15:00:00Z;2026-03-02T17:00:00Z;;90,0`,
      `4;${TicketId};u;2026-03-02T15:00:00Z;2026-03-02T17:00:00Z;;`,
    ].join('\n'));
    await writeFile(join(inputDir, 'ServiceItems.csv'), [
      'ServiceItemId;ServiceItemName;CustomerId;IsActive;HourlyRate;Currency',
      'a;Support;11111111-1111-4111-8111-111111111111;true;15,25;EUR',
      'b;Backup;11111111-1111-4111-8111-111111111111;true;1.234;EUR',
    ].join('\n'));
    const result = await produce(inputDir, 'decimal-commas');
    const reader = new AmpSqliteReader(result.outputPath);
    try {
      expect(reader.allRows('time_entries').map((row) => row.duration_minutes)).toEqual([75, null, 90, 120]);
      expect(reader.allRows('contracts').map((row) => JSON.parse(String(row.extension_json)).rate_minor)).toEqual(['1525', undefined]);
    } finally { reader.close(); }
    expect(result.diagnostics?.filter(({ code }) => code === 'CSV_AMBIGUOUS_VALUE').map(({ sourceRow, params }: any) => [params?.feed, params?.column, sourceRow]).sort()).toEqual([
      ['ServiceItems.csv', 'HourlyRate', 3], ['TicketTimeEntriesView.csv', 'TimeActualHrs', 4],
    ]);
  });

  it('counts cleared links per column so they cannot hide a skipped row', async () => {
    const inputDir = join(workDir, 'many-links');
    await writeWorkbook(inputDir, { omit: ['TicketsView', 'AssetsView', 'TicketsNotes', 'TicketsResponses'] });
    await writeFile(join(inputDir, 'TicketsView.csv'), [
      'TicketId,CustomerId,TicketTitle',
      'ticket,11111111-1111-4111-8111-111111111111,Printer jam',
    ].join('\n'));
    const rows = Array.from({ length: 1000 }, (_, index) =>
      `time-${index},ticket,user,${index === 999 ? '2026-02-30T09:00:00+00:00' : '2026-03-02T15:00:00Z'},1,agreement,${index < 600 ? 'rate' : ''}`);
    await writeFile(join(inputDir, 'TicketTimeEntriesView.csv'), [
      'TicketTimeEntryId,TicketId,UserId,StartTime,TimeActualHrs,ServiceItemId,ServiceItemRateId', ...rows,
    ].join('\n'));
    const outputPath = join(workDir, 'many-links.amp');
    const result = await mspManagerODataConnector.produce({
      inputDir, outputPath, namespace: 'fixture.example',
      excludeRecordTypes: ['assets', 'contracts', 'attachments', 'ticket_comments'],
    });
    expect(result.rowCounts.time_entries).toBe(999);
    const cleared = result.diagnostics?.filter(note => note.code === 'EXCLUDED_REFERENCE_CLEARED');
    expect(cleared).toHaveLength(2);
    expect(cleared).toMatchObject([
      { severity: 'warning', params: { column: 'ServiceItemId', target: 'contracts', count: 1000 } },
      { severity: 'warning', params: { column: 'ServiceItemRateId', target: 'contracts', count: 600 } },
    ]);
    for (const note of cleared ?? []) expect(note).not.toHaveProperty('sourceRow');
    const reader = new AmpSqliteReader(outputPath);
    try {
      const stored = reader.allRows('package_diagnostics');
      expect(stored.map(row => row.code)).toContain('MSPM_INVALID_TIMESTAMP');
      expect(stored.map(row => row.code)).not.toContain('CSV_DIAGNOSTICS_TRUNCATED');
      expect(stored.filter(row => row.code === 'EXCLUDED_REFERENCE_CLEARED').map(row => row.message))
        .toEqual([expect.stringContaining('1000 row(s)'), expect.stringContaining('600 row(s)')]);
    } finally { reader.close(); }
  });

  it('clears excluded links across spreadsheet spellings without losing unrelated custom fields', async () => {
    const inputDir = join(workDir, 'link-headers');
    await writeWorkbook(inputDir, { omit: ['TicketsView', 'AssetsView', 'TicketsNotes', 'TicketsResponses'] });
    await writeFile(join(inputDir, 'TicketsView.csv'), [
      'TicketId,CustomerId,TicketTitle,Asset ID,ASSETID,Asset Label,ServiceItemId,Service Item Rate Id',
      'ticket,11111111-1111-4111-8111-111111111111,Printer jam,asset-a,asset-b,Printer,agreement,rate',
    ].join('\n'));
    await writeFile(join(inputDir, 'TicketTimeEntriesView.csv'), [
      'TicketTimeEntryId,TicketId,UserId,StartTime,TimeActualHrs,Service Item ID,ServiceItemRateID,service_item-rate_id',
      'time,ticket,u1111111-1111-4111-8111-111111111111,2026-03-02T15:00:00Z,1,contract,rate-a,rate-b',
    ].join('\n'));
    const outputPath = join(workDir, 'link-headers.amp');
    const result = await mspManagerODataConnector.produce({
      inputDir, outputPath, namespace: 'fixture.example', excludeRecordTypes: ['assets', 'contracts', 'ticket_comments'],
    });
    expect(result.rowCounts).toMatchObject({ tickets: 1, time_entries: 1 });
    const columns = ['Asset ID', 'ASSETID', 'ServiceItemId', 'Service Item Rate Id', 'Service Item ID', 'ServiceItemRateID', 'service_item-rate_id'];
    expect(result.diagnostics?.filter(note => note.code === 'EXCLUDED_REFERENCE_CLEARED')).toMatchObject(
      columns.map(column => ({ severity: 'warning', params: { column } })),
    );
    expect(result.diagnostics?.filter(note => note.code === 'CSV_UNMAPPED_COLUMN'
      && columns.some(column => note.message.includes(`"${column}"`)))).toEqual([]);
    const reader = new AmpSqliteReader(outputPath);
    try {
      const names = reader.allRows('custom_field_values').map(row => row.field_name);
      expect(names).toContain('Asset Label');
      expect(names.filter(name => columns.includes(String(name)))).toEqual([]);
    } finally {
      reader.close();
    }
  });

  it.each(['single-feed', 'combined'])('uses the last repeated Excel cell in a %s workbook', async (layout) => {
    const dir = join(workDir, `repeated-${layout}`);
    await writeWorkbook(dir);
    const path = join(dir, 'mspmanagerdata1.xlsx');
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.readFile(path);
    const customers = workbook.getWorksheet('Customers')!;
    const headers = customers.getRow(1);
    const nameColumn = headers.values instanceof Array ? headers.values.indexOf('Customer Name') : -1;
    expect(nameColumn).toBeGreaterThan(0);
    const duplicate = headers.cellCount + 1;
    headers.getCell(duplicate).value = 'Customer Name';
    customers.eachRow((row, index) => {
      if (index === 1) return;
      row.getCell(nameColumn).value = `First customer ${index}`;
      row.getCell(duplicate).value = `Last customer ${index}`;
    });
    if (layout === 'combined') {
      await workbook.xlsx.writeFile(path);
    } else {
      await cp(fixturesDir, dir, { recursive: true });
      await rm(path);
      await rm(join(dir, 'Customers.json'));
      const feedWorkbook = new ExcelJS.Workbook();
      const feedSheet = feedWorkbook.addWorksheet('Customers');
      customers.eachRow((row) => {
        const cells = Array.from({ length: duplicate }, (_, index) => row.getCell(index + 1).value);
        feedSheet.addRow(cells);
      });
      await feedWorkbook.xlsx.writeFile(join(dir, 'Customers.xlsx'));
    }
    const { outputPath } = await produce(dir, `repeated-${layout}`);
    const reader = new AmpSqliteReader(outputPath);
    try {
      expect(reader.allRows('organizations').map(({ name }) => name).sort()).toEqual(
        Array.from({ length: customers.actualRowCount - 1 }, (_, index) => `Last customer ${index + 2}`).sort(),
      );
    } finally {
      reader.close();
    }
  });

  it('reads all feeds from one workbook whose worksheets are named after them', async () => {
    const dir = join(workDir, 'workbook-named');
    await writeWorkbook(dir, { sheetName: (feed) => feed.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase() });
    const { outputPath, rowCounts } = await produce(dir, 'workbook-named');
    expect(rowCounts).toEqual(EXPECTED_COUNTS);
    expect(checkProducerConformance(outputPath, { expectedCounts: EXPECTED_COUNTS }).validation.diagnostics).toEqual([]);
  });

  it('recognizes feeds by their columns when worksheets have generic names, ignoring unrelated sheets', async () => {
    const dir = join(workDir, 'workbook-generic');
    await writeWorkbook(dir, { sheetName: (_feed, index) => `Sheet${index + 1}`, extraSheet: true });
    const { outputPath, rowCounts } = await produce(dir, 'workbook-generic');
    expect(rowCounts).toEqual(EXPECTED_COUNTS);
    const reader = new AmpSqliteReader(outputPath);
    try {
      expect(reader.allRows('tickets').map((row) => row.source_ticket_number).sort()).toEqual(['10421', '10488']);
      expect(reader.allRows('ticket_comments')).toHaveLength(EXPECTED_COUNTS.ticket_comments);
    } finally {
      reader.close();
    }
  });

  it('matches worksheets carrying the suffix Excel adds to a repeated query name', async () => {
    const dir = join(workDir, 'workbook-suffixed');
    await writeWorkbook(dir, { sheetName: (feed) => `${feed} (2)` });
    const { rowCounts } = await produce(dir, 'workbook-suffixed');
    expect(rowCounts).toEqual(EXPECTED_COUNTS);
  });

  it('does not take a sheet that only references a feed, or a plain table, for the feed itself', async () => {
    const dir = join(workDir, 'workbook-raw-tables');
    await writeWorkbook(dir, {
      sheetName: (feed) => `${feed} (2)`,
      omit: ['Customers', 'AssetsView', 'TicketsView'],
      extraSheets: {
        'ServiceItems (2)': ['ServiceItemId', 'ServiceItemName', 'StartDate', 'EndDate', 'CustomerId'],
        'Outages (2)': ['OutageId', 'Description', 'StartDate', 'EndDate', 'AssetId', 'TicketId', 'CustomerId'],
        'Tickets (2)': ['TicketId', 'TicketNumber', 'Title', 'Description', 'CompletedDate', 'CreatedDate', 'UpdatedDate', 'ContactId', 'LocationId'],
      },
    });
    const failure = await produce(dir, 'workbook-raw-tables').catch((error: unknown) => error as Error & { feeds?: string[] });
    expect(failure).toMatchObject({ name: 'MspManagerMissingFeedsError', feeds: ['Customers', 'AssetsView', 'TicketsView'] });
    expect((failure as Error).message).toMatch(/workbook mspmanagerdata1\.xlsx is missing feed\(s\): Customers, AssetsView, TicketsView\./);
    expect((failure as Error).message).toMatch(/"Tickets \(2\)" is the plain Tickets table.*export TicketsView instead/);
    expect((failure as Error).message).toMatch(/Worksheets not used: .*"Outages \(2\)"/);
    expect((failure as Error).message).not.toContain('ServiceItems (2)');
  });

  it('names the feeds a workbook lacks and refuses a feed exported twice', async () => {
    const dir = join(workDir, 'workbook-missing');
    await writeWorkbook(dir, { sheetName: (_feed, index) => `Sheet${index + 1}`, omit: 'Locations' });
    await expect(produce(dir, 'workbook-missing')).rejects.toMatchObject({ name: 'MspManagerMissingFeedsError', feeds: ['Locations'] });

    const duplicated = join(workDir, 'workbook-duplicate');
    await writeWorkbook(duplicated);
    await writeFile(join(duplicated, 'Customers.json'), await readFile(join(fixturesDir, 'Customers.json')));
    await expect(produce(duplicated, 'workbook-duplicate')).rejects.toThrow(/Customers has duplicate exports.*Keep one export per feed/);
  });

  it('requires Users even when no optional feeds are supplied', async () => {
    const dir = join(workDir, 'missing-users');
    await cp(fixturesDir, dir, { recursive: true, filter: source => !source.endsWith('Users.json') });
    await expect(produce(dir, 'missing-users')).rejects.toMatchObject({
      name: 'MspManagerMissingFeedsError', feeds: ['Users'],
    });
  });

  it('refuses a dump directory that is missing a feed, naming it', async () => {
    const emptyDir = join(workDir, 'empty-dump');
    await mkdir(emptyDir, { recursive: true });
    await expect(
      mspManagerODataConnector.produce({
        inputDir: emptyDir,
        outputPath: join(workDir, 'missing.amp'),
        namespace: 'fixture.example',
      })
    ).rejects.toThrow(/missing feed\(s\): Customers, Locations, Contacts, AssetsView, TicketsView/);
  });
});

describe('mspmanager value normalization', () => {
  it('takes the calendar date part of a source date, whatever its offset', () => {
    expect(odataDatePart('2024-06-30T00:00:00-04:00')).toBe('2024-06-30');
    expect(odataDatePart('2024-06-30')).toBe('2024-06-30');
    expect(odataDatePart('30/06/2024')).toBeUndefined();
  });

  it('recognizes and flattens rich text without executing or keeping markup', () => {
    expect(looksLikeHtml('plain words')).toBe(false);
    expect(looksLikeHtml('<p>hello</p>')).toBe(true);
    expect(htmlToPlainText('<p>One</p><p>Two</p>')).toBe('One\n\nTwo');
    expect(htmlToPlainText('a <script>alert(1)</script>b')).toBe('a  b');
    expect(htmlToPlainText('5 &lt; 6 &amp;&nbsp;7')).toBe('5 < 6 & 7');
  });
});
