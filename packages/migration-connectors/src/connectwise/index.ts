import { selectedExclusions, connectWiseRecordTypes } from '../recordTypeSelection';
import { normalizeDuration, parseMoneyToMinorUnits } from '../csv/values';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { AMP_FORMAT_SERIES, type AmpEntityType } from '@alga-psa/migration-spec';
import type { AmpConnector, AmpConnectorDescriptor } from '../framework';
import { AmpConnectorValidationError } from '../validationError';
import {
  ambiguousValueNote,
  fileFormatNotes,
  fileRowOf,
  runConversion,
  streamSpreadsheet,
  normalizeDateOnly,
  normalizeTimestamp,
  withFileRow,
  type CsvConversionDiagnostic,
  type CsvValueTransform,
  type StreamingEntityRowsInput,
} from '../csv/index';

/**
 * `connectwise-psa-csv`: converts a directory of ConnectWise PSA CSV exports
 * into one AMP package. The expected filenames and columns are documented in
 * README.md next to this file.
 */

interface ConnectWiseFile {
  fileName: string;
  optional?: boolean;
  entityType: AmpEntityType;
  mapping: Record<string, string>;
  /**
   * Source columns copied to a second AMP column as well as their primary
   * target. One source header cannot appear twice in a mapping, so the engine
   * is given the extra copy here.
   */
  duplicateColumns?: Record<string, string>;
}

const CONNECTWISE_FILES: ConnectWiseFile[] = [
  {
    fileName: 'companies.csv',
    entityType: 'organizations',
    mapping: {
      Company_RecID: 'source_record_id',
      Company_Name: 'name',
      Website_URL: 'website',
      PhoneNbr: 'phone',
    },
  },
  {
    fileName: 'sites.csv',
    entityType: 'locations',
    mapping: {
      Site_RecID: 'source_record_id',
      Company_RecID: 'organization_package_record_id',
      Site_Name: 'name',
      Address_Line1: 'address_line1',
      Address_Line2: 'address_line2',
      City: 'city',
      State_ID: 'region',
      Zip: 'postal_code',
      Country: 'country_code',
    },
  },
  {
    fileName: 'contacts.csv',
    entityType: 'contacts',
    mapping: {
      Contact_RecID: 'source_record_id',
      Company_RecID: 'organization_package_record_id',
      First_Name: 'first_name',
      Last_Name: 'last_name',
      Email: 'email',
      Phone: 'phone',
      Title: 'title',
    },
  },
  {
    fileName: 'service_tickets.csv',
    entityType: 'tickets',
    // In ConnectWise Manage the service record id *is* the number a human
    // quotes, so it travels twice: as the import identity and as the source
    // ticket number kept beside Alga's own.
    duplicateColumns: { SR_Service_RecID: 'source_ticket_number' },
    mapping: {
      SR_Service_RecID: 'source_record_id',
      Company_RecID: 'organization_package_record_id',
      Contact_RecID: 'requester_package_record_id',
      Summary: 'title',
      Detail_Description: 'description',
      Status_Description: 'status_name',
      Urgency: 'priority_name',
      SR_Board_Name: 'category_name',
      Date_Entered_UTC: 'created_at',
      Last_Update_UTC: 'updated_at',
      Date_Closed_UTC: 'closed_at',
    },
  },
  {
    fileName: 'ticket_notes.csv',
    entityType: 'ticket_comments',
    mapping: {
      SR_Detail_RecID: 'source_record_id',
      SR_Service_RecID: 'ticket_package_record_id',
      Contact_RecID: 'author_package_record_id',
      Detail_Notes: 'body',
      Internal_Flag: 'is_internal',
      Date_Created_UTC: 'created_at',
    },
  },
  {
    fileName: 'configurations.csv',
    entityType: 'assets',
    mapping: {
      Config_RecID: 'source_record_id',
      Company_RecID: 'organization_package_record_id',
      Config_Name: 'name',
      Config_Type: 'asset_type_name',
      Serial_Nbr: 'serial_number',
      Manufacturer_Name: 'manufacturer',
      Model_Nbr: 'model',
      Purchase_Date: 'purchase_date',
    },
  },
  {
    fileName: 'products.csv', optional: true, entityType: 'products',
    mapping: {
      IV_Item_RecID: 'source_record_id', Item_ID: 'sku', Description: 'name',
      Long_Description: 'description', Unit_Cost: 'cost_minor', Currency: 'cost_currency',
    },
  },
  {
    fileName: 'agreements.csv', optional: true, entityType: 'contracts',
    mapping: {
      AGR_Header_RecID: 'source_record_id', Company_RecID: 'organization_package_record_id',
      AGR_Name: 'name', Description: 'description', Status: 'status', Date_Start: 'starts_on',
      Date_End: 'ends_on', Billing_Frequency: 'billing_frequency', Currency: 'currency',
    },
  },
  {
    fileName: 'time_entries.csv', optional: true, entityType: 'time_entries',
    mapping: {
      Time_RecID: 'source_record_id', SR_Service_RecID: 'ticket_package_record_id',
      Member_RecID: 'technician_external_identifier', Member_Email: 'technician_email',
      Member_Name: 'technician_name', Time_Start_UTC: 'starts_at', Time_End_UTC: 'ends_at',
      Hours_Actual: 'duration_minutes', Notes: 'notes', Billable_Flag: 'billable',
    },
  },
];

const TIMESTAMP_TARGETS = new Set(['created_at', 'updated_at', 'closed_at', 'starts_at', 'ends_at']);

const CW_DATE_TIME = /^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/;
const CW_DATE = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/;

function pad2(value: string): string {
  return value.padStart(2, '0');
}

/** `M/D/YYYY H:MM[:SS]` — ConnectWise exports label these columns `_UTC`. */
function parseConnectWiseDateTime(value: string): string | undefined {
  const match = value.match(CW_DATE_TIME);
  if (!match) {
    return undefined;
  }
  const [, month, day, year, hour = '0', minute = '00', second = '00'] = match;
  return `${year}-${pad2(month)}-${pad2(day)}T${pad2(hour)}:${minute}:${second}Z`;
}

function parseConnectWiseDate(value: string): string | undefined {
  const match = value.match(CW_DATE);
  if (!match) {
    return undefined;
  }
  return `${match[3]}-${pad2(match[1])}-${pad2(match[2])}`;
}

const transformConnectWiseValue = (decimalMark: StreamingEntityRowsInput['decimalMark']): CsvValueTransform => (target, value, warn) => {
  if (TIMESTAMP_TARGETS.has(target)) {
    const normalized = normalizeTimestamp(value) ?? parseConnectWiseDateTime(value);
    if (normalized === undefined) {
      warn(
        'CW_INVALID_TIMESTAMP',
        `"${value}" is neither an ISO timestamp nor M/D/YYYY H:MM; the value was dropped.`
      );
      return undefined;
    }
    return normalized;
  }
  if (target === 'duration_minutes') return normalizeDuration(value, 60, decimalMark, warn);
  if (target === 'purchase_date' || target === 'starts_on' || target === 'ends_on') {
    const normalized = normalizeDateOnly(value) ?? parseConnectWiseDate(value);
    if (normalized === undefined) {
      warn(
        'CW_INVALID_DATE',
        `"${value}" is neither YYYY-MM-DD nor M/D/YYYY; the value was dropped.`
      );
      return undefined;
    }
    return normalized;
  }
  return value;
};

export const connectwisePsaCsvDescriptor: AmpConnectorDescriptor = {
  recordTypes: connectWiseRecordTypes,
  name: 'connectwise-psa-csv',
  version: '1.0.0',
  supportedAmpVersions: AMP_FORMAT_SERIES,
  sourceSystem: 'connectwise-psa',
  sourceSystemVersions: 'ConnectWise PSA (Manage) CSV exports, 2023.1 and later',
  entityCoverage: {
    organizations: 'companies.csv (Companies)',
    locations: 'sites.csv (Company Sites)',
    contacts: 'contacts.csv (Contacts)',
    tickets: 'service_tickets.csv (Service Tickets)',
    ticket_comments: 'ticket_notes.csv (Service Ticket Notes)',
    assets: 'configurations.csv (Configurations)',
    contracts: 'agreements.csv (optional)',
    products: 'products.csv (optional)',
    catalog_prices: 'products.csv (unit prices)',
    time_entries: 'time_entries.csv (optional)',
  },
  knownOmissions: [
    'Time entries require mapped technicians and import as nonbillable work.',
    'Agreements import as inactive client drafts. Agreement additions and active billing assignments are omitted.',
    'Invoices and other billing records are not exported.',
    'SQL cannot read file contents. Ticket attachments with metadata appear in exclusions.',
    'Boards, members, statuses, and workflow rules are tenant taxonomy; only their names travel on tickets.',
  ],
  prerequisites: [
    'CSV exports of Companies, Sites, Contacts, Service Tickets, Ticket Notes, and Configurations, ' +
      'saved with the documented headers as companies.csv, sites.csv, contacts.csv, ' +
      'service_tickets.csv, ticket_notes.csv, and configurations.csv in one directory.',
    'A ConnectWise PSA login with report/export permission over those six record types.',
  ],
};

export const connectwisePsaCsvConnector: AmpConnector = {
  descriptor: connectwisePsaCsvDescriptor,

  async produce({ inputDir, outputPath, namespace, defaultCurrency, excludeRecordTypes }) {
    const excluded = selectedExclusions(connectWiseRecordTypes, excludeRecordTypes);
    requireNonEmpty(inputDir, 'inputDir');
    requireNonEmpty(outputPath, 'outputPath');
    requireNonEmpty(namespace, 'namespace');

    const selectedFiles = CONNECTWISE_FILES.filter(file => !excluded.includes(file.entityType));
    const missing = selectedFiles.filter(
      (file) => !file.optional && !existsSync(join(inputDir, file.fileName))
    ).map((file) => file.fileName);
    if (missing.length > 0) {
      throw new Error(
        `ConnectWise export directory ${inputDir} is missing required file(s): ${missing.join(', ')}. ` +
          `Expected: ${selectedFiles.filter(file => !file.optional).map((file) => file.fileName).join(', ')}.`
      );
    }

    const inputs: StreamingEntityRowsInput[] = [];
    const notes: CsvConversionDiagnostic[] = [];
    for (const file of selectedFiles) {
      const path = join(inputDir, file.fileName);
      if (file.optional && !existsSync(path)) continue;
      const sheet = await streamSpreadsheet(path);
      notes.push(...fileFormatNotes(sheet, file.fileName, file.fileName));
      const decimalMark = sheet.format?.decimalMark;
      if (file.optional) {
        const mapping = Object.fromEntries(Object.entries(file.mapping).filter(([key]) => sheet.headers.includes(key)));
        const sourceId = Object.keys(mapping).find(column => mapping[column] === 'source_record_id');
        if (!sourceId) throw new Error(`${file.fileName} requires a source record ID column.`);
        const agreement = file.entityType === 'contracts';
        inputs.push({
          label: file.fileName, entityType: file.entityType, mapping, defaultCurrency, decimalMark,
          headers: agreement ? [...sheet.headers, 'rate_minor'] : sheet.headers,
          extensionColumns: agreement ? ['rate_minor', 'Rate', 'Dollar_Limit', 'Hour_Limit'] : ['Unit_Price'],
          transformValue: transformConnectWiseValue(decimalMark),
          rows: { async *[Symbol.asyncIterator]() {
            for await (const row of sheet.rows) {
              if (!row[sourceId]?.trim()) throw new Error(`${file.fileName} requires ${sourceId} for each record.`);
              const currency = row.Currency?.trim().toUpperCase() || defaultCurrency;
              const rate = agreement && row.Rate && currency ? parseMoneyToMinorUnits(row.Rate, currency, decimalMark) : null;
              if (rate?.ok === false && rate.reason === 'ambiguous') {
                notes.push(ambiguousValueNote(file.fileName, file.entityType, 'Rate', row.Rate, fileRowOf(row)));
              }
              yield rate?.ok ? withFileRow({ ...row, rate_minor: String(rate.minor) }, fileRowOf(row)) : row;
            }
          } },
        });
        if (file.entityType === 'products' && sheet.headers.includes('Unit_Price')) {
          // Reopen the stream for the second projection so a large catalog stays bounded.
          const prices = await streamSpreadsheet(path);
          inputs.push({
            label: file.fileName, entityType: 'catalog_prices', defaultCurrency, decimalMark,
            headers: ['id', 'product', 'kind', 'price', 'currency', 'name', 'sku'],
            mapping: { id: 'source_record_id', product: 'product_package_record_id', kind: 'item_kind',
              price: 'rate_minor', currency: 'currency', name: 'name', sku: 'sku' },
            rows: { async *[Symbol.asyncIterator]() {
              for await (const row of prices.rows) {
                if (!row.Unit_Price?.trim()) continue;
                yield withFileRow({ id: row.IV_Item_RecID, product: row.IV_Item_RecID, kind: 'product', price: row.Unit_Price,
                  currency: row.Currency ?? '', name: row.Description ?? '', sku: row.Item_ID ?? '' }, fileRowOf(row));
              }
            } },
          });
        }
        continue;
      }
      inputs.push({
        entityType: file.entityType,
        label: file.fileName,
        decimalMark,
        transformValue: transformConnectWiseValue(decimalMark),
        ...withDuplicatedColumns(sheet, file),
      });
    }

    const attachments = join(inputDir, 'attachments.csv');
    const result = await runConversion({
      excludeRecordTypes: excluded,
      ticketAttachments: excluded.includes('attachments') || !existsSync(attachments) ? undefined : (async function* () {
        const sheet = await streamSpreadsheet(attachments);
        for await (const row of sheet.rows) yield {
          id: row.Doc_Attach_RecID, ticket: row.SR_Service_RecID, name: row.File_Name, size: row.File_Size,
        };
      })(),
      outputPath,
      namespace: `connectwise:${namespace}`,
      sourceSystem: connectwisePsaCsvDescriptor.sourceSystem,
      producerName: connectwisePsaCsvDescriptor.name,
      producerVersion: connectwisePsaCsvDescriptor.version,
      inputs,
      extraDiagnostics: notes,
    });

    if (!result.valid) {
      throw new AmpConnectorValidationError(
        `connectwise-psa-csv produced a package that fails AMP validation ` +
          `(${result.validationDiagnosticCount} diagnostic(s)). ` +
          `Inspect ${outputPath} with "alga-migrate validate".`,
        result.validation.diagnostics,
        result.validationDiagnosticCount
      );
    }

    return { manifest: result.manifest, rowCounts: result.rowCounts, diagnostics: result.diagnostics, diagnosticCount: result.diagnosticCount };
  },
};

function requireNonEmpty(value: string, name: string): void {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`connectwise-psa-csv requires a non-empty "${name}".`);
  }
}

/**
 * A mapping is header -> one target, so a column that must land in two AMP
 * columns is copied under a synthetic header first. The copy is mapped, so it
 * is never reported as an unmapped column.
 */
function withDuplicatedColumns(
  sheet: { headers: string[]; rows: AsyncIterable<Record<string, string>> },
  file: ConnectWiseFile
): Pick<StreamingEntityRowsInput, 'headers' | 'rows' | 'mapping'> {
  const duplicates = Object.entries(file.duplicateColumns ?? {}).filter(([source]) =>
    sheet.headers.includes(source)
  );
  if (duplicates.length === 0) {
    return { headers: sheet.headers, rows: sheet.rows, mapping: file.mapping };
  }
  const mapping = { ...file.mapping };
  const headers = [...sheet.headers];
  for (const [, target] of duplicates) {
    headers.push(`__copy_${target}`);
    mapping[`__copy_${target}`] = target;
  }
  const rows = { async *[Symbol.asyncIterator]() { for await (const row of sheet.rows) {
    const copy = withFileRow({ ...row }, fileRowOf(row));
    for (const [source, target] of duplicates) {
      copy[`__copy_${target}`] = row[source];
    }
    yield copy;
  } } };
  return { headers, rows, mapping };
}
