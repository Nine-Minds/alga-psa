'use server';

import { withAuth, hasPermission } from '@alga-psa/auth';
import { StorageService } from '@alga-psa/storage/StorageService';
import { isEnterprise } from '@alga-psa/core/features';
import logger from '@alga-psa/core/logger';
import type { IOnlineMeeting } from '@alga-psa/types';
import {
  actionError,
  permissionError,
  type ActionMessageError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';

// The artifact-capture orchestrator lives in @alga-psa/clients but must not depend on the
// EE Teams package (that would close a clients -> ee-microsoft-teams cycle). The composition
// layer wires Microsoft Graph access here instead: scheduling may import EE (non-vertical),
// and reaches clients via dynamic import (the sanctioned cross-vertical idiom).
type CaptureModule = typeof import('@alga-psa/clients/lib/onlineMeetingArtifactCapture');
type CaptureMeetingArtifactsResult = Awaited<ReturnType<CaptureModule['captureMeetingArtifacts']>>;
type CaptureDeps = NonNullable<Parameters<CaptureModule['fetchAndPersistMeetingArtifacts']>[1]>;

interface EeTeamsArtifactModule {
  fetchMeetingArtifactsDetailed?: CaptureDeps['fetchArtifacts'];
  resolveTeamsMeetingGraphConfig?: (tenantId: string) => Promise<{
    clientId: string;
    clientSecret: string;
    microsoftTenantId: string;
  } | null>;
  fetchMicrosoftGraphAppToken?: (input: {
    tenantAuthority: string;
    clientId: string;
    clientSecret: string;
  }) => Promise<string>;
  annotateLinkedTicketFromTranscript?: NonNullable<CaptureDeps['annotateTicketFromTranscript']>;
}

async function loadEeTeamsModule(): Promise<EeTeamsArtifactModule> {
  if (!isEnterprise) {
    return {};
  }
  try {
    return (await import('@alga-psa/ee-microsoft-teams/lib')) as EeTeamsArtifactModule;
  } catch (error) {
    logger.warn('[OnlineMeetingArtifacts] EE Teams module unavailable', {
      error: error instanceof Error ? error.message : String(error),
    });
    return {};
  }
}

function teamsRecordingDownloadActionError(status: number): ActionMessageError {
  if (status === 401 || status === 403) {
    return actionError('Microsoft Graph denied access to the Teams recording. Check recording permissions and try again.', 'msp/schedule:errors.meetingArtifacts.graphForbidden');
  }
  if (status === 404) {
    return actionError('The Teams recording is no longer available from Microsoft Graph.', 'msp/schedule:errors.meetingArtifacts.graphNotFound');
  }
  if (status === 429) {
    return actionError('Microsoft Graph is rate limiting recording downloads. Please try again shortly.', 'msp/schedule:errors.meetingArtifacts.graphThrottled');
  }

  return actionError(
    `Microsoft Graph returned HTTP ${status} while downloading the Teams recording.`,
    'msp/schedule:errors.meetingArtifacts.graphHttpStatus',
    { status },
  );
}

/**
 * What to tell the technician when a manual refresh did not get the recording.
 * A refused transcript is not an error here: the meeting carries the reason in
 * `error_code` and the interaction shows it next to what was fetched.
 */
function refreshActionError(
  { meeting, failures }: CaptureMeetingArtifactsResult,
): ActionMessageError | null {
  const refreshFailed = () =>
    actionError('Failed to refresh meeting recordings. Please try again.', 'msp/schedule:errors.meetingArtifacts.refreshFailed');

  const notStored = failures.find((failure) => failure.artifactType === 'recording' && failure.stage !== 'list');
  if (notStored) {
    return notStored.status ? teamsRecordingDownloadActionError(notStored.status) : refreshFailed();
  }

  const listFailures = failures.filter((failure) => failure.stage === 'list');
  const unreachable = (['recording', 'transcript'] as const).every((artifactType) =>
    listFailures.some((failure) => failure.artifactType === artifactType && !failure.permanent));
  if (unreachable) {
    return refreshFailed();
  }

  const recordingList = listFailures.find((failure) => failure.artifactType === 'recording');
  if (recordingList && !meeting.artifacts?.length) {
    return recordingList.permanent && recordingList.status
      ? teamsRecordingDownloadActionError(recordingList.status)
      : refreshFailed();
  }
  return null;
}

/**
 * Graph-backed capture dependencies injected into the clients-layer orchestrator. Keeping
 * the EE wiring here is what breaks the clients -> ee-microsoft-teams dependency.
 */
export async function buildTeamsArtifactCaptureDeps(): Promise<CaptureDeps> {
  const ee = await loadEeTeamsModule();

  const fetchArtifacts: CaptureDeps['fetchArtifacts'] = async (input) =>
    (ee.fetchMeetingArtifactsDetailed ? ee.fetchMeetingArtifactsDetailed(input) : []);

  const downloadRecording: CaptureDeps['downloadRecording'] = async (input) => {
    if (!input.artifact.contentUrl) {
      return null;
    }
    if (!ee.resolveTeamsMeetingGraphConfig || !ee.fetchMicrosoftGraphAppToken) {
      return null;
    }
    const config = await ee.resolveTeamsMeetingGraphConfig(input.tenantId);
    if (!config) {
      return null;
    }
    const accessToken = await ee.fetchMicrosoftGraphAppToken({
      tenantAuthority: config.microsoftTenantId,
      clientId: config.clientId,
      clientSecret: config.clientSecret,
    });
    const response = await fetch(input.artifact.contentUrl, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (!response.ok) {
      throw Object.assign(
        new Error(`Teams recording download returned HTTP status ${response.status}`),
        { graphStatus: response.status },
      );
    }
    const buffer = Buffer.from(await response.arrayBuffer());
    const file = await StorageService.uploadFile(
      input.tenantId,
      buffer,
      `${input.meeting.subject || 'teams-meeting'}-${input.artifact.providerArtifactId}.mp4`,
      {
        // The provider's content-type header is untrusted and, under the
        // system-artifact bypass, is not checked against the allowlist. State
        // the type in code; the filename above is always .mp4.
        mime_type: 'video/mp4',
        uploaded_by_id: input.actorUserId,
        origin: 'system-artifact',
        metadata: {
          source: 'teams_online_meeting_recording',
          meeting_id: input.meeting.meeting_id,
          provider_artifact_id: input.artifact.providerArtifactId,
        },
      },
    );
    return file.file_id;
  };

  // AI transcript summary onto the linked ticket (EE + AI add-on gated inside).
  const annotateTicketFromTranscript: CaptureDeps['annotateTicketFromTranscript'] = async (input) =>
    (ee.annotateLinkedTicketFromTranscript ? ee.annotateLinkedTicketFromTranscript(input) : undefined);

  return { fetchArtifacts, downloadRecording, annotateTicketFromTranscript };
}

/**
 * Manual "Refresh recordings" — pulls the latest Teams artifacts for a meeting and persists
 * them. Hosted in the composition-facing scheduling layer (not clients) so it can supply the
 * EE Graph dependencies; exposed to the clients UI via the cross-feature context.
 */
export const refreshMeetingRecordings = withAuth(async (
  user,
  { tenant },
  meetingId: string,
): Promise<IOnlineMeeting | ActionMessageError | ActionPermissionError> => {
  if (!meetingId) {
    return actionError('Meeting ID is required', 'msp/schedule:errors.meetingArtifacts.meetingIdRequired');
  }
  if (!(await hasPermission(user, 'interaction', 'update'))) {
    return permissionError('Permission denied: Cannot refresh meeting recordings.', 'msp/schedule:errors.meetingArtifacts.refreshPermission');
  }

  try {
    const { captureMeetingArtifacts } = await import('@alga-psa/clients/lib/onlineMeetingArtifactCapture');
    const deps = await buildTeamsArtifactCaptureDeps();
    const result = await captureMeetingArtifacts(
      { tenantId: tenant, meetingId, actorUserId: user.user_id },
      deps,
    );
    if (result.failures.length > 0) {
      logger.warn('[OnlineMeetingArtifacts] Meeting recordings refreshed with failures', {
        tenant,
        meetingId,
        failures: result.failures.map(({ code, message }) => ({ code, message })),
      });
    }
    return refreshActionError(result) ?? result.meeting;
  } catch (error) {
    logger.error('[OnlineMeetingArtifacts] Failed to refresh meeting recordings', {
      tenant,
      meetingId,
      error,
    });
    return actionError('Failed to refresh meeting recordings. Please try again.', 'msp/schedule:errors.meetingArtifacts.refreshFailed');
  }
});
