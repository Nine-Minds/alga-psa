/**
 * Salesbuildr integration contracts: names, settings, status shapes and the
 * error type every layer speaks.
 *
 * This package is loaded by the Temporal worker as well as the web app, so it
 * imports no Next.js module and no server action. Error codes are stable
 * identifiers; the UI translates them, and nothing user-facing is composed here.
 */
import { z } from 'zod';
import type { OpportunityCloseRefusal } from '@alga-psa/types';

export const SALESBUILDR_INTEGRATION_TYPE = 'salesbuildr';
export const SALESBUILDR_API_KEY_SECRET = 'salesbuildr_api_key';
export const SALESBUILDR_SYNC_JOB = 'salesbuildr-sync';
/** Runs in the web app: turns what the worker fetched into AlgaPSA records. */
export const SALESBUILDR_APPLY_JOB = 'salesbuildr-apply';
export const SALESBUILDR_WEBHOOK_SECRET = 'salesbuildr_webhook_secret';
/** The admin adds this header, with the secret, to the webhook in Salesbuildr. */
export const SALESBUILDR_WEBHOOK_HEADER = 'x-alga-webhook-secret';
export const SALESBUILDR_WEBHOOK_PATH = '/api/webhooks/salesbuildr';
/** The events worth subscribing to; any other is answered and ignored. */
export const SALESBUILDR_WEBHOOK_EVENTS = ['quote.ordered', 'opportunity.created', 'opportunity.updated', 'opportunity.status_changed'] as const;
/** The external identifier we write on every record we own: `alga-<uuid>`. */
export const SALESBUILDR_EXTERNAL_ID_PREFIX = 'alga-';
/** Stands in for a Salesbuildr id on a mapping row that has none yet. */
export const UNLINKED_PREFIX = 'unlinked:';
export const SALESBUILDR_API_PATH = '/public-api';
/** Deployment-only override (the emulator); never stored and never shown. */
export const SALESBUILDR_BASE_URL_ENV = 'SALESBUILDR_API_BASE_URL';

export const SALESBUILDR_INTERVAL_CHOICES = [5, 10, 15, 20, 30, 60] as const;
export const SALESBUILDR_DEFAULT_INTERVAL = 15;

export type SalesbuildrEntity = 'client' | 'contact' | 'service' | 'opportunity';
export type SalesbuildrPhase = SalesbuildrEntity | 'stock' | 'incoming' | 'report';
/** In run order: what Salesbuildr sent is read before anything is written to it. */
export const SALESBUILDR_PHASES: readonly SalesbuildrPhase[] = ['incoming', 'client', 'contact', 'opportunity', 'service', 'stock', 'report'];
/** Short phases that start over on every run; a webhook runs only these. */
export const SALESBUILDR_EVERY_RUN_PHASES: readonly SalesbuildrPhase[] = ['incoming', 'opportunity', 'report'];

/**
 * Per-record state, kept in `tenant_external_entity_mappings.sync_status`.
 *
 * - `proposed`: a match was found and waits for the admin.
 * - `create`: no match; created in Salesbuildr once setup is finished.
 * - `confirmed`: linked by the admin; the next run writes our identifier.
 * - `excluded`: never pushed.
 * - `synced`, `error`, `inactive`: after a push.
 * - `conflict`: an opportunity both sides changed; it waits for the admin's choice.
 */
export const SALESBUILDR_RECORD_STATUSES = ['proposed', 'create', 'confirmed', 'excluded', 'synced', 'error', 'inactive', 'conflict'] as const;
export type SalesbuildrRecordStatus = (typeof SALESBUILDR_RECORD_STATUSES)[number];

export type SalesbuildrErrorCode =
  | 'not_configured'
  | 'invalid_host'
  | 'invalid_settings'
  | 'missing_api_key'
  | 'unauthorized'
  | 'forbidden'
  | 'not_found'
  | 'rate_limited'
  | 'rejected'
  | 'unavailable'
  | 'address_refused'
  | 'bad_response'
  | 'conflict'
  | 'already_running'
  | 'configuration_changed'
  | 'inactive'
  | 'tier'
  | 'cancelled'
  | 'internal';

export class SalesbuildrError extends Error {
  constructor(
    public readonly code: SalesbuildrErrorCode,
    message: string,
    public readonly options: {
      status?: number; retryable?: boolean; retryAfterMs?: number; ambiguous?: boolean;
      /** Salesbuildr's own reason from an error response; the only text the screen shows untranslated. */
      vendorDetail?: string;
    } = {},
  ) {
    super(message);
    this.name = 'SalesbuildrError';
  }
  get status(): number | undefined { return this.options.status; }
  get retryable(): boolean { return this.options.retryable === true; }
  get vendorDetail(): string | undefined { return this.options.vendorDetail; }
}

/** The run stopped because the activity was cancelled or lost its claim. */
export class SalesbuildrSyncInterruptedError extends Error {
  constructor(message = 'Salesbuildr sync was interrupted') {
    super(message);
    this.name = 'SalesbuildrSyncInterruptedError';
  }
}

// ── Host ──────────────────────────────────────────────────────────────────

const HOST_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** Salesbuildr's own domains: the default region and the EU region. Exact suffixes only. */
export const SALESBUILDR_HOST_SUFFIXES = ['.salesbuildr.com', '.eu1-salesbuildr.com'] as const;

const INVALID_HOST_MESSAGE = 'Enter an address like https://yourcompany.salesbuildr.com or https://yourcompany.eu1-salesbuildr.com.';

/**
 * Accept `https://<tenant>.salesbuildr.com` or `https://<tenant>.eu1-salesbuildr.com`,
 * optionally followed by the copied API path `/public-api`: one label, no port,
 * query or credentials. Returns the normalized origin.
 */
export function normalizeSalesbuildrHost(input: unknown): string {
  if (typeof input !== 'string') throw new SalesbuildrError('invalid_host', 'Enter your Salesbuildr address.');
  const raw = input.trim();
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new SalesbuildrError('invalid_host', INVALID_HOST_MESSAGE);
  }
  const hostname = url.hostname.toLowerCase();
  const suffix = SALESBUILDR_HOST_SUFFIXES.find((candidate) => hostname.endsWith(candidate));
  const label = suffix ? hostname.slice(0, -suffix.length) : '';
  const path = url.pathname.replace(/\/+$/, '').toLowerCase();
  if (
    url.protocol !== 'https:' || url.username || url.password || url.port
    || (path !== '' && path !== SALESBUILDR_API_PATH) || url.search || url.hash
    || !HOST_LABEL.test(label) || !/^https:\/\/[^/\\]+(?:\/public-api)?\/?$/i.test(raw)
  ) {
    throw new SalesbuildrError('invalid_host', INVALID_HOST_MESSAGE);
  }
  return `https://${hostname}`;
}

/** The API base for a stored host, or the deployment override when one is set. */
export function salesbuildrApiBase(host: string, env: NodeJS.ProcessEnv = process.env): { base: string; override: boolean } {
  const override = env[SALESBUILDR_BASE_URL_ENV]?.trim();
  if (override) return { base: `${override.replace(/\/+$/, '')}${SALESBUILDR_API_PATH}`, override: true };
  return { base: `${normalizeSalesbuildrHost(host)}${SALESBUILDR_API_PATH}`, override: false };
}

export function validateSalesbuildrApiKey(value: unknown): string {
  const key = typeof value === 'string' ? value.trim() : '';
  if (key.length < 8 || key.length > 512 || /[\s\u0000-\u001f]/.test(key)) {
    throw new SalesbuildrError('missing_api_key', 'Enter the Salesbuildr API key.');
  }
  return key;
}

export function externalIdFor(algaId: string): string {
  return `${SALESBUILDR_EXTERNAL_ID_PREFIX}${algaId}`;
}

export function isUnlinkedId(externalId: string | null | undefined): boolean {
  return !externalId || externalId.startsWith(UNLINKED_PREFIX);
}

// ── Settings ──────────────────────────────────────────────────────────────

const intervalSchema = z.number().int().refine(
  (value) => (SALESBUILDR_INTERVAL_CHOICES as readonly number[]).includes(value),
);

export const salesbuildrStockSettingsSchema = z.object({
  enabled: z.boolean().default(true),
  mode: z.enum(['total', 'per_location']).default('total'),
  /** AlgaPSA stock locations counted; `null` counts every active MSP location. */
  locationIds: z.array(z.string().uuid()).max(500).nullable().default(null),
  /** AlgaPSA stock location → Salesbuildr location id, typed by the admin. */
  locationMap: z.record(z.string().uuid(), z.string().trim().min(1).max(200)).default({}),
});

/** AlgaPSA's open stages, in order. */
export const SALESBUILDR_OPEN_STAGES = ['identified', 'qualified', 'assessment', 'proposed', 'verbal'] as const;
export type SalesbuildrOpenStage = (typeof SALESBUILDR_OPEN_STAGES)[number];

/** Who turned a feature on, and when. Written by the server, never taken from the screen. */
const activation = {
  userId: z.string().uuid().nullable().default(null),
  since: z.string().datetime().nullable().default(null),
};

export const salesbuildrIntakeSettingsSchema = z.object({
  enabled: z.boolean().default(false),
  ...activation,
  oneTimeProducts: z.enum(['sales_order', 'ticket_materials', 'none']).default('sales_order'),
  /** Board of the ticket opened per order, with `ticket_materials`. */
  ticketBoardId: z.string().uuid().nullable().default(null),
  recurringLines: z.enum(['draft_contract', 'none']).default('draft_contract'),
  createMissingProducts: z.boolean().default(false),
  productServiceTypeId: z.string().uuid().nullable().default(null),
  winOpportunity: z.boolean().default(true),
});

export const salesbuildrOpportunitySettingsSchema = z.object({
  enabled: z.boolean().default(false),
  ...activation,
  /** Create opportunities in AlgaPSA that start in Salesbuildr. */
  createInAlgaPsa: z.boolean().default(true),
  /** AlgaPSA stage → Salesbuildr pipeline stage id. */
  stageMap: z.partialRecord(z.enum(SALESBUILDR_OPEN_STAGES), z.string().trim().min(1).max(200)).default({}),
});

export const salesbuildrSettingsSchema = z.object({
  intervalMinutes: intervalSchema.default(SALESBUILDR_DEFAULT_INTERVAL),
  includeServices: z.boolean().default(false),
  defaultCategoryId: z.string().trim().min(1).max(200).nullable().default(null),
  /** AlgaPSA service category → Salesbuildr category. */
  categoryMap: z.record(z.string().uuid(), z.string().trim().min(1).max(200)).default({}),
  stock: salesbuildrStockSettingsSchema.default({ enabled: true, mode: 'total', locationIds: null, locationMap: {} }),
  intake: salesbuildrIntakeSettingsSchema.default(salesbuildrIntakeSettingsSchema.parse({})),
  opportunities: salesbuildrOpportunitySettingsSchema.default(salesbuildrOpportunitySettingsSchema.parse({})),
});

export type SalesbuildrSettings = z.infer<typeof salesbuildrSettingsSchema>;
export type SalesbuildrStockSettings = z.infer<typeof salesbuildrStockSettingsSchema>;
export type SalesbuildrIntakeSettings = z.infer<typeof salesbuildrIntakeSettingsSchema>;
export type SalesbuildrOpportunitySettings = z.infer<typeof salesbuildrOpportunitySettingsSchema>;

/** Stored settings, with every default applied; unreadable values fall back field by field. */
export function parseSalesbuildrSettings(raw: unknown): SalesbuildrSettings {
  const value = typeof raw === 'string' ? safeJson(raw) : (raw ?? {});
  const parsed = salesbuildrSettingsSchema.safeParse(value);
  if (parsed.success) return parsed.data;
  const defaults = salesbuildrSettingsSchema.parse({});
  const source = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>;
  const result: Record<string, unknown> = { ...defaults };
  for (const key of Object.keys(defaults) as Array<keyof SalesbuildrSettings>) {
    const one = salesbuildrSettingsSchema.shape[key].safeParse(source[key]);
    if (one.success) result[key] = one.data;
  }
  return result as SalesbuildrSettings;
}

export function safeJson(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return {};
  }
}

// ── Run results ───────────────────────────────────────────────────────────

export interface SalesbuildrPhaseResult {
  at: string;
  outcome: 'ok' | 'partial' | 'failed' | 'skipped';
  checked: number;
  pushed: number;
  created: number;
  unchanged: number;
  failed: number;
  issues: number;
  /** Opportunities waiting for the admin's choice; absent in results stored by an older version. */
  conflicts?: number;
  durationMs: number;
  errorCode?: SalesbuildrErrorCode;
}

export type SalesbuildrLastResults = Partial<Record<SalesbuildrPhase, SalesbuildrPhaseResult>>;

export interface SalesbuildrResumeCursor {
  phase: SalesbuildrPhase;
  afterId: string | null;
}

/** `salesbuildr_integrations.cursors`. Every writer changes only its own key. */
export interface SalesbuildrCursors {
  resume?: SalesbuildrResumeCursor;
  incoming?: {
    /** Approved quotes are read from here. */
    approvedFrom?: string;
    /** Newest `updatedAt` of the last complete opportunity read. */
    opportunitiesFrom?: string;
  };
  /** Quote statuses besides `ordered` that a `quote.ordered` event taught us. */
  orderedStatuses?: string[];
  /** This account clears fields an opportunity update leaves out, so all of them are sent. */
  fullPayloads?: boolean;
}

// ── Opportunities ─────────────────────────────────────────────────────────

/** The two things that can change on either side. Name, company, contact and close date are AlgaPSA's. */
export const SALESBUILDR_OPPORTUNITY_ITEMS = ['progress', 'value'] as const;
export type SalesbuildrOpportunityItem = (typeof SALESBUILDR_OPPORTUNITY_ITEMS)[number];
export type SalesbuildrConflictChoice = 'alga' | 'salesbuildr' | 'leave';

/** Why an item is not synced, or why a side's value cannot be used. */
export const SALESBUILDR_OPPORTUNITY_CODES = [
  'stage_unmapped', 'currency_mismatch', 'both_quote_driven', 'remote_deleted',
  'alga_closed', 'remote_closed', 'remote_refused', 'close_gate', 'changed_again',
] as const;
export type SalesbuildrOpportunityCode = (typeof SALESBUILDR_OPPORTUNITY_CODES)[number];

/** One side of an opportunity as the review dialog shows it. Amounts are minor units. */
export interface SalesbuildrOpportunitySide {
  status: 'open' | 'won' | 'lost';
  /** AlgaPSA stage name, or the name (else id) of the Salesbuildr stage. */
  stage: string | null;
  monthly: number;
  onetime: number;
  currency: string;
}

export interface SalesbuildrOpportunityConflict {
  items: SalesbuildrOpportunityItem[];
  at: string;
  alga: SalesbuildrOpportunitySide;
  remote: SalesbuildrOpportunitySide & { lossNotes: string | null };
  remoteFetchedAt: string;
  /** An earlier choice was dropped because a side moved after it was made. */
  changedAgain?: boolean;
}

export interface SalesbuildrOpportunityBlock {
  code: SalesbuildrOpportunityCode;
  /** What a close gate asks for, for the screen to translate. */
  refusal?: OpportunityCloseRefusal;
  at: string;
  /** Both sides' values when it was refused; it is tried again once either moves. */
  seen: string;
}

export interface SalesbuildrOpportunityResolution {
  choices: Partial<Record<SalesbuildrOpportunityItem, SalesbuildrConflictChoice>>;
  loss?: { loss_reason: string; loss_notes: string | null };
  /** Per chosen item, the values the admin saw. */
  seen: Partial<Record<SalesbuildrOpportunityItem, string>>;
  by: string;
  at: string;
}

// ── Inbound records ───────────────────────────────────────────────────────

export const SALESBUILDR_INBOUND_STATUSES = ['pending_fetch', 'pending_apply', 'imported', 'attention', 'failed', 'ignored'] as const;
export type SalesbuildrInboundStatus = (typeof SALESBUILDR_INBOUND_STATUSES)[number];
export type SalesbuildrInboundKind = 'quote' | 'opportunity';

/** Why an order was not imported, or what to check on one that was. */
export const SALESBUILDR_ORDER_CODES = [
  'unknown_company', 'unknown_product', 'fractional_quantity', 'invalid_price', 'unknown_term', 'recurring_free_text', 'no_lines', 'no_acting_user',
  'ambiguous_product', 'unsupported_currency', 'currency_conflict', 'settings_outdated', 'quote_deleted',
  'forbidden', 'refused', 'fetch_failed', 'internal', 'total_mismatch', 'contact_not_linked', 'opportunity_not_linked', 'content_changed',
] as const;
export type SalesbuildrOrderCode = (typeof SALESBUILDR_ORDER_CODES)[number];

/** Why a step of an imported order did not happen; the import engine's own codes. */
export const SALESBUILDR_STEP_CODES = [
  'quote_changed', 'frequency_not_allowed', 'already_invoiced', 'already_on_sales_order', 'lines_refused',
  'opportunity_missing', 'opportunity_closed', 'close_gate_refused', 'failed', 'not_attempted',
] as const;
export type SalesbuildrStepCode = (typeof SALESBUILDR_STEP_CODES)[number];

/** Shape of `tenant_external_entity_mappings.metadata` for this integration. */
export interface SalesbuildrLinkMetadata {
  /** Hash of the last payload Salesbuildr accepted. */
  hash?: string;
  /** Optional string fields last sent with a value, so clearing one sends ''. */
  sent?: string[];
  /** Hash of the last inventories Salesbuildr accepted. */
  stockHash?: string;
  /** `order`: AlgaPSA created the product because an imported order named it. */
  matchSource?: 'source_id' | 'name' | 'email' | 'mpn' | 'internal_product_id' | 'manual' | 'created' | 'order';
  /** `outcome`: the Salesbuildr opportunity was closed already. */
  candidates?: Array<{ id: string; name: string; detail?: string | null; source: string; outcome?: 'won' | 'lost' }>;
  /** Local reason a record cannot be sent (`no_price`, `no_price_yet`, `no_category`, `no_cost`, `no_email`). */
  issue?: string | null;
  stockIssue?: string | null;
  error?: {
    code: SalesbuildrErrorCode; status?: number; message: string; at: string; hash?: string; permanent?: boolean;
    /** Salesbuildr's own reason, if it gave one. `message` is AlgaPSA's English log text. */
    detail?: string;
  } | null;
  /** A batch create was sent for this record and its outcome is unknown. */
  batchAttempted?: boolean;
  /** We sent `listed: false` (product) or `isActive: false` (contact). */
  delisted?: boolean;
  /** Name when the row was made; orders the mapping manager. */
  name?: string;
  /** Name of the linked Salesbuildr record, as the admin picked it. */
  externalName?: string | null;
  /** Salesbuildr record this one was linked to before; it still carries our identifier. */
  releaseId?: string;
  /** The admin said this opportunity is another deal than its namesakes in Salesbuildr; these were offered. */
  separateFrom?: string[];
  /** Opportunities: each side's value when the two were last settled. */
  base?: Partial<Record<SalesbuildrOpportunityItem, { alga: string; remote: string }>>;
  conflict?: SalesbuildrOpportunityConflict | null;
  blocked?: Partial<Record<SalesbuildrOpportunityItem, SalesbuildrOpportunityBlock>> | null;
  resolution?: SalesbuildrOpportunityResolution | null;
}
