import { revalidatePath } from 'next/cache';
import { visibilityAudienceColumns } from '@alga-psa/shared/lib/documentCreationAudience';
import { v4 as uuidv4 } from 'uuid';
import type { Knex } from 'knex';
import { createTenantKnex, tenantDb, withTransaction } from '@alga-psa/db';
import { isEnterprise } from '@alga-psa/core/features';
import type {
  IOnlineMeeting,
  IOnlineMeetingArtifact,
  OnlineMeetingArtifactFailure,
  OnlineMeetingArtifactType,
  OnlineMeetingCaptureCode,
  OnlineMeetingStatus,
} from '@alga-psa/types';
import OnlineMeetingModel from '../models/onlineMeeting';
import {
  hasRecordingRetryLimitElapsed,
  hasRecordingWindowElapsed,
  ONLINE_MEETING_CAPTURE_CODES,
} from './onlineMeetingRecordingBackoff';

export {
  hasRecordingRetryLimitElapsed,
  hasRecordingWindowElapsed,
  isRecordingFetchDue,
  recordingFetchIntervalMs,
} from './onlineMeetingRecordingBackoff';

interface TeamsMeetingArtifactPayload {
  artifactType: OnlineMeetingArtifactType;
  providerArtifactId: string;
  contentUrl: string | null;
  createdDateTime: string | null;
  transcriptContent?: string;
  /** `false` when the tenant does not allow speaker names in transcripts. */
  speakerAttributed?: boolean;
}

interface FetchedMeetingArtifacts {
  artifacts: TeamsMeetingArtifactPayload[];
  failures: OnlineMeetingArtifactFailure[];
}

export interface CaptureMeetingArtifactsResult {
  meeting: IOnlineMeeting;
  /** What this attempt could not fetch or store; empty when it was complete. */
  failures: OnlineMeetingArtifactFailure[];
}

interface CaptureSettings {
  downloadRecordings: boolean;
  exposeRecordingsInPortal: boolean;
}

export interface MeetingEntity {
  clientId: string | null;
  contactNameId: string | null;
}

export interface FetchAndPersistMeetingArtifactsInput {
  tenantId: string;
  meetingId: string;
  actorUserId?: string | null;
}

export interface FetchAndPersistMeetingArtifactsDependencies {
  getMeeting?: typeof OnlineMeetingModel.getById;
  listArtifacts?: typeof OnlineMeetingModel.listArtifacts;
  upsertArtifact?: typeof OnlineMeetingModel.upsertArtifact;
  updateMeeting?: typeof OnlineMeetingModel.update;
  isEnterpriseEdition?: () => boolean;
  fetchArtifacts?: (input: { tenantId: string; meetingId: string; organizerUserId: string }) =>
    Promise<TeamsMeetingArtifactPayload[] | FetchedMeetingArtifacts>;
  loadSettings?: (tenantId: string) => Promise<CaptureSettings>;
  loadMeetingEntity?: (tenantId: string, meeting: IOnlineMeeting) => Promise<MeetingEntity>;
  createTranscriptDocument?: (input: CreateTranscriptDocumentInput) => Promise<string>;
  /** Set `graphStatus` on the error when Microsoft refused, so a refusal is told from an outage. */
  downloadRecording?: (input: DownloadRecordingInput) => Promise<string | null>;
  /**
   * EE hook: post an AI summary of a newly captured transcript to the ticket
   * the meeting is linked to (via interaction/appointment request). Wired by
   * the scheduling layer; best-effort — failures never abort capture.
   */
  annotateTicketFromTranscript?: (input: {
    tenantId: string;
    meetingId: string;
    interactionId?: string | null;
    appointmentRequestId?: string | null;
    subject?: string | null;
    transcriptVtt: string;
    providerArtifactId?: string | null;
  }) => Promise<unknown>;
  revalidate?: (meeting: IOnlineMeeting, entity: MeetingEntity) => void;
  now?: () => Date;
}

export interface CreateTranscriptDocumentInput {
  tenantId: string;
  meeting: IOnlineMeeting;
  entity: MeetingEntity;
  artifact: TeamsMeetingArtifactPayload;
  actorUserId: string;
  isClientVisible: boolean;
}

export interface DownloadRecordingInput {
  tenantId: string;
  meeting: IOnlineMeeting;
  artifact: TeamsMeetingArtifactPayload;
  actorUserId: string;
}

// EE Microsoft Graph access (fetching artifacts, downloading recording blobs) is injected
// by the caller via `dependencies` so this clients-layer orchestrator never imports the
// EE Teams package directly. Callers that need real capture (the proactive webhook handler
// and the cross-feature refresh action) supply `fetchArtifacts` / `downloadRecording`;
// when they are not provided (e.g. CE, where the edition gate short-circuits anyway) the
// defaults are no-ops.
async function noopFetchArtifacts(): Promise<TeamsMeetingArtifactPayload[]> {
  return [];
}

async function noopDownloadRecording(): Promise<string | null> {
  return null;
}

async function loadCaptureSettings(tenantId: string): Promise<CaptureSettings> {
  const { knex } = await createTenantKnex(tenantId);
  try {
    const row = await tenantDb(knex, tenantId).table('teams_integrations')
      .first('download_recordings', 'expose_recordings_in_portal');

    return {
      downloadRecordings: row?.download_recordings === true,
      exposeRecordingsInPortal: row?.expose_recordings_in_portal === true,
    };
  } catch (error) {
    return {
      downloadRecordings: false,
      exposeRecordingsInPortal: false,
    };
  }
}

async function loadMeetingEntity(tenantId: string, meeting: IOnlineMeeting): Promise<MeetingEntity> {
  if (!meeting.interaction_id) {
    return { clientId: null, contactNameId: null };
  }

  const { knex } = await createTenantKnex(tenantId);
  const row = await tenantDb(knex, tenantId).table('interactions')
    .where({ interaction_id: meeting.interaction_id })
    .first('client_id', 'contact_name_id');

  return {
    clientId: row?.client_id ?? null,
    contactNameId: row?.contact_name_id ?? null,
  };
}

function resolveActorUserId(meeting: IOnlineMeeting, actorUserId?: string | null): string {
  const userId = actorUserId || meeting.created_by;
  if (!userId) {
    throw new Error('A user id is required to persist online meeting artifacts');
  }
  return userId;
}

function transcriptBlockData(content: string) {
  return [
    {
      type: 'paragraph',
      props: { textAlignment: 'left', backgroundColor: 'default', textColor: 'default' },
      content: [{ type: 'text', text: content, styles: {} }],
    },
  ];
}

export async function createTranscriptDocument(input: CreateTranscriptDocumentInput): Promise<string> {
  const { knex } = await createTenantKnex(input.tenantId);
  const documentId = uuidv4();
  const contentId = uuidv4();
  const documentName = `Transcript - ${input.meeting.subject}`;

  await withTransaction(knex, async (trx: Knex.Transaction) => {
    await tenantDb(trx, input.tenantId).table('documents').insert({
      document_id: documentId,
      document_name: documentName,
      user_id: input.actorUserId,
      created_by: input.actorUserId,
      tenant: input.tenantId,
      type_id: null,
      order_number: 0,
      // System writer: requester when the tenant exposes meeting artifacts in the portal, otherwise organization_private.
      ...visibilityAudienceColumns(Boolean(input.isClientVisible)),
      entered_at: new Date(),
      updated_at: new Date(),
    });

    await tenantDb(trx, input.tenantId).table('document_block_content').insert({
      content_id: contentId,
      document_id: documentId,
      block_data: JSON.stringify(transcriptBlockData(input.artifact.transcriptContent ?? '')),
      tenant: input.tenantId,
      created_at: new Date(),
      updated_at: new Date(),
    });

    if (input.entity.clientId) {
      await tenantDb(trx, input.tenantId).table('document_associations').insert({
        association_id: uuidv4(),
        document_id: documentId,
        entity_id: input.entity.clientId,
        entity_type: 'client',
        tenant: input.tenantId,
        created_at: new Date(),
      });
    }

    if (input.entity.contactNameId) {
      await tenantDb(trx, input.tenantId).table('document_associations').insert({
        association_id: uuidv4(),
        document_id: documentId,
        entity_id: input.entity.contactNameId,
        entity_type: 'contact',
        tenant: input.tenantId,
        created_at: new Date(),
      });
    }
  });

  return documentId;
}

function findExistingArtifact(
  artifacts: IOnlineMeetingArtifact[],
  artifact: TeamsMeetingArtifactPayload,
): IOnlineMeetingArtifact | undefined {
  return artifacts.find((existing) =>
    existing.artifact_type === artifact.artifactType &&
    existing.provider_artifact_id === artifact.providerArtifactId,
  );
}

function revalidateMeeting(_meeting: IOnlineMeeting, entity: MeetingEntity): void {
  // Capture also runs from background jobs (webhook-triggered artifact
  // processing), where Next has no request store and revalidatePath throws
  // "static generation store missing". Revalidation is a UI-freshness nicety;
  // never let it fail the capture.
  try {
    revalidatePath('/msp/interactions/[id]', 'page');
    if (entity.clientId) {
      revalidatePath('/msp/clients/[id]', 'page');
    }
    if (entity.contactNameId) {
      revalidatePath('/msp/contacts/[id]', 'page');
    }
  } catch {
    /* background execution: no request context to revalidate */
  }
}

function errorMessage(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 200);
}

function temporaryFailure(
  artifactType: OnlineMeetingArtifactType,
  stage: OnlineMeetingArtifactFailure['stage'],
  error: unknown,
  providerArtifactId?: string,
): OnlineMeetingArtifactFailure {
  return {
    artifactType,
    stage,
    status: null,
    code: 'capture_temporarily_failed',
    permanent: false,
    message: errorMessage(error),
    ...(providerArtifactId && { providerArtifactId }),
  };
}

function recordingDownloadFailure(error: unknown, providerArtifactId: string): OnlineMeetingArtifactFailure {
  const status = (error as { graphStatus?: unknown } | null)?.graphStatus;
  if (typeof status !== 'number') {
    return temporaryFailure('recording', 'store', error, providerArtifactId);
  }
  const code = status === 403
    ? 'recording_permission_denied'
    : status === 404
      ? 'meeting_not_found'
      : 'capture_temporarily_failed';
  return {
    artifactType: 'recording',
    stage: 'content',
    status,
    code,
    permanent: code !== 'capture_temporarily_failed',
    message: errorMessage(error),
    providerArtifactId,
  };
}

/**
 * Where the meeting stands after an attempt.
 *
 * Terminal states are time-based, never attempt-count based. A complete attempt
 * ends the meeting as before. After an incomplete one the meeting stays pending,
 * even with a recording saved, because the rest may still arrive: a refusal ends
 * the retries when the 48h window closes, and a temporary error only at the
 * longer retry limit. A meeting whose retries already ended is not reopened by a
 * failed manual refresh.
 */
function resolveCaptureStatus(
  meeting: IOnlineMeeting,
  hasArtifacts: boolean,
  failures: OnlineMeetingArtifactFailure[],
  now: Date,
): OnlineMeetingStatus {
  const windowElapsed = hasRecordingWindowElapsed(meeting, now);
  if (failures.length === 0) {
    return hasArtifacts ? 'recording_ready' : windowElapsed ? 'no_recording' : 'recording_pending';
  }

  const alreadyEnded = meeting.status === 'recording_ready' || meeting.status === 'no_recording';
  const stop = hasRecordingRetryLimitElapsed(meeting, now)
    || (windowElapsed && (alreadyEnded || failures.every((failure) => failure.permanent)));
  if (!stop) {
    return 'recording_pending';
  }
  return hasArtifacts ? 'recording_ready' : 'no_recording';
}

function resolveCaptureCode(
  artifacts: TeamsMeetingArtifactPayload[],
  failures: OnlineMeetingArtifactFailure[],
): OnlineMeetingCaptureCode | null {
  const codes = new Set<OnlineMeetingCaptureCode>(failures.map((failure) => failure.code));
  if (artifacts.some((artifact) => artifact.speakerAttributed === false)) {
    codes.add('transcript_without_speaker_names');
  }
  return ONLINE_MEETING_CAPTURE_CODES.find((code) => codes.has(code)) ?? null;
}

function isCaptureCode(code: string | null): boolean {
  return (ONLINE_MEETING_CAPTURE_CODES as readonly string[]).includes(code ?? '');
}

/**
 * Fetch a meeting's artifacts and store what arrived. Every attempt is recorded,
 * whatever failed, so the backoff always applies.
 */
export async function captureMeetingArtifacts(
  input: FetchAndPersistMeetingArtifactsInput,
  dependencies: FetchAndPersistMeetingArtifactsDependencies = {},
): Promise<CaptureMeetingArtifactsResult> {
  const getMeeting = dependencies.getMeeting ?? OnlineMeetingModel.getById.bind(OnlineMeetingModel);
  const listArtifacts = dependencies.listArtifacts ?? OnlineMeetingModel.listArtifacts.bind(OnlineMeetingModel);
  const upsertArtifact = dependencies.upsertArtifact ?? OnlineMeetingModel.upsertArtifact.bind(OnlineMeetingModel);
  const updateMeeting = dependencies.updateMeeting ?? OnlineMeetingModel.update.bind(OnlineMeetingModel);
  const isEnterpriseEdition = dependencies.isEnterpriseEdition ?? (() => isEnterprise);
  const fetchArtifacts = dependencies.fetchArtifacts ?? noopFetchArtifacts;
  const loadSettings = dependencies.loadSettings ?? loadCaptureSettings;
  const resolveMeetingEntity = dependencies.loadMeetingEntity ?? loadMeetingEntity;
  const persistTranscript = dependencies.createTranscriptDocument ?? createTranscriptDocument;
  const persistRecording = dependencies.downloadRecording ?? noopDownloadRecording;
  const revalidate = dependencies.revalidate ?? revalidateMeeting;
  const now = dependencies.now ?? (() => new Date());

  const meeting = await getMeeting(input.meetingId, input.tenantId);
  if (!meeting) {
    throw new Error('Online meeting not found');
  }
  if (meeting.status === 'cancelled' || meeting.status === 'cancel_pending' || meeting.status === 'failed') {
    return { meeting, failures: [] };
  }
  if (!isEnterpriseEdition()) {
    return { meeting, failures: [] };
  }
  if (!meeting.organizer_user_id || !meeting.provider_meeting_id) {
    const updated = await updateMeeting(meeting.meeting_id, {
      status: 'failed',
      last_fetch_at: now(),
    }, input.tenantId);
    return { meeting: updated ?? meeting, failures: [] };
  }

  const [settings, entity, existingArtifacts] = await Promise.all([
    loadSettings(input.tenantId),
    resolveMeetingEntity(input.tenantId, meeting),
    listArtifacts(meeting.meeting_id, input.tenantId),
  ]);

  let fetched: FetchedMeetingArtifacts;
  try {
    const result = await fetchArtifacts({
      tenantId: input.tenantId,
      meetingId: meeting.provider_meeting_id,
      organizerUserId: meeting.organizer_user_id,
    });
    fetched = Array.isArray(result) ? { artifacts: result, failures: [] } : result;
  } catch (error) {
    fetched = {
      artifacts: [],
      failures: [temporaryFailure('recording', 'list', error), temporaryFailure('transcript', 'list', error)],
    };
  }
  const failures = [...fetched.failures];

  for (const artifact of fetched.artifacts) {
    const existing = findExistingArtifact(existingArtifacts, artifact);
    let documentId = existing?.document_id ?? null;
    let fileId = existing?.file_id ?? null;

    if (artifact.artifactType === 'transcript' && artifact.transcriptContent && !documentId) {
      try {
        documentId = await persistTranscript({
          tenantId: input.tenantId,
          meeting,
          entity,
          artifact,
          actorUserId: resolveActorUserId(meeting, input.actorUserId),
          isClientVisible: settings.exposeRecordingsInPortal,
        });
      } catch (error) {
        failures.push(temporaryFailure('transcript', 'store', error, artifact.providerArtifactId));
      }

      // First-time transcript capture (the !documentId guard doubles as the
      // once-per-artifact dedupe): let the EE hook summarize onto the linked
      // ticket. Best-effort — capture never fails because annotation did.
      if (documentId && dependencies.annotateTicketFromTranscript) {
        try {
          await dependencies.annotateTicketFromTranscript({
            tenantId: input.tenantId,
            meetingId: meeting.meeting_id,
            interactionId: meeting.interaction_id ?? null,
            appointmentRequestId: meeting.appointment_request_id ?? null,
            subject: meeting.subject ?? null,
            transcriptVtt: artifact.transcriptContent,
            providerArtifactId: artifact.providerArtifactId ?? null,
          });
        } catch (error) {
          console.warn('[OnlineMeetingArtifacts] Transcript ticket annotation failed', error);
        }
      }
    }

    if (artifact.artifactType === 'recording' && settings.downloadRecordings && artifact.contentUrl && !fileId) {
      try {
        fileId = await persistRecording({
          tenantId: input.tenantId,
          meeting,
          artifact,
          actorUserId: resolveActorUserId(meeting, input.actorUserId),
        });
      } catch (error) {
        failures.push(recordingDownloadFailure(error, artifact.providerArtifactId));
      }
    }

    try {
      await upsertArtifact(meeting.meeting_id, {
        artifact_type: artifact.artifactType,
        provider_artifact_id: artifact.providerArtifactId,
        content_url: artifact.contentUrl,
        document_id: documentId,
        file_id: fileId,
        created_date_time: artifact.createdDateTime ? new Date(artifact.createdDateTime) : null,
      }, input.tenantId);
    } catch (error) {
      failures.push(temporaryFailure(artifact.artifactType, 'store', error, artifact.providerArtifactId));
    }
  }

  const latestArtifacts = await listArtifacts(meeting.meeting_id, input.tenantId);
  const finishedAt = now();
  const captureCode = resolveCaptureCode(fetched.artifacts, failures);

  const updated = await updateMeeting(meeting.meeting_id, {
    status: resolveCaptureStatus(meeting, latestArtifacts.length > 0, failures, finishedAt),
    recording_fetch_attempts: (meeting.recording_fetch_attempts ?? 0) + 1,
    last_fetch_at: finishedAt,
    // Clear only our own codes; others belong to meeting creation and cleanup.
    ...((captureCode || isCaptureCode(meeting.error_code)) && { error_code: captureCode }),
  }, input.tenantId);

  const result = updated ?? await getMeeting(input.meetingId, input.tenantId) ?? meeting;
  revalidate(result, entity);
  return { meeting: result, failures };
}

/** `captureMeetingArtifacts` for callers that only need the updated meeting. */
export async function fetchAndPersistMeetingArtifacts(
  input: FetchAndPersistMeetingArtifactsInput,
  dependencies: FetchAndPersistMeetingArtifactsDependencies = {},
): Promise<IOnlineMeeting> {
  return (await captureMeetingArtifacts(input, dependencies)).meeting;
}
