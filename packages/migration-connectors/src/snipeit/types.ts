/**
 * Snipe-IT v1 REST API shapes for the migration connector: part 1 (reference
 * data, hardware with custom fields, open checkouts, checkout activity log) and
 * part 2 (licenses with seats, accessories, consumables, components).
 */

export const SNIPEIT_PULL_FEEDS = [
  'companies',
  'locations',
  'users',
  'categories',
  'manufacturers',
  'models',
  'statuslabels',
  'suppliers',
  'hardware',
  'activity',
  'licenses',
  'license_seats',
  'accessories',
  'accessory_checkouts',
  'consumables',
  'consumable_checkouts',
  'components',
  'component_assets',
] as const;

export type SnipeItFeedName = (typeof SNIPEIT_PULL_FEEDS)[number];

export interface SnipeItDateValue {
  date?: string | null;
  datetime?: string | null;
  formatted?: string | null;
}

export type SnipeItDateLike = string | SnipeItDateValue | null | undefined;

export interface SnipeItRef {
  id: number | string;
  name?: string | null;
}

export interface SnipeItCompany {
  id: number | string;
  name: string;
  phone?: string | null;
  email?: string | null;
  website?: string | null;
  currency?: string | null;
  created_at?: SnipeItDateLike;
  updated_at?: SnipeItDateLike;
}

export interface SnipeItLocation {
  id: number | string;
  name: string;
  address?: string | null;
  address2?: string | null;
  city?: string | null;
  state?: string | null;
  country?: string | null;
  zip?: string | null;
  phone?: string | null;
  currency?: string | null;
  company?: SnipeItRef | null;
  company_id?: number | string | null;
  parent?: SnipeItRef | null;
  created_at?: SnipeItDateLike;
  updated_at?: SnipeItDateLike;
}

export interface SnipeItUser {
  id: number | string;
  name?: string | null;
  first_name?: string | null;
  last_name?: string | null;
  username?: string | null;
  email?: string | null;
  phone?: string | null;
  jobtitle?: string | null;
  company?: SnipeItRef | null;
  location?: SnipeItRef | null;
  permissions?: Record<string, string | number | boolean | null | undefined> | null;
  is_msp_staff?: boolean | null;
  activated?: boolean | null;
  created_at?: SnipeItDateLike;
  updated_at?: SnipeItDateLike;
}

export interface SnipeItCategory {
  id: number | string;
  name: string;
  category_type?: string | null;
}

export interface SnipeItManufacturer {
  id: number | string;
  name: string;
}

export interface SnipeItModel {
  id: number | string;
  name: string;
  model_number?: string | null;
  category?: SnipeItRef | null;
  manufacturer?: SnipeItRef | null;
}

export interface SnipeItStatusLabel {
  id: number | string;
  name: string;
  type?: string | null;
  status_meta?: string | null;
}

export interface SnipeItSupplier {
  id: number | string;
  name: string;
  email?: string | null;
  phone?: string | null;
  url?: string | null;
}

export interface SnipeItAssignedTo {
  id: number | string;
  name?: string | null;
  username?: string | null;
  email?: string | null;
  first_name?: string | null;
  last_name?: string | null;
  type?: string | null;
}

export interface SnipeItHardwareStatusLabel {
  id?: number | string | null;
  name?: string | null;
  status_type?: string | null;
  status_meta?: string | null;
}

export interface SnipeItCustomFieldEntry {
  field?: string | null;
  value?: unknown;
  field_format?: string | null;
}

export interface SnipeItHardware {
  id: number | string;
  name?: string | null;
  asset_tag?: string | null;
  serial?: string | null;
  model?: SnipeItRef | null;
  model_number?: string | null;
  status_label?: SnipeItHardwareStatusLabel | null;
  category?: SnipeItRef | null;
  manufacturer?: SnipeItRef | null;
  supplier?: SnipeItRef | null;
  notes?: string | null;
  order_number?: string | null;
  company?: SnipeItRef | null;
  location?: SnipeItRef | null;
  rtd_location?: SnipeItRef | null;
  purchase_date?: SnipeItDateLike;
  purchase_cost?: string | number | null;
  purchase_cost_currency?: string | null;
  currency?: string | null;
  warranty_months?: string | number | null;
  warranty_expires?: SnipeItDateLike;
  assigned_to?: SnipeItAssignedTo | null;
  last_checkout?: SnipeItDateLike;
  expected_checkin?: SnipeItDateLike;
  custom_fields?: Record<string, SnipeItCustomFieldEntry | string | number | boolean | null> | null;
  created_at?: SnipeItDateLike;
  updated_at?: SnipeItDateLike;
}

export interface SnipeItActivityRow {
  id: number | string;
  action_type?: string | null;
  action_date?: SnipeItDateLike;
  created_at?: SnipeItDateLike;
  note?: string | null;
  item?: {
    id: number | string;
    name?: string | null;
    type?: string | null;
  } | null;
  target?: {
    id: number | string;
    name?: string | null;
    type?: string | null;
    email?: string | null;
    username?: string | null;
  } | null;
  admin?: SnipeItRef | null;
  log_meta?: Record<string, unknown> | null;
}

export interface SnipeItLicense {
  id: number | string;
  name: string;
  /** Present only for tokens allowed to view keys. Never copied into an AMP package, log or diagnostic. */
  product_key?: string | null;
  /** Set by the puller (which drops `product_key`) when the license had a key. */
  product_key_withheld?: boolean | null;
  company?: SnipeItRef | null;
  manufacturer?: SnipeItRef | null;
  supplier?: SnipeItRef | null;
  category?: SnipeItRef | null;
  seats?: number | string | null;
  free_seats_count?: number | string | null;
  license_name?: string | null;
  license_email?: string | null;
  purchase_date?: SnipeItDateLike;
  purchase_cost?: string | number | null;
  purchase_cost_currency?: string | null;
  currency?: string | null;
  order_number?: string | null;
  purchase_order?: string | null;
  expiration_date?: SnipeItDateLike;
  termination_date?: SnipeItDateLike;
  reassignable?: boolean | number | string | null;
  notes?: string | null;
  created_at?: SnipeItDateLike;
  updated_at?: SnipeItDateLike;
}

/** One row of `/licenses/{id}/seats`; `license_id` is stamped by the puller. */
export interface SnipeItLicenseSeat {
  id: number | string;
  license_id: number | string;
  assigned_user?: SnipeItAssignedTo | null;
  assigned_asset?: SnipeItAssignedTo | null;
  location?: SnipeItRef | null;
  last_checkout?: SnipeItDateLike;
  checkout_at?: SnipeItDateLike;
  expected_checkin?: SnipeItDateLike;
  notes?: string | null;
  created_at?: SnipeItDateLike;
  updated_at?: SnipeItDateLike;
}

/** Shared by accessories, consumables and components. */
export interface SnipeItStockItem {
  id: number | string;
  name: string;
  company?: SnipeItRef | null;
  manufacturer?: SnipeItRef | null;
  supplier?: SnipeItRef | null;
  category?: SnipeItRef | null;
  location?: SnipeItRef | null;
  model_number?: string | null;
  item_no?: string | null;
  qty?: number | string | null;
  remaining_qty?: number | string | null;
  remaining?: number | string | null;
  order_number?: string | null;
  purchase_date?: SnipeItDateLike;
  purchase_cost?: string | number | null;
  purchase_cost_currency?: string | null;
  currency?: string | null;
  notes?: string | null;
  created_at?: SnipeItDateLike;
  updated_at?: SnipeItDateLike;
}
export type SnipeItAccessory = SnipeItStockItem;
export type SnipeItConsumable = SnipeItStockItem;
export type SnipeItComponent = SnipeItStockItem;

/**
 * One checkout row of `/accessories/{id}/checkedout`, `/consumables/{id}/users`
 * or `/components/{id}/assets`. Snipe-IT versions differ in how they name the
 * holder, so the connector accepts `assigned_to`, `assigned_user`, `assigned_asset`,
 * `user`, `asset`, or the row itself.
 */
export interface SnipeItStockCheckoutRow {
  id?: number | string;
  accessory_id?: number | string;
  consumable_id?: number | string;
  component_id?: number | string;
  assigned_to?: SnipeItAssignedTo | null;
  assigned_user?: SnipeItAssignedTo | null;
  assigned_asset?: SnipeItAssignedTo | null;
  user?: SnipeItAssignedTo | null;
  asset?: SnipeItAssignedTo | null;
  asset_id?: number | string | null;
  user_id?: number | string | null;
  name?: string | null;
  username?: string | null;
  email?: string | null;
  qty?: number | string | null;
  assigned_qty?: number | string | null;
  note?: string | null;
  checkout_notes?: string | null;
  last_checkout?: SnipeItDateLike;
  expected_checkin?: SnipeItDateLike;
  created_at?: SnipeItDateLike;
}
export type SnipeItAccessoryCheckout = SnipeItStockCheckoutRow;
export type SnipeItConsumableCheckout = SnipeItStockCheckoutRow;
export type SnipeItComponentAsset = SnipeItStockCheckoutRow;

/** Part-2 feeds are optional so datasets and dumps saved before they existed still produce packages. */
export interface SnipeItFeedDataset {
  companies: SnipeItCompany[];
  locations: SnipeItLocation[];
  users: SnipeItUser[];
  categories: SnipeItCategory[];
  manufacturers: SnipeItManufacturer[];
  models: SnipeItModel[];
  statuslabels: SnipeItStatusLabel[];
  suppliers: SnipeItSupplier[];
  hardware: SnipeItHardware[];
  activity: SnipeItActivityRow[];
  licenses?: SnipeItLicense[];
  license_seats?: SnipeItLicenseSeat[];
  accessories?: SnipeItAccessory[];
  accessory_checkouts?: SnipeItAccessoryCheckout[];
  consumables?: SnipeItConsumable[];
  consumable_checkouts?: SnipeItConsumableCheckout[];
  components?: SnipeItComponent[];
  component_assets?: SnipeItComponentAsset[];
}

export interface SnipeItPullOptions {
  baseUrl: string;
  apiToken: string;
  /** Optional output directory; when provided, each feed is saved as `<feed>.json`. */
  outDir?: string;
  /** Records per request (1..500, default 500). */
  pageSize?: number;
  /** Injected in tests or SSRF-pinned server wrapper; defaults to global fetch. */
  fetchImpl?: typeof fetch;
  /** Max retries on HTTP 429 rate-limit responses (default 3). */
  maxRetries?: number;
  /** Base delay between 429 retries in ms (default 1000). */
  retryDelayMs?: number;
  /** Progress log callback; never receives credentials. */
  log?: (message: string) => void;
}

export interface SnipeItPullFeedSummary {
  feed: SnipeItFeedName;
  file: string;
  records: number;
  pages: number;
}

export interface SnipeItPullResult {
  outDir?: string;
  feeds: SnipeItPullFeedSummary[];
  data: SnipeItFeedDataset;
}

export interface SnipeItProduceOptions {
  inputDir: string;
  outputPath: string;
  namespace: string;
  /** Configured tenant currency used to interpret currency-less Snipe-IT purchase costs. */
  defaultCurrency?: string;
  /** Optional explicit Snipe-IT company ids whose users are MSP staff rather than client contacts. */
  mspCompanyIds?: ReadonlyArray<string | number>;
  /** Optional explicit emails that identify MSP staff users. */
  mspUserEmails?: ReadonlyArray<string>;
}
