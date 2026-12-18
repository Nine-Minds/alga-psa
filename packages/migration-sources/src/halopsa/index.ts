/**
 * The HaloPSA puller.
 *
 * Reads the REST API with an API application's client id and secret and writes
 * one CSV per resource, with the columns the connector declares and nothing
 * else. `GET` only; the OAuth token request is the one exception.
 *
 * Written from HaloPSA's published documentation and never run against a real
 * account. Each assumption the documentation does not settle is marked
 * "unconfirmed" here and listed in `HALOPSA_UNCONFIRMED`, next to the connector.
 */
import { haloPsaDescriptor, type HaloPsaFeedName } from '@alga-psa/migration-connectors';
import type { LookupFn } from '@alga-psa/core/net/safeFetch';
import {
  PullError,
  type MigrationPuller,
  type PullBoardChoice,
  type PullCheckFeed,
  type PullCheckResult,
  type PullContext,
  type PullFeedDescriptor,
  type PullFeedState,
  type PullFeedStored,
  type PullFeedWriter,
  type PullOptions,
  type PullResult,
  type PullSink,
  type ValidatedPullConnection,
} from '../framework';
import { PullHttpClient } from '../http';
import type { PullOutboundPolicy, PullRequestFn } from '../transport';
import {
  HALOPSA_ACTION_COUNT,
  HALOPSA_MAX_ATTEMPTS,
  HALOPSA_OPTIONAL_FEEDS,
  HALOPSA_PAGE_SIZE,
  HALOPSA_PULL_FEEDS,
  HALOPSA_REQUEST_INTERVAL_MS,
} from './feeds';

const recordTypes = haloPsaDescriptor.recordTypes!;
const SOURCE_TYPE = 'halopsa-rest';
const LABELS = 'importExport.migration.pull.fields.halopsa';

/** The names are those on HaloPSA's own Config > Integrations > Halo API page. */
export const HALOPSA_FIELDS = [
  { name: 'baseUrl', kind: 'text' as const, labelKey: `${LABELS}.baseUrl`, helpKey: `${LABELS}.baseUrlHelp`, required: true, maxLength: 200 },
  { name: 'authUrl', kind: 'text' as const, labelKey: `${LABELS}.authUrl`, helpKey: `${LABELS}.authUrlHelp`, required: true, maxLength: 200 },
  { name: 'tenant', kind: 'text' as const, labelKey: `${LABELS}.tenant`, helpKey: `${LABELS}.tenantHelp`, required: false, maxLength: 100 },
  { name: 'clientId', kind: 'text' as const, labelKey: `${LABELS}.clientId`, helpKey: `${LABELS}.clientIdHelp`, required: true, maxLength: 200 },
  { name: 'clientSecret', kind: 'secret' as const, labelKey: `${LABELS}.clientSecret`, required: true, maxLength: 400 },
  { name: 'scope', kind: 'text' as const, labelKey: `${LABELS}.scope`, helpKey: `${LABELS}.scopeHelp`, required: false, defaultValue: 'all', maxLength: 400 },
] as const;

export interface HaloPsaPullerDeps {
  request?: PullRequestFn;
  lookup?: LookupFn;
  outbound?: PullOutboundPolicy;
  sleep?: (ms: number) => Promise<void>;
  pageSize?: number;
  actionCount?: number;
  requestIntervalMs?: number;
}

type HaloRow = Record<string, unknown>;
type Params = Record<string, string | number | boolean>;

interface Page { rows: HaloRow[]; total: number | null }

/** One step of a feed: rows to store, and where to continue after them. */
interface Batch { rows: HaloRow[]; position: string }

/** `<authorisation server>/token`, with the tenant a hosted account needs. */
export function haloPsaTokenUrl(authUrl: string, tenant?: string): string {
  const base = authUrl.trim().replace(/\/+$/, '').replace(/\/token$/i, '');
  return `${base}/token${tenant ? `?tenant=${encodeURIComponent(tenant)}` : ''}`;
}

/** Reads one account at the pace HaloPSA allows. */
class HaloSession {
  private readonly http: PullHttpClient;
  private readonly signal: AbortSignal;
  private readonly interval: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private lastRequest = 0;

  constructor(connection: ValidatedPullConnection, context: PullContext, deps: HaloPsaPullerDeps) {
    const value = (name: string) => String(connection.values[name] ?? '').trim();
    this.signal = context.signal;
    this.interval = deps.requestIntervalMs ?? HALOPSA_REQUEST_INTERVAL_MS;
    this.sleep = deps.sleep ?? ((ms) => new Promise((resolve) => { setTimeout(resolve, ms); }));
    this.http = new PullHttpClient({
      baseUrl: value('baseUrl'),
      auth: {
        kind: 'oauth-cc',
        tokenUrl: haloPsaTokenUrl(value('authUrl'), value('tenant')),
        clientId: value('clientId'),
        clientSecret: value('clientSecret'),
        scope: value('scope') || 'all',
      },
      request: deps.request,
      lookup: deps.lookup,
      outbound: context.outbound ?? deps.outbound,
      sleep: this.sleep,
      maxAttempts: HALOPSA_MAX_ATTEMPTS,
    });
  }

  async get(resource: string, params: Params = {}): Promise<unknown> {
    if (this.signal.aborted) throw new PullError('source_pull_failed', 'The pull was cancelled');
    const wait = this.lastRequest + this.interval - Date.now();
    if (wait > 0) await this.sleep(wait);
    this.lastRequest = Date.now();
    const query = new URLSearchParams(Object.entries(params).map(([name, value]) => [name, String(value)]));
    try {
      return await this.http.getJson(`${this.http.baseUrl}/${resource}${query.size ? `?${query}` : ''}`, this.signal);
    } catch (error) {
      // Halo grants permissions per area, so the operator needs to know which.
      if (error instanceof PullError && error.code === 'source_permission_missing') {
        throw new PullError(error.code, `HaloPSA refused /${resource}: the API application or its agent may not read it`);
      }
      throw error;
    }
  }

  /** A list, whether Halo wraps it or returns it bare (unconfirmed for the lookups). */
  async list(resource: string, key: string, params: Params = {}): Promise<Page> {
    const body = await this.get(resource, params);
    const rows = Array.isArray(body) ? body : (body as HaloRow | null)?.[key];
    if (!Array.isArray(rows)) {
      throw new PullError('source_feed_missing', `HaloPSA /${resource} did not return a "${key}" list`);
    }
    const total = Array.isArray(body) ? undefined : (body as HaloRow).record_count;
    return { rows: rows.filter((row) => row && typeof row === 'object') as HaloRow[], total: typeof total === 'number' ? total : null };
  }

  /** One record in full, or nothing when it was deleted after it was listed. */
  async one(resource: string, id: string): Promise<HaloRow> {
    try {
      const body = await this.get(`${resource}/${encodeURIComponent(id)}`, { includedetails: true });
      return body && typeof body === 'object' && !Array.isArray(body) ? body as HaloRow : {};
    } catch (error) {
      if (error instanceof PullError && error.code === 'source_feed_missing') return {};
      throw error;
    }
  }
}

const idOf = (value: unknown): string => {
  const number = Number(value);
  return value === null || value === undefined || value === '' || !Number.isFinite(number) ? '' : String(number);
};
const positive = (value: unknown): string => (Number(value) > 0 ? idOf(value) : '');
const text = (value: unknown): string => (value === null || value === undefined ? '' : String(value).trim());

/**
 * Every row of a paged list, each once.
 *
 * The end is `record_count` when Halo sends it, not a short page: the page size
 * limit is documented for Tickets only, so another list may return fewer rows
 * than asked. A list that ends short of its own count is an error, never a
 * quiet gap.
 */
async function* pages(
  session: HaloSession,
  resource: string,
  key: string,
  pageSize: number,
  params: Params,
  position: string | null,
): AsyncGenerator<Batch> {
  const [startPage, startSeen] = (position ?? '1:0').split(':').map(Number);
  let page = startPage, count = startSeen;
  const seen = new Set<string>();
  for (;;) {
    const { rows, total } = await session.list(resource, key, {
      ...params, pageinate: true, page_size: pageSize, page_no: page, order: 'id', orderdesc: false,
    });
    const fresh = rows.filter((row) => {
      const id = idOf(row.id);
      return id !== '' && !seen.has(id) && Boolean(seen.add(id));
    });
    count += fresh.length;
    page += 1;
    yield { rows: fresh, position: `${page}:${count}` };
    if (total === null ? fresh.length === 0 : count >= total) return;
    if (fresh.length === 0) {
      throw new PullError('source_pull_incomplete', `HaloPSA /${resource} reports ${total} records and returned ${count}`);
    }
  }
}

/**
 * Names that say a field holds a credential. Halo marks password fields and
 * encrypted ones; whether that covers every secret is unconfirmed.
 */
const SECRET_LABEL = /passw|passphrase|secret|credential|api.?key|private.?key|token/i;

function isSecretField(field: HaloRow): boolean {
  return field.value_is_password_id === true || field.isencrypted === true
    || SECRET_LABEL.test(`${text(field.name)} ${text(field.label)}`);
}

/** The custom fields of a record as one JSON cell, without secrets or blanks. */
function customFields(row: HaloRow): string {
  if (!Array.isArray(row.customfields)) return '';
  const values: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const field of row.customfields as HaloRow[]) {
    if (!field || isSecretField(field)) continue;
    const value = text(field.display) || (typeof field.value === 'object' ? '' : text(field.value));
    const label = text(field.label) || text(field.name);
    if (value && label) values[label in values ? `${label} (${text(field.name) || idOf(field.id)})` : label] = value;
  }
  return Object.keys(values).length > 0 ? JSON.stringify(values) : '';
}

/** Milliseconds of a Halo date; without an offset it is read as UTC (unconfirmed). */
function instant(value: unknown): number {
  const raw = text(value);
  return Date.parse(/(?:Z|[+-]\d{2}:?\d{2})$/i.test(raw) || raw.length <= 10 ? raw : `${raw}Z`);
}

interface Lookups {
  statuses: Map<string, string>;
  /** `sla:priority`, and the priority alone where every SLA agrees on the name. */
  priorities: Map<string, string>;
  types: Map<string, string>;
  teams: Map<string, string>;
}

/** One account being read: the session, the options and what they share. */
class HaloAccount {
  private lookupsPromise: Promise<Lookups> | null = null;
  private fieldIds: Promise<string> | null = null;
  /** Selected ticket id -> whether it may have files. Null until it is complete. */
  private selected: Map<string, boolean> | null = null;
  readonly session: HaloSession;
  private readonly options: PullOptions;
  private readonly context: PullContext;
  private readonly pageSize: number;
  private readonly actionCount: number;

  constructor(session: HaloSession, options: PullOptions, context: PullContext, deps: HaloPsaPullerDeps) {
    this.session = session;
    this.options = options;
    this.context = context;
    this.pageSize = deps.pageSize ?? HALOPSA_PAGE_SIZE;
    this.actionCount = deps.actionCount ?? HALOPSA_ACTION_COUNT;
  }

  /** The rows of one feed, from where an earlier attempt stored up to. */
  feed(name: HaloPsaFeedName, position: string | null): AsyncGenerator<Batch> {
    const includeInactive = { includeactive: true, includeinactive: true };
    switch (name) {
      case 'Clients': return this.entities('Client', 'clients', includeInactive, position);
      case 'Sites': return this.entities('Site', 'sites', { ...includeInactive, includeaddress: true }, position);
      case 'Users': return this.entities('Users', 'users', includeInactive, position);
      case 'Assets': return this.entities('Asset', 'assets', includeInactive, position);
      case 'Agents': return this.agents();
      case 'Tickets': return this.tickets(position);
      case 'Actions': return this.perTicket(position, (id) => this.actions(id));
      case 'Attachments': return this.perTicket(position, (id, files) => (files ? this.attachments(id) : []));
      // Active items only: an item record does not say that it is inactive.
      case 'Items': return this.entities('Item', 'items', {}, position);
      case 'ItemSuppliers': return this.details('Item', 'items', {}, position, itemSuppliers);
      case 'Contracts': return this.details('ClientContract', 'contracts', { includeinactive: true }, position,
        (row, detail) => [withCustomFields({ ...row, ...detail })]);
    }
  }

  private async* entities(resource: string, key: string, params: Params, position: string | null): AsyncGenerator<Batch> {
    const fields = resource === 'Item' ? {} : await this.customFieldParams();
    for await (const batch of pages(this.session, resource, key, this.pageSize, { ...params, ...fields }, position)) {
      yield { ...batch, rows: batch.rows.map(withCustomFields) };
    }
  }

  /** A list whose rows need a request each. Continues at the page, not the row. */
  private async* details(
    resource: string, key: string, params: Params, position: string | null,
    expand: (row: HaloRow, detail: HaloRow) => HaloRow[],
  ): AsyncGenerator<Batch> {
    for await (const batch of pages(this.session, resource, key, this.pageSize, params, position)) {
      const rows: HaloRow[] = [];
      for (const row of batch.rows) {
        rows.push(...expand(row, await this.session.one(resource, idOf(row.id))));
      }
      yield { ...batch, rows };
    }
  }

  private async* agents(): AsyncGenerator<Batch> {
    const { rows } = await this.session.list('Agent', 'agents', { includeenabled: true, includedisabled: true });
    yield { rows, position: 'done' };
  }

  /** `domain=reqs` is documented as tickets, as opposed to opportunities and projects. */
  private ticketPages(position: string | null, params: Params = {}): AsyncGenerator<Batch> {
    return pages(this.session, 'Tickets', 'tickets', this.pageSize, { domain: 'reqs', ...params }, position);
  }

  private async* tickets(position: string | null): AsyncGenerator<Batch> {
    await this.assertClosedTicketsListed();
    const lookups = await this.lookups();
    const selected = new Map<string, boolean>();
    for await (const batch of this.ticketPages(position, await this.customFieldParams())) {
      const rows: HaloRow[] = [];
      for (const listed of this.select(batch.rows, lookups)) {
        // The published example of a list row has no description (unconfirmed),
        // so a row that lacks the field is read on its own.
        const row = 'details' in listed && 'user_id' in listed
          ? listed : { ...listed, ...await this.session.one('Tickets', idOf(listed.id)) };
        selected.set(idOf(row.id), mayHaveFiles(row));
        rows.push(withCustomFields({
          ...row,
          user_id: positive(row.user_id),
          status_name: text(row.status_name) || lookups.statuses.get(idOf(row.status_id)),
          priority_name: text(row.priority_name) || lookups.priorities.get(`${idOf(row.sla_id)}:${idOf(row.priority_id)}`)
            || lookups.priorities.get(idOf(row.priority_id)),
          tickettype_name: text(row.tickettype_name) || lookups.types.get(idOf(row.tickettype_id)),
          team: text(row.team) || lookups.teams.get(idOf(row.team_id)),
        }));
      }
      yield { ...batch, rows };
    }
    // Only a pass from the first page has seen every selected ticket.
    if (position === null) this.selected = selected;
  }

  /**
   * The options, applied here: the documentation describes no way to ask for
   * tickets by update date, and the dialog promises "changed on or after".
   */
  private select(rows: HaloRow[], lookups: Lookups): HaloRow[] {
    const since = this.options.since ? Date.parse(this.options.since) : null;
    const boards = new Set(this.options.excludeBoards ?? []);
    const teamIds = new Map([...lookups.teams].map(([id, name]) => [name, id]));
    return rows.filter((row) => {
      if (row.is_opportunity === true) return false;
      if (boards.size > 0 && boards.has(positive(row.team_id) || (teamIds.get(text(row.team)) ?? ''))) return false;
      if (since === null) return true;
      const changed = [row.last_update, row.dateoccurred].map(instant).filter((time) => !Number.isNaN(time));
      // A ticket without any date cannot be ruled out, so it stays in.
      return changed.length === 0 || Math.max(...changed) >= since;
    });
  }

  /**
   * Whether the plain list holds closed tickets is unconfirmed. If it holds no
   * more than the open ones while closed ones exist, history would be lost, so
   * the pull stops and says so.
   */
  async assertClosedTicketsListed(): Promise<void> {
    const count = async (params: Params) => (await this.session.list('Tickets', 'tickets', {
      domain: 'reqs', pageinate: true, page_size: 1, page_no: 1, ...params,
    })).total ?? 0;
    const closed = await count({ closed_only: true });
    if (closed === 0) return;
    const [all, open] = [await count({}), await count({ open_only: true })];
    if (all <= open) {
      throw new PullError('source_pull_incomplete', `HaloPSA holds ${closed} closed tickets that its ticket list leaves out`);
    }
  }

  /**
   * The tickets whose actions and files belong in the import, in id order. After
   * a restart the ticket file is already stored and cannot be read back, so the
   * ids come from HaloPSA again. Each page yields an empty batch: it reports on
   * the file being pulled, and leaves the stored ticket file's row alone.
   */
  private async* rebuildSelection(position: string): AsyncGenerator<Batch> {
    const lookups = await this.lookups();
    const selected = new Map<string, boolean>();
    for await (const batch of this.ticketPages(null)) {
      for (const row of this.select(batch.rows, lookups)) selected.set(idOf(row.id), mayHaveFiles(row));
      yield { rows: [], position };
    }
    this.context.logger.info('[pull:halopsa] rebuilt the selected ticket set after a resume', { tickets: selected.size });
    this.selected = selected;
  }

  private async* perTicket(
    position: string | null,
    read: (ticket: string, files: boolean) => Promise<HaloRow[]> | HaloRow[],
  ): AsyncGenerator<Batch> {
    const after = position === null ? 0 : Number(position);
    if (!this.selected) yield* this.rebuildSelection(String(after));
    const tickets = [...this.selected ?? []].sort(([left], [right]) => Number(left) - Number(right));
    for (const [id, files] of tickets) {
      if (Number(id) > after) yield { rows: await read(id, files), position: id };
    }
  }

  /**
   * One ticket's actions, all of them. `/Actions` has no pages, only a `count`
   * whose limit is unconfirmed, so the answer is compared with `record_count`.
   */
  private async actions(ticket: string): Promise<HaloRow[]> {
    const read = (count: number, params: Params = { excludesys: true }) => this.session.list('Actions', 'actions', {
      ticket_id: ticket, count, includehtmlnote: true, ...params,
    });
    const short = (returned: number, expected: string) => new PullError('source_pull_incomplete',
      `HaloPSA returned ${returned} actions on ticket ${ticket} and holds ${expected}`);
    let count = this.actionCount;
    let page = await read(count);
    if (page.total === null) {
      // Without a total, a full answer may be a cut one, so ask for more.
      while (page.rows.length >= count) {
        const before = page.rows.length;
        count *= 2;
        page = await read(count);
        if (page.rows.length <= before) throw short(page.rows.length, 'possibly more');
      }
    } else if (page.rows.length < page.total) {
      if (count < page.total) page = await read(page.total);
      if (page.total !== null && page.rows.length < page.total) {
        // The total may include the system actions that were left out.
        const every = await read(page.total, {});
        if (every.rows.length < (every.total ?? page.total)) throw short(page.rows.length, String(page.total));
      }
    }
    return page.rows.map((row) => ({
      ...row,
      ticket_id: ticket,
      note: text(row.note) || text(row.note_html),
      who: text(row.who) || text(row.who_display_name),
    }));
  }

  private async attachments(ticket: string): Promise<HaloRow[]> {
    const { rows } = await this.session.list('Attachment', 'attachments', { ticket_id: ticket });
    return rows.map((row) => ({ ...row, ticket_id: ticket }));
  }

  /** Names for the ids on tickets. A lookup that cannot be read costs the name, not the import. */
  lookups(): Promise<Lookups> {
    this.lookupsPromise ??= (async () => {
      const names = (rows: HaloRow[]) => new Map(rows.map((row) => [idOf(row.id), text(row.name)]));
      const statuses = names(await this.lookup('Status', 'statuses', { showall: true }));
      const types = names(await this.lookup('TicketType', 'tickettypes', { showall: true, showinactive: true }));
      const teams = names(await this.teamRows());
      const priorities = new Map<string, string>();
      for (const row of await this.lookup('Priority', 'priorities')) {
        const id = idOf(row.priorityid), name = text(row.name);
        if (!id || !name) continue;
        priorities.set(`${idOf(row.slaid)}:${id}`, name);
        priorities.set(id, (priorities.get(id) ?? name) === name ? name : '');
      }
      return { statuses, priorities, types, teams };
    })();
    return this.lookupsPromise;
  }

  teamRows(): Promise<HaloRow[]> {
    return this.lookup('Team', 'teams', { showall: true, includeenabled: true, includedisabled: true });
  }

  private async lookup(resource: string, key: string, params: Params = {}): Promise<HaloRow[]> {
    try {
      return (await this.session.list(resource, key, params)).rows;
    } catch (error) {
      if (!isUnavailable(error)) throw error;
      this.context.logger.warn('[pull:halopsa] lookup unavailable', { resource });
      return [];
    }
  }

  /**
   * Lists return custom fields only when asked by id. Which ids belong to which
   * list is unconfirmed, so every list is asked for all of them, up to what fits
   * in a query string.
   */
  private async customFieldParams(): Promise<Params> {
    this.fieldIds ??= (async () => {
      const fields = (await this.lookup('FieldInfo', 'fields')).filter((field) => !isSecretField(field)).map((field) => positive(field.id)).filter(Boolean);
      let ids = '';
      for (const [index, id] of fields.entries()) {
        if (ids.length + id.length > 1500) {
          this.context.logger.warn('[pull:halopsa] too many custom fields for one request', { left: fields.length - index });
          break;
        }
        ids += `${ids ? ',' : ''}${id}`;
      }
      return ids;
    })();
    const ids = await this.fieldIds;
    return ids ? { include_custom_fields: ids } : {};
  }
}

const isExcluded = (feed: PullFeedDescriptor, options: PullOptions): boolean =>
  Boolean(feed.recordType && options.excludeRecordTypes?.includes(feed.recordType));

const mayHaveFiles = (row: HaloRow): boolean => Number(row.attachment_count ?? 1) !== 0;

function withCustomFields(row: HaloRow): HaloRow {
  return { ...row, custom_fields: customFields(row) };
}

/** Supplier offers of one item, else the default supplier on the item itself. */
function itemSuppliers(row: HaloRow, detail: HaloRow): HaloRow[] {
  const item = { ...row, ...detail };
  const offers = (Array.isArray(item.item_suppliers) ? item.item_suppliers as HaloRow[] : [])
    // A price agreed for one client or client group is not the catalog's.
    .filter((offer) => offer && !positive(offer.client_id) && !positive(offer.top_level_id) && !positive(offer.customer_type_id));
  if (offers.length === 0 && text(item.supplier_name)) {
    return [{
      id: `item-${idOf(item.id)}`, item_id: item.id, supplier_name: item.supplier_name, supplier_sku: item.supplier_part_code,
      cost: item.costprice, currency_name: item.purchase_currency_code_name, is_default: true,
    }];
  }
  return offers.map((offer) => {
    const isDefault = positive(offer.supplier_id) !== '' && positive(offer.supplier_id) === positive(item.supplier_id);
    return {
      ...offer, item_id: item.id, is_default: isDefault,
      supplier_sku: text(offer.supplier_sku) || (isDefault ? item.supplier_part_code : ''),
    };
  });
}

function isUnavailable(error: unknown): boolean {
  return error instanceof PullError && (error.code === 'source_feed_missing' || error.code === 'source_permission_missing');
}

function progressOf(feed: HaloPsaFeedName, received: number, parts: number, state: PullFeedState) {
  const { fileName } = HALOPSA_PULL_FEEDS.find((candidate) => candidate.feed === feed)!;
  return { feed, fileName, atSource: null, selected: null, received, parts, state };
}

/** Only the declared columns leave the puller, whatever Halo sent. */
function allowed(feed: PullFeedDescriptor, rows: HaloRow[]): HaloRow[] {
  return rows.map((row) => Object.fromEntries((feed.columns ?? []).map((column) => [column, row[column] ?? ''])));
}

export function createHaloPsaPuller(deps: HaloPsaPullerDeps = {}): MigrationPuller {
  return {
    sourceType: SOURCE_TYPE,
    fields: HALOPSA_FIELDS,
    feeds: HALOPSA_PULL_FEEDS,
    // Halo's teams are what the dialog calls boards.
    recordTypes,
    options: { since: true, excludeBoards: true, excludeRecordTypes: true, recordTypes },

    async check(connection, options, context): Promise<PullCheckResult> {
      const session = new HaloSession(connection, context, deps);
      const account = new HaloAccount(session, options, context, deps);
      const first = async (resource: string, key: string, params: Params = {}): Promise<Page> =>
        session.list(resource, key, { ...params, pageinate: true, page_size: 1, page_no: 1 });
      const inactive = { includeactive: true, includeinactive: true };
      let ticket = '';
      const filtered = Boolean(options.since) || (options.excludeBoards ?? []).length > 0;

      /** The count at the source, or null where HaloPSA offers none. */
      const counts: Record<HaloPsaFeedName, () => Promise<number | null>> = {
        Clients: async () => (await first('Client', 'clients', inactive)).total,
        Sites: async () => (await first('Site', 'sites', inactive)).total,
        Users: async () => (await first('Users', 'users', inactive)).total,
        Agents: async () => (await session.list('Agent', 'agents', { includeenabled: true, includedisabled: true })).rows.length,
        Tickets: async () => {
          const { rows, total } = await first('Tickets', 'tickets', { domain: 'reqs' });
          ticket = idOf(rows[0]?.id);
          await account.assertClosedTicketsListed();
          return total;
        },
        // Both are only readable ticket by ticket, so one is tried.
        Actions: async () => { if (ticket) await session.list('Actions', 'actions', { ticket_id: ticket, count: 1 }); return null; },
        Attachments: async () => { if (ticket) await session.list('Attachment', 'attachments', { ticket_id: ticket }); return null; },
        Assets: async () => (await first('Asset', 'assets', inactive)).total,
        Items: async () => (await first('Item', 'items')).total,
        ItemSuppliers: async () => {
          const item = idOf((await first('Item', 'items')).rows[0]?.id);
          if (item) await session.one('Item', item);
          return null;
        },
        Contracts: async () => (await first('ClientContract', 'contracts', { includeinactive: true })).total,
      };

      const feeds: PullCheckFeed[] = [];
      const unreadable: string[] = [];
      for (const feed of HALOPSA_PULL_FEEDS) {
        if (isExcluded(feed, options)) {
          // HaloPSA has no count without a record, so a left out type is not
          // asked for. The review keeps the total of an earlier check.
          feeds.push({ feed: feed.feed, fileName: feed.fileName, reachable: false, atSource: null, selected: null, excluded: true });
          continue;
        }
        try {
          const atSource = await counts[feed.feed]();
          feeds.push({
            feed: feed.feed, fileName: feed.fileName, reachable: true, atSource,
            // The options are applied while copying, so their effect is not known yet.
            selected: feed.filteredBySince && filtered ? null : atSource,
          });
        } catch (error) {
          // A required file that is refused can still be left out in the review.
          // Left selected, it fails the pull.
          const optional = HALOPSA_OPTIONAL_FEEDS.has(feed.feed);
          if (!(optional || feed.excludable) || !isUnavailable(error)) throw error;
          const message = error instanceof Error ? error.message : String(error);
          context.logger.warn('[pull:halopsa] feed could not be read', { feed: feed.feed, message });
          unreadable.push(feed.feed);
          // Zero for a file the pull goes on without: null would count it at what the source holds.
          feeds.push({ feed: feed.feed, fileName: feed.fileName, reachable: false, atSource: null, selected: optional ? 0 : null, message });
        }
      }

      const boards: PullBoardChoice[] = [];
      const ticketsRead = feeds.some((feed) => feed.feed === 'Tickets' && feed.reachable);
      for (const team of ticketsRead ? await account.teamRows() : []) {
        const id = positive(team.id), name = text(team.name);
        if (!id || !name) continue;
        const { total } = await first('Tickets', 'tickets', { domain: 'reqs', team: id });
        // Teams for projects and opportunities hold no tickets to leave out.
        if (total !== 0) boards.push({ id, name, tickets: total ?? 0 });
      }
      return { feeds, unreadable, ...(boards.length > 0 ? { boards } : {}) };
    },

    async pull(connection, options, sink: PullSink, context): Promise<PullResult> {
      const account = new HaloAccount(new HaloSession(connection, context, deps), options, context, deps);
      const checkpoint = (await context.checkpoints.load()) ?? { completedFeeds: [] };
      const completed = new Set(checkpoint.completedFeeds);
      const stored: PullFeedStored[] = [];

      for (const feed of HALOPSA_PULL_FEEDS) {
        if (completed.has(feed.feed) || isExcluded(feed, options)) continue;
        const resuming = checkpoint.feed === feed.feed;
        const firstPart = resuming ? (checkpoint.nextPart ?? 1) : 1;
        const before = resuming ? (checkpoint.records ?? 0) : 0;
        const batches = account.feed(feed.feed, resuming ? (checkpoint.position ?? null) : null);

        // Opened with the first row: until then an optional feed can still turn
        // out to be out of reach, and is left out instead of failing the pull.
        let writer: PullFeedWriter | null = null;
        let parts = firstPart - 1;
        let received = before;
        context.logger.info('[pull:halopsa] feed started', {
          feed: feed.feed, resumeFrom: resuming ? checkpoint.position ?? null : null, part: firstPart,
        });
        try {
          for await (const { rows, position } of batches) {
            if (context.signal.aborted) throw new PullError('source_pull_failed', 'The pull was cancelled');
            if (rows.length > 0) {
              writer ??= await sink.openFeed(feed, firstPart);
              const result = await writer.write(allowed(feed, rows));
              received = before + result.storedRecords + result.bufferedRecords;
              if (result.flushedPart !== null) {
                parts = result.flushedPart;
                // Only a stored part moves the position. Buffered rows are lost to a restart.
                await context.checkpoints.save({
                  completedFeeds: [...completed], feed: feed.feed, nextPart: parts + 1, position,
                  records: before + result.storedRecords,
                });
              }
            }
            // Also for a ticket without actions, so a long quiet stretch is not taken for a stall.
            await context.onProgress(progressOf(feed.feed, received, parts, writer || resuming ? 'pulling' : 'pending'));
          }
        } catch (error) {
          if (writer || resuming || !HALOPSA_OPTIONAL_FEEDS.has(feed.feed) || !isUnavailable(error)) throw error;
          context.logger.warn('[pull:halopsa] optional feed unavailable', { feed: feed.feed });
          continue;
        }
        writer ??= await sink.openFeed(feed, firstPart);

        const written = await writer.close();
        const total = before + written.records;
        const storedParts = Math.max(written.parts + (firstPart - 1), parts);
        stored.push({ ...written, records: total, parts: storedParts });
        completed.add(feed.feed);
        await context.checkpoints.save({ completedFeeds: [...completed] });
        await context.onProgress(progressOf(feed.feed, total, storedParts, 'stored'));
        context.logger.info('[pull:halopsa] feed stored', { feed: feed.feed, records: total, parts: storedParts });
      }
      return { feeds: stored };
    },
  };
}

export const haloPsaPuller = createHaloPsaPuller();
