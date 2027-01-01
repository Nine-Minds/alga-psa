import logger from '@alga-psa/core/logger';
import type { OnlineMeetingArtifactFailure } from '@alga-psa/types';
import { fetchMicrosoftGraphAppToken } from '../graphAuth';
import { getMicrosoftGraphBaseUrl } from '../teams/microsoftEndpoints';
import {
  classifyGraphArtifactFailure,
  GraphArtifactRequestError,
  TRANSCRIPT_ACCESS_DISABLED,
} from '../meetings/graphArtifactErrors';
import { fetchGraphTranscriptContent } from '../meetings/graphTranscriptContent';
import { resolveTeamsMeetingGraphConfig } from '../meetings/meetingConfig';

/**
 * Teams Phone call recordings and transcripts (F066).
 *
 * Meeting artifacts hang off `/users/{id}/onlineMeetings/{id}`; a Teams Phone
 * call is not a meeting, so its artifacts live on the *ad hoc call* resource —
 * a different surface with different consent (`CallRecordings.Read.All` /
 * `CallTranscripts.Read.All` plus a Teams application access policy for the
 * user) and no change notification of its own, which is why the caller polls.
 *
 * Graph v1.0 exposes NO per-call artifact list: enumeration goes through the
 * documented `adhocCalls/getAllRecordings` / `getAllTranscripts` functions
 * (whose items carry `callId`), and content through the single-item
 * `/users/{id}/adhocCalls/{callId}/{recordings|transcripts}/{artifactId}/content`
 * endpoints. Anything else is fiction — the class of bug that sank the Entra
 * direct sync (endpoints that existed only in the emulator).
 *
 * Recording is a per-policy Teams feature that most tenants leave off, so "no
 * artifacts" is the ordinary answer: a 403/404 from Graph means nothing to
 * capture, not a broken integration, and is reported as an empty result. The
 * exception is the tenant-wide transcript switch: Microsoft names it in the 403,
 * and it is reported as a failure so an admin can turn it on.
 */

export interface TeamsCallArtifact {
  artifactType: 'recording' | 'transcript';
  providerArtifactId: string;
  contentUrl: string | null;
  createdDateTime: string | null;
  transcriptContent?: string;
}

export interface FetchTeamsCallArtifactsResult {
  artifacts: TeamsCallArtifact[];
  /** What could not be fetched; the caller keeps the artifacts and polls again. */
  failures: OnlineMeetingArtifactFailure[];
}

interface GraphArtifactCollection {
  value?: Array<{ id?: unknown; callId?: unknown; createdDateTime?: unknown }>;
}

/**
 * Documented enumeration URL: the getAll* function bound to the organizer,
 * windowed to the call's lifetime (artifacts appear after the call ends, so
 * the window runs from just before the call started to "now"). Parameters are
 * unquoted, matching the reference example.
 */
export function buildAdhocGetAllUrl(params: {
  graphBaseUrl: string;
  organizerUserId: string;
  kind: 'recordings' | 'transcripts';
  startedAt?: Date | string | null;
  now?: Date;
}): string {
  const fn = params.kind === 'recordings' ? 'getAllRecordings' : 'getAllTranscripts';
  const uid = encodeURIComponent(params.organizerUserId);
  const args: string[] = [`userId=${uid}`];
  const started = params.startedAt ? new Date(params.startedAt) : null;
  if (started && !Number.isNaN(started.getTime())) {
    args.push(`startDateTime=${new Date(started.getTime() - 5 * 60_000).toISOString()}`);
    args.push(`endDateTime=${(params.now ?? new Date()).toISOString()}`);
  }
  return `${params.graphBaseUrl}/users/${uid}/adhocCalls/${fn}(${args.join(',')})`;
}

function normalizeString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

async function fetchArtifactCollection(params: {
  accessToken: string;
  url: string;
  tenantId: string;
  kind: 'recordings' | 'transcripts';
}): Promise<GraphArtifactCollection | null> {
  const response = await fetch(params.url, {
    method: 'GET',
    headers: { Authorization: `Bearer ${params.accessToken}` },
  });

  if (response.ok) {
    return (await response.json()) as GraphArtifactCollection;
  }

  const error = await GraphArtifactRequestError.fromResponse('Microsoft Graph call artifact request', response);
  if ((error.status === 403 || error.status === 404) && error.graphCode !== TRANSCRIPT_ACCESS_DISABLED) {
    logger.info('[Telephony] No call artifacts available from Graph', {
      tenantId: params.tenantId,
      kind: params.kind,
      status: response.status,
      hint: 'Ad hoc call artifacts need CallRecordings.Read.All / CallTranscripts.Read.All admin consent and a Teams application access policy for the user.',
    });
    return null;
  }

  throw error;
}

/**
 * Recordings and transcripts succeed or fail separately, as for meetings. Throws
 * only when nothing was fetched and trying again may help, so a temporary error
 * is never read as "no recording".
 */
export async function fetchTeamsCallArtifacts(input: {
  tenantId: string;
  providerCallId: string;
  organizerUserId: string;
  /** Call start; bounds the getAll window (omitted → unwindowed query). */
  startedAt?: Date | string | null;
}): Promise<FetchTeamsCallArtifactsResult> {
  const config = await resolveTeamsMeetingGraphConfig(input.tenantId);
  if (!config) {
    logger.info('[Telephony] Cannot fetch call artifacts: Teams is not configured', {
      tenantId: input.tenantId,
    });
    return { artifacts: [], failures: [] };
  }

  const accessToken = await fetchMicrosoftGraphAppToken({
    tenantAuthority: config.microsoftTenantId,
    clientId: config.clientId,
    clientSecret: config.clientSecret,
  });

  const userSegment = encodeURIComponent(input.organizerUserId);
  const callSegment = encodeURIComponent(input.providerCallId);
  // The gated base URL is what points at the emulator under TEAMS_EMULATOR_MODE.
  const graphBaseUrl = getMicrosoftGraphBaseUrl();
  const baseUrl = `${graphBaseUrl}/users/${userSegment}/adhocCalls/${callSegment}`;

  // Enumerate via the documented getAll functions and keep only this call's
  // artifacts (items carry callId); there is no per-call list endpoint.
  const [recordingsAll, transcriptsAll] = await Promise.allSettled([
    fetchArtifactCollection({
      accessToken,
      url: buildAdhocGetAllUrl({ graphBaseUrl, organizerUserId: input.organizerUserId, kind: 'recordings', startedAt: input.startedAt }),
      tenantId: input.tenantId,
      kind: 'recordings',
    }),
    fetchArtifactCollection({
      accessToken,
      url: buildAdhocGetAllUrl({ graphBaseUrl, organizerUserId: input.organizerUserId, kind: 'transcripts', startedAt: input.startedAt }),
      tenantId: input.tenantId,
      kind: 'transcripts',
    }),
  ]);

  const artifacts: TeamsCallArtifact[] = [];
  const failures: OnlineMeetingArtifactFailure[] = [];
  let temporaryError: unknown;
  const fail = (failure: Parameters<typeof classifyGraphArtifactFailure>[0]) => {
    const classified = classifyGraphArtifactFailure(failure);
    failures.push(classified);
    if (!classified.permanent) temporaryError ??= failure.error;
  };
  const byThisCall = (collection: GraphArtifactCollection | null) =>
    (collection?.value ?? []).filter((item) => normalizeString(item.callId) === input.providerCallId);

  if (recordingsAll.status === 'rejected') {
    fail({ artifactType: 'recording', stage: 'list', error: recordingsAll.reason });
  } else {
    for (const recording of byThisCall(recordingsAll.value)) {
      const providerArtifactId = normalizeString(recording.id);
      if (!providerArtifactId) {
        continue;
      }
      artifacts.push({
        artifactType: 'recording',
        providerArtifactId,
        // As with meetings: the AMS `recordingContentUrl` does not accept our
        // app bearer token, so address the documented content endpoint.
        contentUrl: `${baseUrl}/recordings/${encodeURIComponent(providerArtifactId)}/content`,
        createdDateTime: normalizeString(recording.createdDateTime) || null,
      });
    }
  }

  if (transcriptsAll.status === 'rejected') {
    fail({ artifactType: 'transcript', stage: 'list', error: transcriptsAll.reason });
  } else {
    const fetched = await Promise.all(byThisCall(transcriptsAll.value).map(async (transcript) => {
      const providerArtifactId = normalizeString(transcript.id);
      if (!providerArtifactId) {
        return null;
      }
      const contentUrl = `${baseUrl}/transcripts/${encodeURIComponent(providerArtifactId)}/content`;
      try {
        const { content } = await fetchGraphTranscriptContent({ accessToken, url: contentUrl });
        const artifact: TeamsCallArtifact = {
          artifactType: 'transcript',
          providerArtifactId,
          contentUrl,
          createdDateTime: normalizeString(transcript.createdDateTime) || null,
          transcriptContent: content,
        };
        return artifact;
      } catch (error) {
        fail({ artifactType: 'transcript', stage: 'content', error, providerArtifactId });
        return null;
      }
    }));
    artifacts.push(...fetched.filter((artifact): artifact is TeamsCallArtifact => artifact !== null));
  }

  if (artifacts.length === 0 && temporaryError) {
    throw temporaryError;
  }
  return { artifacts, failures };
}

/**
 * Download a call artifact's bytes with an app token. The composition layer
 * hands the buffer to storage; the telephony core never learns about Graph.
 */
export async function downloadTeamsCallArtifactContent(params: {
  tenantId: string;
  contentUrl: string;
}): Promise<{ buffer: Buffer; contentType: string } | null> {
  const config = await resolveTeamsMeetingGraphConfig(params.tenantId);
  if (!config) {
    return null;
  }

  const accessToken = await fetchMicrosoftGraphAppToken({
    tenantAuthority: config.microsoftTenantId,
    clientId: config.clientId,
    clientSecret: config.clientSecret,
  });

  const response = await fetch(params.contentUrl, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });

  if (!response.ok) {
    throw new Error(`Teams call recording download returned HTTP status ${response.status}`);
  }

  return {
    buffer: Buffer.from(await response.arrayBuffer()),
    contentType: response.headers.get('content-type') || 'video/mp4',
  };
}
