import type { EmulatorCore, HostEnv } from '@alga-psa/emulator-host';

/** NestJS-shaped error, which is what the published spec's 4xx answers suggest. */
export class SalesbuildrWireError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly headers: Record<string, string> = {},
  ) {
    super(message);
    this.name = 'SalesbuildrWireError';
  }

  toEnvelope(): Record<string, unknown> {
    return { statusCode: this.status, message: this.message };
  }
}

export const SALESBUILDR_API_PATH = '/public-api';
export const SALESBUILDR_DEFAULT_API_KEY = 'algasim-salesbuildr-key';
/** 500 requests per tenant per rolling 10 minutes. */
export const SALESBUILDR_REQUESTS_PER_WINDOW = 500;
export const SALESBUILDR_WINDOW_SECONDS = 600;
export const SALESBUILDR_BATCH_LIMIT = 100;
/** Key our writes get in `externalIdentifiers`, from the spec's product example. */
export const PUBLIC_API_KEY = 'public-api';

export interface SalesbuildrRecord {
  id: string;
  externalIdentifier: string | null;
  externalIdentifiers: Record<string, string>;
  updatedDate: string;
  [key: string]: unknown;
}

export interface SalesbuildrCategoryRecord {
  id: string;
  name: string;
  parentCategoryId: string | null;
  listed: boolean;
}

export interface SalesbuildrInventoryRecord {
  costPrice: number;
  quantity: number;
  locationId?: string;
}

export type SalesbuildrResource = 'company' | 'contact' | 'product';

export interface SalesbuildrConfig {
  apiKey: string;
  /** Requests per window before a 429; 0 disables the ceiling (headers included). */
  requestsPerWindow: number;
  windowSeconds: number;
  /** Largest page served whatever `size` was asked for; 0 serves the request. */
  maxPageSize: number;
  /** The spec types the company list as one object; both readings are served. */
  companyListShape: 'array' | 'object';
  /** The spec documents no body for contact writes. */
  contactWritesReturnBody: boolean;
}

export interface SalesbuildrFault {
  /** `PUT /company/:id`, a trailing-`*` prefix, or `*`. */
  operation: string;
  status: number;
  message: string;
  retryAfterSeconds: number | null;
  /** Do the work, then drop the connection, so the caller never learns the outcome. */
  loseResponse: boolean;
  remaining: number;
}

export interface SalesbuildrRequestLog {
  method: string;
  path: string;
  body: unknown;
}

interface Snapshot {
  config: SalesbuildrConfig;
  companies: SalesbuildrRecord[];
  contacts: SalesbuildrRecord[];
  products: SalesbuildrRecord[];
  categories: SalesbuildrCategoryRecord[];
  inventories: Array<[string, SalesbuildrInventoryRecord[]]>;
  counter: number;
}

const defaultConfig = (): SalesbuildrConfig => ({
  apiKey: SALESBUILDR_DEFAULT_API_KEY,
  requestsPerWindow: SALESBUILDR_REQUESTS_PER_WINDOW,
  windowSeconds: SALESBUILDR_WINDOW_SECONDS,
  maxPageSize: 0,
  companyListShape: 'array',
  contactWritesReturnBody: false,
});

const ADDRESS_FIELDS = ['street', 'apartment', 'city', 'zip', 'state', 'country', 'companyName', 'contactName'];
const DELIVERY_FIELDS = [...ADDRESS_FIELDS, 'id', 'externalIdentifier', 'listed'];

const FIELDS: Record<SalesbuildrResource, readonly string[]> = {
  company: ['name', 'number', 'type', 'website', 'avoidWebsiteLogo', 'aboutUs', 'telephone', 'taxId', 'address', 'quotePaymentTermId',
    'quotePaymentTermExtId', 'stickyNote', 'blockQuote', 'parentCompanyId', 'parentCompanyExtId', 'accountManagerId', 'accountManagerExtId',
    'deliveryAddresses', 'defaultDeliveryAddressId', 'defaultDeliveryAddressExtId', 'externalIdentifier', 'currency', 'labels', 'customFields'],
  contact: ['firstName', 'middleName', 'lastName', 'phone', 'mobilePhone', 'email', 'companyId', 'companyExtId', 'isActive', 'externalIdentifier'],
  product: ['name', 'categoryId', 'storefrontCategoryIds', 'productType', 'shortDescription', 'description', 'mpn', 'cost', 'price', 'setupCost',
    'setupPrice', 'markup', 'margin', 'msrp', 'unit', 'term', 'isSerialized', 'doesNotRequireProcurement', 'isEligibleForRma', 'listed', 'vendor',
    'externalIdentifier', 'logo', 'internalProductId', 'addons', 'customFields'],
};

const REQUIRED: Record<SalesbuildrResource, readonly string[]> = {
  company: ['name', 'number', 'type'],
  contact: ['firstName', 'middleName', 'lastName', 'phone', 'mobilePhone', 'email', 'companyId', 'companyExtId', 'isActive'],
  product: [],
};

/**
 * Deterministic Salesbuildr-shaped state machine for the parts of the public
 * API AlgaPSA pushes to. No I/O, no wall time, no `Math.random()`. New
 * resources (opportunities, quotes, sync-state, webhooks) add a collection
 * here and routes in wire.ts.
 */
export class SalesbuildrEmulatorCore implements EmulatorCore {
  config: SalesbuildrConfig = defaultConfig();
  readonly records: Record<SalesbuildrResource, Map<string, SalesbuildrRecord>> = {
    company: new Map(), contact: new Map(), product: new Map(),
  };
  readonly categories = new Map<string, SalesbuildrCategoryRecord>();
  readonly inventories = new Map<string, SalesbuildrInventoryRecord[]>();
  readonly faults: SalesbuildrFault[] = [];
  /** Every authenticated request, so a test can count what a sync really sent. */
  readonly requests: SalesbuildrRequestLog[] = [];
  private window: number[] = [];
  private counter = 0;

  constructor(readonly env: HostEnv) {
    this.seedDefaults();
  }

  reset(): void {
    this.clear();
    this.config = defaultConfig();
    this.faults.length = 0;
    this.requests.length = 0;
    this.window = [];
    this.counter = 0;
    this.seedDefaults();
  }

  /** Drop every record but keep configuration, for tests that want an empty account. */
  clear(): void {
    for (const map of Object.values(this.records)) map.clear();
    this.categories.clear();
    this.inventories.clear();
  }

  snapshot(): Snapshot {
    return structuredClone({
      config: this.config,
      companies: [...this.records.company.values()],
      contacts: [...this.records.contact.values()],
      products: [...this.records.product.values()],
      categories: [...this.categories.values()],
      inventories: [...this.inventories.entries()],
      counter: this.counter,
    });
  }

  restore(state: unknown): void {
    const snap = structuredClone(state) as Snapshot;
    this.reset();
    this.clear();
    this.config = { ...defaultConfig(), ...snap.config };
    for (const record of snap.companies ?? []) this.records.company.set(record.id, record);
    for (const record of snap.contacts ?? []) this.records.contact.set(record.id, record);
    for (const record of snap.products ?? []) this.records.product.set(record.id, record);
    for (const category of snap.categories ?? []) this.categories.set(category.id, category);
    for (const [id, rows] of snap.inventories ?? []) this.inventories.set(id, rows);
    this.counter = snap.counter ?? 0;
  }

  /** A tenant that came from another PSA: companies, contacts, products and categories. */
  private seedDefaults(): void {
    const hardware = this.createCategory({ name: 'Hardware' });
    this.createCategory({ name: 'Software' });
    this.createCategory({ name: 'Services' });
    const northwind = this.seed('company', {
      name: 'Northwind Traders', number: '1001', type: 'customer', externalIdentifiers: { autotask: '29683515' },
    });
    this.seed('company', { name: 'Emerald City', number: '1002', type: 'customer', externalIdentifiers: { autotask: '29683516' } });
    this.seed('contact', { firstName: 'Dorothy', lastName: 'Gale', email: 'dorothy@northwind.test', companyId: northwind.id });
    this.seed('product', { name: 'Ruby Slippers Dock', mpn: 'RSD-100', categoryId: hardware.id, price: 199, cost: 120, listed: true });
  }

  configure(patch: Partial<SalesbuildrConfig>): SalesbuildrConfig {
    this.config = { ...this.config, ...Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined)) };
    if (patch.requestsPerWindow !== undefined || patch.windowSeconds !== undefined) this.window = [];
    return this.config;
  }

  // ── Requests ────────────────────────────────────────────────────────────

  authenticate(apiKey: unknown): void {
    if (apiKey !== this.config.apiKey) throw new SalesbuildrWireError(401, 'Unauthorized');
  }

  /** Charge one request; returns the headers every response carries. */
  charge(): Record<string, string> {
    const { requestsPerWindow: limit, windowSeconds } = this.config;
    if (limit <= 0) return {};
    const now = this.env.clock.now().getTime();
    this.window = this.window.filter((at) => now - at < windowSeconds * 1000);
    const resetIn = () => Math.max(1, Math.ceil(((this.window[0] ?? now) + windowSeconds * 1000 - now) / 1000));
    if (this.window.length >= limit) {
      throw new SalesbuildrWireError(429, 'ThrottlerException: Too Many Requests', {
        'x-ratelimit-limit': String(limit), 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(resetIn()), 'retry-after': String(resetIn()),
      });
    }
    this.window.push(now);
    return { 'x-ratelimit-limit': String(limit), 'x-ratelimit-remaining': String(limit - this.window.length), 'x-ratelimit-reset': String(resetIn()) };
  }

  armFault(fault: SalesbuildrFault): void {
    this.faults.push(fault);
  }

  consumeFault(operation: string): SalesbuildrFault | null {
    const index = this.faults.findIndex((fault) => fault.remaining > 0 && (
      fault.operation === '*' || fault.operation === operation
      || (fault.operation.endsWith('*') && operation.startsWith(fault.operation.slice(0, -1)))
    ));
    if (index < 0) return null;
    const fault = this.faults[index];
    fault.remaining -= 1;
    if (fault.remaining === 0) this.faults.splice(index, 1);
    return fault;
  }

  // ── Records ─────────────────────────────────────────────────────────────

  private nextId(prefix: string): string {
    this.counter += 1;
    return `${prefix}_${String(this.counter).padStart(6, '0')}`;
  }

  private stamp(): string {
    return this.env.clock.now().toISOString();
  }

  createCategory(input: { id?: string; name: string; parentCategoryId?: string | null }): SalesbuildrCategoryRecord {
    const category = { id: input.id ?? this.nextId('cat'), name: input.name, parentCategoryId: input.parentCategoryId ?? null, listed: true };
    this.categories.set(category.id, category);
    return category;
  }

  /** Put a record in place without the API's validation (another PSA's data). */
  seed(resource: SalesbuildrResource, input: Record<string, unknown>): SalesbuildrRecord {
    const record: SalesbuildrRecord = {
      ...input,
      id: typeof input.id === 'string' ? input.id : this.nextId(resource.slice(0, 3)),
      externalIdentifier: (input.externalIdentifier as string | undefined) ?? null,
      externalIdentifiers: { ...((input.externalIdentifiers as Record<string, string> | undefined) ?? {}) },
      updatedDate: this.stamp(),
    };
    this.records[resource].set(record.id, record);
    return record;
  }

  get(resource: SalesbuildrResource, id: string): SalesbuildrRecord {
    const record = this.records[resource].get(id);
    if (!record) throw new SalesbuildrWireError(404, `${resource} not found for provided ID`);
    return record;
  }

  findByExt(resource: SalesbuildrResource, externalIdentifier: string): SalesbuildrRecord | undefined {
    return [...this.records[resource].values()].find((record) => record.externalIdentifier === externalIdentifier);
  }

  private validate(resource: SalesbuildrResource, body: Record<string, unknown>, creating: boolean, requireIdentifier: boolean): void {
    const problems: string[] = [];
    for (const key of Object.keys(body)) if (!FIELDS[resource].includes(key)) problems.push(`property ${key} should not exist`);
    const required = [...REQUIRED[resource], ...(requireIdentifier ? ['externalIdentifier'] : []), ...(resource === 'product' && creating ? ['name', 'categoryId'] : [])];
    for (const key of required) if (body[key] === undefined || body[key] === null) problems.push(`${key} must be a string`);
    if (resource !== 'product' && creating && !body[resource === 'company' ? 'name' : 'companyId']) {
      problems.push(resource === 'company' ? 'name should not be empty' : 'companyId should not be empty');
    }
    const complete = (value: unknown, fields: string[], label: string) => {
      for (const field of fields) {
        if ((value as Record<string, unknown> | null)?.[field] === undefined) problems.push(`${label}.${field} should not be empty`);
      }
    };
    if (body.address !== undefined) complete(body.address, ADDRESS_FIELDS, 'address');
    if (body.deliveryAddresses !== undefined) {
      if (!Array.isArray(body.deliveryAddresses)) problems.push('deliveryAddresses must be an array');
      else body.deliveryAddresses.forEach((entry, index) => complete(entry, DELIVERY_FIELDS, `deliveryAddresses.${index}`));
    }
    for (const key of ['cost', 'price', 'msrp']) {
      if (body[key] !== undefined && typeof body[key] !== 'number') problems.push(`${key} must be a number`);
    }
    if (body.categoryId && !this.categories.has(String(body.categoryId))) problems.push('categoryId does not exist');
    if (resource === 'contact' && body.companyId && !this.records.company.has(String(body.companyId))) problems.push('companyId does not exist');
    if (problems.length) throw new SalesbuildrWireError(400, problems.join('; '));
  }

  private assertIdentifierFree(resource: SalesbuildrResource, identifier: unknown, ownId: string | null): void {
    if (typeof identifier !== 'string' || !identifier) return;
    const holder = this.findByExt(resource, identifier);
    if (holder && holder.id !== ownId) throw new SalesbuildrWireError(409, `A ${resource} already exists with provided ID`);
  }

  private write(record: SalesbuildrRecord, body: Record<string, unknown>): SalesbuildrRecord {
    Object.assign(record, structuredClone(body), { updatedDate: this.stamp() });
    if (typeof body.externalIdentifier === 'string') record.externalIdentifiers[PUBLIC_API_KEY] = body.externalIdentifier;
    if (typeof body.isActive === 'boolean') record.deleted = body.isActive ? null : this.stamp();
    return record;
  }

  create(resource: SalesbuildrResource, body: Record<string, unknown>): SalesbuildrRecord {
    this.validate(resource, body, true, false);
    this.assertIdentifierFree(resource, body.externalIdentifier, null);
    const record = this.seed(resource, resource === 'product' ? { listed: true } : {});
    return this.write(record, body);
  }

  update(resource: SalesbuildrResource, id: string, body: Record<string, unknown>): SalesbuildrRecord {
    const record = this.get(resource, id);
    this.validate(resource, body, false, resource === 'contact');
    this.assertIdentifierFree(resource, body.externalIdentifier, id);
    return this.write(record, body);
  }

  upsertByExt(resource: SalesbuildrResource, externalIdentifier: string, body: Record<string, unknown>): { record: SalesbuildrRecord; created: boolean } {
    if (resource === 'contact' && body.externalIdentifier !== undefined) {
      throw new SalesbuildrWireError(400, 'property externalIdentifier should not exist');
    }
    const existing = this.findByExt(resource, externalIdentifier);
    const full = { ...body, externalIdentifier };
    if (existing) {
      this.validate(resource, full, false, false);
      return { record: this.write(existing, full), created: false };
    }
    return { record: this.create(resource, full), created: true };
  }

  batchCreate(products: unknown): SalesbuildrRecord[] {
    if (!Array.isArray(products) || products.length === 0) throw new SalesbuildrWireError(400, 'products must be an array');
    if (products.length > SALESBUILDR_BATCH_LIMIT) throw new SalesbuildrWireError(400, `products must contain no more than ${SALESBUILDR_BATCH_LIMIT} elements`);
    // All or nothing: one bad product refuses the batch before anything is stored.
    for (const product of products as Array<Record<string, unknown>>) {
      this.validate('product', product, true, false);
      this.assertIdentifierFree('product', product.externalIdentifier, null);
    }
    return (products as Array<Record<string, unknown>>).map((product) => this.create('product', product));
  }

  replaceInventory(productId: string, inventories: unknown): SalesbuildrInventoryRecord[] {
    this.get('product', productId);
    if (!Array.isArray(inventories)) throw new SalesbuildrWireError(400, 'inventories must be an array');
    for (const entry of inventories as Array<Record<string, unknown>>) {
      if (typeof entry.costPrice !== 'number' || typeof entry.quantity !== 'number') {
        throw new SalesbuildrWireError(400, 'costPrice and quantity must be numbers');
      }
    }
    const rows = structuredClone(inventories) as SalesbuildrInventoryRecord[];
    this.inventories.set(productId, rows);
    return rows;
  }

  /** `query`, `filters` (`field:a|b`), `sort` (`-updatedDate,+name`), `size`, `from`. */
  list(resource: SalesbuildrResource, query: Record<string, unknown>): { results: SalesbuildrRecord[]; total: number } {
    let rows = [...this.records[resource].values()];
    const text = typeof query.query === 'string' ? query.query.trim().toLowerCase() : '';
    if (text) {
      rows = rows.filter((row) => ['name', 'firstName', 'lastName', 'email', 'mpn', 'internalProductId']
        .some((field) => String(row[field] ?? '').toLowerCase().includes(text)));
    }
    for (const filter of typeof query.filters === 'string' ? query.filters.split(',').filter(Boolean) : []) {
      const [field, values = ''] = filter.split(':');
      const allowed = values.split('|');
      const key = field === 'company.id' ? 'companyId' : field;
      rows = rows.filter((row) => allowed.includes(String(row[key] ?? '')));
    }
    const sorts = (typeof query.sort === 'string' ? query.sort.split(',') : []).filter(Boolean)
      // An unescaped `+` arrives as a space.
      .map((part) => ({ field: part.replace(/^[-+ ]/, ''), direction: part.startsWith('-') ? -1 : 1 }));
    if (sorts.length) {
      rows.sort((a, b) => {
        for (const { field, direction } of sorts) {
          const order = String(a[field] ?? '').localeCompare(String(b[field] ?? ''));
          if (order) return order * direction;
        }
        return a.id.localeCompare(b.id);
      });
    }
    const from = Math.max(0, Number(query.from) || 0);
    const asked = Math.max(1, Number(query.size) || 10);
    const size = this.config.maxPageSize > 0 ? Math.min(asked, this.config.maxPageSize) : asked;
    return { results: rows.slice(from, from + size), total: rows.length };
  }
}
