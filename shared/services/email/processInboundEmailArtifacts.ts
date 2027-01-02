import { v4 as uuidv4 } from 'uuid';
import type { AudienceColumns } from '@alga-psa/types';
import type { ContentAudience } from '../../lib/contentAudience';
import { folderAudienceForCreation, visibilityAudienceColumns } from '../../lib/documentCreationAudience';
import { resolveAudienceForAuthor } from '../../lib/documentAudienceWriter';
import { type TenantDb, tenantDb } from '@alga-psa/db';
import { buildMicrosoftEmailProviderConfig as resolveMicrosoftEmailProviderConfig } from './microsoftEmailProviderConfig';
import { withTenantAdminTransaction } from './tenantAdminTransaction';
import type {
  EmailMessageDetails,
  EmailProviderConfig,
} from '../../interfaces/inbound-email.interfaces';
import {
  MAX_ATTACHMENT_BYTES,
  ORIGINAL_EMAIL_ATTACHMENT_ID,
  buildDeterministicRfc822Message,
  buildOriginalEmailFileName,
  extractEmbeddedImageAttachments,
  hasRawMimeOverCapSkipReason,
  isOriginalEmailArchivable,
  maybeExtractRawMimeFromEmailData,
  sanitizeGeneratedFileName,
} from './inboundEmailArtifactHelpers';
import { conversationFileRefusal, type InboundFileRefusal } from './inboundFileRefusal';

const STALE_PROCESSING_MS = 30 * 60 * 1000; // 30 minutes

interface PersistAttachmentInput {
  tenantId: string;
  providerId: string;
  emailId: string;
  ticketId?: string;
  destination?: InboundArtifactDestination;
  attachmentId: string;
  attachmentData: {
    id: string;
    name: string;
    contentType: string;
    size: number;
    contentId?: string;
    isInline?: boolean;
    content?: string;
    providerAttachmentId?: string;
    allowInlineProcessing?: boolean;
  };
  consumedInlineCids?: Set<string>;
  clientVisibleAttachments?: boolean;
  clientVisibleEmbeddedImages?: boolean;
  staffOnly?: boolean;
  maxAttachmentBytes?: number | null;
}

/**
 * Where a persisted buffer came from, which decides the types its content may be. Required so that
 * no path reaches the ingest without saying whether a sender chose the bytes.
 */
type InboundArtifactPolicy =
  /** A file the sender attached: the storage upload policy. */
  | { origin: 'attachment'; allowedMimeTypes: string[] }
  /** An image from the body (CID or data URL). The sender chose its bytes and label too. */
  | { origin: 'embedded-image'; allowedMimeTypes: string[] }
  /** The `.eml` archive, whose type product code chose: the only origin that is not sniffed. */
  | { origin: 'original-email' };

/** The policy for bytes a sender chose, which therefore carry an allowlist. */
type SenderArtifactPolicy = Exclude<InboundArtifactPolicy, { origin: 'original-email' }>;

/** Image types kept inline even when the upload policy does not list them. */
const EMBEDDED_RASTER_MIME_TYPES = [
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/bmp',
  'image/heic',
];

function embeddedImageAllowedMimeTypes(policyMimeTypes: string[]): string[] {
  const policyImageTypes = policyMimeTypes
    .map((entry) => entry.trim().toLowerCase())
    .map((entry) => (entry === '*/*' ? 'image/*' : entry))
    .filter((entry) => entry.startsWith('image/'));
  return [...EMBEDDED_RASTER_MIME_TYPES, ...policyImageTypes];
}

async function resolveInboundArtifactPolicy(
  origin: 'attachment' | 'embedded-image'
): Promise<SenderArtifactPolicy> {
  const { getUploadPolicy } = await import('@alga-psa/storage/config/storage');
  const { allowedMimeTypes } = await getUploadPolicy();
  return origin === 'attachment'
    ? { origin, allowedMimeTypes }
    : { origin, allowedMimeTypes: embeddedImageAllowedMimeTypes(allowedMimeTypes) };
}

interface PersistOriginalEmailInput {
  tenantId: string;
  providerId: string;
  emailId: string;
  ticketId: string;
  emailData: EmailMessageDetails;
  staffOnly?: boolean;
}

/**
 * A place other than ticket documents: the conversation message that recorded the
 * reply. No document, association, trail comment or original `.eml` is written
 * there; each file's outcome stays in `email_processed_attachments`.
 */
export interface InboundArtifactDestination {
  maxBytes: number;
  /** `skipped` is final. A thrown error leaves the attachment retryable. */
  write(file: { fileName: string; mimeType: string; content: Buffer }): Promise<{ fileId: string } | { skipped: string }>;
  /** These attachments need no notice. */
  settle(attachmentIds: string[]): Promise<unknown>;
  /** These attachments were refused on purpose: tell readers which, and why. */
  refuse(files: Array<{ id: string; reason: InboundFileRefusal }>): Promise<unknown>;
  /** No retry is left: tell readers these attachments are missing. */
  abandon(attachmentIds: string[]): Promise<unknown>;
  /** The attachment ids still neither stored nor refused. */
  pending(): Promise<string[]>;
}

export type ProcessInboundEmailArtifactsInput = ProcessInboundEmailArtifactsOptions & (
  | { ticketId: string; destination?: undefined }
  | { ticketId?: undefined; destination: InboundArtifactDestination }
);

interface ProcessInboundEmailArtifactsOptions {
  tenantId: string;
  providerId: string;
  emailData: EmailMessageDetails;
  scopeLabel: 'new-ticket' | 'reply';
  maxAttachmentConcurrency?: number;
  clientVisibleAttachments?: boolean;
  /**
   * The body these artifacts belong to is readable in the client portal. An
   * image embedded in that body is part of it, so it is served to the same
   * readers even when the sender's file attachments are not.
   *
   * A resolver is asked only when the email actually carries an embedded
   * image, so a plain reply costs nothing to answer it.
   */
  clientVisibleEmbeddedImages?: boolean | (() => boolean | Promise<boolean>);
  /**
   * These artifacts belong to an internal note: nothing is client-visible, not even through a
   * client-visible attachment folder. Wins over the two flags above.
   */
  staffOnly?: boolean;
}

export interface EmbeddedImageUrlMapping {
  source: 'data-url' | 'cid';
  reference: string;
  fileId: string;
  documentId: string;
  url: string;
}

export interface ProcessInboundEmailArtifactsResult {
  embeddedImageUrlMappings: EmbeddedImageUrlMapping[];
}

function isUniqueViolation(error: any): boolean {
  return error?.code === '23505' || String(error?.message || '').toLowerCase().includes('duplicate');
}

function isBase64(value: string): boolean {
  return /^[A-Za-z0-9+/=\s]+$/.test(value);
}

/** Decoded size of a base64 string, whitespace and `=` padding excluded, without copying the string. */
function estimateBase64DecodedBytes(value: string): number {
  const isSpace = (c: number) => c === 32 || (c >= 9 && c <= 13);
  let symbols = 0;
  for (let i = 0; i < value.length; i += 1) if (!isSpace(value.charCodeAt(i))) symbols += 1;
  let padding = 0;
  for (let i = value.length - 1; i >= 0 && padding < 2; i -= 1) {
    const c = value.charCodeAt(i);
    if (isSpace(c)) continue;
    if (c !== 61) break;
    padding += 1;
  }
  return Math.max(0, Math.floor((symbols * 3) / 4) - padding);
}

function normalizeContentId(value: string | undefined | null): string {
  if (!value) return '';
  return String(value).trim().replace(/^cid:/i, '').replace(/^<|>$/g, '').toLowerCase();
}

interface InboundAttachmentTrailOutcome {
  attachmentId: string;
  fileName: string;
  contentType: string;
  fileSize: number | null;
  status: 'skipped' | 'failed';
  reason: string;
}

/**
 * Skip reasons that describe attachments which were not actually dropped.
 * Inline/CID parts are served from the comment body, and `non_image_embedded`
 * rows are synthetic records generated by body extraction. Reporting them
 * would make every HTML email with an inline image noisy.
 */
const ATTACHMENT_TRAIL_EXCLUDED_SKIP_REASONS = new Set(['inline', 'non_image_embedded']);

function formatAttachmentSize(bytes: number | null): string {
  if (bytes === null || !Number.isFinite(bytes) || bytes < 0) return 'unknown size';
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1024;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  return `${value.toFixed(1)} ${units[unitIndex]}`;
}

function buildAttachmentTrailOutcome(
  attachment: { id?: unknown; name?: unknown; contentType?: unknown; size?: unknown },
  persistResult: Record<string, any> | null | undefined
): InboundAttachmentTrailOutcome | null {
  if (!persistResult) return null;

  const isSkipped = persistResult.success === true && persistResult.skipped === true;
  const isFailed = persistResult.success === false;
  if (!isSkipped && !isFailed) return null;

  const reasonSlug = String(persistResult.reason ?? '');
  if (isSkipped && ATTACHMENT_TRAIL_EXCLUDED_SKIP_REASONS.has(reasonSlug)) return null;

  const fileSize =
    typeof attachment?.size === 'number' && Number.isFinite(attachment.size) ? attachment.size : null;

  return {
    attachmentId: String(attachment?.id ?? ''),
    fileName: String(attachment?.name ?? '') || '(unnamed attachment)',
    contentType: String(attachment?.contentType ?? '') || 'application/octet-stream',
    fileSize,
    status: isSkipped ? 'skipped' : 'failed',
    reason: String(persistResult.message ?? '') || reasonSlug || 'attachment not processed',
  };
}

/**
 * The original-email `.eml` is persisted on its own (system-artifact) path, so
 * it needs its own trail outcome. Its failures/skips must surface on the ticket
 * exactly like a user attachment's do.
 */
function buildOriginalEmailTrailOutcome(
  emailId: string,
  persistResult: Record<string, any> | null | undefined
): InboundAttachmentTrailOutcome | null {
  if (!persistResult) return null;

  const isSkipped = persistResult.success === true && persistResult.skipped === true;
  const isFailed = persistResult.success === false;
  if (!isSkipped && !isFailed) return null;

  return {
    attachmentId: ORIGINAL_EMAIL_ATTACHMENT_ID,
    fileName: String(persistResult.fileName ?? '') || buildOriginalEmailFileName(emailId),
    contentType: String(persistResult.contentType ?? '') || 'message/rfc822',
    fileSize: typeof persistResult.fileSize === 'number' ? persistResult.fileSize : null,
    status: isSkipped ? 'skipped' : 'failed',
    reason:
      String(persistResult.message ?? '') ||
      String(persistResult.reason ?? '') ||
      'original email not archived',
  };
}

function buildAttachmentTrailBlocks(outcomes: InboundAttachmentTrailOutcome[]): unknown[] {
  return outcomes.map((outcome) => ({
    type: 'paragraph',
    content: [
      {
        type: 'text',
        text: `Attachment "${outcome.fileName}" (${outcome.contentType}, ${formatAttachmentSize(outcome.fileSize)}) was not attached: ${outcome.reason}.`,
        styles: {},
      },
    ],
  }));
}

function parseTrailFilesFromMetadata(metadata: unknown): InboundAttachmentTrailOutcome[] {
  if (!metadata) return [];
  let parsed: any = metadata;
  if (typeof metadata === 'string') {
    try {
      parsed = JSON.parse(metadata);
    } catch {
      return [];
    }
  }
  const files = parsed?.inboundAttachmentTrail?.files;
  if (!Array.isArray(files)) return [];
  return files.filter((file: any) => file && typeof file === 'object');
}

/**
 * The most an inbound attachment may be: `MAX_ATTACHMENT_BYTES`, clamped to the storage provider
 * max. mail-parser and the provider adapters hand us whole buffers (base64 `content`, Graph/Gmail
 * downloads), so this path buffers by nature; this cap is what keeps that bounded and it is never
 * above what the provider would accept. Larger attachments are skipped and trailed on the ticket.
 * Falls back to `MAX_ATTACHMENT_BYTES` when storage config is unavailable (the validators still
 * enforce the provider ceiling themselves).
 *
 * Loads the narrow `config/storage` and `ingest/bufferedCap` subpaths, never the package barrel:
 * the built email-service worker (native Node, `tsc` + `tsc-alias`) cannot resolve the barrel's
 * transitive `@alga-psa/validation` source exports.
 */
export async function resolveInboundMaxAttachmentBytes(): Promise<number> {
  try {
    const { getStorageConfig } = await import('@alga-psa/storage/config/storage');
    const { effectiveBufferedCap } = await import('@alga-psa/storage/ingest/bufferedCap');
    const config = await getStorageConfig();
    const provider = config?.providers?.[config.defaultProvider];
    return typeof provider?.maxFileSize === 'number'
      ? effectiveBufferedCap(MAX_ATTACHMENT_BYTES, provider.maxFileSize)
      : MAX_ATTACHMENT_BYTES;
  } catch (error) {
    console.warn('processInboundEmailInApp: failed to resolve storage size ceiling (continuing)', {
      error: error instanceof Error ? error.message : String(error),
    });
    return MAX_ATTACHMENT_BYTES;
  }
}

/**
 * The only rejections the shared storage policy raises for a user upload
 * (`packages/storage/src/config/storage.ts`). Matching these exact errors keeps
 * a genuine policy rejection distinct from an infrastructure failure (a failed
 * module load, config error, or DB error), which must never be relabeled as
 * "too large" or "type not allowed".
 */
const STORAGE_SIZE_LIMIT_PATTERN = /^File size exceeds limit of \d+ bytes$/;
const STORAGE_TYPE_NOT_ALLOWED_MESSAGE = 'File type not allowed';

type StoragePolicyCheck =
  | { status: 'allowed' }
  | { status: 'rejected'; kind: 'size' | 'type' }
  | { status: 'infrastructure_error'; message: string };

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function classifyStoragePolicyError(error: unknown): StoragePolicyCheck {
  const message = errorMessage(error);
  if (STORAGE_SIZE_LIMIT_PATTERN.test(message)) {
    return { status: 'rejected', kind: 'size' };
  }
  if (message === STORAGE_TYPE_NOT_ALLOWED_MESSAGE) {
    return { status: 'rejected', kind: 'type' };
  }
  return { status: 'infrastructure_error', message };
}

/**
 * Validate a real inbound attachment against the same policy manual upload
 * uses. Loads the narrow `config/storage` subpath so the built worker can run
 * it, and returns a classified outcome instead of collapsing every thrown
 * error into a policy rejection.
 */
// LEVERAGE: friction inbound-revalidates-storage-policy — inbound email
// re-derives the storage MIME/size gate that StorageService.validateFileUpload
// already owns for manual uploads; both should route through the shared policy.
async function validateInboundAttachmentUpload(input: {
  mimeType: string;
  fileSize: number;
}): Promise<StoragePolicyCheck> {
  let validateFileUpload: (mimeType: string, fileSize: number) => Promise<void>;
  try {
    ({ validateFileUpload } = await import('@alga-psa/storage/config/storage'));
  } catch (error) {
    return { status: 'infrastructure_error', message: errorMessage(error) };
  }

  try {
    await validateFileUpload(input.mimeType, input.fileSize);
    return { status: 'allowed' };
  } catch (error) {
    return classifyStoragePolicyError(error);
  }
}

/**
 * Check the shared size ceiling only; no type is judged here. For the original
 * `.eml`, which the attachment allow-list never applies to, and for embedded
 * images, whose content the ingest judges. Same runtime-safe subpath as the
 * user-upload validator.
 */
async function validateInboundSystemArtifact(fileSize: number): Promise<StoragePolicyCheck> {
  let validateSystemArtifact: (fileSize: number) => Promise<void>;
  try {
    ({ validateSystemArtifact } = await import('@alga-psa/storage/config/storage'));
  } catch (error) {
    return { status: 'infrastructure_error', message: errorMessage(error) };
  }

  try {
    await validateSystemArtifact(fileSize);
    return { status: 'allowed' };
  } catch (error) {
    return classifyStoragePolicyError(error);
  }
}

function isStorageInfrastructureError(
  check: StoragePolicyCheck
): check is { status: 'infrastructure_error'; message: string } {
  return check.status === 'infrastructure_error';
}

function isStoragePolicyRejection(
  check: StoragePolicyCheck
): check is { status: 'rejected'; kind: 'size' | 'type' } {
  return check.status === 'rejected';
}

/**
 * Post one internal system comment per email summarizing attachments that were
 * skipped or failed. Idempotent: keyed off a metadata marker on the comment and
 * merged under an advisory lock so durable artifact-worker re-runs (and
 * concurrent per-artifact jobs) never post a duplicate.
 */
async function postInboundAttachmentTrailComment(input: {
  tenantId: string;
  providerId: string;
  ticketId: string;
  emailId: string;
  outcomes: InboundAttachmentTrailOutcome[];
}): Promise<void> {
  if (input.outcomes.length === 0) return;
  try {
    const { TicketModel } = await import('../../models/ticketModel');
    await withTenantAdminTransaction(input.tenantId, async (trx: any, db: TenantDb) => {
      // Serialize concurrent artifact-worker jobs for the same email so they
      // merge into a single trail comment instead of racing to insert two.
      await trx.raw('select pg_advisory_xact_lock(hashtext(?))', [
        `inbound-attachment-trail:${input.tenantId}:${input.emailId}`,
      ]);

      const existing = await db.table('comments')
        .where('ticket_id', input.ticketId)
        .whereRaw("metadata->'inboundAttachmentTrail'->>'emailId' = ?", [input.emailId])
        .first('comment_id', 'metadata');

      const mergedById = new Map<string, InboundAttachmentTrailOutcome>();
      for (const file of parseTrailFilesFromMetadata(existing?.metadata)) {
        mergedById.set(String(file.attachmentId || file.fileName), file);
      }
      let added = false;
      for (const outcome of input.outcomes) {
        const key = String(outcome.attachmentId || outcome.fileName);
        if (mergedById.has(key)) continue;
        mergedById.set(key, outcome);
        added = true;
      }
      const mergedFiles = Array.from(mergedById.values());

      if (existing?.comment_id && !added) {
        return;
      }

      const metadata = {
        inboundAttachmentTrail: {
          emailId: input.emailId,
          providerId: input.providerId,
          files: mergedFiles,
        },
      };

      if (existing?.comment_id) {
        await db.table('comments')
          .where({ comment_id: existing.comment_id })
          .update({
            note: JSON.stringify(buildAttachmentTrailBlocks(mergedFiles)),
            metadata: JSON.stringify(metadata),
            updated_at: new Date(),
          });
        return;
      }

      await TicketModel.createComment(
        {
          ticket_id: input.ticketId,
          content: JSON.stringify(buildAttachmentTrailBlocks(mergedFiles)),
          is_internal: true,
          is_resolution: false,
          is_system_generated: true,
          author_type: 'system',
          metadata,
        },
        input.tenantId,
        trx
      );
    });
  } catch (error) {
    console.warn('processInboundEmailInApp: failed to post inbound attachment trail comment (continuing)', {
      tenantId: input.tenantId,
      ticketId: input.ticketId,
      emailId: input.emailId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

function resolveAttachmentConcurrency(
  explicitLimit?: number
): number {
  if (Number.isFinite(explicitLimit) && (explicitLimit as number) > 0) {
    return Math.max(1, Math.min(8, Math.floor(explicitLimit as number)));
  }

  const raw =
    process.env.IMAP_INBOUND_EMAIL_IN_APP_ARTIFACT_CONCURRENCY ||
    process.env.INBOUND_EMAIL_IN_APP_ARTIFACT_CONCURRENCY;
  if (!raw) return 1;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return 1;
  return Math.max(1, Math.min(8, Math.floor(parsed)));
}

/**
 * Visibility of the body's embedded images. A resolver that fails leaves the
 * images staff-only — the safe answer — but says so in the log, because a
 * silent false hides a picture from a message the client can read.
 */
async function resolveClientVisibleEmbeddedImages(
  value: ProcessInboundEmailArtifactsInput['clientVisibleEmbeddedImages'],
  scopeLabel: string
): Promise<boolean> {
  if (typeof value !== 'function') return Boolean(value);
  try {
    return Boolean(await value());
  } catch (error) {
    console.warn(
      `processInboundEmailInApp:[${scopeLabel}] embedded image visibility lookup failed; keeping images staff-only`,
      { error: error instanceof Error ? error.message : String(error) }
    );
    return false;
  }
}

async function runWithConcurrency<T>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<void>
): Promise<void> {
  if (items.length === 0) return;
  const concurrency = Math.max(1, Math.min(limit, items.length));
  let index = 0;

  const runners = Array.from({ length: concurrency }, async () => {
    while (true) {
      const current = index;
      index += 1;
      if (current >= items.length) {
        break;
      }
      await worker(items[current]);
    }
  });

  await Promise.all(runners);
}

async function getAdminKnex(): Promise<any> {
  const { getAdminConnection } = await import('@alga-psa/db/admin');
  return getAdminConnection();
}

async function loadProviderRow(knex: any, tenant: string, providerId: string): Promise<any | null> {
  return tenantDb(knex, tenant).table('email_providers')
    .where({ id: providerId })
    .first();
}

async function buildMicrosoftProviderConfig(
  knex: any,
  tenant: string,
  providerRow: any
): Promise<EmailProviderConfig> {
  const config = await tenantDb(knex, tenant).table('microsoft_email_provider_config')
    .where({ email_provider_id: providerRow.id })
    .first();
  if (!config) {
    throw new Error(`Microsoft provider config not found for provider ${providerRow.id}`);
  }

  return {
    id: providerRow.id,
    tenant,
    name: providerRow.provider_name || providerRow.mailbox,
    provider_type: 'microsoft',
    mailbox: providerRow.mailbox,
    folder_to_monitor: 'Inbox',
    active: !!providerRow.is_active,
    webhook_notification_url: providerRow.webhook_notification_url || '',
    webhook_subscription_id: config.webhook_subscription_id || undefined,
    webhook_verification_token: config.webhook_verification_token || undefined,
    webhook_expires_at: config.webhook_expires_at || undefined,
    connection_status: (providerRow.status as any) || 'connected',
    created_at:
      providerRow.created_at?.toISOString?.() ?? String(providerRow.created_at ?? new Date().toISOString()),
    updated_at:
      providerRow.updated_at?.toISOString?.() ?? String(providerRow.updated_at ?? new Date().toISOString()),
    provider_config: {
      client_id: config.client_id,
      client_secret: config.client_secret,
      tenant_id: config.tenant_id,
      access_token: config.access_token,
      refresh_token: config.refresh_token,
      token_expires_at: config.token_expires_at,
      // The persisted profile pin is authoritative for which app issued the
      // refresh token. Propagate it so resolveMicrosoftEmailProviderConfig
      // resolves ONLY through the pinned profile and fails closed when the
      // pin is unresolvable — never silently falls back to the Email binding.
      microsoft_profile_id: config.microsoft_profile_id ?? null,
      client_secret_ref: config.client_secret_ref ?? null,
    },
  } as any;
}

async function buildGoogleProviderConfig(
  knex: any,
  tenant: string,
  providerRow: any
): Promise<EmailProviderConfig> {
  const config = await tenantDb(knex, tenant).table('google_email_provider_config')
    .where({ email_provider_id: providerRow.id })
    .first();
  if (!config) {
    throw new Error(`Google provider config not found for provider ${providerRow.id}`);
  }

  return {
    id: providerRow.id,
    tenant,
    name: providerRow.provider_name || providerRow.mailbox,
    provider_type: 'google',
    mailbox: providerRow.mailbox,
    folder_to_monitor: 'Inbox',
    active: !!providerRow.is_active,
    webhook_notification_url: providerRow.webhook_notification_url || '',
    connection_status: (providerRow.status as any) || 'connected',
    created_at:
      providerRow.created_at?.toISOString?.() ?? String(providerRow.created_at ?? new Date().toISOString()),
    updated_at:
      providerRow.updated_at?.toISOString?.() ?? String(providerRow.updated_at ?? new Date().toISOString()),
    provider_config: {
      project_id: config.project_id,
      pubsub_topic_name: config.pubsub_topic_name,
      pubsub_subscription_name: config.pubsub_subscription_name,
      client_id: config.client_id,
      client_secret: config.client_secret,
      access_token: config.access_token,
      refresh_token: config.refresh_token,
      token_expires_at: config.token_expires_at,
      history_id: config.history_id,
      watch_expiration: config.watch_expiration,
      label_filters: config.label_filters,
      auto_process_emails: config.auto_process_emails,
      max_emails_per_sync: config.max_emails_per_sync,
    },
  } as any;
}

async function resolveSystemUserId(knex: any, tenant: string): Promise<string | null> {
  const db = tenantDb(knex, tenant);
  const inboundDefaults = await db.table('inbound_ticket_defaults')
    .select('entered_by')
    .where({ is_active: true })
    .whereNotNull('entered_by')
    .orderBy('updated_at', 'desc')
    .first();
  if (inboundDefaults?.entered_by) return inboundDefaults.entered_by;

  const user = await db.table('users')
    .select('user_id')
    .orderBy('created_at', 'asc')
    .first();
  return user?.user_id || null;
}

async function claimAttachmentRow(
  knex: any,
  args: {
    tenantId: string;
    providerId: string;
    emailId: string;
    attachmentId: string;
    fileName: string;
    contentType: string;
    fileSize: number | null;
    contentId: string | null;
  }
): Promise<{ claimed: true } | { claimed: false; result: Record<string, any> }> {
  const now = new Date();
  const db = tenantDb(knex, args.tenantId);
  try {
    await db.table('email_processed_attachments').insert({
      tenant: args.tenantId,
      provider_id: args.providerId,
      email_id: args.emailId,
      attachment_id: args.attachmentId,
      processing_status: 'processing',
      file_name: args.fileName || null,
      content_type: args.contentType || null,
      file_size: args.fileSize,
      content_id: args.contentId,
      created_at: now,
      updated_at: now,
    });
    return { claimed: true };
  } catch (error: any) {
    if (!isUniqueViolation(error)) {
      throw error;
    }
  }

  const existing = await db.table('email_processed_attachments')
    .where({
      provider_id: args.providerId,
      email_id: args.emailId,
      attachment_id: args.attachmentId,
    })
    .first();

  const status = String(existing?.processing_status || '').toLowerCase();
  if (status === 'failed') {
    const updated = await db.table('email_processed_attachments')
      .where({
        provider_id: args.providerId,
        email_id: args.emailId,
        attachment_id: args.attachmentId,
      })
      .andWhere('processing_status', 'failed')
      .update({
        processing_status: 'processing',
        error_message: null,
        file_name: args.fileName || existing?.file_name || null,
        content_type: args.contentType || existing?.content_type || null,
        file_size: args.fileSize ?? existing?.file_size ?? null,
        content_id: args.contentId ?? existing?.content_id ?? null,
        updated_at: new Date(),
      });

    if (updated === 1) {
      return { claimed: true };
    }
  }

  if (status === 'processing') {
    const updatedAt = existing?.updated_at ? new Date(existing.updated_at) : null;
    const isStale =
      updatedAt instanceof Date &&
      Number.isFinite(updatedAt.getTime()) &&
      Date.now() - updatedAt.getTime() > STALE_PROCESSING_MS;

    if (isStale) {
      const takeover = await db.table('email_processed_attachments')
        .where({
          provider_id: args.providerId,
          email_id: args.emailId,
          attachment_id: args.attachmentId,
        })
        .andWhere('processing_status', 'processing')
        .andWhere('updated_at', '<', new Date(Date.now() - STALE_PROCESSING_MS))
        .update({
          error_message: null,
          file_name: args.fileName || existing?.file_name || null,
          content_type: args.contentType || existing?.content_type || null,
          file_size: args.fileSize ?? existing?.file_size ?? null,
          content_id: args.contentId ?? existing?.content_id ?? null,
          updated_at: new Date(),
        });

      if (takeover === 1) {
        return { claimed: true };
      }
    }
  }

  return {
    claimed: false,
    result: {
      success: true,
      duplicate: true,
      processing_status: existing?.processing_status,
      documentId: existing?.document_id ?? null,
      fileId: existing?.file_id ?? null,
    },
  };
}

async function markProcessedAttachment(
  knex: any,
  args: {
    tenantId: string;
    providerId: string;
    emailId: string;
    attachmentId: string;
    status: 'skipped' | 'failed';
    errorMessage: string;
  }
): Promise<void> {
  await tenantDb(knex, args.tenantId).table('email_processed_attachments')
    .where({
      provider_id: args.providerId,
      email_id: args.emailId,
      attachment_id: args.attachmentId,
    })
    .update({
      processing_status: args.status,
      error_message: args.errorMessage,
      updated_at: new Date(),
    });
}

/**
 * Last-resort recovery for an unexpected error thrown after an attachment was
 * claimed: only a row still in `processing` is moved to `failed`, so a success
 * written before the error is never regressed. Best-effort — a failure here
 * must not mask the original error.
 */
async function markProcessedAttachmentFailedIfProcessing(
  args: {
    tenantId: string;
    providerId: string;
    emailId: string;
    attachmentId: string;
    errorMessage: string;
  }
): Promise<void> {
  try {
    const knex = await getAdminKnex();
    await tenantDb(knex, args.tenantId).table('email_processed_attachments')
      .where({
        provider_id: args.providerId,
        email_id: args.emailId,
        attachment_id: args.attachmentId,
      })
      .andWhere('processing_status', 'processing')
      .update({
        processing_status: 'failed',
        error_message: args.errorMessage,
        updated_at: new Date(),
      });
  } catch (error) {
    console.warn('processInboundEmailInApp: failed to recover stuck attachment row (continuing)', {
      attachmentId: args.attachmentId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

const visibilityAudience = (visible: boolean): ContentAudience => (visible ? 'requester' : 'organization_private');

async function resolveInboundDocumentAudience(
  tenantId: string,
  override: boolean | undefined,
  folderAudience: ContentAudience | null,
): Promise<AudienceColumns> {
  if (override !== undefined) return visibilityAudienceColumns(override);
  const resolved = await resolveAudienceForAuthor(tenantId, 'staff', { folderAudience });
  // Deliberate system-writer deviation from the S3 rule (which refuses): ingestion must not fail, so a shared_it folder the tenant cannot hold files the document as organization_private.
  return resolved.ok === false ? visibilityAudienceColumns(false) : resolved.columns;
}

async function resolveTicketAttachmentFolder(
  trx: any,
  args: {
    tenantId: string;
    ticketId: string;
    createdByUserId: string;
  }
): Promise<{ folderPath: string | null; isClientVisible: boolean; folderAudience: ContentAudience | null }> {
  const db = tenantDb(trx, args.tenantId);
  const existingFolders = await db.table('document_folders')
    .where({
      entity_id: args.ticketId,
      entity_type: 'ticket',
    })
    .select('folder_id', 'folder_path', 'is_client_visible', 'audience');

  const existingAttachmentFolder = existingFolders.find(
    (folder: { folder_path?: string }) => folder.folder_path === '/Tickets/Attachments'
  );
  if (existingAttachmentFolder) {
    return {
      folderPath: existingAttachmentFolder.folder_path,
      isClientVisible: Boolean(existingAttachmentFolder.is_client_visible),
      folderAudience: folderAudienceForCreation(existingAttachmentFolder),
    };
  }

  const defaultFolders = await db.table('document_default_folders')
    .where({
      entity_type: 'ticket',
    })
    .select('folder_name', 'folder_path', 'is_client_visible', 'sort_order')
    .orderBy('sort_order', 'asc')
    .orderBy('folder_path', 'asc');

  if (defaultFolders.length > 0) {
    const existingPaths = new Set(existingFolders.map((folder: { folder_path: string }) => folder.folder_path));
    const pathToFolderId = new Map<string, string>();
    for (const folder of existingFolders as Array<{ folder_id: string; folder_path: string }>) {
      pathToFolderId.set(folder.folder_path, folder.folder_id);
    }

    const foldersToInsert = defaultFolders
      .filter((folder: { folder_path: string }) => !existingPaths.has(folder.folder_path))
      .map((folder: { folder_name: string; folder_path: string; is_client_visible: boolean }) => {
        const folderId = uuidv4();
        pathToFolderId.set(folder.folder_path, folderId);

        const segments = folder.folder_path.split('/').filter(Boolean);
        const parentPath = segments.length > 1 ? `/${segments.slice(0, -1).join('/')}` : null;

        return {
          tenant: args.tenantId,
          folder_id: folderId,
          folder_path: folder.folder_path,
          folder_name: folder.folder_name,
          parent_folder_id: parentPath ? pathToFolderId.get(parentPath) ?? null : null,
          entity_id: args.ticketId,
          entity_type: 'ticket',
          created_by: args.createdByUserId,
          ...visibilityAudienceColumns(folder.is_client_visible === true),
        };
      });

    if (foldersToInsert.length > 0) {
      try {
        await db.table('document_folders').insert(foldersToInsert);
      } catch (error) {
        if (!isUniqueViolation(error)) {
          throw error;
        }
      }
    }

    const attachmentDefault = defaultFolders.find(
      (folder: { folder_path?: string }) => folder.folder_path === '/Tickets/Attachments'
    );
    if (attachmentDefault) {
      return {
        folderPath: attachmentDefault.folder_path,
        isClientVisible: Boolean(attachmentDefault.is_client_visible),
        // Seeded from the defaults table's boolean, exactly as the folder rows above were written.
        folderAudience: visibilityAudience(Boolean(attachmentDefault.is_client_visible)),
      };
    }
  }

  const refreshedAttachmentFolder = await db.table('document_folders')
    .where({
      entity_id: args.ticketId,
      entity_type: 'ticket',
      folder_path: '/Tickets/Attachments',
    })
    .select('folder_path', 'is_client_visible', 'audience')
    .first();

  if (refreshedAttachmentFolder) {
    return {
      folderPath: refreshedAttachmentFolder.folder_path,
      isClientVisible: Boolean(refreshedAttachmentFolder.is_client_visible),
      folderAudience: folderAudienceForCreation(refreshedAttachmentFolder),
    };
  }

  return {
    folderPath: null,
    isClientVisible: false,
    folderAudience: null,
  };
}

/**
 * Runs a content check under the sender's label. A mislabelled or malformed attachment is kept as
 * opaque bytes when the policy allows that; the retry sniffs the content against the same list.
 * Embedded images get no retry.
 */
async function withOpaqueFallback<T>(
  policy: InboundArtifactPolicy,
  declaredMime: string,
  attempt: (declaredMime: string) => Promise<T>
): Promise<T> {
  try {
    return await attempt(declaredMime);
  } catch (error) {
    const { isUploadContentTypeError } = await import('@alga-psa/storage/ingest/errors');
    if (policy.origin !== 'attachment' || !isUploadContentTypeError(error)) throw error;
    return attempt('application/octet-stream');
  }
}

// LEVERAGE: friction inbound-persists-document-rows — this hand-rolled
// upload + external_files + documents + document_associations transaction
// duplicates what StorageService.uploadFile already owns; both should collapse
// onto one document-creation helper. Deferred: transactionally correct today,
// and the consolidation is a larger refactor than the voicemail fix warrants.
async function persistDocumentForBuffer(args: {
  knex: any;
  tenantId: string;
  providerId: string;
  emailId: string;
  attachmentId: string;
  ticketId: string;
  systemUserId: string;
  fileName: string;
  mimeType: string;
  buffer: Buffer;
  policy: InboundArtifactPolicy;
  clientVisibleOverride?: boolean;
}): Promise<{
  success: boolean;
  skipped?: boolean;
  reason?: 'type_not_allowed' | 'too_large';
  message?: string;
  documentId?: string;
  fileId?: string;
  contentType?: string;
}> {
  const storageModule: any = await import('@alga-psa/storage/StorageProviderFactory');
  const StorageProviderFactory = storageModule.StorageProviderFactory;
  const generateStoragePath = storageModule.generateStoragePath;

  const safeFileName = sanitizeGeneratedFileName(args.fileName, 'attachment.bin');
  const storageProvider = await StorageProviderFactory.createProvider();
  const storagePath = generateStoragePath(args.tenantId, '', safeFileName);

  // The buffer goes through the streaming ingest so the byte guard, the write session and the
  // content hash live in one place. The checks above judged only the sender's label and the size;
  // the ingest sniffs the content against the origin's allowlist.
  let uploadResult: { path: string };
  let contentSha256: string;
  let storedSize: number;
  // What the ingest resolved; this, not the sender-declared type, is what the rows record.
  let storedMime: string;
  try {
    const { ingestToWriteSession } = await import('@alga-psa/storage/ingest/pipeline');
    const { Readable } = await import('node:stream');
    const maxFileSize = await resolveInboundMaxAttachmentBytes();
    const allowedMimeTypes = args.policy.origin === 'original-email' ? null : args.policy.allowedMimeTypes;
    const ingest = (declaredMime: string) =>
      // A fresh stream each time: a rejected attempt has consumed its own, and stored nothing.
      ingestToWriteSession(Readable.from(args.buffer), storageProvider, storagePath, {
        maxFileSize,
        declaredMime,
        allowedMimeTypes,
      });

    const ingested = await withOpaqueFallback(args.policy, args.mimeType, ingest);
    uploadResult = { path: ingested.upload.path };
    contentSha256 = ingested.sha256;
    storedSize = ingested.size;
    storedMime = ingested.mime;
  } catch (uploadErr: any) {
    // A policy rejection is final. Anything else stays `failed`, which the artifact worker retries.
    const { isUploadContentTypeError, isUploadSizeLimitError } = await import(
      '@alga-psa/storage/ingest/errors'
    );
    const rejection = isUploadContentTypeError(uploadErr)
      ? {
          reason: 'type_not_allowed' as const,
          message: `attachment_type_not_allowed:${uploadErr.detectedMime ?? args.mimeType}`,
        }
      : isUploadSizeLimitError(uploadErr)
        ? { reason: 'too_large' as const, message: `attachment_too_large:${args.buffer.length}` }
        : null;
    if (rejection) {
      await markProcessedAttachment(args.knex, {
        tenantId: args.tenantId,
        providerId: args.providerId,
        emailId: args.emailId,
        attachmentId: args.attachmentId,
        status: 'skipped',
        errorMessage: rejection.message,
      });
      return { success: true, skipped: true, ...rejection };
    }
    await markProcessedAttachment(args.knex, {
      tenantId: args.tenantId,
      providerId: args.providerId,
      emailId: args.emailId,
      attachmentId: args.attachmentId,
      status: 'failed',
      errorMessage: uploadErr?.message || String(uploadErr),
    });
    return { success: false, message: uploadErr?.message || String(uploadErr) };
  }

  const now = new Date();
  const fileId = uuidv4();
  const documentId = uuidv4();

  try {
    await args.knex.transaction(async (trx: any) => {
      const trxDb = tenantDb(trx, args.tenantId);
      const ticketFolder = await resolveTicketAttachmentFolder(trx, {
        tenantId: args.tenantId,
        ticketId: args.ticketId,
        createdByUserId: args.systemUserId,
      });
      // Inbound email has no human author: it files as staff. An explicit staffOnly/visible override is an explicit
      // choice; otherwise the audience is the ticket attachment folder's (never shared_it unless the tenant can hold it).
      const audienceColumns = await resolveInboundDocumentAudience(args.tenantId, args.clientVisibleOverride, ticketFolder.folderAudience);

      await trxDb.table('external_files').insert({
        tenant: args.tenantId,
        file_id: fileId,
        file_name: String(storagePath).split('/').pop(),
        original_name: safeFileName,
        mime_type: storedMime,
        file_size: storedSize,
        content_sha256: contentSha256,
        storage_path: uploadResult.path,
        uploaded_by_id: args.systemUserId,
        created_at: now,
        updated_at: now,
      });

      await trxDb.table('documents').insert({
        tenant: args.tenantId,
        document_id: documentId,
        document_name: safeFileName,
        type_id: null,
        shared_type_id: null,
        user_id: args.systemUserId,
        created_by: args.systemUserId,
        entered_at: now,
        updated_at: now,
        file_id: fileId,
        storage_path: uploadResult.path,
        mime_type: storedMime,
        file_size: storedSize,
        folder_path: ticketFolder.folderPath,
        ...audienceColumns,
      });

      await trxDb.table('document_associations').insert({
        tenant: args.tenantId,
        association_id: uuidv4(),
        document_id: documentId,
        entity_id: args.ticketId,
        entity_type: 'ticket',
        created_at: now,
      });

      await trxDb.table('email_processed_attachments')
        .where({
          provider_id: args.providerId,
          email_id: args.emailId,
          attachment_id: args.attachmentId,
        })
        .update({
          processing_status: 'success',
          file_id: fileId,
          document_id: documentId,
          file_name: safeFileName,
          content_type: storedMime,
          file_size: storedSize,
          updated_at: now,
        });
    });

    return { success: true, documentId, fileId, contentType: storedMime };
  } catch (dbErr: any) {
    await markProcessedAttachment(args.knex, {
      tenantId: args.tenantId,
      providerId: args.providerId,
      emailId: args.emailId,
      attachmentId: args.attachmentId,
      status: 'failed',
      errorMessage: dbErr?.message || String(dbErr),
    });
    return { success: false, message: dbErr?.message || String(dbErr) };
  }
}

async function downloadAttachmentBuffer(args: {
  knex: any;
  tenantId: string;
  providerId: string;
  providerAttachmentId: string;
  emailId: string;
  contentType: string;
  fileName: string;
}): Promise<{ buffer: Buffer; contentType: string; fileName: string }> {
  const providerRow = await loadProviderRow(args.knex, args.tenantId, args.providerId);
  if (!providerRow) {
    throw new Error('Email provider not found');
  }

  if (providerRow.provider_type === 'microsoft') {
    const { MicrosoftGraphAdapter } = await import(
      '@alga-psa/shared/services/email/providers/MicrosoftGraphAdapter'
    );
    const providerConfig = await resolveMicrosoftEmailProviderConfig(
      await buildMicrosoftProviderConfig(args.knex, args.tenantId, providerRow)
    );
    const adapter = new MicrosoftGraphAdapter(providerConfig);
    await adapter.connect();
    const downloaded = await adapter.downloadAttachmentBytes(args.emailId, args.providerAttachmentId);
    return {
      buffer: downloaded.buffer,
      contentType: downloaded.contentType || args.contentType,
      fileName: downloaded.fileName || args.fileName,
    };
  }

  if (providerRow.provider_type === 'google') {
    const { GmailAdapter } = await import('@alga-psa/shared/services/email/providers/GmailAdapter');
    const providerConfig = await buildGoogleProviderConfig(args.knex, args.tenantId, providerRow);
    const adapter = new GmailAdapter(providerConfig);
    await adapter.connect();
    const buffer = await adapter.downloadAttachmentBytes(args.emailId, args.providerAttachmentId);
    return {
      buffer,
      contentType: args.contentType,
      fileName: args.fileName,
    };
  }

  throw new Error(`Unsupported provider_type: ${providerRow.provider_type}`);
}

async function downloadOriginalMime(args: {
  knex: any;
  tenantId: string;
  providerId: string;
  emailId: string;
  emailData: EmailMessageDetails;
}): Promise<Buffer> {
  const rawFromPayload = maybeExtractRawMimeFromEmailData(args.emailData);
  if (rawFromPayload) {
    return rawFromPayload;
  }

  const providerRow = await loadProviderRow(args.knex, args.tenantId, args.providerId);
  if (!providerRow) {
    return buildDeterministicRfc822Message(args.emailData || { id: args.emailId });
  }

  if (providerRow.provider_type === 'microsoft') {
    const { MicrosoftGraphAdapter } = await import(
      '@alga-psa/shared/services/email/providers/MicrosoftGraphAdapter'
    );
    const providerConfig = await resolveMicrosoftEmailProviderConfig(
      await buildMicrosoftProviderConfig(args.knex, args.tenantId, providerRow)
    );
    const adapter = new MicrosoftGraphAdapter(providerConfig);
    await adapter.connect();
    return adapter.downloadMessageSource(args.emailId);
  }

  if (providerRow.provider_type === 'google') {
    const { GmailAdapter } = await import('@alga-psa/shared/services/email/providers/GmailAdapter');
    const providerConfig = await buildGoogleProviderConfig(args.knex, args.tenantId, providerRow);
    const adapter = new GmailAdapter(providerConfig);
    await adapter.connect();
    return adapter.downloadMessageSource(args.emailId);
  }

  return buildDeterministicRfc822Message(args.emailData || { id: args.emailId });
}

async function persistToDestination(
  knex: any,
  input: PersistAttachmentInput,
  destination: InboundArtifactDestination,
  policy: SenderArtifactPolicy,
  file: { fileName: string; mimeType: string; content: Buffer }
): Promise<Record<string, any>> {
  const key = {
    tenantId: input.tenantId,
    providerId: input.providerId,
    emailId: input.emailId,
    attachmentId: input.attachmentId,
  };
  let mimeType: string;
  let written: Awaited<ReturnType<InboundArtifactDestination['write']>>;
  try {
    // The writer stores what it is given, so the content is judged here, as the ticket ingest does.
    const { resolveMimeForBuffer } = await import('@alga-psa/storage/ingest/mime');
    ({ mime: mimeType } = await withOpaqueFallback(policy, file.mimeType, (declaredMime) =>
      resolveMimeForBuffer(declaredMime, file.content, policy.allowedMimeTypes)));
    written = await destination.write({ ...file, mimeType });
  } catch (error) {
    const { isUploadContentTypeError } = await import('@alga-psa/storage/ingest/errors');
    if (isUploadContentTypeError(error)) {
      // Refused on purpose, like the ticket path: final, so the caller settles it.
      const message = `attachment_type_not_allowed:${error.detectedMime ?? file.mimeType}`;
      await markProcessedAttachment(knex, { ...key, status: 'skipped', errorMessage: message });
      return { success: true, skipped: true, reason: 'type_not_allowed', message };
    }
    const message = errorMessage(error);
    await markProcessedAttachment(knex, { ...key, status: 'failed', errorMessage: message });
    return { success: false, message };
  }
  if ('skipped' in written) {
    await markProcessedAttachment(knex, { ...key, status: 'skipped', errorMessage: written.skipped });
    return { success: true, skipped: true, reason: written.skipped };
  }
  await tenantDb(knex, input.tenantId).table('email_processed_attachments')
    .where({ provider_id: input.providerId, email_id: input.emailId, attachment_id: input.attachmentId })
    .update({
      processing_status: 'success',
      file_id: written.fileId,
      content_type: mimeType,
      file_size: file.content.length,
      updated_at: new Date(),
    });
  return { success: true, fileId: written.fileId };
}

/**
 * Tells the message what became of a file with a final outcome. A skip is read back from the
 * ledger, not from the result, so a redelivery repairs a notice lost after the ledger write.
 */
async function recordConversationFileOutcome(
  destination: InboundArtifactDestination,
  key: { tenantId: string; providerId: string; emailId: string; attachmentId: string },
  persistResult: Record<string, any>
): Promise<void> {
  if (persistResult.skipped || persistResult.processing_status === 'skipped') {
    const row = await tenantDb(await getAdminKnex(), key.tenantId).table('email_processed_attachments')
      .where({ provider_id: key.providerId, email_id: key.emailId, attachment_id: key.attachmentId })
      .first('error_message');
    const reason = conversationFileRefusal(row?.error_message);
    if (reason) {
      await destination.refuse([{ id: key.attachmentId, reason }]);
      return;
    }
  }
  await destination.settle([key.attachmentId]);
}

async function persistInboundEmailAttachment(input: PersistAttachmentInput): Promise<Record<string, any>> {
  const attachment = input.attachmentData;
  const requestedFileName = String(attachment.name || '');
  const requestedContentType = String(attachment.contentType || 'application/octet-stream').toLowerCase();
  const declaredSize: number | null = typeof attachment.size === 'number' ? attachment.size : null;
  const contentId: string | null = attachment.contentId ? String(attachment.contentId) : null;
  const isInline: boolean = Boolean(attachment.isInline);
  const allowInlineProcessing = Boolean(attachment.allowInlineProcessing);
  const providerAttachmentId: string = String(attachment.providerAttachmentId || input.attachmentId);
  const providedContentBase64: string | null =
    typeof attachment.content === 'string' && attachment.content.trim().length > 0
      ? attachment.content.trim()
      : null;
  const maxAttachmentBytes = input.maxAttachmentBytes ?? null;

  const knex = await getAdminKnex();
  const claim = await claimAttachmentRow(knex, {
    tenantId: input.tenantId,
    providerId: input.providerId,
    emailId: input.emailId,
    attachmentId: input.attachmentId,
    fileName: requestedFileName,
    contentType: requestedContentType,
    fileSize: declaredSize,
    contentId,
  });
  if (!claim.claimed) {
    return (claim as { claimed: false; result: Record<string, any> }).result;
  }

  const normalizedCid = normalizeContentId(contentId);
  const consumedInlineCids = input.consumedInlineCids;
  const isConsumedInline = Boolean(
    normalizedCid && consumedInlineCids && consumedInlineCids.has(normalizedCid)
  );

  if (isConsumedInline && !allowInlineProcessing) {
    await markProcessedAttachment(knex, {
      tenantId: input.tenantId,
      providerId: input.providerId,
      emailId: input.emailId,
      attachmentId: input.attachmentId,
      status: 'skipped',
      errorMessage: 'Inline/CID attachments referenced in body are handled by embedded extraction',
    });
    return { success: true, skipped: true, reason: 'inline' };
  }

  if (!requestedFileName) {
    await markProcessedAttachment(knex, {
      tenantId: input.tenantId,
      providerId: input.providerId,
      emailId: input.emailId,
      attachmentId: input.attachmentId,
      status: 'skipped',
      errorMessage: 'Attachment missing filename',
    });
    return { success: true, skipped: true, reason: 'missing_filename' };
  }

  if (declaredSize !== null && maxAttachmentBytes !== null && declaredSize > maxAttachmentBytes) {
    await markProcessedAttachment(knex, {
      tenantId: input.tenantId,
      providerId: input.providerId,
      emailId: input.emailId,
      attachmentId: input.attachmentId,
      status: 'skipped',
      errorMessage: `attachment_too_large:${declaredSize}`,
    });
    return {
      success: true,
      skipped: true,
      reason: 'too_large',
      message: `attachment_too_large:${declaredSize}`,
    };
  }

  if (allowInlineProcessing && !requestedContentType.startsWith('image/')) {
    await markProcessedAttachment(knex, {
      tenantId: input.tenantId,
      providerId: input.providerId,
      emailId: input.emailId,
      attachmentId: input.attachmentId,
      status: 'skipped',
      errorMessage: 'Embedded extraction only supports image MIME types',
    });
    return { success: true, skipped: true, reason: 'non_image_embedded' };
  }

  // A conversation file has no staff author, so nobody is resolved for it.
  const systemUserId = input.destination ? null : await resolveSystemUserId(knex, input.tenantId);
  if (!input.destination && !systemUserId) {
    await markProcessedAttachment(knex, {
      tenantId: input.tenantId,
      providerId: input.providerId,
      emailId: input.emailId,
      attachmentId: input.attachmentId,
      status: 'failed',
      errorMessage: 'No system user id available for attachment attribution',
    });
    return { success: false, message: 'No system user id available for attachment attribution' };
  }

  let buffer: Buffer;
  let resolvedMimeType = requestedContentType;
  let resolvedFileName = requestedFileName;
  const skipOversize = async (size: number) => {
    const reason = `attachment_too_large:${size}`;
    await markProcessedAttachment(knex, {
      tenantId: input.tenantId,
      providerId: input.providerId,
      emailId: input.emailId,
      attachmentId: input.attachmentId,
      status: 'skipped',
      errorMessage: reason,
    });
    return { success: true, skipped: true, reason: 'too_large', message: reason };
  };
  try {
    if (providedContentBase64) {
      // Checked before anything is decoded, on the decoded size implied by the base64 text with its
      // whitespace (MIME line wrapping) and padding left out, so a wrapped body just under the cap is kept.
      if (maxAttachmentBytes !== null) {
        const decodedBytes = estimateBase64DecodedBytes(providedContentBase64);
        if (decodedBytes > maxAttachmentBytes) return await skipOversize(decodedBytes);
      }
      if (!isBase64(providedContentBase64)) {
        throw new Error('Invalid base64 attachment payload');
      }
      buffer = Buffer.from(providedContentBase64.replace(/\s+/g, ''), 'base64');
    } else {
      const downloaded = await downloadAttachmentBuffer({
        knex,
        tenantId: input.tenantId,
        providerId: input.providerId,
        providerAttachmentId,
        emailId: input.emailId,
        contentType: requestedContentType,
        fileName: requestedFileName,
      });
      buffer = downloaded.buffer;
      resolvedMimeType = String(downloaded.contentType || requestedContentType).toLowerCase();
      resolvedFileName = downloaded.fileName || requestedFileName;
    }
  } catch (downloadErr: any) {
    const message = downloadErr?.message || String(downloadErr);
    const lower = String(message).toLowerCase();
    const isUnsupported =
      lower.includes('unsupported attachment type') ||
      lower.includes('contentbytes missing') ||
      lower.includes('invalid base64') ||
      lower.includes('unsupported provider_type');

    await markProcessedAttachment(knex, {
      tenantId: input.tenantId,
      providerId: input.providerId,
      emailId: input.emailId,
      attachmentId: input.attachmentId,
      status: isUnsupported ? 'skipped' : 'failed',
      errorMessage: message,
    });

    return isUnsupported
      ? { success: true, skipped: true, reason: 'unsupported_attachment' }
      : { success: false, message };
  }

  // The declared size can be absent or wrong, and the download is already in memory: hold the cap on the bytes.
  if (maxAttachmentBytes !== null && buffer.length > maxAttachmentBytes) {
    return await skipOversize(buffer.length);
  }

  if (allowInlineProcessing) {
    // Only the size is judged here. The ingest checks the content against the
    // embedded-image list, which keeps common raster images working for
    // tenants with a restrictive upload policy.
    const artifactCheck = await validateInboundSystemArtifact(buffer.length);
    if (isStorageInfrastructureError(artifactCheck)) {
      await markProcessedAttachment(knex, {
        tenantId: input.tenantId,
        providerId: input.providerId,
        emailId: input.emailId,
        attachmentId: input.attachmentId,
        status: 'failed',
        errorMessage: artifactCheck.message,
      });
      return { success: false, message: artifactCheck.message };
    }
    if (isStoragePolicyRejection(artifactCheck)) {
      const reason = `attachment_too_large:${buffer.length}`;
      await markProcessedAttachment(knex, {
        tenantId: input.tenantId,
        providerId: input.providerId,
        emailId: input.emailId,
        attachmentId: input.attachmentId,
        status: 'skipped',
        errorMessage: reason,
      });
      return { success: true, skipped: true, reason: 'too_large', message: reason };
    }
  } else {
    const uploadValidation = await validateInboundAttachmentUpload({
      mimeType: resolvedMimeType,
      fileSize: buffer.length,
    });
    if (isStorageInfrastructureError(uploadValidation)) {
      await markProcessedAttachment(knex, {
        tenantId: input.tenantId,
        providerId: input.providerId,
        emailId: input.emailId,
        attachmentId: input.attachmentId,
        status: 'failed',
        errorMessage: uploadValidation.message,
      });
      return { success: false, message: uploadValidation.message };
    }
    if (isStoragePolicyRejection(uploadValidation)) {
      const reason =
        uploadValidation.kind === 'size'
          ? `attachment_too_large:${buffer.length}`
          : `attachment_type_not_allowed:${resolvedMimeType}`;
      await markProcessedAttachment(knex, {
        tenantId: input.tenantId,
        providerId: input.providerId,
        emailId: input.emailId,
        attachmentId: input.attachmentId,
        status: 'skipped',
        errorMessage: reason,
      });
      return {
        success: true,
        skipped: true,
        reason: uploadValidation.kind === 'size' ? 'too_large' : 'type_not_allowed',
        message: reason,
      };
    }
  }

  if (allowInlineProcessing && !resolvedMimeType.startsWith('image/')) {
    await markProcessedAttachment(knex, {
      tenantId: input.tenantId,
      providerId: input.providerId,
      emailId: input.emailId,
      attachmentId: input.attachmentId,
      status: 'skipped',
      errorMessage: 'Embedded extraction only supports image MIME types',
    });
    return { success: true, skipped: true, reason: 'non_image_embedded' };
  }

  let policy: SenderArtifactPolicy;
  try {
    policy = await resolveInboundArtifactPolicy(allowInlineProcessing ? 'embedded-image' : 'attachment');
  } catch (error) {
    const message = errorMessage(error);
    await markProcessedAttachment(knex, {
      tenantId: input.tenantId,
      providerId: input.providerId,
      emailId: input.emailId,
      attachmentId: input.attachmentId,
      status: 'failed',
      errorMessage: message,
    });
    return { success: false, message };
  }

  if (input.destination) {
    return persistToDestination(knex, input, input.destination, policy, {
      fileName: resolvedFileName, mimeType: resolvedMimeType, content: buffer,
    });
  }

  const persistResult = await persistDocumentForBuffer({
    knex,
    policy,
    tenantId: input.tenantId,
    providerId: input.providerId,
    emailId: input.emailId,
    attachmentId: input.attachmentId,
    ticketId: input.ticketId!,
    systemUserId: systemUserId!,
    fileName: resolvedFileName,
    mimeType: resolvedMimeType,
    buffer,
    clientVisibleOverride: input.staffOnly
      ? false
      : input.clientVisibleAttachments || (allowInlineProcessing && input.clientVisibleEmbeddedImages)
        ? true
        : undefined,
  });

  if (!persistResult.success) {
    return { success: false, message: persistResult.message || 'Failed to persist attachment' };
  }
  if (persistResult.skipped) return persistResult;

  return {
    success: true,
    documentId: persistResult.documentId,
    fileId: persistResult.fileId,
    fileName: sanitizeGeneratedFileName(resolvedFileName),
    fileSize: buffer.length,
    contentType: persistResult.contentType,
  };
}

/**
 * Will `persistInboundOriginalEmail` have the raw MIME to store? Mirrors its skip conditions
 * that are knowable before ticket creation: raw source present in the payload, under the ingress
 * flag and under the effective cap, and accepted by the system-artifact size policy. Storage
 * outages after this point can still fail the archive; that residual risk is accepted by callers.
 */
export async function canArchiveOriginalEmail(emailData: any): Promise<boolean> {
  try {
    const maxBytes = await resolveInboundMaxAttachmentBytes();
    if (!isOriginalEmailArchivable(emailData, maxBytes)) return false;
    const raw = maybeExtractRawMimeFromEmailData(emailData);
    const check = await validateInboundSystemArtifact(raw!.length);
    return check.status === 'allowed';
  } catch {
    return false;
  }
}

async function persistInboundOriginalEmail(input: PersistOriginalEmailInput): Promise<Record<string, any>> {
  const attachmentId = ORIGINAL_EMAIL_ATTACHMENT_ID;
  const fileName = buildOriginalEmailFileName(input.emailId);
  const contentType = 'message/rfc822';
  const knex = await getAdminKnex();

  const claim = await claimAttachmentRow(knex, {
    tenantId: input.tenantId,
    providerId: input.providerId,
    emailId: input.emailId,
    attachmentId,
    fileName,
    contentType,
    fileSize: null,
    contentId: null,
  });

  if (!claim.claimed) {
    return (claim as { claimed: false; result: Record<string, any> }).result;
  }

  if (hasRawMimeOverCapSkipReason(input.emailData)) {
    await markProcessedAttachment(knex, {
      tenantId: input.tenantId,
      providerId: input.providerId,
      emailId: input.emailId,
      attachmentId,
      status: 'skipped',
      errorMessage: 'Raw MIME source exceeds ingress cap',
    });
    return { success: true, skipped: true, reason: 'raw_mime_over_max_bytes' };
  }

  const systemUserId = await resolveSystemUserId(knex, input.tenantId);
  if (!systemUserId) {
    await markProcessedAttachment(knex, {
      tenantId: input.tenantId,
      providerId: input.providerId,
      emailId: input.emailId,
      attachmentId,
      status: 'failed',
      errorMessage: 'No system user id available for attachment attribution',
    });
    return { success: false, message: 'No system user id available for attachment attribution' };
  }

  let buffer: Buffer;
  try {
    buffer = await downloadOriginalMime({
      knex,
      tenantId: input.tenantId,
      providerId: input.providerId,
      emailId: input.emailId,
      emailData: input.emailData,
    });
  } catch (error: any) {
    const message = error?.message || String(error);
    await markProcessedAttachment(knex, {
      tenantId: input.tenantId,
      providerId: input.providerId,
      emailId: input.emailId,
      attachmentId,
      status: 'failed',
      errorMessage: message,
    });
    return { success: false, message };
  }

  // The original-email `.eml` is a system artifact, not a user upload: the
  // tenant attachment allow-list must never suppress the raw-email archive.
  const artifactCheck = await validateInboundSystemArtifact(buffer.length);
  if (isStorageInfrastructureError(artifactCheck)) {
    await markProcessedAttachment(knex, {
      tenantId: input.tenantId,
      providerId: input.providerId,
      emailId: input.emailId,
      attachmentId,
      status: 'failed',
      errorMessage: artifactCheck.message,
    });
    return { success: false, message: artifactCheck.message };
  }
  if (isStoragePolicyRejection(artifactCheck)) {
    const reason = `attachment_too_large:${buffer.length}`;
    await markProcessedAttachment(knex, {
      tenantId: input.tenantId,
      providerId: input.providerId,
      emailId: input.emailId,
      attachmentId,
      status: 'skipped',
      errorMessage: reason,
    });
    return { success: true, skipped: true, reason: 'too_large', message: reason };
  }

  const persistResult = await persistDocumentForBuffer({
    knex,
    tenantId: input.tenantId,
    providerId: input.providerId,
    emailId: input.emailId,
    attachmentId,
    ticketId: input.ticketId,
    systemUserId,
    fileName,
    mimeType: contentType,
    buffer,
    policy: { origin: 'original-email' },
    clientVisibleOverride: input.staffOnly ? false : undefined,
  });
  if (!persistResult.success) {
    return {
      success: false,
      message: persistResult.message || 'Failed to persist original email attachment',
    };
  }
  if (persistResult.skipped) return { ...persistResult, fileName, fileSize: buffer.length, contentType };

  return {
    success: true,
    documentId: persistResult.documentId,
    fileId: persistResult.fileId,
    fileName,
    fileSize: buffer.length,
    contentType,
  };
}

export async function processInboundEmailArtifactsBestEffort(
  input: ProcessInboundEmailArtifactsInput
): Promise<ProcessInboundEmailArtifactsResult> {
  const result: ProcessInboundEmailArtifactsResult = {
    embeddedImageUrlMappings: [],
  };

  const baseAttachments = Array.isArray(input.emailData.attachments) ? input.emailData.attachments : [];
  const ingressSkipReasons = Array.isArray(input.emailData.ingressSkipReasons)
    ? input.emailData.ingressSkipReasons
    : [];

  if (ingressSkipReasons.length > 0) {
    console.warn(`processInboundEmailInApp:[${input.scopeLabel}] ingress skipped artifacts`, {
      emailId: input.emailData.id,
      reasons: ingressSkipReasons,
    });
  }

  const maxAttachmentBytes = Math.min(
    await resolveInboundMaxAttachmentBytes(),
    input.destination?.maxBytes ?? Number.POSITIVE_INFINITY
  );
  const attachmentTrailOutcomes: InboundAttachmentTrailOutcome[] = [];

  let embeddedAttachments: Array<{
    id: string;
    name: string;
    contentType: string;
    size: number;
    contentId?: string;
    content?: string;
    providerAttachmentId?: string;
    source?: 'data-url' | 'cid';
    allowInlineProcessing?: boolean;
  }> = [];

  if (input.emailData.body?.html) {
    try {
      const extraction = extractEmbeddedImageAttachments({
        emailId: input.emailData.id,
        html: input.emailData.body.html,
        attachments: baseAttachments as any[],
        maxBytes: MAX_ATTACHMENT_BYTES,
      });
      embeddedAttachments = extraction.attachments;

      if (extraction.warnings.length > 0) {
        console.warn(`processInboundEmailInApp:[${input.scopeLabel}] embedded image extraction warnings`, {
          emailId: input.emailData.id,
          warnings: extraction.warnings,
        });
      }
    } catch (error) {
      console.warn(
        `processInboundEmailInApp:[${input.scopeLabel}] embedded image extraction failed (continuing)`,
        {
          emailId: input.emailData.id,
          error: error instanceof Error ? error.message : String(error),
        }
      );
    }
  }

  // Only an embedded image reads this flag, and answering it can cost a query.
  const clientVisibleEmbeddedImages =
    embeddedAttachments.length > 0
      ? await resolveClientVisibleEmbeddedImages(input.clientVisibleEmbeddedImages, input.scopeLabel)
      : false;

  const allAttachments = [...baseAttachments, ...embeddedAttachments];
  const baseAttachmentById = new Map<string, any>();
  for (const attachment of baseAttachments) {
    if (attachment?.id) {
      baseAttachmentById.set(String(attachment.id), attachment);
    }
  }

  const consumedInlineCids = new Set<string>();
  for (const embedded of embeddedAttachments) {
    if (embedded.source !== 'cid') continue;
    const matchedBase = embedded.providerAttachmentId
      ? baseAttachmentById.get(String(embedded.providerAttachmentId))
      : undefined;
    const cid = normalizeContentId((embedded as any).contentId || matchedBase?.contentId);
    if (cid) {
      consumedInlineCids.add(cid);
    }
  }

  const attachmentConcurrency = resolveAttachmentConcurrency(input.maxAttachmentConcurrency);
  await runWithConcurrency(allAttachments, attachmentConcurrency, async (attachment) => {
    try {
      const persistResult = await persistInboundEmailAttachment({
        tenantId: input.tenantId,
        providerId: input.providerId,
        emailId: input.emailData.id,
        ticketId: input.ticketId,
        destination: input.destination,
        attachmentId: String(attachment.id),
        attachmentData: {
          id: String(attachment.id),
          // A conversation refuses an unnamed file; ticket imports keep their own handling.
          name: String(input.destination ? attachment.name ?? '' : attachment.name),
          contentType: String(attachment.contentType || 'application/octet-stream'),
          size: Number(attachment.size || 0),
          contentId: (attachment as any).contentId ? String((attachment as any).contentId) : undefined,
          isInline:
            typeof (attachment as any).isInline === 'boolean'
              ? (attachment as any).isInline
              : undefined,
          content: typeof (attachment as any).content === 'string' ? (attachment as any).content : undefined,
          providerAttachmentId:
            typeof (attachment as any).providerAttachmentId === 'string'
              ? (attachment as any).providerAttachmentId
              : undefined,
          allowInlineProcessing: (attachment as any).allowInlineProcessing ? true : undefined,
        },
        consumedInlineCids,
        clientVisibleAttachments: input.clientVisibleAttachments,
        clientVisibleEmbeddedImages,
        staffOnly: input.staffOnly,
        maxAttachmentBytes,
      });

      // A duplicate still `processing` or `failed` belongs to a claim that may not finish.
      if (input.destination && persistResult.success
        && (!persistResult.duplicate || ['success', 'skipped'].includes(persistResult.processing_status))) {
        await recordConversationFileOutcome(input.destination, {
          tenantId: input.tenantId,
          providerId: input.providerId,
          emailId: input.emailData.id,
          attachmentId: String(attachment.id),
        }, persistResult);
      }

      const trailOutcome = buildAttachmentTrailOutcome(attachment, persistResult);
      if (trailOutcome) {
        attachmentTrailOutcomes.push(trailOutcome);
      }

      const isEmbedded = Boolean((attachment as any).allowInlineProcessing);
      const source = (attachment as any).source as 'data-url' | 'cid' | undefined;
      const fileId =
        typeof persistResult?.fileId === 'string' && persistResult.fileId.trim().length > 0
          ? persistResult.fileId
          : '';
      const documentId =
        typeof persistResult?.documentId === 'string' && persistResult.documentId.trim().length > 0
          ? persistResult.documentId
          : '';
      if (!isEmbedded || !source || !fileId || !documentId) {
        return;
      }

      let reference = '';
      if (source === 'data-url') {
        const contentType = String((attachment as any).contentType || '').toLowerCase();
        const base64 = typeof (attachment as any).content === 'string' ? (attachment as any).content : '';
        if (contentType.startsWith('image/') && base64.trim().length > 0) {
          reference = `data:${contentType};base64,${base64.replace(/\s+/g, '')}`;
        }
      } else if (source === 'cid') {
        const directContentId = normalizeContentId((attachment as any).contentId);
        const providerAttachmentId = String((attachment as any).providerAttachmentId || '');
        const providerContentId = normalizeContentId(baseAttachmentById.get(providerAttachmentId)?.contentId);
        reference = directContentId || providerContentId;
      }

      if (!reference) {
        return;
      }

      result.embeddedImageUrlMappings.push({
        source,
        reference,
        fileId,
        documentId,
        url: `/api/documents/view/${fileId}`,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await markProcessedAttachmentFailedIfProcessing({
        tenantId: input.tenantId,
        providerId: input.providerId,
        emailId: input.emailData.id,
        attachmentId: String(attachment?.id ?? ''),
        errorMessage: message,
      });
      attachmentTrailOutcomes.push({
        attachmentId: String(attachment?.id ?? ''),
        fileName: String(attachment?.name ?? '') || '(unnamed attachment)',
        contentType: String(attachment?.contentType ?? '') || 'application/octet-stream',
        fileSize:
          typeof (attachment as any)?.size === 'number' && Number.isFinite((attachment as any).size)
            ? (attachment as any).size
            : null,
        status: 'failed',
        reason: message,
      });
      console.warn(`processInboundEmailInApp:[${input.scopeLabel}] attachment processing failed (continuing)`, {
        emailId: input.emailData.id,
        attachmentId: attachment?.id,
        error: message,
      });
    }
  });

  // Ticket-only from here. The raw `.eml` can hold the conversation reply token,
  // and a trail comment would post to the ticket's main stream.
  if (input.destination) return result;

  let originalEmailResult: Record<string, any> | null = null;
  try {
    originalEmailResult = await persistInboundOriginalEmail({
      tenantId: input.tenantId,
      providerId: input.providerId,
      emailId: input.emailData.id,
      ticketId: input.ticketId,
      emailData: input.emailData,
      staffOnly: input.staffOnly,
    });
    if (!originalEmailResult?.success) {
      console.warn(`processInboundEmailInApp:[${input.scopeLabel}] original-email persistence failed`, {
        emailId: input.emailData.id,
        reason: originalEmailResult?.message || originalEmailResult?.reason || 'unknown',
      });
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    originalEmailResult = { success: false, message };
    console.warn(
      `processInboundEmailInApp:[${input.scopeLabel}] original-email persistence errored (continuing)`,
      {
        emailId: input.emailData.id,
        error: message,
      }
    );
  }

  const originalEmailOutcome = buildOriginalEmailTrailOutcome(input.emailData.id, originalEmailResult);
  await postInboundAttachmentTrailComment({
    tenantId: input.tenantId,
    providerId: input.providerId,
    ticketId: input.ticketId,
    emailId: input.emailData.id,
    outcomes: originalEmailOutcome
      ? [...attachmentTrailOutcomes, originalEmailOutcome]
      : attachmentTrailOutcomes,
  });

  return result;
}
