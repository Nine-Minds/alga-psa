import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { AMP_FORMAT_SERIES, type AmpEntityType } from '@alga-psa/migration-spec';
import type { AmpConnector, AmpConnectorDescriptor } from '../framework';
import { AmpConnectorValidationError } from '../validationError';
import {
  fileFormatNotes,
  fileRowOf,
  normalizeTimestamp,
  runConversion,
  streamSpreadsheet,
  withFileRow,
  type CsvConversionDiagnostic,
  type StreamingEntityRowsInput,
  type StreamingSheet,
} from '../csv/index';
import { normalizeBooleanFlag, parseMoneyToMinorUnits } from '../csv/values';
import { htmlToPlainText, odataDatePart } from '../sourceValues';
import { haloPsaFiles, haloPsaRecordTypes, selectedExclusions } from '../recordTypeSelection';
import { HALOPSA_FILES, HALOPSA_REQUIRED_FILES, haloPsaFile, type HaloPsaFeedName } from './feeds';

/**
 * `halopsa-rest`: converts the directory of CSV files the HaloPSA puller
 * writes into one AMP package. Pure: files in, package out, no network. The
 * files, the mapping and what HaloPSA's documentation leaves open are in
 * README.md next to this file.
 */

const SOURCE_SYSTEM = 'halopsa';

type Row = Record<string, string>;

export const haloPsaDescriptor: AmpConnectorDescriptor = {
  recordTypes: haloPsaRecordTypes,
  name: 'halopsa-rest',
  version: '1.0.0',
  supportedAmpVersions: AMP_FORMAT_SERIES,
  sourceSystem: SOURCE_SYSTEM,
  sourceSystemVersions: 'HaloPSA REST API v2, from its published OpenAPI file. Not yet run against a HaloPSA account.',
  entityCoverage: {
    organizations: 'Clients.csv (/Client)',
    locations: 'Sites.csv (/Site)',
    contacts: 'Users.csv (/Users)',
    tickets: 'Tickets.csv (/Tickets)',
    ticket_comments: 'Actions.csv (/Actions)',
    time_entries: 'Actions.csv (actions with time taken)',
    assets: 'Assets.csv (/Asset)',
    products: 'Items.csv (/Item, optional)',
    catalog_prices: 'Items.csv (base or recurring price, optional)',
    vendor_products: 'ItemSuppliers.csv (supplier links of each item, optional)',
    contracts: 'Contracts.csv (/ClientContract, optional)',
  },
  knownOmissions: [
    'Opportunities.',
    'Quotes, sales orders and purchase orders.',
    'Stock levels and serialised stock.',
    'Contract lines, schedules and prepay balances. Contracts import as inactive drafts.',
    'Recurring invoices and invoices.',
    'Knowledge base articles.',
    'Agents and teams as records. Their names stay on tickets, comments and time.',
    'Projects and appointments.',
    'Attachment contents. File names and sizes appear in exclusions.',
    'Time that is not logged on a ticket. Ticket time needs mapped technicians and imports as nonbillable work.',
    'Password fields and custom fields marked as encrypted or named like a credential.',
    'Notes on clients, sites, users and assets, and asset fields other than the three key fields.',
    'Inactive items, and supplier prices agreed for one client.',
    'The inactive state of clients, sites and users. They import as active, and the flag is kept as source data. Inactive assets keep their state.',
  ],
  prerequisites: [
    'A HaloPSA API application using Client ID and Secret, linked to an agent that can read every client and ticket.',
    'Read permissions only on that application: clients, sites, users, agents, tickets, assets, items, suppliers and contracts.',
    `The pulled files in one directory: ${HALOPSA_REQUIRED_FILES.join(', ')}, and the optional ` +
      `${HALOPSA_FILES.filter((file) => 'optional' in file).map((file) => file.fileName).join(', ')}.`,
  ],
};

/** Halo ids are integers; some fields are typed as decimals, so `12.0` is `12`. */
function idOf(value: string | undefined): string {
  const text = (value ?? '').trim();
  return /^(-?\d+)\.0+$/.exec(text)?.[1] ?? text;
}

/** Zero and negative ids are how Halo says "none". */
function linkedId(value: string | undefined): string {
  const id = idOf(value);
  return /^-?\d+$/.test(id) && Number(id) <= 0 ? '' : id;
}

const text = (value: string | undefined): string => (value ?? '').trim();
const fullName = (row: Row): string => [row.firstname, row.surname].map(text).filter(Boolean).join(' ') || text(row.name);

/** Doubles arrive as 19.990000000000002; money is compared at six decimals. */
function decimal(value: string | undefined): string {
  const raw = text(value);
  const number = Number(raw);
  return raw && Number.isFinite(number) ? String(Number(number.toFixed(6))) : raw;
}

function realCalendarDate(date: string): boolean {
  const parsed = new Date(`${date}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date;
}

/** Plain notes quote addresses as `<ada@example.org>`, which are not markup. */
const MARKUP = /<\/?(?:p|div|br|span|a|b|i|u|strong|em|ul|ol|li|table|tbody|tr|td|th|h[1-6]|html|head|body|img|font|blockquote|pre|hr|style)(?:\s[^>]*)?\/?>/i;

type HaloCode = 'HALO_REFERENCE_MISSING' | 'HALO_INVALID_DATE' | 'HALO_VISIBILITY_UNKNOWN' | 'HALO_RICH_TEXT_FLATTENED'
  | 'HALO_INACTIVE_AS_ACTIVE' | 'CSV_INVALID_NUMBER' | 'CSV_MISSING_REQUIRED';

/** Reports on one source row, and the value readers that need to. */
class RowReader {
  readonly row: Row;
  private readonly number: number;
  private readonly label: string;
  private readonly entityType: AmpEntityType;
  private readonly diagnostics: CsvConversionDiagnostic[] | null;
  private readonly flattened: Set<string>;

  // Assigned by hand: the conversion thread strips types and cannot run
  // constructor parameter properties.
  constructor(row: Row, number: number, label: string, entityType: AmpEntityType,
    diagnostics: CsvConversionDiagnostic[] | null, flattened: Set<string>) {
    this.row = row;
    this.number = number;
    this.label = label;
    this.entityType = entityType;
    this.diagnostics = diagnostics;
    this.flattened = flattened;
  }

  warn(code: HaloCode, message: string, params: Record<string, string> = {}): void {
    this.diagnostics?.push({
      severity: 'warning', code, entityType: this.entityType, sourceRow: this.number,
      message: `${this.label} row ${this.number} (id ${idOf(this.row.id) || 'missing'}): ${message}`,
      params: { feed: this.label, record: idOf(this.row.id), ...params },
    });
  }

  /** An id the other files hold, or blank with a diagnostic when they do not. */
  link(column: string, known: { has(id: string): boolean }, target: string): string {
    const id = linkedId(this.row[column]);
    if (!id || known.has(id)) return id;
    this.warn('HALO_REFERENCE_MISSING', `"${column}" names ${target} ${id}, which is not in the exported files; the reference was cleared.`,
      { column, value: id, target });
    return '';
  }

  timestamp(column: string): string {
    const raw = text(this.row[column]);
    if (!raw) return '';
    const value = normalizeTimestamp(raw);
    if (!value || !realCalendarDate(value.slice(0, 10)) || Number.isNaN(Date.parse(value))) return this.badDate(column, raw);
    return value < '1902' ? '' : value;
  }

  /** The day as written: a calendar date is never moved by a time zone. */
  date(column: string): string {
    const raw = text(this.row[column]);
    if (!raw) return '';
    const value = odataDatePart(raw);
    if (!value || !realCalendarDate(value)) return this.badDate(column, raw);
    return value < '1902' ? '' : value;
  }

  badDate(column: string, raw: string): string {
    this.warn('HALO_INVALID_DATE', `"${column}" is not a usable date ("${raw}"); it was left empty.`, { column, value: raw });
    return '';
  }

  prose(column: string): string {
    const raw = text(this.row[column]);
    if (!MARKUP.test(raw)) return raw;
    if (this.diagnostics && !this.flattened.has(this.label)) {
      this.flattened.add(this.label);
      this.diagnostics.push({
        severity: 'info', code: 'HALO_RICH_TEXT_FLATTENED', entityType: this.entityType, params: { feed: this.label },
        message: `${this.label}: rich text was converted to plain text; formatting and inline images are not carried.`,
      });
    }
    return htmlToPlainText(raw);
  }
}

/** What one file's rows point at in the others. Ids and names only, never rows. */
interface HaloIndex {
  clients: Map<string, string>;
  siteClients: Map<string, string>;
  users: Map<string, { name: string; client: string }>;
  agents: Map<string, { name: string; email: string }>;
  tickets: Set<string>;
  items: Set<string>;
}

interface Projection {
  feed: HaloPsaFeedName;
  entityType: AmpEntityType;
  /** Output column -> AMP column. */
  mapping: Record<string, string>;
  /** Columns kept as custom field values. */
  keep?: readonly string[];
  /** Columns kept in extension_json. */
  extensions?: readonly string[];
  /** The output row, or null when this source row has nothing for the entity. */
  project(read: RowReader, index: HaloIndex, currency: string | undefined): Row | null;
}

const PROJECTIONS: readonly Projection[] = [
  {
    feed: 'Clients', entityType: 'organizations',
    mapping: { id: 'source_record_id', name: 'name', website: 'website' },
    extensions: ['ref', 'toplevel_name', 'inactive'],
    project: ({ row }) => ({ ...row }),
  },
  {
    feed: 'Sites', entityType: 'locations',
    mapping: {
      id: 'source_record_id', client_id: 'organization_package_record_id', name: 'name',
      delivery_address_line1: 'address_line1', delivery_address_line2: 'address_line2', delivery_address_line3: 'city',
      delivery_address_line4: 'region', delivery_address_line5: 'postal_code', country_code_alpha2: 'country_code',
      phonenumber: 'phone',
    },
    keep: ['ref', 'timezone', 'inactive'],
    project: (read, index) => ({ ...read.row, client_id: read.link('client_id', index.clients, 'client') }),
  },
  {
    feed: 'Users', entityType: 'contacts',
    mapping: {
      id: 'source_record_id', client_id: 'organization_package_record_id', site_id: 'location_package_record_id',
      name: 'full_name', firstname: 'first_name', surname: 'last_name', emailaddress: 'email', title: 'title',
      phone: 'phone',
    },
    keep: ['email2', 'email3', 'mobilenumber', 'inactive'],
    project: (read, index) => {
      const site = read.link('site_id', index.siteClients, 'site');
      return {
        ...read.row,
        site_id: site,
        // A Halo user belongs to a site; not every response repeats the client.
        client_id: read.link('client_id', index.clients, 'client') || (index.siteClients.get(site) ?? ''),
        phone: text(read.row.phonenumber) || text(read.row.mobilenumber),
      };
    },
  },
  {
    feed: 'Tickets', entityType: 'tickets',
    mapping: {
      id: 'source_record_id', number: 'source_ticket_number', client_id: 'organization_package_record_id',
      site_id: 'location_package_record_id', user_id: 'requester_package_record_id', summary: 'title',
      details: 'description', status_name: 'status_name', priority_name: 'priority_name', category: 'category_name',
      dateoccurred: 'created_at', last_update: 'updated_at', dateclosed: 'closed_at',
    },
    keep: ['user_name', 'tickettype_name', 'team', 'agent_name'],
    project: (read, index) => ({
      ...read.row,
      number: idOf(read.row.id),
      client_id: read.link('client_id', index.clients, 'client'),
      site_id: read.link('site_id', index.siteClients, 'site'),
      user_id: read.link('user_id', index.users, 'user'),
      details: read.prose('details'),
      category: [1, 2, 3, 4].map((level) => text(read.row[`category_${level}`])).filter(Boolean).join(' / '),
      dateoccurred: read.timestamp('dateoccurred'),
      last_update: read.timestamp('last_update'),
      dateclosed: read.timestamp('dateclosed'),
    }),
  },
  {
    feed: 'Actions', entityType: 'ticket_comments',
    mapping: {
      action: 'source_record_id', ticket_id: 'ticket_package_record_id', note: 'body', internal: 'is_internal',
      datetime: 'created_at', author_id: 'author_package_record_id', author_name: 'author_name',
      author_organization: 'author_organization',
    },
    project: (read, index) => {
      const { row } = read;
      const hidden = normalizeBooleanFlag(text(row.hiddenfromuser));
      if (hidden === undefined) {
        read.warn('HALO_VISIBILITY_UNKNOWN', 'the action does not say whether the customer can see it; it was imported as internal.');
      }
      const author = read.link('actionby_user_id', index.users, 'user');
      const user = index.users.get(author);
      return {
        action: actionId(row),
        ticket_id: read.link('ticket_id', index.tickets, 'ticket'),
        // Halo records steps such as "Closed" with an outcome and no note.
        note: read.prose('note') || text(row.outcome),
        internal: hidden === 0 ? '0' : '1',
        datetime: read.timestamp('datetime'),
        author_id: author,
        // Carried beside the link, in case the contact itself cannot import.
        author_name: user?.name || technician(row, index).name,
        author_organization: user ? index.clients.get(user.client) ?? '' : '',
      };
    },
  },
  {
    feed: 'Actions', entityType: 'time_entries',
    mapping: {
      action: 'source_record_id', ticket_id: 'ticket_package_record_id', technician_id: 'technician_external_identifier',
      technician_email: 'technician_email', technician_name: 'technician_name', starts: 'starts_at', ends: 'ends_at',
      minutes: 'duration_minutes', note: 'notes', billable: 'billable',
    },
    project: (read, index) => {
      const { row } = read;
      const taken = text(row.timetaken);
      const hours = Number(taken);
      if (taken && !Number.isFinite(hours)) {
        read.warn('CSV_INVALID_NUMBER', `"timetaken" is not a number ("${taken}"); no time was imported.`, { column: 'timetaken' });
      }
      if (!(hours > 0)) return null;
      const minutes = Math.max(1, Math.round(hours * 60));
      const agent = technician(row, index);
      const { starts, ends } = workInterval(read, minutes);
      return {
        action: actionId(row),
        // A missing ticket is reported once, by the comment of the same action.
        ticket_id: index.tickets.has(linkedId(row.ticket_id)) ? linkedId(row.ticket_id) : '',
        technician_id: agent.id,
        technician_email: agent.email,
        technician_name: agent.name,
        starts, ends,
        minutes: String(minutes),
        note: read.prose('note') || text(row.outcome),
        billable: row.actisbillable ?? '',
      };
    },
  },
  {
    feed: 'Assets', entityType: 'assets',
    mapping: {
      id: 'source_record_id', client_id: 'organization_package_record_id', site_id: 'location_package_record_id',
      name: 'name', inventory_number: 'asset_tag', assettype_name: 'asset_type_name', serial: 'serial_number',
      manufacturer_name: 'manufacturer', model: 'model', supplier_purchasedate: 'purchase_date', warranty_end: 'warranty_ends_on',
      status: 'status',
    },
    extensions: ['status_kind'],
    keep: ['status_name', 'username', 'inactive'],
    project: (read, index) => {
      const { row } = read;
      const keys = ['key_field', 'key_field2', 'key_field3'].map((column) => ({ name: text(row[`${column}_name`]), value: text(row[column]) }));
      const named = (pattern: RegExp) => keys.find((key) => key.value && pattern.test(key.name))?.value ?? '';
      return {
        ...row,
        client_id: read.link('client_id', index.clients, 'client'),
        site_id: read.link('site_id', index.siteClients, 'site'),
        name: keys[0].value || text(row.inventory_number),
        serial: named(/serial/i),
        model: named(/\bmodel\b/i),
        supplier_purchasedate: read.date('supplier_purchasedate'),
        warranty_end: read.date('warranty_end'),
        ...assetStatus(row),
        ...Object.fromEntries(keys.filter((key) => key.name && key.value).map((key) => [customLabel(key.name, 'Assets'), key.value])),
      };
    },
  },
  {
    feed: 'Items', entityType: 'products',
    mapping: {
      id: 'source_record_id', name: 'name', description: 'description', assetgroup_name: 'category_name',
      goodsoutunit: 'unit_of_measure', cost: 'cost_minor', purchase_currency_code_name: 'cost_currency',
    },
    // Not the SKU: the documentation does not say which field holds it.
    keep: ['manufacturer_name', 'supplier_part_code'],
    project: ({ row }) => ({
      ...row,
      cost: decimal(recurring(row) ? text(row.recurringcost) || row.costprice : row.costprice),
    }),
  },
  {
    feed: 'Items', entityType: 'catalog_prices',
    mapping: {
      id: 'source_record_id', product: 'product_package_record_id', kind: 'item_kind', name: 'name',
      price: 'rate_minor', sales_currency_code_name: 'currency',
    },
    project: ({ row }) => {
      const price = decimal(recurring(row) ? text(row.recurringprice) || row.baseprice : row.baseprice);
      if (!price) return null;
      return {
        id: row.id, product: row.id, kind: 'product', name: row.name ?? '', price,
        sales_currency_code_name: row.sales_currency_code_name ?? '',
      };
    },
  },
  {
    feed: 'ItemSuppliers', entityType: 'vendor_products',
    mapping: {
      id: 'source_record_id', item_id: 'product_package_record_id', supplier_name: 'vendor_name', supplier_sku: 'vendor_sku',
      cost: 'unit_cost_minor', currency_name: 'cost_currency', is_default: 'is_preferred',
    },
    project: (read, index) => ({
      ...read.row,
      item_id: read.link('item_id', index.items, 'item'),
      cost: decimal(read.row.cost),
    }),
  },
  {
    feed: 'Contracts', entityType: 'contracts',
    mapping: {
      id: 'source_record_id', client_id: 'organization_package_record_id', name: 'name', note: 'description',
      contract_status: 'status', start_date: 'starts_on', end_date: 'ends_on', billing_period_string: 'billing_frequency',
    },
    extensions: ['ref', 'refextra', 'contracttype_name', 'billingperiod', 'periodchargeamount', 'rate_minor'],
    project: (read, index, currency) => {
      const { row } = read;
      const starts = read.date('start_date');
      let ends = read.date('end_date');
      // The package validator refuses the whole import over one such row.
      if (starts && ends && ends < starts) ends = read.badDate('end_date', ends);
      const charge = decimal(row.periodchargeamount);
      const rate = charge && currency ? parseMoneyToMinorUnits(charge, currency) : null;
      return {
        ...row,
        client_id: read.link('client_id', index.clients, 'client'),
        name: text(row.ref) || text(row.refextra) || (idOf(row.id) && `HaloPSA ${idOf(row.id)}`),
        note: read.prose('note'),
        start_date: starts, end_date: ends,
        periodchargeamount: charge,
        rate_minor: rate?.ok ? String(rate.minor) : '',
      };
    },
  },
];

const inactive = (row: Row): boolean => normalizeBooleanFlag(text(row.inactive)) === 1;

/** AMP has no status column for these, so their inactive records arrive as active. */
const WITHOUT_STATUS: ReadonlySet<AmpEntityType> = new Set<AmpEntityType>(['organizations', 'locations', 'contacts']);

/**
 * The status Configure maps. An inactive asset can still be named "Active", so
 * it gets a name of its own, and a kind for when no Alga status has that name.
 */
function assetStatus(row: Row): { status: string; status_kind: string } {
  const name = text(row.status_name);
  if (!inactive(row)) return { status: name, status_kind: '' };
  return { status: name ? `${name} (inactive)` : 'Inactive', status_kind: 'archived' };
}

const recurring = (row: Row): boolean => normalizeBooleanFlag(text(row.isrecurringitem)) === 1;

/** Action ids look like a count within the ticket, so the ticket is part of the identity. */
function actionId(row: Row): string {
  const ticket = idOf(row.ticket_id), id = idOf(row.id);
  return ticket && id ? `${ticket}-${id}` : '';
}

/** The agent behind an action. Never matched to an Alga user here. */
function technician(row: Row, index: HaloIndex): { id: string; name: string; email: string } {
  const id = linkedId(row.actionby_agent_id) || linkedId(row.who_agentid);
  const agent = index.agents.get(id);
  return { id, name: agent?.name || text(row.who), email: agent?.email ?? '' };
}

/**
 * When the work happened. Arrival and completion count only when they span the
 * time taken: the import stores the interval, so a visit left open for days
 * would otherwise become days of work.
 */
function workInterval(read: RowReader, minutes: number): { starts: string; ends: string } {
  const quiet = new RowReader(read.row, 0, '', 'time_entries', null, new Set());
  const arrival = quiet.timestamp('actionarrivaldate');
  const completion = quiet.timestamp('actioncompletiondate');
  const span = arrival && completion ? (Date.parse(completion) - Date.parse(arrival)) / 60_000 : 0;
  const starts = Math.abs(span - minutes) <= 1 ? arrival : quiet.timestamp('datetime');
  if (!starts) return { starts: '', ends: '' };
  return { starts, ends: new Date(Date.parse(starts) + minutes * 60_000).toISOString() };
}

/** A custom field keeps its Halo label unless a column of the file has that name. */
function customLabel(label: string, feed: HaloPsaFeedName): string {
  const taken = PROJECTIONS.some((item) => item.feed === feed && (label in item.mapping || item.extensions?.includes(label)))
    || haloPsaFile(feed).columns.includes(label);
  return taken ? `${label} (custom field)` : label;
}

/** The puller's `custom_fields` object. Anything else in the cell is kept whole. */
function customFields(cell: string | undefined, feed: HaloPsaFeedName): Row {
  const raw = text(cell);
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return Object.fromEntries(Object.entries(parsed).map(([label, value]) => [
        customLabel(label, feed), typeof value === 'string' ? value : JSON.stringify(value),
      ]));
    }
  } catch { /* An edited file. */ }
  return { custom_fields: raw };
}

async function readSheet(inputDir: string, feed: HaloPsaFeedName): Promise<StreamingSheet | null> {
  const { fileName } = haloPsaFile(feed);
  const path = join(inputDir, fileName);
  if (!existsSync(path)) return null;
  // Our own pull writes decimal points, whatever a later copy has between its columns.
  const sheet = await streamSpreadsheet(path, { decimalMark: 'point' });
  if (!sheet.headers.includes('id')) throw new Error(`${fileName} has no "id" column. Use the file as the HaloPSA pull wrote it.`);
  return sheet;
}

async function buildIndex(sheets: Map<HaloPsaFeedName, StreamingSheet>): Promise<HaloIndex> {
  const index: HaloIndex = {
    clients: new Map(), siteClients: new Map(), users: new Map(), agents: new Map(), tickets: new Set(), items: new Set(),
  };
  const each = async (feed: HaloPsaFeedName, visit: (id: string, row: Row) => void) => {
    for await (const row of sheets.get(feed)?.rows ?? []) {
      const id = idOf(row.id);
      if (id) visit(id, row);
    }
  };
  await each('Clients', (id, row) => index.clients.set(id, text(row.name)));
  await each('Sites', (id, row) => {
    const client = linkedId(row.client_id);
    index.siteClients.set(id, index.clients.has(client) ? client : '');
  });
  await each('Users', (id, row) => index.users.set(id, {
    name: fullName(row), client: linkedId(row.client_id) || (index.siteClients.get(linkedId(row.site_id)) ?? ''),
  }));
  await each('Agents', (id, row) => index.agents.set(id, { name: fullName(row), email: text(row.email) }));
  await each('Tickets', (id) => index.tickets.add(id));
  await each('Items', (id) => index.items.add(id));
  return index;
}

/** One entity's rows, with the headers they carry: only the mapped and kept columns. */
async function prepare(
  projection: Projection,
  sheet: StreamingSheet,
  index: HaloIndex,
  currency: string | undefined,
  diagnostics: CsvConversionDiagnostic[],
  flattened: Set<string>,
): Promise<StreamingEntityRowsInput> {
  const { fileName } = haloPsaFile(projection.feed);
  const standard = new Set([...Object.keys(projection.mapping), ...(projection.keep ?? []), ...(projection.extensions ?? [])]);
  const known = new Set<string>([...haloPsaFile(projection.feed).columns, 'phone', 'number', 'category', 'serial', 'model', 'cost', 'rate_minor']);
  const hasCustom = sheet.headers.includes('custom_fields') || projection.feed === 'Assets';

  const rows = (report: CsvConversionDiagnostic[] | null) => ({ async *[Symbol.asyncIterator]() {
    let inactiveRows = 0;
    for await (const source of sheet.rows) {
      const number = fileRowOf(source)!;
      const row: Row = { ...source, id: idOf(source.id) };
      const read = new RowReader(row, number, fileName, projection.entityType, report, flattened);
      if (!row.id) {
        // One report per row: a file can feed two entities.
        if (projection.entityType !== 'time_entries' && projection.entityType !== 'catalog_prices') {
          read.warn('CSV_MISSING_REQUIRED', 'the record has no id and was skipped.', { columns: 'id' });
        }
        continue;
      }
      const projected = projection.project(read, index, currency);
      if (!projected) continue;
      if (inactive(row)) inactiveRows += 1;
      const output: Row = Object.create(null) as Row;
      const custom = hasCustom ? customFields(source.custom_fields, projection.feed) : {};
      for (const [header, value] of Object.entries({ ...projected, ...custom })) {
        if (value && (standard.has(header) || !known.has(header) || header in custom)) output[header] = value;
      }
      yield withFileRow(output, number);
    }
    // One report per file: an old account can hold thousands of them.
    if (inactiveRows > 0 && WITHOUT_STATUS.has(projection.entityType)) {
      report?.push({
        severity: 'warning', code: 'HALO_INACTIVE_AS_ACTIVE' satisfies HaloCode, entityType: projection.entityType,
        message: `${fileName}: ${inactiveRows} record(s) are inactive in HaloPSA and import as active.`,
        params: { feed: fileName, count: inactiveRows },
      });
    }
  } });

  // Custom field names are only known from the rows, so those files are read
  // once for their headers. Actions, by far the largest, has none.
  const headers = [...standard];
  if (hasCustom) {
    const present = new Set<string>();
    for await (const row of rows(null)) for (const header of Object.keys(row)) present.add(header);
    for (const header of present) if (!standard.has(header)) headers.push(header);
    for (const header of projection.keep ?? []) if (!present.has(header)) headers.splice(headers.indexOf(header), 1);
  }
  return {
    entityType: projection.entityType, label: fileName, mapping: projection.mapping, headers,
    rows: rows(diagnostics), extensionColumns: projection.extensions, defaultCurrency: currency,
  };
}

export const haloPsaConnector: AmpConnector = {
  descriptor: haloPsaDescriptor,

  async produce({ inputDir, outputPath, namespace, defaultCurrency, excludeRecordTypes }) {
    const excluded = selectedExclusions(haloPsaRecordTypes, excludeRecordTypes);
    for (const [name, value] of Object.entries({ inputDir, outputPath, namespace })) {
      if (typeof value !== 'string' || !value.trim()) throw new Error(`halopsa-rest requires a non-empty "${name}".`);
    }
    const sheets = new Map<HaloPsaFeedName, StreamingSheet>();
    const missing: string[] = [];
    for (const file of HALOPSA_FILES) {
      // Left out even when the file is there, so nothing can point into it.
      if (excluded.includes(haloPsaFiles[file.fileName])) continue;
      const sheet = await readSheet(inputDir, file.feed);
      if (sheet) sheets.set(file.feed, sheet);
      else if (!('optional' in file)) missing.push(file.fileName);
    }
    if (missing.length > 0) {
      throw new Error(`HaloPSA directory ${inputDir} is missing required file(s): ${missing.join(', ')}. `
        + 'Run "alga-migrate pull halopsa-rest" to download them.');
    }

    const index = await buildIndex(sheets);
    const diagnostics: CsvConversionDiagnostic[] = [...sheets].flatMap(([feed, sheet]) => {
      const { fileName } = haloPsaFile(feed);
      return fileFormatNotes(sheet, fileName, fileName);
    });
    const flattened = new Set<string>();
    const inputs: StreamingEntityRowsInput[] = [];
    for (const projection of PROJECTIONS) {
      const sheet = sheets.get(projection.feed);
      // Time is left out on its own by keeping the actions as comments only.
      if (sheet && !excluded.includes(projection.entityType)) inputs.push(await prepare(projection, sheet, index, defaultCurrency, diagnostics, flattened));
    }

    const attachments = sheets.get('Attachments');
    const result = await runConversion({
      excludeRecordTypes: excluded,
      outputPath,
      namespace: `halopsa:${namespace}`,
      sourceSystem: SOURCE_SYSTEM,
      producerName: haloPsaDescriptor.name,
      producerVersion: haloPsaDescriptor.version,
      inputs,
      extraDiagnostics: diagnostics,
      // Other tools matched these records to HaloPSA by id. The package carries
      // the ids; after import they are read from the migration ledger.
      externalIdentifierTypes: ['organizations', 'locations', 'contacts', 'assets', 'products'],
      ticketAttachments: attachments && attachmentRows(attachments, diagnostics),
    });

    if (!result.valid) {
      throw new AmpConnectorValidationError(
        `halopsa-rest produced a package that fails AMP validation (${result.validationDiagnosticCount} diagnostic(s)). ` +
          `Inspect ${outputPath} with "alga-migrate validate".`,
        result.validation.diagnostics,
        result.validationDiagnosticCount,
      );
    }
    return { manifest: result.manifest, rowCounts: result.rowCounts, diagnostics: result.diagnostics, diagnosticCount: result.diagnosticCount };
  },
};

/** A file shown on two related tickets is listed under each. */
async function* attachmentRows(sheet: StreamingSheet, diagnostics: CsvConversionDiagnostic[]) {
  const seen = new Set<string>();
  for await (const row of sheet.rows) {
    const ticket = linkedId(row.ticket_id), id = idOf(row.id);
    if (!ticket || !id) {
      const number = fileRowOf(row);
      diagnostics.push({
        severity: 'warning', code: 'CSV_MISSING_REQUIRED', sourceRow: number, params: { feed: 'Attachments.csv', columns: 'ticket_id, id' },
        message: `Attachments.csv row ${number}: the ticket or file id is missing; the row was skipped.`,
      });
      continue;
    }
    const key = `${ticket}-${id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    yield { id: key, ticket, name: text(row.filename), size: text(row.filesize) };
  }
}
