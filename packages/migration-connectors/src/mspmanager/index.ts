import { selectedExclusions, mspManagerRecordTypes, mspManagerFeeds } from '../recordTypeSelection';
import { AMP_FORMAT_SERIES } from '@alga-psa/migration-spec';
import { normalizeDuration, parseMoneyToMinorUnits } from '../csv/values';
import type { AmpConnector, AmpConnectorDescriptor } from '../framework';
import { AmpConnectorValidationError } from '../validationError';
import {
  ambiguousValueNote,
  fileFormatNotes,
  fileRowOf,
  runConversion,
  normalizeBooleanFlag,
  normalizeDateOnly,
  normalizeTimestamp,
  withFileRow,
  type CsvConversionDiagnostic,
  type CsvValueTransform,
  type StreamingEntityRowsInput,
} from '../csv/index';
import {
  MSPMANAGER_FEEDS,
  MSPMANAGER_LOOKUP_FEEDS,
  mspManagerEntityCoverage,
  type MspManagerFeed,
} from './feeds';
import { MspManagerMissingFeedsError, describeWorkbookGaps, readFeedFile, readWorkbookFeeds, type FeedFile, type WorkbookFeedSpec } from './read';
import { emailDomain, emailLocalPart, htmlToPlainText, looksLikeHtml, odataDatePart } from './values';

/**
 * `mspmanager-odata`: converts a directory of saved N-able MSP Manager OData
 * feeds into one AMP package. Pure: files in, package out, no network. The
 * feeds and columns are documented in README.md next to this file; the CLI's
 * `mspmanager pull` command is what downloads them.
 */

const SOURCE_SYSTEM = 'nable-msp-manager';
const CONNECTOR_VERSION = '1.0.0';

/** Columns computed per row before mapping; prefixed so they cannot collide. */
const DERIVED = {
  statusName: '__StatusName',
  categoryName: '__CategoryName',
  isInternal: '__IsInternal',
  authorContactId: '__AuthorContactId',
  authorName: '__AuthorName',
  authorOrganization: '__AuthorOrganization',
} as const;

const DATE_ONLY_TARGETS = new Set(['purchase_date', 'warranty_ends_on', 'starts_on', 'ends_on']);
const TIMESTAMP_TARGETS = new Set(['created_at', 'updated_at', 'closed_at', 'starts_at', 'ends_at']);
const BODY_TARGETS = new Set(['body', 'description', 'notes']);
const CUSTOMER_EXTENSION_COLUMNS = ['EmailDomain', 'ReferenceId', 'AccountingRefName'];

/** Source columns each feed reads directly or through a derived column. */
function feedColumns(feed: MspManagerFeed): string[] {
  return [
    ...Object.keys(feed.mapping),
    ...(feed.dropColumns ?? []),
    ...(feed.entityType === 'contracts' ? CONTRACT_EXTENSIONS : []),
    ...(feed.entityType === 'organizations' ? CUSTOMER_EXTENSION_COLUMNS : []),
    // Inputs to the derived columns below.
    'TicketCustomStatusName',
    'TicketStatusName',
    'TicketIssueTypeName',
    'TicketSubIssueTypeName',
    'IsPrivate',
    'UserId',
    'FromAddress',
    'FromDisplay',
  ];
}

const ATTACHMENT_COLUMNS = ['TicketAttachmentId', 'TicketId', 'FileName', 'Size'];
const CONTRACT_EXTENSIONS = ['HourlyRate', 'rate_minor', 'DollarLimit', 'DollarMinimum', 'HourLimit', 'RenewalPeriodCode'];
const USER_COLUMNS = ['UserId', 'FirstName', 'LastName', 'DisplayName', 'EmailAddress'] as const;

/** How each feed's worksheet is recognized inside a single workbook. */
const WORKBOOK_FEED_SPECS: readonly WorkbookFeedSpec[] = [
  ...MSPMANAGER_FEEDS.map((feed) => ({
    feed: feed.feed,
    keyColumn: Object.keys(feed.mapping).find((column) => feed.mapping[column] === 'source_record_id') as string,
    columns: Object.keys(feed.mapping),
  })),
  { feed: 'TicketsAttachments', keyColumn: 'TicketAttachmentId', columns: ATTACHMENT_COLUMNS },
  { feed: MSPMANAGER_LOOKUP_FEEDS[0], keyColumn: 'UserId', columns: USER_COLUMNS },
];

/** A feed's own file, else its worksheet in the workbook; both at once is ambiguous. */
async function feedSource(
  inputDir: string,
  workbook: Map<string, FeedFile>,
  feed: string,
  expectedColumns: readonly string[],
): Promise<FeedFile | null> {
  const file = await readFeedFile(inputDir, feed, expectedColumns);
  const sheet = workbook.get(feed);
  if (file && sheet) {
    throw new Error(`MSP Manager feed ${feed} has duplicate exports: ${file.label} and ${sheet.label}. Keep one export per feed.`);
  }
  return file ?? sheet ?? null;
}

export const mspManagerODataDescriptor: AmpConnectorDescriptor = {
  recordTypes: mspManagerRecordTypes,
  name: 'mspmanager-odata',
  version: CONNECTOR_VERSION,
  supportedAmpVersions: AMP_FORMAT_SERIES,
  sourceSystem: SOURCE_SYSTEM,
  sourceSystemVersions: 'N-able MSP Manager Public API (OData v4), api.mspmanager.com',
  entityCoverage: mspManagerEntityCoverage(),
  knownOmissions: [
    'Time entries require mapped technicians and import as nonbillable work.',
    'Attachments are metadata only. Each available ticket file name and size appears in exclusions.',
    'The required Users feed identifies note authors and time entry technicians. No Alga users are created.',
    'Knowledge base items are not exported. Some are passwords or credentials, and this connector never reads them.',
    'Service items import as inactive drafts. Bills and invoices are omitted.',
    'Projects are not exported.',
    'Queues and assigned technicians are not exported; ticket routing is set up in Alga.',
  ],
  prerequisites: [
    'An MSP Manager role with the "Read data via Public API" permission.',
    'The eight feeds saved into one directory as Customers, Locations, Contacts, AssetsView, ' +
      'TicketsView, TicketsNotes, TicketsResponses and Users — OData JSON as the API returns it ' +
      '(see "alga-migrate mspmanager pull"), or the same feeds saved as CSV/XLSX from Excel or Power BI.',
  ],
};

export const mspManagerODataConnector: AmpConnector = {
  descriptor: mspManagerODataDescriptor,

  async produce({ inputDir, outputPath, namespace, defaultCurrency, excludeRecordTypes }) {
    const excluded = selectedExclusions(mspManagerRecordTypes, excludeRecordTypes);
    requireNonEmpty(inputDir, 'inputDir');
    requireNonEmpty(outputPath, 'outputPath');
    requireNonEmpty(namespace, 'namespace');

    const extraDiagnostics: CsvConversionDiagnostic[] = [];
    // Feeds saved together as one workbook; a per-feed file may not duplicate a sheet.
    const workbookFeeds = await readWorkbookFeeds(inputDir, WORKBOOK_FEED_SPECS,
      Object.keys(mspManagerFeeds).filter(feed => excluded.includes(mspManagerFeeds[feed])));
    const workbook = workbookFeeds.feeds;
    const usersFile = await feedSource(inputDir, workbook, 'Users', USER_COLUMNS);
    const attachments = excluded.includes('attachments') ? null : await feedSource(inputDir, workbook, 'TicketsAttachments', ATTACHMENT_COLUMNS);

    const files = new Map<string, FeedFile>();
    const missing: string[] = [];
    const selectedFeeds = MSPMANAGER_FEEDS.filter(feed => !excluded.includes(mspManagerFeeds[feed.feed]));
    for (const feed of selectedFeeds) {
      const file = await feedSource(inputDir, workbook, feed.feed, feedColumns(feed));
      if (!file) {
        if (!feed.optional) missing.push(feed.feed);
        continue;
      }
      files.set(feed.feed, file);
    }
    if (!usersFile) missing.push('Users');
    if (missing.length > 0) {
      if (workbookFeeds.workbook) {
        throw new MspManagerMissingFeedsError(describeWorkbookGaps(workbookFeeds, missing), missing);
      }
      throw new MspManagerMissingFeedsError(
        `MSP Manager dump directory ${inputDir} is missing feed(s): ${missing.join(', ')}. ` +
          `Expected Users and ${selectedFeeds.filter(feed => !feed.optional).map((feed) => feed.feed).join(', ')} as .json, .csv or .xlsx, ` +
          `or as worksheets of one workbook (run "alga-migrate mspmanager pull" to download them).`,
        missing
      );
    }

    const users = await readUsers(usersFile!);
    // Contacts are resolved by email so a note written by the customer is
    // attributed to the person, not to a name string.
    const contactsByEmail = await contactEmailIndex(files.get('Contacts'));
    const contactNames = new Map<string, string>();
    for await (const row of files.get('Contacts')?.rows ?? []) contactNames.set(
      (row.ContactId ?? '').trim().toLowerCase(),
      [row.FirstName, row.LastName].map(part => (part ?? '').trim()).filter(Boolean).join(' '),
    );
    const customers = await customerIndex(files.get('TicketsView'), files.get('Contacts'), files.get('Customers'));

    const inputs: StreamingEntityRowsInput[] = [];
    for (const feed of selectedFeeds) {
      const file = files.get(feed.feed);
      if (!file) continue;
      extraDiagnostics.push(...fileFormatNotes(file, file.label, file.label));
      const prepared = await prepareFeed(feed, file, { users, contactsByEmail, contactNames, customers, defaultCurrency, decimalMark: file.format?.decimalMark }, extraDiagnostics);
      inputs.push({
        entityType: feed.entityType,
        label: file.label,
        headers: prepared.headers,
        rows: prepared.rows,
        mapping: prepared.mapping,
        defaultCurrency,
        decimalMark: file.format?.decimalMark,
        extensionColumns: feed.entityType === 'organizations' ? CUSTOMER_EXTENSION_COLUMNS
          : feed.entityType === 'contracts' ? CONTRACT_EXTENSIONS : undefined,
        transformValue: transformMspManagerValue(file.label, extraDiagnostics, feed.entityType, file.format?.decimalMark),
      });
    }

    const result = await runConversion({
      excludeRecordTypes: excluded,
      ticketAttachments: !attachments ? undefined : (async function* () {
        for await (const row of attachments.rows) yield {
          id: row.TicketAttachmentId, ticket: row.TicketId, name: row.FileName, size: row.Size,
        };
      })(),
      outputPath,
      namespace: `mspmanager:${namespace}`,
      sourceSystem: SOURCE_SYSTEM,
      producerName: mspManagerODataDescriptor.name,
      producerVersion: CONNECTOR_VERSION,
      inputs,
      extraDiagnostics,
    });

    if (!result.valid) {
      throw new AmpConnectorValidationError(
        `mspmanager-odata produced a package that fails AMP validation ` +
          `(${result.validationDiagnosticCount} diagnostic(s)). ` +
          `Inspect ${outputPath} with "alga-migrate validate".`,
        result.validation.diagnostics,
        result.validationDiagnosticCount
      );
    }

    return { manifest: result.manifest, rowCounts: result.rowCounts, diagnostics: result.diagnostics, diagnosticCount: result.diagnosticCount };
  },
};

interface UserIdentity {
  name: string;
  email: string;
}

/**
 * The `Users` feed resolves a note's author to a readable name. It produces no
 * AMP rows: an imported note keeps its writer's name as text and never creates
 * an Alga user.
 */
async function readUsers(file: FeedFile): Promise<Map<string, UserIdentity>> {
  const users = new Map<string, UserIdentity>();
  for await (const row of file.rows) {
    const id = (row.UserId ?? '').trim();
    if (!id) continue;
    const name =
      [row.FirstName, row.LastName].map((part) => (part ?? '').trim()).filter(Boolean).join(' ') ||
      (row.DisplayName ?? '').trim();
    users.set(id.toLowerCase(), { name, email: (row.EmailAddress ?? '').trim() });
  }
  return users;
}

/** Null marks an email shared by distinct contacts; it cannot identify an author. */
async function contactEmailIndex(contacts: FeedFile | undefined): Promise<Map<string, string | null>> {
  const index = new Map<string, string | null>();
  for await (const row of contacts?.rows ?? []) {
    const email = (row.EmailAddress ?? '').trim().toLowerCase();
    const id = (row.ContactId ?? '').trim();
    if (!email || !id) continue;
    if (!index.has(email)) index.set(email, id);
    else if (index.get(email)?.toLowerCase() !== id.toLowerCase()) index.set(email, null);
  }
  return index;
}

interface FeedContext {
  defaultCurrency?: string;
  decimalMark?: StreamingEntityRowsInput['decimalMark'];
  users: Map<string, UserIdentity>;
  contactsByEmail: Map<string, string | null>;
  contactNames: Map<string, string>;
  customers: CustomerIndex;
}

interface CustomerIndex {
  /** Customer id -> customer name, for the organization an author wrote from. */
  names: Map<string, string>;
  /** Contact id -> the customer that contact belongs to. */
  byContact: Map<string, string>;
  /** Ticket id -> the customer the ticket belongs to. */
  byTicket: Map<string, string>;
  /** Customer id -> email domains known to be that customer's. */
  domains: Map<string, Set<string>>;
}

/**
 * Who an imported note's author wrote on behalf of, from the feeds themselves:
 * `TicketsView` names the ticket's customer, `Contacts` places each contact at
 * one, and `Customers` plus the contacts' own addresses give that customer's
 * email domains. A technician is not in any of them, so a note of theirs
 * carries no organization and the import labels it — the connector never
 * guesses an employer from a feed that does not state one.
 */
async function customerIndex(
  tickets: FeedFile | undefined,
  contacts: FeedFile | undefined,
  customers: FeedFile | undefined,
): Promise<CustomerIndex> {
  const index: CustomerIndex = { names: new Map(), byContact: new Map(), byTicket: new Map(), domains: new Map() };
  const addDomain = (customerId: string, domain: string) => {
    if (!customerId || !domain) return;
    const domains = index.domains.get(customerId) ?? new Set<string>();
    domains.add(domain);
    index.domains.set(customerId, domains);
  };
  for await (const row of customers?.rows ?? []) {
    const id = (row.CustomerId ?? '').trim().toLowerCase();
    if (!id) continue;
    const name = (row.CustomerName ?? '').trim();
    if (name) index.names.set(id, name);
    // EmailDomain is the bare domain, sometimes written with the leading "@".
    addDomain(id, (row.EmailDomain ?? '').trim().toLowerCase().replace(/^@/, ''));
  }
  for await (const row of contacts?.rows ?? []) {
    const contactId = (row.ContactId ?? '').trim().toLowerCase();
    const customerId = (row.CustomerId ?? '').trim().toLowerCase();
    if (!contactId || !customerId) continue;
    index.byContact.set(contactId, customerId);
    addDomain(customerId, emailDomain(row.EmailAddress ?? ''));
  }
  for await (const row of tickets?.rows ?? []) {
    const ticketId = (row.TicketId ?? '').trim().toLowerCase();
    const customerId = (row.CustomerId ?? '').trim().toLowerCase();
    if (!ticketId || !customerId) continue;
    index.byTicket.set(ticketId, customerId);
    // The view carries the name too, so a customer missing from `Customers`
    // still has one.
    const name = (row.CustomerName ?? '').trim();
    if (name && !index.names.has(customerId)) index.names.set(customerId, name);
  }
  return index;
}

/**
 * Add this feed's derived columns to every row and map them, then drop the
 * columns that would only add noise as custom field values. A dropped column
 * is removed from the row, so the engine never sees it.
 */
async function prepareFeed(
  feed: MspManagerFeed,
  file: FeedFile,
  context: FeedContext,
  diagnostics: CsvConversionDiagnostic[],
): Promise<Pick<StreamingEntityRowsInput, 'headers' | 'rows' | 'mapping'>> {
  const derived = derivedColumnsFor(feed);
  const mapping = { ...feed.mapping, ...derived };
  const dropped = new Set(feed.dropColumns ?? []);
  const sourceId = Object.keys(mapping).find(column => mapping[column] === 'source_record_id')!;

  const rows = (report: CsvConversionDiagnostic[] | null) => ({ async *[Symbol.asyncIterator]() { for await (const row of file.rows) {
    if (feed.optional && !row[sourceId]?.trim()) throw new Error(`${file.label} requires ${sourceId} for each record.`);
    const copy: Record<string, string> = Object.create(null) as Record<string, string>;
    for (const [header, value] of Object.entries(row)) {
      if (!dropped.has(header)) copy[header] = value;
    }
    Object.assign(copy, deriveRow(feed, row, context, (column) =>
      report?.push(ambiguousValueNote(file.label, feed.entityType, column, row[column], fileRowOf(row)))));
    yield withFileRow(copy, fileRowOf(row));
  } } });

  // A JSON dump omits a null property, and a derived column is conditional, so
  // the header list is the union of what the rows actually carry — in file
  // order, with the derived columns last. The engine refuses a mapping whose
  // source column is not a header, so unmapped-in-this-dump columns are
  // dropped from the mapping too.
  const present = new Set<string>();
  for await (const row of rows(null)) for (const key of Object.keys(row)) present.add(key);
  const headers = [...file.headers, ...Object.keys(derived), ...(feed.entityType === 'contracts' ? ['rate_minor'] : [])].filter(
    (header, index, all) => present.has(header) && all.indexOf(header) === index
  );
  return {
    headers,
    rows: rows(diagnostics),
    mapping: Object.fromEntries(Object.entries(mapping).filter(([column]) => present.has(column))),
  };
}

function derivedColumnsFor(feed: MspManagerFeed): Record<string, string> {
  if (feed.entityType === 'contracts') return { __status: 'status' };
  if (feed.entityType === 'catalog_prices') return { __kind: 'item_kind' };
  if (feed.entityType === 'time_entries') return {
    __email: 'technician_email', __name: 'technician_name', __minutes: 'duration_minutes',
    TimeActualHrs: 'duration_minutes', TimeActual: 'duration_minutes',
  };
  if (feed.entityType === 'tickets') {
    return { [DERIVED.statusName]: 'status_name', [DERIVED.categoryName]: 'category_name' };
  }
  if (feed.entityType === 'ticket_comments') {
    return {
      [DERIVED.isInternal]: 'is_internal',
      [DERIVED.authorContactId]: 'author_package_record_id',
      [DERIVED.authorName]: 'author_name',
      [DERIVED.authorOrganization]: 'author_organization',
    };
  }
  return {};
}

function deriveRow(
  feed: MspManagerFeed,
  row: Record<string, string>,
  context: FeedContext,
  reportAmbiguous: (column: string) => void,
): Record<string, string> {
  if (feed.entityType === 'contracts') {
    const active = normalizeBooleanFlag(row.IsActive ?? '');
    const currency = row.Currency?.trim().toUpperCase() || context.defaultCurrency;
    const rate = row.HourlyRate && currency ? parseMoneyToMinorUnits(row.HourlyRate, currency, context.decimalMark) : null;
    if (rate?.ok === false && rate.reason === 'ambiguous') reportAmbiguous('HourlyRate');
    return {
      __status: active === undefined ? '' : active ? 'active' : 'inactive',
      ...(rate?.ok ? { rate_minor: String(rate.minor) } : {}),
    };
  }
  if (feed.entityType === 'catalog_prices') return { __kind: 'service' };
  if (feed.entityType === 'time_entries') {
    const user = context.users.get(row.UserId?.trim().toLowerCase());
    const timestamp = (raw: string) => Date.parse(normalizeTimestamp(raw ?? '') ?? '');
    const elapsed = (timestamp(row.EndTime) - timestamp(row.StartTime)) / 60000;
    return {
      __email: user?.email || row.UserEmailAddress || '',
      __name: user?.name || [row.UserFirstName, row.UserLastName].filter(Boolean).join(' '),
      // Only the most exact source of the time; an entered one is read when it is converted.
      ...(row.TimeActualHrs?.trim() ? { TimeActualHrs: row.TimeActualHrs }
        : row.TimeActual?.trim() ? { TimeActual: row.TimeActual }
          : { __minutes: Number.isFinite(elapsed) ? String(Math.round(elapsed)) : '' }),
    };
  }
  if (feed.entityType === 'tickets') {
    // A tenant that renamed its statuses keeps the name its techs recognise;
    // the built-in status name is the fallback.
    const status = (row.TicketCustomStatusName ?? '').trim() || (row.TicketStatusName ?? '').trim();
    const category = [row.TicketIssueTypeName, row.TicketSubIssueTypeName]
      .map((part) => (part ?? '').trim())
      .filter(Boolean)
      .join(' / ');
    return {
      ...(status ? { [DERIVED.statusName]: status } : {}),
      ...(category ? { [DERIVED.categoryName]: category } : {}),
    };
  }
  if (feed.entityType !== 'ticket_comments') return {};

  // A response is what the customer was sent, so it is client-visible; a note
  // is internal only when MSP Manager marked it private.
  const isInternal = feed.feed === 'TicketsResponses' ? '0' : (row.IsPrivate ?? '').trim() || '0';

  const fromAddress = (row.FromAddress ?? '').trim();
  const user = context.users.get((row.UserId ?? '').trim().toLowerCase());
  const senderContactId = fromAddress ? context.contactsByEmail.get(fromAddress.toLowerCase()) : undefined;
  // An ambiguous sender must retain text attribution, even if the Users
  // fallback happens to match a different, unique contact.
  const contactId = senderContactId === null ? undefined : senderContactId
    ?? (user?.email ? context.contactsByEmail.get(user.email.toLowerCase()) : undefined);
  // The destination contact may fail to import (for example, duplicate email).
  // Carry its source name alongside the reference so history remains attributed.
  const authorName =
    (contactId ? context.contactNames.get(contactId.toLowerCase()) : '') ||
    (user?.name ?? '').trim() ||
    (row.FromDisplay ?? '').trim() ||
    (fromAddress ? emailLocalPart(fromAddress) : '');
  const authorOrganization = authorCustomerName(row, { contactId, isStaff: Boolean(user), fromAddress }, context);
  return {
    [DERIVED.isInternal]: isInternal,
    ...(contactId ? { [DERIVED.authorContactId]: contactId } : {}),
    ...(authorName ? { [DERIVED.authorName]: authorName } : {}),
    ...(authorOrganization ? { [DERIVED.authorOrganization]: authorOrganization } : {}),
  };
}

/**
 * The customer an author wrote on behalf of, when the feeds say so: a matched
 * contact's own customer, or — for a sender who is not an exported technician —
 * the ticket's customer when the address is on one of that customer's domains.
 * Anything else returns nothing rather than a guess, so the name travels
 * without a claimed employer.
 *
 * It matters even when the author matched a contact: if that contact fails to
 * import (a duplicate email, say), the comment keeps "Name (Customer)" instead
 * of falling back to a bare name.
 */
function authorCustomerName(
  row: Record<string, string>,
  author: { contactId: string | null | undefined; isStaff: boolean; fromAddress: string },
  context: FeedContext,
): string {
  const { customers } = context;
  if (author.contactId) {
    const customerId = customers.byContact.get(author.contactId.toLowerCase());
    return (customerId && customers.names.get(customerId)) || '';
  }
  if (author.isStaff || !author.fromAddress) return '';
  const customerId = customers.byTicket.get((row.TicketId ?? '').trim().toLowerCase());
  if (!customerId) return '';
  const domain = emailDomain(author.fromAddress);
  if (!domain || !customers.domains.get(customerId)?.has(domain)) return '';
  return customers.names.get(customerId) ?? '';
}

/**
 * Per-value normalization: DateTimeOffset to UTC, date-only columns to their
 * date part, and rich-text bodies to plain text with a diagnostic naming the
 * rows that were flattened.
 */
function transformMspManagerValue(
  label: string,
  diagnostics: CsvConversionDiagnostic[],
  entityType: MspManagerFeed['entityType'],
  decimalMark: StreamingEntityRowsInput['decimalMark'],
): CsvValueTransform {
  let flattened = 0;
  return (target, value, warn, column) => {
    if (column === 'TimeActualHrs') return normalizeDuration(value, 60, decimalMark, warn);
    if (column === 'TimeActual') return normalizeDuration(value, 1, decimalMark, warn);
    if (TIMESTAMP_TARGETS.has(target)) {
      const normalized = normalizeTimestamp(value);
      if (normalized === undefined) {
        warn('MSPM_INVALID_TIMESTAMP', `"${value}" is not a recognizable OData date-time; the value was dropped.`);
        return undefined;
      }
      return normalized;
    }
    if (DATE_ONLY_TARGETS.has(target)) {
      const normalized = normalizeDateOnly(value) ?? odataDatePart(value);
      if (normalized === undefined) {
        warn('MSPM_INVALID_DATE', `"${value}" has no readable calendar date; the value was dropped.`);
        return undefined;
      }
      return normalized;
    }
    if (BODY_TARGETS.has(target) && looksLikeHtml(value)) {
      const text = htmlToPlainText(value);
      if (text.length === 0) {
        warn('MSPM_EMPTY_RICH_TEXT', 'the rich-text body held no readable text; the value was dropped.');
        return undefined;
      }
      flattened += 1;
      if (flattened === 1) {
        diagnostics.push({
          severity: 'info',
          code: 'MSPM_RICH_TEXT_FLATTENED',
          params: { feed: label },
          message: `${label}: rich-text bodies were converted to plain text; formatting and inline images are not carried.`,
          entityType,
        });
      }
      return text;
    }
    return value;
  };
}

function requireNonEmpty(value: string, name: string): void {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`mspmanager-odata requires a non-empty "${name}".`);
  }
}
