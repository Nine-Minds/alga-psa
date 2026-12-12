/**
 * Snipe-IT v1 REST API shapes for the part-1 migration connector
 * (reference data, hardware with custom fields, open checkouts, and checkout activity log).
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
