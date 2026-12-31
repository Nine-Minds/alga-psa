/**
 * What a migration *puller* is: the half of an import that talks to the source
 * system, as opposed to a connector, which is pure (files in, package out).
 *
 * A pull produces exactly the files an operator would have uploaded by hand,
 * and the connector that reads them is not told where they came from. That is
 * the whole contract: feeds with the connector's own file names, stored as
 * ordered part files, assembled before conversion.
 *
 * This package runs in the Temporal worker and in the CLI, so it imports
 * neither the server tree, nor the database, nor a job runner (FR7). The only
 * package it depends on is `@alga-psa/migration-connectors`, and only for feed
 * names and the connector registry, so a puller and its connector cannot drift
 * apart.
 */
import { selectionError, type MigrationRecordType } from '@alga-psa/migration-connectors/recordTypeSelection';
import { listConnectors } from '@alga-psa/migration-connectors';

/**
 * A source type with a connector. Keyed as a plain string rather than imported
 * from `@alga-psa/jobs`: the job package is the job runner, which FR7 keeps out
 * of this graph. {@link registerPuller} checks the value against the connector
 * registry instead, which is the rule that actually matters — a source type may
 * have a connector without a puller (upload only), never the other way round.
 */
export type PullerSourceType = string;

// ---------------------------------------------------------------------------
// Connection fields
// ---------------------------------------------------------------------------

/**
 * How one connection input is rendered and validated. The dialog has no
 * per-source code: it renders whatever the puller declares (F043).
 */
export type PullFieldKind = 'text' | 'secret' | 'host' | 'port' | 'select' | 'toggle';

export interface PullFieldChoice {
  value: string;
  labelKey: string;
}

export interface PullFieldDescriptor {
  name: string;
  kind: PullFieldKind;
  /** Translation key for the label; never a literal sentence. */
  labelKey: string;
  helpKey?: string;
  required: boolean;
  /** Offered values for `select`; the only accepted ones. */
  choices?: readonly PullFieldChoice[];
  /** Default for `select`, `toggle` and `port`. */
  defaultValue?: string | number | boolean;
  maxLength?: number;
  /**
   * Field names whose presence makes this one unnecessary — an API key *or* a
   * user name and password. Every named field must be given: a user name
   * without a password is not an alternative to an API key, and accepting it
   * would trade a form error for a pull that fails when it authenticates.
   */
  requiredUnless?: readonly string[];
}

export type PullConnectionValues = Record<string, string | number | boolean>;

/** The non-secret half of a connection, safe to store on the row and show back. */
export type PullConnectionSummary = Record<string, string | number | boolean>;

export interface ValidatedPullConnection {
  /** Every field, secrets included. Never persisted, never logged. */
  values: PullConnectionValues;
  /** Non-secret fields only: what the connection record keeps. */
  summary: PullConnectionSummary;
  /** Names of the fields that hold a secret, in the order declared. */
  secretFields: string[];
}

export class PullConnectionInvalid extends Error {
  readonly fields: string[];

  constructor(message: string, fields: string[] = []) {
    super(message);
    this.name = 'PullConnectionInvalid';
    this.fields = fields;
  }
}

/**
 * Check operator input against a puller's descriptors: required fields present,
 * types right, no unknown field (F025). Returns the values split into what may
 * be stored on the row and what may only go to the secret provider.
 */
export function validatePullConnection(
  fields: readonly PullFieldDescriptor[],
  input: unknown,
): ValidatedPullConnection {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new PullConnectionInvalid('A connection must be an object of fields');
  }
  const raw = input as Record<string, unknown>;
  const declared = new Set(fields.map((field) => field.name));
  const unknown = Object.keys(raw).filter((name) => !declared.has(name));
  if (unknown.length > 0) {
    throw new PullConnectionInvalid(`Unknown connection field(s): ${unknown.slice(0, 8).join(', ')}`, unknown.slice(0, 8));
  }

  const values: PullConnectionValues = {};
  const summary: PullConnectionSummary = {};
  const secretFields: string[] = [];
  const missing: string[] = [];

  for (const field of fields) {
    const supplied = raw[field.name];
    const value = supplied === undefined || supplied === null || supplied === ''
      ? field.defaultValue
      : supplied;
    if (value === undefined || value === '') {
      const alternatives = field.requiredUnless ?? [];
      const satisfiedElsewhere = alternatives.length > 0 && alternatives.every((other) => {
        const alternative = raw[other];
        return typeof alternative === 'string' ? alternative.trim().length > 0 : alternative !== undefined && alternative !== null;
      });
      if (field.required && !satisfiedElsewhere) missing.push(field.name);
      continue;
    }
    const coerced = coerceField(field, value);
    values[field.name] = coerced;
    if (field.kind === 'secret') secretFields.push(field.name);
    else summary[field.name] = coerced;
  }

  if (missing.length > 0) {
    throw new PullConnectionInvalid(`Missing required connection field(s): ${missing.join(', ')}`, missing);
  }
  return { values, summary, secretFields };
}

function coerceField(field: PullFieldDescriptor, value: unknown): string | number | boolean {
  switch (field.kind) {
    case 'port': {
      const port = typeof value === 'number' ? value : Number(String(value).trim());
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new PullConnectionInvalid(`${field.name} must be a port number between 1 and 65535`, [field.name]);
      }
      return port;
    }
    case 'toggle': {
      if (typeof value === 'boolean') return value;
      const text = String(value).trim().toLowerCase();
      if (text === 'true') return true;
      if (text === 'false') return false;
      throw new PullConnectionInvalid(`${field.name} must be true or false`, [field.name]);
    }
    case 'select': {
      const text = String(value);
      if (!(field.choices ?? []).some((choice) => choice.value === text)) {
        throw new PullConnectionInvalid(`${field.name} must be one of the offered choices`, [field.name]);
      }
      return text;
    }
    default: {
      if (typeof value !== 'string') {
        throw new PullConnectionInvalid(`${field.name} must be text`, [field.name]);
      }
      const text = value.trim();
      if (text.length === 0) {
        throw new PullConnectionInvalid(`${field.name} must not be blank`, [field.name]);
      }
      if (field.maxLength && text.length > field.maxLength) {
        throw new PullConnectionInvalid(`${field.name} is longer than ${field.maxLength} characters`, [field.name]);
      }
      if (field.kind === 'host' && /[\s/\\@]/.test(text)) {
        throw new PullConnectionInvalid(`${field.name} must be a host name or address`, [field.name]);
      }
      return text;
    }
  }
}

/** Secret values of a validated connection, for the redacting logger and the scrubber. */
export function pullSecretValues(connection: ValidatedPullConnection): string[] {
  return connection.secretFields
    .map((name) => connection.values[name])
    .filter((value): value is string => typeof value === 'string' && value.length > 0);
}

// ---------------------------------------------------------------------------
// Feeds and the sink
// ---------------------------------------------------------------------------

/**
 * One feed of a source, and the file name the connector reads it as. The format
 * decides how parts are serialized and therefore how `migration_prepare`
 * assembles them: an OData envelope merges `value` arrays, a CSV drops every
 * header after the first part.
 */
export interface PullFeedDescriptor {
  /** AMP tables produced, defaulting to recordType. Lookups and inventories produce none. */
  ampEntities?: readonly string[];
  recordType?: string;
  excludable?: boolean;
  feed: string;
  fileName: string;
  format: 'odata-json' | 'csv';
  /** Column order for `csv`; required, because a header is not optional. */
  columns?: readonly string[];
  /** This feed holds the records the `since` option selects. */
  filteredBySince?: boolean;
  /** This feed holds the records the `excludeBoards` option selects. */
  filteredByBoards?: boolean;
}

/**
 * Bytes a single part object may reach before the next batch opens a new one.
 *
 * Three things ride on this number, and they all want it small:
 *
 *  - **Memory.** The open part's records are held until it flushes, and in
 *    Community the pull runs inside the web process (NFR1/NFR3). Eight
 *    mebibytes of record text is some tens of megabytes of parsed objects —
 *    a batch's worth, which is what NFR1 asks for. Sixty-four was hundreds.
 *  - **Resume granularity.** A checkpoint is only saved when a part flushes
 *    (FR24), so the bound is also how much of a feed a restart re-downloads.
 *  - **Progress.** A part that takes an hour to fill is an hour in which the
 *    job row's stored counts do not move.
 *
 * It stays far inside an object store's own file limit either way.
 */
export const PULL_PART_BYTES = 8 * 1024 * 1024;

export interface PullFeedWriteResult {
  /**
   * The part number just flushed, or null when the batch is still buffered.
   * A puller advances its durable checkpoint only on a flush: a position past
   * records that are only buffered would lose them to a restart.
   */
  flushedPart: number | null;
  /** Records in flushed parts so far. */
  storedRecords: number;
  /**
   * Records held in the open part, not stored yet. They have arrived from the
   * source, so they count as received and they are what says a feed whose
   * first part is still filling is alive; they are never counted into a
   * checkpoint, which may only point past what is stored.
   */
  bufferedRecords: number;
}

export interface PullFeedWriter {
  /** Append one batch. Nothing but the batch and the open part is in memory. */
  write(records: readonly Record<string, unknown>[]): Promise<PullFeedWriteResult>;
  /** Flush the open part and report what was stored. */
  close(): Promise<PullFeedStored>;
}

export interface PullFeedStored {
  feed: string;
  fileName: string;
  parts: number;
  records: number;
  bytes: number;
}

/**
 * Where a pull puts its bytes. Two implementations: a directory for the CLI,
 * and object storage for the job. Both store a feed as ordered, bounded parts
 * (FR22) so a retry never rewrites what is already stored.
 */
export interface PullSink {
  openFeed(feed: PullFeedDescriptor, firstPart: number): Promise<PullFeedWriter>;
}

/** The part file name a feed's part is stored under; one rule for both sinks. */
export function pullPartName(fileName: string, part: number): string {
  return `${fileName}.part${String(part).padStart(4, '0')}`;
}

/** Serialize one part of a feed; the only place a part's bytes are decided. */
export function serializePullPart(
  feed: PullFeedDescriptor,
  records: readonly Record<string, unknown>[],
  part: number,
): string {
  if (feed.format === 'odata-json') {
    // Each part is a standalone OData envelope, so a part is readable on its
    // own and assembly is a merge of `value` arrays.
    return `${JSON.stringify({ value: records }, null, 2)}\n`;
  }
  const columns = feed.columns ?? [];
  if (columns.length === 0) throw new Error(`CSV feed ${feed.feed} declares no columns`);
  const lines = records.map((record) => columns.map((column) => csvCell(record[column])).join(','));
  // Only part one carries the header, so assembling a feed is a plain
  // concatenation and no line is ever dropped on the way back.
  return part === 1 ? `${[columns.join(','), ...lines].join('\n')}\n` : `${lines.join('\n')}\n`;
}

function csvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  const text = value instanceof Date ? value.toISOString() : String(value);
  // A NUL byte is not valid in a CSV cell and the converter refuses it; drop it
  // here rather than storing a file nothing can read.
  const cleaned = text.replace(/\u0000/g, '');
  return /[",\n\r]/.test(cleaned) ? `"${cleaned.replace(/"/g, '""')}"` : cleaned;
}

// ---------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------

/**
 * The options the framework defines (FR8). A puller declares which it
 * supports; an option a puller does not support is refused rather than ignored,
 * because silently pulling everything is the wrong answer to "only since May".
 */
export interface PullOptions {
  /** ISO date (YYYY-MM-DD) or timestamp; tickets on or after it, with their comments. */
  since?: string | null;
  /** Board ids to leave out, with their tickets' comments. */
  excludeBoards?: readonly string[];
  excludeRecordTypes?: readonly string[];
}

export interface PullOptionSupport {
  since: boolean;
  excludeBoards: boolean;
  excludeRecordTypes?: boolean;
  recordTypes?: readonly MigrationRecordType[];
}

export class PullOptionUnsupported extends Error {
  readonly code: 'AMP_PULL_OPTION_UNSUPPORTED' | 'AMP_PULL_RECORD_TYPE_INVALID' | 'AMP_PULL_RECORD_TYPE_REQUIRED';

  constructor(message: string, code: PullOptionUnsupported['code'] = 'AMP_PULL_OPTION_UNSUPPORTED') {
    super(message);
    this.name = 'PullOptionUnsupported';
    this.code = code;
  }
}

/** Normalize and refuse: a since date must parse, an unsupported option is an error. */
export function normalizePullOptions(support: PullOptionSupport, options: PullOptions | null | undefined): PullOptions {
  const since = options?.since ?? null;
  const excludeBoards = [...(options?.excludeBoards ?? [])].map((id) => String(id)).filter((id) => id.length > 0);
  if (since !== null) {
    if (!support.since) throw new PullOptionUnsupported('This source does not support a since date');
    if (Number.isNaN(Date.parse(since))) throw new PullOptionUnsupported(`"${since}" is not a date`);
  }
  if (excludeBoards.length > 0 && !support.excludeBoards) {
    throw new PullOptionUnsupported('This source does not support excluding boards');
  }
  const types = options?.excludeRecordTypes === undefined ? [] : options.excludeRecordTypes;
  if (!Array.isArray(types) || types.some(type => typeof type !== 'string')) {
    throw new PullOptionUnsupported('Expected a list of record types', 'AMP_PULL_RECORD_TYPE_INVALID');
  }
  if (types.length && !support.excludeRecordTypes) {
    throw new PullOptionUnsupported('This source does not support excluding record types');
  }
  const error = selectionError(support.recordTypes ?? [], types);
  if (error) throw new PullOptionUnsupported(error.message,
    error.required ? 'AMP_PULL_RECORD_TYPE_REQUIRED' : 'AMP_PULL_RECORD_TYPE_INVALID');
  return { since, excludeBoards: [...new Set(excludeBoards)].sort(), excludeRecordTypes: [...new Set(types)].sort() };
}

// ---------------------------------------------------------------------------
// Checkpoints, progress and the pull context
// ---------------------------------------------------------------------------

/**
 * Where a pull continues from. "Position" is the source's own idea of it: an
 * OData `$skip` offset or next link for HTTP, the last primary key for SQL.
 */
export interface PullCheckpoint {
  /** Feeds stored completely; never downloaded again (FR24). */
  completedFeeds: string[];
  /** The feed in progress, if any. */
  feed?: string;
  /** Next part number to write for `feed`. */
  nextPart?: number;
  /** Opaque continue-from position inside `feed`. */
  position?: string | null;
  /** Records already stored for `feed`. */
  records?: number;
  /** Public address the last attempt connected from (FR34c). */
  address?: string | null;
}

export interface PullCheckpointStore {
  load(): Promise<PullCheckpoint | null>;
  save(checkpoint: PullCheckpoint): Promise<void>;
}

export type PullFeedState = 'pending' | 'pulling' | 'stored' | 'failed';

export interface PullFeedProgress {
  feed: string;
  fileName: string;
  /** Records the source holds in total; null when the source cannot say. */
  atSource: number | null;
  /** Records the options select; null when the source cannot say. */
  selected: number | null;
  received: number;
  parts: number;
  state: PullFeedState;
}

export interface PullLogger {
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
}

export interface PullContext {
  signal: AbortSignal;
  logger: PullLogger;
  checkpoints: PullCheckpointStore;
  /** Throttled by the caller; a puller reports every batch. */
  onProgress(progress: PullFeedProgress): Promise<void> | void;
  /**
   * The installation's outbound policy (FR33/FR34e), read from deployment
   * settings for this attempt. It travels on the context rather than being
   * baked into the puller at import, because a setting changed by an
   * administrator has to reach the next pull without a redeployment.
   */
  outbound?: PullOutboundPolicy;
  /**
   * Addresses this runner's traffic leaves from (FR34), so a refused
   * connection can name the one to allow. Supplied by the host that knows:
   * the job in EE and CE, the flag in the CLI.
   */
  outboundAddresses?: readonly string[];
}

/** An HTTP `CONNECT` proxy every pull connection is opened through (FR34e). */
export interface PullProxySettings {
  /** `http://host:port`; the proxy is reached inside the deployment. */
  url: string;
  /** From the deployment's own secrets, never from the operator. */
  username?: string | null;
  password?: string | null;
}

/**
 * How a pull is allowed to leave the process. Declared here, beside the context
 * that carries it, so `transport.ts` and every puller read one definition.
 */
export interface PullOutboundPolicy {
  /**
   * Off by default (FR33). Intended for a self-hosted install whose source
   * system is on the same network, and never enabled on hosted production.
   */
  allowPrivateAddresses?: boolean;
  proxy?: PullProxySettings | null;
}

/**
 * A logger that cannot print a credential (FR6/FR18). Redaction is by value,
 * not by key name, because a source's own error message is where a credential
 * most often reappears.
 */
export function createRedactingLogger(secrets: readonly string[], sink: PullLogger): PullLogger {
  const redact = (value: unknown): unknown => {
    if (typeof value === 'string') return scrubSecrets(value, secrets);
    if (Array.isArray(value)) return value.map(redact);
    if (value instanceof Error) return scrubSecrets(`${value.name}: ${value.message}`, secrets);
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, item]) => [key, redact(item)]));
    }
    return value;
  };
  const wrap = (level: keyof PullLogger) => (message: string, fields?: Record<string, unknown>) => {
    sink[level](scrubSecrets(message, secrets), fields ? (redact(fields) as Record<string, unknown>) : undefined);
  };
  return { info: wrap('info'), warn: wrap('warn'), error: wrap('error') };
}

/** Replace every secret value in a string. Used for logs, job rows and diagnostics. */
export function scrubSecrets(text: string, secrets: readonly string[]): string {
  const usable = secrets.filter((secret): secret is string => typeof secret === 'string' && secret.length >= 5);
  if (usable.length === 0) return text;
  let scrubbed = text;
  for (const secret of usable) {
    // Short values would redact half the alphabet; a credential worth hiding is
    // longer than this, and a 4-character password is already lost.
    scrubbed = scrubbed.split(secret).join('[redacted]');
    const encoded = Buffer.from(secret, 'utf8').toString('base64');
    if (encoded.length >= 8) scrubbed = scrubbed.split(encoded).join('[redacted]');
  }
  // Basic authentication travels as base64 of `user:password`, which is not the
  // base64 of either field, so any base64 run that decodes to text holding a
  // secret goes as well.
  return scrubbed.replace(/[A-Za-z0-9+/]{16,}={0,2}/g, (candidate) => {
    let decoded: string;
    try {
      decoded = Buffer.from(candidate, 'base64').toString('utf8');
    } catch {
      return candidate;
    }
    return usable.some((secret) => decoded.includes(secret)) ? '[redacted]' : candidate;
  });
}

// ---------------------------------------------------------------------------
// Failures
// ---------------------------------------------------------------------------

/**
 * Why a pull failed, in machine-readable form. The same strings are part of
 * `migration_jobs.failure_code` (the job package lists them for the browser's
 * copy), so the operator reads a sentence and never a status line.
 */
export const PULL_FAILURE_CODES = [
  'source_auth_failed',
  'source_permission_missing',
  'source_unreachable',
  'source_address_refused',
  'source_tls_failed',
  'source_feed_missing',
  'source_connection_removed',
  'source_pull_stalled',
  'source_pull_failed',
  'source_pull_incomplete',
  'pull_proxy_unavailable',
  'pull_proxy_refused',
] as const;

export type PullFailureCode = (typeof PULL_FAILURE_CODES)[number];

export class PullError extends Error {
  readonly code: PullFailureCode;
  /** Public address the attempt left from, when it is known (FR34c). */
  readonly address: string | null;
  /** True when another attempt could plausibly get further. */
  readonly retryable: boolean;

  readonly httpStatus?: number;

  constructor(code: PullFailureCode, message: string, options: { address?: string | null; retryable?: boolean; httpStatus?: number } = {}) {
    super(message);
    this.name = 'PullError';
    this.code = code;
    this.address = options.address ?? null;
    this.retryable = options.retryable ?? false;
    this.httpStatus = options.httpStatus;
  }
}

export function isPullFailureCode(value: unknown): value is PullFailureCode {
  return typeof value === 'string' && (PULL_FAILURE_CODES as readonly string[]).includes(value);
}

// ---------------------------------------------------------------------------
// The puller contract and its registry
// ---------------------------------------------------------------------------

export interface PullCheckFeed {
  /** Counts for secondary projections, each at most one row per source row. */
  projectedRows?: Record<string, number | null>;
  excluded?: boolean;
  feed: string;
  fileName: string;
  reachable: boolean;
  atSource: number | null;
  selected: number | null;
  /** Why a feed is unreachable, already scrubbed. */
  message?: string;
}

export interface PullBoardChoice {
  id: string;
  name: string;
  tickets: number;
}

export interface PullCheckResult {
  feeds: PullCheckFeed[];
  /** Choices for `excludeBoards`; absent when the source has no boards. */
  boards?: PullBoardChoice[];
  /** Tables or feeds the login cannot read, by name (FR48). */
  unreadable?: string[];
  /** Public address the check connected from. */
  address?: string | null;
}

export interface PullResult {
  feeds: PullFeedStored[];
  address?: string | null;
}

export interface MigrationPuller {
  recordTypes?: readonly MigrationRecordType[];
  sourceType: PullerSourceType;
  fields: readonly PullFieldDescriptor[];
  feeds: readonly PullFeedDescriptor[];
  options: PullOptionSupport;
  /** True when the operator has to allow the runner's address at the source. */
  needsOutboundAddresses?: boolean;
  /** Authenticate and count, downloading no records (FR3). */
  check(
    connection: ValidatedPullConnection,
    options: PullOptions,
    context: PullContext,
  ): Promise<PullCheckResult>;
  /** Stream every feed into the sink in batches (FR4). */
  pull(
    connection: ValidatedPullConnection,
    options: PullOptions,
    sink: PullSink,
    context: PullContext,
  ): Promise<PullResult>;
}

const registry = new Map<PullerSourceType, MigrationPuller>();

/**
 * Register a puller. Refused when the source type has no connector (FR1): a
 * pull that produces files nothing can convert is worse than no pull.
 */
export function registerPuller(puller: MigrationPuller): void {
  const connectors = new Set(listConnectors().map((connector) => connector.descriptor.name));
  if (!connectors.has(puller.sourceType)) {
    throw new Error(
      `No migration connector is registered for source type "${puller.sourceType}", so a puller for it cannot be registered.`,
    );
  }
  registry.set(puller.sourceType, puller);
}

export function getPuller(sourceType: PullerSourceType): MigrationPuller | null {
  return registry.get(sourceType) ?? null;
}

export function requirePuller(sourceType: PullerSourceType): MigrationPuller {
  const puller = getPuller(sourceType);
  if (!puller) throw new Error(`Migration source type "${sourceType}" has no puller`);
  return puller;
}

export function listPullers(): MigrationPuller[] {
  return [...registry.values()];
}

/** Clears the registry; for tests that register a fake puller. */
export function resetPullerRegistry(): void {
  registry.clear();
}
