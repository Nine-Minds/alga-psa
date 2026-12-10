import type { CallArtifactPayload } from '@alga-psa/telephony/types';
import { createYeastarPbxClient, type CreateYeastarPbxClientOptions, type YeastarPbxClient } from './pbx/client';
import { yeastarRecordingName } from './events';

/**
 * Yeastar identifies a recording by the file name the call-end event carried,
 * not by a stable URL: `recording/download` mints a `download_resource_url`
 * that is valid for 30 minutes, so the file name is the only handle worth
 * storing on the artifact.
 */
export function yeastarRecordingArtifacts(
  raw: Record<string, unknown> | null | undefined,
  createdDateTime: string | null,
): CallArtifactPayload[] {
  const name = yeastarRecordingName(raw);
  if (!name) return [];
  return [
    {
      artifactType: 'recording',
      providerArtifactId: name,
      contentUrl: name,
      createdDateTime,
    },
  ];
}

export function yeastarRecordingMimeType(name: string | null | undefined): 'audio/wav' | 'audio/mpeg' {
  return /\.mp3(?:$|[?#])/i.test(name ?? '') ? 'audio/mpeg' : 'audio/wav';
}

export function yeastarRecordingFileExtension(name: string | null | undefined): 'wav' | 'mp3' {
  return yeastarRecordingMimeType(name) === 'audio/mpeg' ? 'mp3' : 'wav';
}

function resolveResourceUrl(baseUrl: string, resourceUrl: string): string {
  return /^https?:\/\//i.test(resourceUrl) ? resourceUrl : `${baseUrl}${resourceUrl.startsWith('/') ? '' : '/'}${resourceUrl}`;
}

/**
 * `GET recording/download?file=<name>` then the returned
 * `download_resource_url`, both with the shared access token. An unreachable
 * PBX throws YeastarPbxError with status 0, which the artifact sweep treats as
 * a retryable attempt: the call itself stays intact.
 */
export async function downloadYeastarRecording(
  tenantId: string,
  recordingName: string,
  options: { client?: YeastarPbxClient; clientOptions?: CreateYeastarPbxClientOptions } = {},
): Promise<Uint8Array> {
  const name = (recordingName ?? '').trim();
  if (!name) {
    throw new Error('A recording file name is required to download a Yeastar recording.');
  }
  const client = options.client ?? (await createYeastarPbxClient(tenantId, options.clientOptions));
  const payload = (await client.get('/recording/download', { file: name })) as Record<string, unknown> | null;
  const resourceUrl = typeof payload?.download_resource_url === 'string' ? payload.download_resource_url.trim() : '';
  if (!resourceUrl) {
    throw new Error(`The PBX returned no download URL for recording ${name}.`);
  }
  return client.download(resolveResourceUrl(client.baseUrl, resourceUrl));
}
