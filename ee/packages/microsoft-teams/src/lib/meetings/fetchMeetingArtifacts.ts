import type { OnlineMeetingArtifactFailure } from '@alga-psa/types';
import { fetchMicrosoftGraphAppToken } from '../graphAuth';
import { getMicrosoftGraphBaseUrl } from '../teams/microsoftEndpoints';
import { classifyGraphArtifactFailure, GraphArtifactRequestError } from './graphArtifactErrors';
import { fetchGraphTranscriptContent } from './graphTranscriptContent';
import { resolveTeamsMeetingExecutionConfig } from './meetingConfig';

export interface FetchMeetingArtifactsInput {
  tenantId: string;
  meetingId: string;
  organizerUserId: string;
}

export interface TeamsMeetingArtifact {
  artifactType: 'recording' | 'transcript';
  providerArtifactId: string;
  contentUrl: string | null;
  createdDateTime: string | null;
  transcriptContent?: string;
  /** `false` when the tenant does not allow speaker names in transcripts. */
  speakerAttributed?: boolean;
}

export interface FetchMeetingArtifactsResult {
  artifacts: TeamsMeetingArtifact[];
  failures: OnlineMeetingArtifactFailure[];
}

interface GraphArtifactCollection {
  value?: Array<{
    id?: unknown;
    contentUrl?: unknown;
    createdDateTime?: unknown;
  }>;
}

function normalizeString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

async function fetchJsonCollection(params: {
  accessToken: string;
  url: string;
}): Promise<GraphArtifactCollection> {
  const response = await fetch(params.url, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${params.accessToken}`,
    },
  });

  if (!response.ok) {
    throw await GraphArtifactRequestError.fromResponse('Microsoft Graph artifact request', response);
  }

  return (await response.json()) as GraphArtifactCollection;
}

/**
 * Fetch a meeting's recordings and transcripts. Each request succeeds or fails on
 * its own: a refused transcript never costs the recording, and one broken
 * transcript never costs the others.
 *
 * Never throws. Everything that could not be fetched, including config and token
 * problems, is in `failures`, so the caller can tell "nothing there yet" (no
 * failures) from a refusal (`permanent`) and from a temporary error. A temporary
 * error must not age a real recording into the terminal `no_recording` state.
 */
export async function fetchMeetingArtifactsDetailed(
  input: FetchMeetingArtifactsInput
): Promise<FetchMeetingArtifactsResult> {
  let accessToken: string;
  try {
    const config = await resolveTeamsMeetingExecutionConfig(input.tenantId);
    if (!config) {
      throw new Error(`Teams meeting artifacts unavailable: tenant ${input.tenantId} is not configured for meetings.`);
    }
    accessToken = await fetchMicrosoftGraphAppToken({
      tenantAuthority: config.microsoftTenantId,
      clientId: config.clientId,
      clientSecret: config.clientSecret,
    });
  } catch (error) {
    return {
      artifacts: [],
      failures: (['recording', 'transcript'] as const).map((artifactType) =>
        classifyGraphArtifactFailure({ artifactType, stage: 'list', error })),
    };
  }

  const organizerSegment = encodeURIComponent(input.organizerUserId);
  const meetingSegment = encodeURIComponent(input.meetingId);
  const baseUrl = `${getMicrosoftGraphBaseUrl()}/users/${organizerSegment}/onlineMeetings/${meetingSegment}`;

  const artifacts: TeamsMeetingArtifact[] = [];
  const failures: OnlineMeetingArtifactFailure[] = [];

  const [recordings, transcripts] = await Promise.allSettled([
    fetchJsonCollection({ accessToken, url: `${baseUrl}/recordings` }),
    fetchJsonCollection({ accessToken, url: `${baseUrl}/transcripts` }),
  ]);

  if (recordings.status === 'rejected') {
    failures.push(classifyGraphArtifactFailure({ artifactType: 'recording', stage: 'list', error: recordings.reason }));
  } else {
    for (const recording of recordings.value.value ?? []) {
      const providerArtifactId = normalizeString(recording.id);
      if (!providerArtifactId) {
        continue;
      }

      // The recordings list resource does NOT expose a `contentUrl`; Graph's
      // `callRecording` uses `recordingContentUrl`, which is an AMS URL that
      // does not accept our app bearer token. Address the documented, bearer-
      // token-friendly content endpoint directly (parallel to transcripts) so
      // both the download proxy and the store-to-disk path can retrieve it.
      artifacts.push({
        artifactType: 'recording',
        providerArtifactId,
        contentUrl: `${baseUrl}/recordings/${encodeURIComponent(providerArtifactId)}/content`,
        createdDateTime: normalizeString(recording.createdDateTime) || null,
      });
    }
  }

  if (transcripts.status === 'rejected') {
    failures.push(classifyGraphArtifactFailure({ artifactType: 'transcript', stage: 'list', error: transcripts.reason }));
  } else {
    const fetched = await Promise.all((transcripts.value.value ?? []).map(async (transcript) => {
      const providerArtifactId = normalizeString(transcript.id);
      if (!providerArtifactId) {
        return null;
      }

      // Same fix for symmetry: Graph exposes `transcriptContentUrl`, not
      // `contentUrl`; point at the content endpoint we fetch here.
      const contentUrl = `${baseUrl}/transcripts/${encodeURIComponent(providerArtifactId)}/content`;
      try {
        const { content, speakerAttributed } = await fetchGraphTranscriptContent({ accessToken, url: contentUrl });
        const artifact: TeamsMeetingArtifact = {
          artifactType: 'transcript',
          providerArtifactId,
          contentUrl,
          createdDateTime: normalizeString(transcript.createdDateTime) || null,
          transcriptContent: content,
          ...(!speakerAttributed && { speakerAttributed }),
        };
        return { artifact };
      } catch (error) {
        return {
          failure: classifyGraphArtifactFailure({ artifactType: 'transcript', stage: 'content', error, providerArtifactId }),
        };
      }
    }));

    for (const outcome of fetched) {
      if (outcome?.artifact) artifacts.push(outcome.artifact);
      if (outcome?.failure) failures.push(outcome.failure);
    }
  }

  return { artifacts, failures };
}

/** Artifacts only. Throws when nothing could be fetched because of a failure. */
export async function fetchMeetingArtifacts(
  input: FetchMeetingArtifactsInput
): Promise<TeamsMeetingArtifact[]> {
  const { artifacts, failures } = await fetchMeetingArtifactsDetailed(input);
  if (artifacts.length === 0 && failures.length > 0) {
    throw new Error(failures[0].message);
  }
  return artifacts;
}
