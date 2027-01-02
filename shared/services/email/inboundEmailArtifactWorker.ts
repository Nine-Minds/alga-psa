/**
 * Resumable artifact worker for the durable inbound email pipeline.
 *
 * Artifact workers read the staged MIME (never the provider) and process the
 * inbox's artifact manifest. Each claim is token/version fenced. The existing
 * best-effort artifact machinery provides the deterministic idempotency guard
 * (`email_processed_attachments` PK) and the legacy compatibility mirror; the
 * durable `inbound_email_artifacts` rows track resumable state on top. A
 * storage-success/DB-failure retry reuses the deterministic object and never
 * generates another file/document for an already-successful artifact.
 *
 * Artifact failure never recreates or erases the core ticket/comment.
 */

import type {
  EmailMessageDetails, InboundEmailQueueDisposition, UnifiedInboundEmailQueueJobV2,
} from '../../interfaces/inbound-email.interfaces';
import type { InboundV2JobContext } from './unifiedInboundEmailQueueJobProcessorV2';
import {
  claimArtifact,
  getArtifact,
  getDurableLeaseTtlMs,
  getDurableMaxAttempts,
  getInbox,
  reclaimArtifact,
  transitionArtifact,
  type InboundArtifactRecord,
} from './inboundEmailDurableStore';
import {
  parseStagedMimeIntoEmailDetails,
  readStagedSourceMime,
} from './inboundEmailSourceStager';
import {
  processInboundEmailArtifactsBestEffort,
  type InboundArtifactDestination,
  type ProcessInboundEmailArtifactsResult,
} from './processInboundEmailArtifacts';
import { applyEmbeddedImageUrlMappingsToStoredBodies } from './inboundEmbeddedImageUrlRewrite';
import { ORIGINAL_EMAIL_ATTACHMENT_ID } from './inboundEmailArtifactHelpers';
import { openTicketConversationArtifactDestination } from './ticketConversationInboundAdmission';

const TERMINAL_ARTIFACT_STATUSES = new Set(['succeeded', 'skipped', 'terminal_failed']);

export async function processInboundArtifactJob(
  job: UnifiedInboundEmailQueueJobV2,
  ctx: InboundV2JobContext
): Promise<InboundEmailQueueDisposition> {
  const db = await (await import('@alga-psa/db/admin')).getAdminConnection();
  const owner = `artifact-worker-${job.jobId}`;
  const ttl = getDurableLeaseTtlMs();
  const inboxId = job.inboxId ?? '';
  const artifactKey = job.recordId;

  if (!inboxId) {
    return { disposition: 'retry', error: 'artifact_job_missing_inbox_id' };
  }

  const claim = await claimArtifact(db, {
    tenant: job.tenantId,
    inbox_id: inboxId,
    artifact_key: artifactKey,
    owner,
    leaseTtlMs: ttl,
  });

  let artifact: InboundArtifactRecord;
  if (claim.claimed === true) {
    artifact = claim.row;
  } else {
    const current = await getArtifact(db, job.tenantId, inboxId, artifactKey);
    if (current && TERMINAL_ARTIFACT_STATUSES.has(current.status)) {
      // The claim itself can dead-letter a row that is over its attempt cap.
      if (current.status === 'terminal_failed') await abandonConversationReplyFile(db, current);
      return { disposition: 'ack' };
    }
    if (current?.status === 'processing') {
      // Crash between claim and transition: atomically reclaim the expired
      // lease and continue processing (old worker is fenced out). An unexpired
      // lease is deferred, never classified as a duplicate.
      const expiry = current.lease_expires_at ? new Date(current.lease_expires_at).getTime() : Date.now() + 30_000;
      if (expiry > Date.now()) {
        return { disposition: 'defer', untilIso: new Date(expiry).toISOString(), reason: 'artifact_lease_active' };
      }
      const reclaim = await reclaimArtifact(db, {
        tenant: job.tenantId,
        inbox_id: inboxId,
        artifact_key: artifactKey,
        owner,
        leaseTtlMs: ttl,
      });
      if (reclaim.claimed === true) {
        artifact = reclaim.row;
      } else {
        const latest = await getArtifact(db, job.tenantId, inboxId, artifactKey);
        if (latest && TERMINAL_ARTIFACT_STATUSES.has(latest.status)) {
          return { disposition: 'ack' };
        }
        return { disposition: 'defer', untilIso: new Date(Date.now() + 30_000).toISOString(), reason: 'artifact_reclaim_race' };
      }
    } else if (current?.status === 'retryable_failed') {
      const next = current.next_attempt_at ? new Date(current.next_attempt_at).getTime() : Date.now();
      return { disposition: 'defer', untilIso: new Date(Math.max(Date.now(), next)).toISOString(), reason: 'artifact_not_due' };
    } else {
      return { disposition: 'retry', error: `artifact_unclaimable:${claim.reason}` };
    }
  }
  const token = String(artifact.lease_token);
  const version = Number(artifact.lease_version);

  const inbox = await getInbox(db, job.tenantId, inboxId);
  if (!inbox || !inbox.source_object_key || !inbox.source_sha256) {
    await transitionArtifact(db, {
      tenant: job.tenantId,
      inbox_id: inboxId,
      artifact_key: artifactKey,
      owner,
      token,
      version,
      status: 'terminal_failed',
      error: 'inbox_source_unavailable',
    });
    await abandonConversationReplyFile(db, artifact);
    return { disposition: 'ack' };
  }

  const conversationReply = isConversationReply(inbox);

  if (!conversationReply && (inbox.status !== 'succeeded' || !inbox.ticket_id)) {
    await transitionArtifact(db, {
      tenant: job.tenantId,
      inbox_id: inboxId,
      artifact_key: artifactKey,
      owner,
      token,
      version,
      status: 'terminal_failed',
      error: `inbox_not_ready_for_artifacts:${inbox.status}`,
    });
    return { disposition: 'ack' };
  }

  let parsed: Awaited<ReturnType<typeof parseStagedMimeIntoEmailDetails>>;
  try {
    const rawMime = await readStagedSourceMime({
      tenant: inbox.tenant,
      providerId: inbox.provider_id,
      objectKey: inbox.source_object_key,
      expectedSha256: inbox.source_sha256,
    });
    parsed = await parseStagedMimeIntoEmailDetails({
      tenant: inbox.tenant,
      providerId: inbox.provider_id,
      providerType: inbox.provider_type,
      rawMime,
      fallbackProviderMessageId: inbox.provider_message_id,
    });
  } catch (error: any) {
    const message = error?.message || String(error);
    const failure = await markArtifactRetryable(db, artifact, { owner, token, version }, message);
    if (failure.terminal) return { disposition: 'ack', outcome: 'terminal_failed', reason: 'max_attempts_exhausted' };
    return { disposition: 'retry', error: message };
  }

  let processError: string | null = null;
  let artifactsResult: ProcessInboundEmailArtifactsResult | null = null;
  let destination: InboundArtifactDestination | null = null;
  try {
    const target = { tenantId: inbox.tenant, providerId: inbox.provider_id, emailData: parsed.emailData };
    if (conversationReply) {
      destination = await openTicketConversationArtifactDestination(target);
      if (!destination) {
        await transitionArtifact(db, {
          tenant: job.tenantId,
          inbox_id: inboxId,
          artifact_key: artifactKey,
          owner,
          token,
          version,
          status: 'skipped',
          error: 'conversation_unavailable',
        });
        return { disposition: 'ack' };
      }
      artifactsResult = await processInboundEmailArtifactsBestEffort({ ...target, scopeLabel: 'reply', destination });
    } else {
      artifactsResult = await processInboundEmailArtifactsBestEffort({
        ...target,
        ticketId: inbox.ticket_id!,
        scopeLabel: 'reply',
        clientVisibleAttachments: true,
        staffOnly: await isInternalComment(db, inbox.tenant, inbox.comment_id),
      });
    }
  } catch (error: any) {
    processError = error?.message || String(error);
  }

  const legacyAttachmentId = resolveLegacyAttachmentId(artifact, parsed.emailData.id);
  const mirror = await readLegacyMirror(db, {
    tenant: inbox.tenant,
    providerId: inbox.provider_id,
    emailId: parsed.emailData.id,
    attachmentId: legacyAttachmentId,
  });

  if (processError && !mirror) {
    const failure = await markArtifactRetryable(db, artifact, { owner, token, version }, processError);
    if (failure.terminal) return { disposition: 'ack', outcome: 'terminal_failed', reason: 'max_attempts_exhausted' };
    return { disposition: 'retry', error: processError };
  }

  const status = mirror?.status ?? 'failed';
  // A final outcome the message has not recorded would read "Not saved" later: run the job again.
  if (destination && (status === 'success' || status === 'skipped')) {
    let unrecorded: string | null = null;
    try {
      if ((await destination.pending()).includes(legacyAttachmentId)) unrecorded = 'conversation_file_notice_not_recorded';
    } catch (error: any) {
      unrecorded = error?.message || String(error);
    }
    if (unrecorded) {
      const failure = await markArtifactRetryable(db, artifact, { owner, token, version }, unrecorded);
      if (failure.terminal) return { disposition: 'ack', outcome: 'terminal_failed', reason: 'max_attempts_exhausted' };
      return { disposition: 'retry', error: unrecorded };
    }
  }

  if (status === 'success' && mirror) {
    const written = await transitionArtifact(db, {
      tenant: job.tenantId,
      inbox_id: inboxId,
      artifact_key: artifactKey,
      owner,
      token,
      version,
      status: 'succeeded',
      file_id: mirror.file_id,
      document_id: mirror.document_id,
    });
    if (!written) return { disposition: 'retry', error: 'artifact_fence_superseded' };

    // Resolve inline `cid:` sources in the stored bodies once real file ids
    // exist. Best-effort: a rewrite failure must never flip the succeeded
    // artifact back to retry. The fenced transition above already committed.
    if (artifactsResult?.embeddedImageUrlMappings?.length) {
      const targets = [
        ...(inbox.comment_id
          ? [{ kind: 'comment' as const, id: inbox.comment_id }]
          : []),
        ...(inbox.outcome_kind === 'created' && inbox.ticket_id
          ? [{ kind: 'ticket-description' as const, id: inbox.ticket_id }]
          : []),
      ];
      if (targets.length > 0) {
        await applyEmbeddedImageUrlMappingsToStoredBodies({
          tenantId: inbox.tenant,
          html: parsed.emailData.body?.html,
          text: parsed.emailData.body?.text,
          mappings: artifactsResult.embeddedImageUrlMappings,
          targets,
        });
      }
    }
    return { disposition: 'ack' };
  }

  if (status === 'skipped') {
    await transitionArtifact(db, {
      tenant: job.tenantId,
      inbox_id: inboxId,
      artifact_key: artifactKey,
      owner,
      token,
      version,
      status: 'skipped',
      error: mirror?.error_message ?? null,
    });
    return { disposition: 'ack' };
  }

  // 'processing' / 'failed' / missing mirror: retryable (terminal at cap).
  const failure = await markArtifactRetryable(
    db,
    artifact,
    { owner, token, version },
    mirror?.error_message ?? processError ?? 'artifact_failed'
  );
  if (failure.terminal) return { disposition: 'ack', outcome: 'terminal_failed', reason: 'max_attempts_exhausted' };
  return { disposition: 'retry', error: mirror?.error_message ?? processError ?? 'artifact_failed' };
}

function boundedBackoffMs(attemptCount: number): number {
  const base = 2 ** Math.min(attemptCount, 6) * 1000;
  const jitter = Math.floor(Math.random() * 1000);
  return Math.min(base + jitter, 5 * 60 * 1000);
}

/** Fenced retryable/terminal failure write honoring the configured attempt cap. */
async function markArtifactRetryable(
  db: any,
  artifact: InboundArtifactRecord,
  lease: { owner: string; token: string; version: number },
  error: string
): Promise<{ terminal: boolean }> {
  const maxAttempts = getDurableMaxAttempts();
  const terminal = artifact.attempt_count >= maxAttempts;
  await transitionArtifact(db, {
    tenant: artifact.tenant,
    inbox_id: artifact.inbox_id,
    artifact_key: artifact.artifact_key,
    owner: lease.owner,
    token: lease.token,
    version: lease.version,
    status: terminal ? 'terminal_failed' : 'retryable_failed',
    nextAttemptAt: terminal ? undefined : new Date(Date.now() + boundedBackoffMs(artifact.attempt_count)),
    error,
  });
  if (terminal) await abandonConversationReplyFile(db, artifact);
  return { terminal };
}

/**
 * An accepted conversation reply's file has run out of retries: say so on the
 * message now. Nothing else reads it, so a failure here only delays the notice,
 * which the message gives by itself after a while.
 */
export async function abandonConversationReplyFile(db: any, artifact: InboundArtifactRecord): Promise<void> {
  try {
    const inbox = await getInbox(db, artifact.tenant, artifact.inbox_id);
    if (!inbox || !isConversationReply(inbox) || !inbox.rfc_message_id) return;
    const destination = await openTicketConversationArtifactDestination({
      tenantId: inbox.tenant,
      providerId: inbox.provider_id,
      emailData: { id: inbox.rfc_message_id, provider: inbox.provider_type } as EmailMessageDetails,
    });
    await destination?.abandon([resolveLegacyAttachmentId(artifact, '')]);
  } catch (error: any) {
    console.warn('[InboundEmailArtifacts] could not mark a conversation reply file missing', {
      tenantId: artifact.tenant,
      inboxId: artifact.inbox_id,
      error: error?.message || String(error),
    });
  }
}

/** An accepted conversation reply has no native ticket effects, so its inbox ends `skipped`. */
function isConversationReply(inbox: { status: string; outcome_reason?: string | null }): boolean {
  return inbox.status === 'skipped' && inbox.outcome_reason === 'conversation_accepted';
}

function resolveLegacyAttachmentId(artifact: InboundArtifactRecord, emailId: string): string {
  if (artifact.artifact_type === 'original_email') return ORIGINAL_EMAIL_ATTACHMENT_ID;
  return artifact.source_attachment_id ?? artifact.artifact_key;
}

/** The inbox's comment is an internal note, so its files must not reach the client portal. */
async function isInternalComment(db: any, tenant: string, commentId: string | null | undefined): Promise<boolean> {
  if (!commentId) return false;
  const { tenantDb } = await import('@alga-psa/db');
  const comment = await tenantDb(db, tenant).table('comments').where({ comment_id: commentId }).first('is_internal');
  return Boolean(comment?.is_internal);
}

async function readLegacyMirror(
  db: any,
  params: { tenant: string; providerId: string; emailId: string; attachmentId: string }
): Promise<{ status: string; file_id: string | null; document_id: string | null; error_message: string | null } | null> {
  const { tenantDb } = await import('@alga-psa/db');
  const row = await tenantDb(db, params.tenant).table('email_processed_attachments')
    .where({
      provider_id: params.providerId,
      email_id: params.emailId,
      attachment_id: params.attachmentId,
    })
    .first('processing_status as status', 'file_id', 'document_id', 'error_message');
  if (!row) return null;
  return {
    status: String(row.status),
    file_id: row.file_id ?? null,
    document_id: row.document_id ?? null,
    error_message: row.error_message ?? null,
  };
}

export { TERMINAL_ARTIFACT_STATUSES };
