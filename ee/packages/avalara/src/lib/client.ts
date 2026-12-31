/**
 * AvaTax REST v2 client for the few operations invoicing needs.
 *
 * Auth is the partner's own account ID and license key over HTTP Basic, the
 * only method Avalara supports today. The client never retries: whether a
 * repeat is safe depends on the document, so failures say if they are
 * `retryable` and if a write's outcome is `ambiguous`.
 */
import { z } from 'zod';
import {
  AvataxError,
  avataxAddressResolutionSchema,
  avataxCompanySchema,
  avataxEntityUseCodeSchema,
  avataxPingSchema,
  avataxTaxCodeSchema,
  avataxTransactionSchema,
  resolveAvataxBaseUrl,
  type AvataxAddress,
  type AvataxAddressResolution,
  type AvataxAdjustmentReason,
  type AvataxCompany,
  type AvataxDocumentType,
  type AvataxEntityUseCode,
  type AvataxEnvironment,
  type AvataxErrorCode,
  type AvataxRefundInput,
  type AvataxTaxCode,
  type AvataxTransaction,
  type AvataxTransactionInput,
  type AvataxVoidReason,
} from './contracts';

/** One line per call, for the integration's log. Never holds the credentials. */
export interface AvataxLogEntry {
  method: 'GET' | 'POST';
  path: string;
  /** Absent when nothing answered. */
  status?: number;
  durationMs: number;
  errorCode?: AvataxErrorCode;
  vendorCode?: string;
  /** Bodies carry customer addresses; keep them only where that is acceptable. */
  requestBody?: unknown;
  responseText?: string;
}

export interface AvataxClientOptions {
  accountId: string;
  licenseKey: string;
  environment: AvataxEnvironment;
  /** AlgaPSA's version, or the identifier Avalara assigns to technology partners. */
  appVersion: string;
  /** Names this installation in Avalara's support logs. */
  machineName?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  onLog?: (entry: AvataxLogEntry) => void;
  fetch?: typeof fetch;
  baseUrl?: string;
}

const APP_NAME = 'AlgaPSA';
const PAGE_SIZE = 1000;
const MAX_PAGES = 100;
/** Per-line tax is only returned when asked for. */
const INCLUDE = 'Lines,Details';

const VENDOR_CODES: Record<string, AvataxErrorCode | undefined> = {
  DocumentCodeConflict: 'conflict',
  CannotModifyLockedTransaction: 'locked',
  TransactionAlreadyCancelled: 'already_voided',
  MissingAddress: 'invalid_address',
  InvalidAddress: 'invalid_address',
  InvalidPostalCode: 'invalid_address',
};

const ESCAPES: Record<string, string> = { '/': '_-ava2f-_', '+': '_-ava2b-_', '?': '_-ava3f-_', '%': '_-ava25-_', '#': '_-ava23-_' };

/** Company and document codes in a URL use Avalara's own escapes for these characters. */
export function encodeAvataxCode(code: string): string {
  return encodeURIComponent(code.replace(/[/+?%#]/g, (character) => ESCAPES[character]));
}

/** `AppName; AppVersion; AdapterName; AdapterVersion; MachineName`. */
export function avataxClientHeader(appVersion: string, machineName = 'server'): string {
  const clean = (value: string) => value.replace(/[^\x20-\x7e]|;/g, ' ').trim();
  return [APP_NAME, appVersion, `${APP_NAME} AvaTax`, appVersion, machineName].map(clean).join('; ');
}

function codeForStatus(status: number): AvataxErrorCode {
  if (status === 401) return 'unauthorized';
  if (status === 403) return 'forbidden';
  if (status === 404) return 'not_found';
  if (status === 408) return 'timeout';
  if (status === 429) return 'rate_limited';
  if (status >= 500) return 'unavailable';
  return 'rejected';
}

function parseRetryAfter(value: string | null): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const at = Date.parse(value);
  return Number.isNaN(at) ? undefined : Math.max(0, at - Date.now());
}

interface RequestOptions {
  query?: Record<string, string | number | undefined>;
  body?: unknown;
  /** The call can change a document at Avalara. */
  write?: boolean;
}

export class AvataxClient {
  private readonly baseUrl: string;
  private readonly authorization: string;
  private readonly clientHeader: string;
  private readonly fetchFn: typeof fetch;
  private readonly timeoutMs: number;

  constructor(private readonly options: AvataxClientOptions) {
    this.baseUrl = (options.baseUrl ?? resolveAvataxBaseUrl(options.environment)).replace(/\/+$/, '');
    this.authorization = `Basic ${Buffer.from(`${options.accountId}:${options.licenseKey}`, 'utf8').toString('base64')}`;
    this.clientHeader = avataxClientHeader(options.appVersion, options.machineName);
    this.fetchFn = options.fetch ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 20_000;
  }

  // ── Setup ───────────────────────────────────────────────────────────────

  /** Resolves when the credentials work; Avalara answers 200 to a ping even when they don't. */
  async testConnection(): Promise<void> {
    const ping = await this.request('GET', '/utilities/ping', avataxPingSchema);
    if (!ping.authenticated) throw new AvataxError('unauthorized', 'Avalara did not accept the account ID and license key.');
  }

  /** Active companies of the account. */
  listCompanies(): Promise<AvataxCompany[]> {
    return this.listAll('/companies', avataxCompanySchema, 'isActive eq true');
  }

  listEntityUseCodes(): Promise<AvataxEntityUseCode[]> {
    return this.listAll('/definitions/entityusecodes', avataxEntityUseCodeSchema);
  }

  /** The first `limit` tax codes whose description, or code, contains the text. The full list is too long to load. */
  async searchTaxCodes(text: string, limit = 50, by: 'description' | 'taxCode' = 'description'): Promise<AvataxTaxCode[]> {
    const filter = `isActive eq true and ${by} contains '${text.replace(/'/g, "''")}'`;
    const page = await this.request('GET', '/definitions/taxcodes', this.page(avataxTaxCodeSchema), { query: { $filter: filter, $top: limit } });
    return page.value;
  }

  /** United States and Canada only; problems come back as `messages`, not as an error. */
  resolveAddress(address: AvataxAddress): Promise<AvataxAddressResolution> {
    return this.request('POST', '/addresses/resolve', avataxAddressResolutionSchema, { body: address });
  }

  // ── Transactions ────────────────────────────────────────────────────────

  /** Calculate without recording anything at Avalara. */
  estimate(input: AvataxTransactionInput, type: 'SalesOrder' | 'ReturnOrder' = 'SalesOrder'): Promise<AvataxTransaction> {
    return this.request('POST', '/transactions/create', avataxTransactionSchema, {
      query: { $include: INCLUDE }, body: { ...input, type, commit: false },
    });
  }

  /** Record a document. Unlike `createOrAdjust`, Avalara refuses it (`conflict`) over a committed one. */
  create(
    input: AvataxTransactionInput & { code: string },
    options: { type?: 'SalesInvoice' | 'ReturnInvoice'; commit?: boolean } = {},
  ): Promise<AvataxTransaction> {
    return this.request('POST', '/transactions/create', avataxTransactionSchema, {
      query: { $include: INCLUDE }, write: true,
      body: { ...input, type: options.type ?? 'SalesInvoice', commit: options.commit ?? false },
    });
  }

  /**
   * Record a document, or replace the one with the same code. Avalara
   * recommends this over a plain create because repeating it is safe.
   */
  createOrAdjust(
    input: AvataxTransactionInput & { code: string },
    options: { type?: 'SalesInvoice' | 'ReturnInvoice'; commit?: boolean; reason?: AvataxAdjustmentReason; reasonDescription?: string } = {},
  ): Promise<AvataxTransaction> {
    return this.request('POST', '/transactions/createoradjust', avataxTransactionSchema, {
      query: { $include: INCLUDE }, write: true,
      body: {
        ...(options.reason ? { adjustmentReason: options.reason, adjustmentDescription: options.reasonDescription } : {}),
        createTransactionModel: { ...input, type: options.type ?? 'SalesInvoice', commit: options.commit ?? false },
      },
    });
  }

  /** Null when Avalara has no such document; an unknown company still throws. */
  async getTransaction(companyCode: string, code: string, type: AvataxDocumentType = 'SalesInvoice'): Promise<AvataxTransaction | null> {
    try {
      return await this.request('GET', this.documentPath(companyCode, code), avataxTransactionSchema, {
        query: { documentType: type, $include: INCLUDE },
      });
    } catch (error) {
      if (error instanceof AvataxError && error.code === 'not_found') return null;
      throw error;
    }
  }

  commit(companyCode: string, code: string, type?: AvataxDocumentType): Promise<AvataxTransaction> {
    return this.act(companyCode, code, 'commit', { commit: true }, type);
  }

  uncommit(companyCode: string, code: string, type?: AvataxDocumentType): Promise<AvataxTransaction> {
    return this.act(companyCode, code, 'uncommit', undefined, type);
  }

  void(companyCode: string, code: string, reason: AvataxVoidReason = 'DocVoided', type?: AvataxDocumentType): Promise<AvataxTransaction> {
    return this.act(companyCode, code, 'void', { code: reason }, type);
  }

  /** Record a return against a committed invoice, taxed at the invoice's date. */
  refund(companyCode: string, code: string, input: AvataxRefundInput): Promise<AvataxTransaction> {
    return this.act(companyCode, code, 'refund', input, 'SalesInvoice', { useTaxDateOverride: 'true' });
  }

  private act(
    companyCode: string, code: string, action: string, body: unknown, type: AvataxDocumentType = 'SalesInvoice', query: Record<string, string> = {},
  ): Promise<AvataxTransaction> {
    return this.request('POST', `${this.documentPath(companyCode, code)}/${action}`, avataxTransactionSchema, {
      query: { documentType: type, $include: INCLUDE, ...query }, body, write: true,
    });
  }

  private documentPath(companyCode: string, code: string): string {
    return `/companies/${encodeAvataxCode(companyCode)}/transactions/${encodeAvataxCode(code)}`;
  }

  // ── Transport ───────────────────────────────────────────────────────────

  private page<T>(item: z.ZodType<T>) {
    return z.looseObject({ '@recordsetCount': z.number().nullish(), value: z.array(item) });
  }

  /** Pages by offset instead of following `@nextLink`, so the key only ever goes to our own base URL. */
  private async listAll<T>(path: string, item: z.ZodType<T>, filter?: string): Promise<T[]> {
    const items: T[] = [];
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const result = await this.request('GET', path, this.page(item), { query: { $filter: filter, $top: PAGE_SIZE, $skip: items.length || undefined } });
      items.push(...result.value);
      const total = result['@recordsetCount'];
      if (result.value.length === 0 || (typeof total === 'number' ? items.length >= total : result.value.length < PAGE_SIZE)) return items;
    }
    throw new AvataxError('bad_response', 'Avalara sent a longer list than AlgaPSA reads.');
  }

  private async request<T>(method: 'GET' | 'POST', path: string, schema: z.ZodType<T>, { query = {}, body, write = false }: RequestOptions = {}): Promise<T> {
    const url = new URL(`${this.baseUrl}/api/v2${path}`);
    for (const [name, value] of Object.entries(query)) if (value !== undefined) url.searchParams.set(name, String(value));

    const startedAt = Date.now();
    const entry: AvataxLogEntry = { method, path, durationMs: 0, ...(body === undefined ? {} : { requestBody: body }) };
    try {
      const timeout = AbortSignal.timeout(this.timeoutMs);
      let response: Response;
      let text: string;
      try {
        response = await this.fetchFn(url, {
          method,
          headers: {
            accept: 'application/json', authorization: this.authorization, 'x-avalara-client': this.clientHeader,
            ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
          redirect: 'manual',
          signal: this.options.signal ? AbortSignal.any([timeout, this.options.signal]) : timeout,
        });
        entry.status = response.status;
        text = await response.text();
      } catch {
        throw timeout.aborted
          ? new AvataxError('timeout', 'Avalara did not answer in time.', { retryable: true, ambiguous: write })
          : new AvataxError('unavailable', 'Avalara could not be reached.', { retryable: true, ambiguous: write });
      }
      entry.responseText = this.redact(text);
      return this.read(response, text, schema, write);
    } catch (error) {
      if (error instanceof AvataxError) {
        entry.errorCode = error.code;
        entry.vendorCode = error.options.vendorCode;
      }
      throw error;
    } finally {
      entry.durationMs = Date.now() - startedAt;
      this.options.onLog?.(entry);
    }
  }

  private read<T>(response: Response, text: string, schema: z.ZodType<T>, write: boolean): T {
    const { status } = response;
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
    const failure = (json as { error?: { code?: unknown; message?: unknown } } | undefined)?.error;
    if (status < 200 || status >= 300 || failure) {
      const vendorCode = typeof failure?.code === 'string' ? failure.code : undefined;
      const message = typeof failure?.message === 'string' ? this.redact(failure.message).replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 300) : '';
      const code = VENDOR_CODES[vendorCode ?? '']
        ?? (status === 404 && /company not found/i.test(message) ? 'company_not_found' : codeForStatus(status));
      const transient = code === 'rate_limited' || code === 'unavailable' || code === 'timeout';
      throw new AvataxError(code, message || `Avalara answered with status ${status}.`, {
        status, vendorCode, retryable: transient, ambiguous: write && (code === 'unavailable' || code === 'timeout'), retryAfterMs: parseRetryAfter(response.headers.get('retry-after')),
      });
    }
    const parsed = schema.safeParse(json);
    if (!parsed.success) throw new AvataxError('bad_response', 'Avalara sent a response AlgaPSA could not read.', { status, ambiguous: write });
    return parsed.data;
  }

  private redact(text: string): string {
    return this.options.licenseKey ? text.split(this.options.licenseKey).join('***') : text;
  }
}
