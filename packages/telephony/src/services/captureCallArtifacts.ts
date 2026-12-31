import { createVoicemailDocument, queueVoicemailTicket } from './voicemail';
import logger from '@alga-psa/core/logger';
import { createTenantKnex, tenantDb, withTransaction } from '@alga-psa/db';
import type {
  CallArtifactPayload,
  CallArtifactStatus,
  TelephonyCallArtifactRow,
  TelephonyCallRecordRow,
} from '../types';
import { resolveCallJournal, buildCallInteractionTitle } from '../lib/callInteractions';
import { callArtifactFetchIntervalMs, hasCallArtifactWindowElapsed, isCallArtifactFetchDue } from '../lib/callArtifactBackoff';
import {
  appendCallSummaryToInteraction,
  createCallTranscriptDocument,
  ownCallInteractionId,
  resolveCallDocumentOwner,
} from '../lib/callArtifactDocuments';

export interface CallArtifactCaptureSettings {
  /** Store the recording blob, not just the pointer (recordings are large). */
  downloadRecordings: boolean;
  /** Whether the transcript document is visible in the client portal. */
  exposeRecordingsInPortal: boolean;
}

export interface CaptureCallArtifactsInput {
  tenantId: string;
  callRecordId: string;
  actorUserId?: string | null;
  knex?: any;
}

export type CallArtifactProviderFetchResult =
  /** The tenant's provider cannot yield artifacts at all: settle to `none` now. */
  | { status: 'unsupported' }
  | {
      status: 'fetched';
      artifacts: CallArtifactPayload[];
      /**
       * `false` when the provider is still working on this call (a recording
       * exists but its transcript is not ready): what was fetched is stored
       * and the record stays `pending` for another poll inside the window.
       */
      complete?: boolean;
    };

/** Per-provider artifact lookup keyed by `telephony_call_records.provider`. */
export type CallArtifactProviderFetcher = (input: {
  tenantId: string;
  call: TelephonyCallRecordRow;
  pointer?: TelephonyCallArtifactRow;
}) => Promise<CallArtifactProviderFetchResult>;

export interface CaptureCallArtifactsDependencies {
  /**
   * Provider fetch (Teams ad hoc call artifacts); injected so the core stays
   * vendor-neutral. `complete: false` means the provider refused or failed part
   * of it: what arrived is stored and the call is polled again inside the window.
   */
  fetchArtifacts?: (input: {
    tenantId: string;
    providerCallId: string;
    organizerUserId: string;
    startedAt?: Date | string | null;
  }) => Promise<CallArtifactPayload[] | { artifacts: CallArtifactPayload[]; complete?: boolean }>;
  /**
   * Providers with their own artifact lookup. A call whose provider is listed
   * here bypasses `fetchArtifacts` (and its Entra-organizer requirement).
   */
  providerFetchers?: Record<string, CallArtifactProviderFetcher>;
  /** Push providers race with the sweep and need atomic file ownership. */
  providerUploadTransactions?: Record<string, typeof import('@alga-psa/storage/fileUploadTransaction').withFileUploadTransaction>;
  /** For push providers: why a failed artifact must not be tried again, if so. */
  permanentFailure?: (error: unknown) => string | null;
  /** Download and store a recording blob; returns the stored file id. */
  downloadRecording?: (input: {
    tenantId: string;
    call: TelephonyCallRecordRow;
    artifact: CallArtifactPayload;
    actorUserId: string;
  }) => Promise<string | null>;
  createTranscriptDocument?: typeof createCallTranscriptDocument;
  /** EE hook: AI-summarize a fresh transcript onto the call's ticket. */
  annotateTicketFromTranscript?: (input: {
    tenantId: string;
    source: 'call';
    callRecordId: string;
    ticketId?: string | null;
    interactionId?: string | null;
    subject?: string | null;
    transcriptVtt: string;
    providerArtifactId?: string | null;
  }) => Promise<unknown>;
  loadSettings?: (tenantId: string, provider: string) => Promise<CallArtifactCaptureSettings>;
  now?: () => Date;
}

export type CaptureCallArtifactsOutcome =
  | {
      status: 'skipped';
      reason: 'not_found' | 'not_due' | 'no_organizer' | 'settled' | 'unsupported';
    }
  | { status: 'captured'; artifactStatus: CallArtifactStatus; captured: number };

async function noopFetchArtifacts(): Promise<CallArtifactPayload[]> {
  return [];
}

const awaitsDownload = (row: TelephonyCallArtifactRow) =>
  Boolean(row.content_url && !row.document_id && !row.file_id && !row.failure_reason);

async function defaultSettings(): Promise<CallArtifactCaptureSettings> {
  return { downloadRecordings: false, exposeRecordingsInPortal: false };
}

/**
 * Poll one call's recording/transcript artifacts and persist what is there
 * (F066/F067).
 *
 * Graph publishes ad hoc call artifacts minutes after the call ends and never
 * notifies about them, so this runs on a bounded poll: the notification handler
 * takes the first attempt and the sweep retries until artifacts land or the
 * window closes. Every step is idempotent — a re-poll re-links the artifacts it
 * already stored instead of duplicating them.
 */
export async function captureCallArtifacts(
  input: CaptureCallArtifactsInput,
  dependencies: CaptureCallArtifactsDependencies = {},
): Promise<CaptureCallArtifactsOutcome> {
  const knex = input.knex ?? (await createTenantKnex(input.tenantId)).knex;
  const db = tenantDb(knex, input.tenantId);

  const call: TelephonyCallRecordRow | undefined = await db.table('telephony_call_records')
    .where({ call_record_id: input.callRecordId })
    .first();

  if (!call) {
    return { status: 'skipped', reason: 'not_found' };
  }

  const uploadTransaction = dependencies.providerUploadTransactions?.[call.provider];
  if (uploadTransaction) {
    // Push providers have already persisted the URLs. Commit one upload at
    // a time so a broken recording cannot roll back its siblings.
    const pointers = async (connection: any) => {
      const rows: TelephonyCallArtifactRow[] = await tenantDb(connection, input.tenantId)
        .table('telephony_call_artifacts').where({ call_record_id: input.callRecordId }).select('*');
      return rows.filter(awaitsDownload);
    };
    const pending = await pointers(knex);
    let outcome: CaptureCallArtifactsOutcome = { status: 'skipped', reason: 'settled' };
    let failure: unknown;
    for (const item of pending.length ? pending : [undefined]) {
      try {
        outcome = await uploadTransaction<CaptureCallArtifactsOutcome>(knex, input.tenantId, async trx => {
          const scoped = tenantDb(trx, input.tenantId);
          const locked = await scoped.table('telephony_call_records')
            .where({ call_record_id: input.callRecordId }).forUpdate().first();
          const fileIds: string[] = [];
          if (!locked) return { value: { status: 'skipped', reason: 'not_found' }, fileIds };
          // A concurrent webhook can replace a URL while we wait for the lock.
          const remaining = await pointers(trx);
          const pointer = remaining.find(row => row.artifact_id === item?.artifact_id);
          if (!pointer && (item || remaining.length)) {
            return { value: { status: 'skipped', reason: 'settled' }, fileIds };
          }
          const value = await capturePendingArtifacts(input, dependencies, trx, locked, fileIds, pointer);
          return { value, fileIds };
        });
      } catch (error) {
        const reason = item && dependencies.permanentFailure?.(error);
        if (reason) outcome = await rejectArtifact(knex, input, call, item, reason, dependencies.now?.() ?? new Date());
        else failure ??= error;
      }
    }
    if (failure) {
      // The upload rolled back. Recheck under the lock so a new URL or
      // successful concurrent upload never inherits this failure.
      await withTransaction(knex, async trx => {
        const scoped = tenantDb(trx, input.tenantId);
        const locked = await scoped.table('telephony_call_records')
          .where({ call_record_id: call.call_record_id, artifact_status: 'pending' }).forUpdate().first();
        if (!locked || locked.artifact_fetch_attempts !== call.artifact_fetch_attempts) return;
        const media = await scoped.table('telephony_call_artifacts')
          .where({ call_record_id: call.call_record_id }).select('*');
        const remaining = media.filter(awaitsDownload);
        if (remaining.some(row => !pending.some(item =>
          item.artifact_id === row.artifact_id && item.content_url === row.content_url))) return;
        const now = dependencies.now?.() ?? new Date();
        const stored = media.some(row => row.document_id || row.file_id);
        await settle(scoped, call.call_record_id, hasCallArtifactWindowElapsed(locked, now)
          ? (stored ? 'ready' : 'none') : 'pending', locked, now);
      });
      throw failure;
    }
    return outcome;
  }

  return capturePendingArtifacts(input, dependencies, knex, call);
}

/** Give up on one artifact without failing its siblings or retrying the call. */
async function rejectArtifact(
  knex: any,
  input: CaptureCallArtifactsInput,
  call: TelephonyCallRecordRow,
  item: TelephonyCallArtifactRow,
  reason: string,
  now: Date,
): Promise<CaptureCallArtifactsOutcome> {
  return withTransaction(knex, async trx => {
    const scoped = tenantDb(trx, input.tenantId);
    const key = { call_record_id: call.call_record_id };
    const locked = await scoped.table('telephony_call_records').where(key).forUpdate().first();
    if (!locked) return { status: 'skipped', reason: 'not_found' };
    // A new URL or a concurrent upload must not inherit this failure.
    const rejected = await scoped.table('telephony_call_artifacts')
      .where({ artifact_id: item.artifact_id, content_url: item.content_url })
      .whereNull('document_id').whereNull('file_id')
      .update({ failure_reason: reason, updated_at: now });
    if (rejected) {
      logger.warn('[Telephony] Call artifact rejected', {
        tenantId: input.tenantId, callRecordId: call.call_record_id, artifactId: item.artifact_id, reason,
      });
    }
    const media: TelephonyCallArtifactRow[] = await scoped.table('telephony_call_artifacts').where(key).select('*');
    if (media.some(awaitsDownload)) return { status: 'captured', artifactStatus: 'pending', captured: 0 };
    const artifactStatus = media.some(row => row.document_id || row.file_id) ? 'ready' : 'none';
    await settle(scoped, call.call_record_id, artifactStatus, locked, now);
    return { status: 'captured', artifactStatus, captured: 0 };
  });
}

async function capturePendingArtifacts(
  input: CaptureCallArtifactsInput,
  dependencies: CaptureCallArtifactsDependencies,
  knex: any,
  call: TelephonyCallRecordRow,
  fileIds?: string[],
  pointer?: TelephonyCallArtifactRow,
): Promise<CaptureCallArtifactsOutcome> {
  const db = tenantDb(knex, input.tenantId);
  const fetchArtifacts = dependencies.fetchArtifacts ?? noopFetchArtifacts;
  const persistTranscript = dependencies.createTranscriptDocument ?? createCallTranscriptDocument;
  const loadSettings = dependencies.loadSettings ?? defaultSettings;
  const now = dependencies.now ?? (() => new Date());

  // `ready` and `none` are settled: nothing more to fetch, or nothing to find.
  if (call.artifact_status === 'ready' || call.artifact_status === 'none') {
    return { status: 'skipped', reason: 'settled' };
  }

  if (!isCallArtifactFetchDue(call, now())) {
    return { status: 'skipped', reason: 'not_due' };
  }

  // Record the attempt before rethrowing so a persistently failing tenant
  // backs off instead of being retried on every sweep.
  const recordFailedAttempt = async () => {
    if (fileIds) return; // Upload transactions record failure after rollback.
    await db.table('telephony_call_records')
      .where({ call_record_id: call.call_record_id })
      .update({
        artifact_fetch_attempts: (call.artifact_fetch_attempts ?? 0) + 1,
        last_artifact_fetch_at: now(),
        updated_at: knex.fn.now(),
      });
  };

  let fetched: CallArtifactPayload[];
  let complete = true;
  const providerFetcher = dependencies.providerFetchers?.[call.provider];

  if (providerFetcher) {
    let result: CallArtifactProviderFetchResult;
    try {
      result = await providerFetcher({ tenantId: input.tenantId, call, ...(pointer && { pointer }) });
    } catch (error) {
      await recordFailedAttempt();
      throw error;
    }
    if (result.status === 'unsupported') {
      await settle(db, call.call_record_id, 'none', call, now());
      return { status: 'skipped', reason: 'unsupported' };
    }
    fetched = result.artifacts;
    complete = result.complete !== false;
  } else {
    if (!call.organizer_user_id) {
      // Artifacts hang off /users/{id}/adhocCalls — with no Entra user on the CDR
      // there is no endpoint to ask, so this call can never yield artifacts.
      await settle(db, call.call_record_id, 'none', call, now());
      return { status: 'skipped', reason: 'no_organizer' };
    }

    try {
      const result = await fetchArtifacts({
        tenantId: input.tenantId,
        providerCallId: call.provider_call_id,
        organizerUserId: call.organizer_user_id,
        // Windows the getAll enumeration to this call's lifetime.
        startedAt: call.started_at ?? null,
      });
      fetched = Array.isArray(result) ? result : result.artifacts;
      complete = Array.isArray(result) || result.complete !== false;
    } catch (error) {
      await recordFailedAttempt();
      throw error;
    }
  }

  const existing: TelephonyCallArtifactRow[] = await db.table('telephony_call_artifacts')
    .where({ call_record_id: call.call_record_id })
    .select('*');

  const settings = await loadSettings(input.tenantId, call.provider);
  const actorUserId = input.actorUserId ?? null;
  const journal = fetched.some(artifact => artifact.artifactType === 'transcript')
    ? await resolveCallJournal(knex, input.tenantId, call.provider) : undefined;
  const title = buildCallInteractionTitle({
    journal,
    direction: call.direction,
    callerNumberE164: call.caller_number_e164,
    callerNumberRaw: call.caller_number_raw,
    calleeNumberE164: call.callee_number_e164,
    calleeNumberRaw: call.callee_number_raw,
  });

  // A deferred download can finish after a technician moved the interaction or
  // the ticket. Keep the media on the ledger without writing it there.
  const interactionId = fetched.length ? await ownCallInteractionId(db, call) : null;
  let captured = 0;

  for (const artifact of fetched) {
    const previous = existing.find(
      (row) => row.artifact_type === artifact.artifactType
        && row.provider_artifact_id === artifact.providerArtifactId,
    );
    let documentId = previous?.document_id ?? null;
    let fileId = previous?.file_id ?? null;

    if (artifact.artifactType === 'transcript' && artifact.transcriptContent && !documentId) {
      const owner = actorUserId ?? await resolveCallDocumentOwner(db);
      if (owner) {
        documentId = await persistTranscript({
          transcriptLabel: journal?.('callArtifacts.transcriptTitle', 'Call transcript'),
          tenantId: input.tenantId,
          knex,
          callRecordId: call.call_record_id,
          title,
          artifact,
          actorUserId: owner,
          clientId: call.raw?.provisional === true && call.match_status !== 'resolved' ? null : call.matched_client_id,
          contactNameId: call.raw?.provisional === true && call.match_status !== 'resolved' ? null : call.matched_contact_id,
          interactionId,
          isClientVisible: settings.exposeRecordingsInPortal,
        });

        await appendCallSummaryToInteraction({
          db,
          interactionId,
          summary: artifact.summary,
          now: now(),
        });
      } else {
        logger.warn('[Telephony] No internal user to own the call transcript document', {
          tenantId: input.tenantId,
          callRecordId: call.call_record_id,
        });
      }
    }

    if (
      (artifact.artifactType === 'recording' || artifact.artifactType === 'voicemail')
      && settings.downloadRecordings
      && artifact.contentUrl
      && !fileId
      && dependencies.downloadRecording
    ) {
      try {
        fileId = await dependencies.downloadRecording({
          tenantId: input.tenantId,
          call,
          artifact,
          actorUserId: actorUserId ?? (await resolveCallDocumentOwner(db)) ?? '',
        });
      } catch (error) {
        // For a PBX provider the blob download is the first (and only) network
        // hop, so an unreachable PBX arrives here rather than in the fetcher.
        // Count the attempt so the 2m→1h backoff applies instead of retrying on
        // every sweep, and once the window has closed settle the call without
        // the recording rather than chasing it forever.
        if (fileIds || !hasCallArtifactWindowElapsed(call, now())) {
          await recordFailedAttempt();
          throw error;
        }
        logger.warn('[Telephony] Giving up on a call recording download after the artifact window', {
          tenantId: input.tenantId,
          callRecordId: call.call_record_id,
          providerArtifactId: artifact.providerArtifactId,
          error: error instanceof Error ? error.message : String(error),
        });
        continue;
      }
      if (fileId) fileIds?.push(fileId);
    }

    if (artifact.artifactType === 'voicemail' && fileId && !documentId) {
      const owner = actorUserId ?? await resolveCallDocumentOwner(db);
      if (!owner) throw new Error('No internal user to own voicemail');
      documentId = await createVoicemailDocument(db, { ...call, interaction_id: interactionId }, fileId, owner);
      await queueVoicemailTicket(db, call);
    }

    if (previous) {
      await db.table('telephony_call_artifacts')
        .where({ artifact_id: previous.artifact_id })
        .update({
          content_url: artifact.contentUrl,
          document_id: documentId,
          file_id: fileId,
          created_date_time: artifact.createdDateTime ?? previous.created_date_time,
          updated_at: knex.fn.now(),
        });
    } else {
      await db.table('telephony_call_artifacts').insert({
        tenant: input.tenantId,
        call_record_id: call.call_record_id,
        artifact_type: artifact.artifactType,
        provider_artifact_id: artifact.providerArtifactId,
        content_url: artifact.contentUrl,
        document_id: documentId,
        file_id: fileId,
        created_date_time: artifact.createdDateTime ?? null,
        created_at: knex.fn.now(),
        updated_at: knex.fn.now(),
      } as any);
      captured += 1;
    }

    // Preserve the existing Teams and 3CX annotation workflow. New
    // providers must opt in before sending transcripts for summarization.
    if ((call.provider === 'teams-phone' || call.provider === '3cx') && artifact.artifactType === 'transcript'
      && documentId && !previous?.document_id && artifact.transcriptContent && dependencies.annotateTicketFromTranscript
      && await isLinkedTicketOnCallClient(db, call)) {
      try {
        await dependencies.annotateTicketFromTranscript({
          tenantId: input.tenantId,
          source: 'call',
          callRecordId: call.call_record_id,
          ticketId: call.ticket_id,
          interactionId: call.interaction_id,
          subject: title,
          transcriptVtt: artifact.transcriptContent,
          providerArtifactId: artifact.providerArtifactId,
        });
      } catch (error) {
        logger.warn('[Telephony] Call transcript ticket annotation failed', {
          tenantId: input.tenantId,
          callRecordId: call.call_record_id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    if (pointer && !documentId && !fileId) throw new Error('Call artifact was not stored');
  }

  // Do not settle or back off between independent uploads. The last
  // successful receipt settles the call, even when workers interleave.
  if (pointer && existing.some(row => row.artifact_id !== pointer.artifact_id && awaitsDownload(row))) {
    return { status: 'captured', artifactStatus: 'pending', captured };
  }

  const total = existing.length + captured;
  const windowElapsed = hasCallArtifactWindowElapsed(call, now());
  const artifactStatus: CallArtifactStatus = total > 0
    ? (complete || windowElapsed ? 'ready' : 'pending')
    : windowElapsed
      ? 'none'
      : 'pending';

  await settle(db, call.call_record_id, artifactStatus, call, now());

  logger.info('[Telephony] Call artifact capture complete', {
    tenantId: input.tenantId,
    callRecordId: call.call_record_id,
    artifactStatus,
    captured,
  });

  return { status: 'captured', artifactStatus, captured };
}

// The summary quotes the call, so it must not reach a ticket that has moved.
async function isLinkedTicketOnCallClient(db: ReturnType<typeof tenantDb>, call: TelephonyCallRecordRow) {
  const ticketId = call.ticket_id ?? (call.interaction_id ? (await db.table('interactions')
    .where({ interaction_id: call.interaction_id }).first('ticket_id'))?.ticket_id : null);
  if (!ticketId || !call.matched_client_id) return false;
  return Boolean(await db.table('tickets')
    .where({ ticket_id: ticketId, client_id: call.matched_client_id }).first('ticket_id'));
}

async function settle(
  db: any,
  callRecordId: string,
  artifactStatus: CallArtifactStatus,
  call: TelephonyCallRecordRow,
  now: Date,
): Promise<void> {
  await db.table('telephony_call_records')
    .where({ call_record_id: callRecordId })
    .update({
      artifact_status: artifactStatus,
      artifact_fetch_attempts: (call.artifact_fetch_attempts ?? 0) + 1,
      last_artifact_fetch_at: now,
      updated_at: now,
    });
}

/**
 * Apply the same exponential delay as isCallArtifactFetchDue before the
 * batch limit. Poll never-attempted and least-recently tried calls first.
 */
export async function listCallsAwaitingArtifacts(params: {
  tenantId: string;
  knex?: any;
  limit?: number;
  now?: Date;
}): Promise<TelephonyCallRecordRow[]> {
  const knex = params.knex ?? (await createTenantKnex(params.tenantId)).knex;
  const now = params.now ?? new Date();
  return await tenantDb(knex, params.tenantId).table('telephony_call_records')
    .where({ artifact_status: 'pending' })
    .whereRaw(`(ended_at IS NULL OR ended_at <= ?)
      AND (last_artifact_fetch_at IS NULL OR last_artifact_fetch_at +
        interval '1 millisecond' * least(?::float8, ?::float8 * power(2::float8,
          greatest(0, least(artifact_fetch_attempts, 20)))) <= ?)`,
      [now, callArtifactFetchIntervalMs(20), callArtifactFetchIntervalMs(0), now])
    .orderBy('last_artifact_fetch_at', 'asc', 'first')
    .orderBy('ended_at', 'asc')
    .limit(params.limit ?? 50)
    .select('*');
}
