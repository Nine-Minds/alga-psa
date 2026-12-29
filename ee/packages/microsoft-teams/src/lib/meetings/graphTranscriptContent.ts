import { GraphArtifactRequestError, SPEAKER_ATTRIBUTION_NOT_ALLOWED } from './graphArtifactErrors';

/** Timestamped lines without speaker names. Selected by header only, not by `$format`. */
const UNATTRIBUTED_TRANSCRIPT_TYPE = 'application/vnd.microsoft.graph.transcript+text';

/**
 * Download a meeting or call transcript. When the tenant does not allow speaker
 * names, Microsoft refuses `text/vtt`; ask again for the format without them.
 */
export async function fetchGraphTranscriptContent(params: {
  accessToken: string;
  url: string;
}): Promise<{ content: string; speakerAttributed: boolean }> {
  const request = async (accept: string): Promise<string> => {
    const response = await fetch(params.url, {
      method: 'GET',
      headers: { Accept: accept, Authorization: `Bearer ${params.accessToken}` },
    });
    if (!response.ok) {
      throw await GraphArtifactRequestError.fromResponse('Microsoft Graph transcript content request', response);
    }
    return response.text();
  };

  try {
    return { content: await request('text/vtt'), speakerAttributed: true };
  } catch (error) {
    if (!(error instanceof GraphArtifactRequestError) || error.graphCode !== SPEAKER_ATTRIBUTION_NOT_ALLOWED) {
      throw error;
    }
    return { content: await request(UNATTRIBUTED_TRANSCRIPT_TYPE), speakerAttributed: false };
  }
}
