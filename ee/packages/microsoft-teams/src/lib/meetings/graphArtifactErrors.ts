import type { OnlineMeetingArtifactFailure } from '@alga-psa/types';

/** Tenant-wide switch for transcript access; off by default since July 2026. */
export const TRANSCRIPT_ACCESS_DISABLED = 'GraphAccessToTranscriptsDisabled';
/** Tenant-wide switch for speaker names; off refuses only the `text/vtt` format. */
export const SPEAKER_ATTRIBUTION_NOT_ALLOWED = 'SpeakerAttributionNotAllowed';

const MAX_MESSAGE_LENGTH = 200;

/** Microsoft documents `innerError.code` as the value to branch on, not the message. */
function parseGraphErrorCode(body: string): string | null {
  try {
    const error = JSON.parse(body)?.error;
    const code = error?.innerError?.code ?? error?.code;
    return typeof code === 'string' && code ? code.slice(0, 80) : null;
  } catch {
    return null;
  }
}

export class GraphArtifactRequestError extends Error {
  constructor(
    operation: string,
    readonly status: number,
    readonly graphCode: string | null,
  ) {
    super(`${operation} failed (${status}${graphCode ? ` ${graphCode}` : ''})`);
    this.name = 'GraphArtifactRequestError';
  }

  static async fromResponse(operation: string, response: Response): Promise<GraphArtifactRequestError> {
    const body = await response.text().catch(() => '');
    return new GraphArtifactRequestError(operation, response.status, parseGraphErrorCode(body));
  }
}

/**
 * Tell a refusal, which stays until somebody changes a setting, from a failure
 * worth retrying. Anything not known to be a refusal counts as temporary, so an
 * outage, throttling or a token problem never ends a meeting early.
 */
export function classifyGraphArtifactFailure(input: {
  artifactType: OnlineMeetingArtifactFailure['artifactType'];
  stage: 'list' | 'content';
  error: unknown;
  providerArtifactId?: string;
}): OnlineMeetingArtifactFailure {
  const { artifactType, stage, error, providerArtifactId } = input;
  const status = error instanceof GraphArtifactRequestError ? error.status : null;

  let code: OnlineMeetingArtifactFailure['code'] = 'capture_temporarily_failed';
  if (error instanceof GraphArtifactRequestError && error.graphCode === TRANSCRIPT_ACCESS_DISABLED) {
    code = 'transcript_access_disabled';
  } else if (status === 403) {
    code = `${artifactType}_permission_denied`;
  } else if (status === 404) {
    code = 'meeting_not_found';
  }

  return {
    artifactType,
    stage,
    status,
    code,
    permanent: code !== 'capture_temporarily_failed',
    message: (error instanceof Error ? error.message : String(error)).slice(0, MAX_MESSAGE_LENGTH),
    ...(providerArtifactId && { providerArtifactId }),
  };
}
