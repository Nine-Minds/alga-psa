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

/**
 * The name the PBX gave the recording, reduced to something a download name can
 * embed: Yeastar hands back a file name and sometimes a full filesystem path,
 * and this name is what `Content-Disposition` hands the browser. Keep the leaf
 * and drop the extension, which the caller states in code from the mime type.
 */
export function yeastarRecordingStem(name: string | null | undefined): string {
  const leaf = (name ?? '').split(/[\\/]/).pop() ?? '';
  return leaf.replace(/\.(?:wav|mp3)$/i, '').trim() || 'recording';
}

/**
 * The PBX may answer with either a path or a fully qualified URL. The download
 * carries the shared access token, so a URL pointing anywhere other than the
 * configured PBX origin is refused rather than followed: otherwise a
 * compromised or misconfigured PBX could hand the token to another host and
 * make the artifact sweep fetch arbitrary URLs on its behalf.
 */
export function resolveResourceUrl(baseUrl: string, resourceUrl: string): string {
  if (!/^https?:\/\//i.test(resourceUrl)) {
    return `${baseUrl}${resourceUrl.startsWith('/') ? '' : '/'}${resourceUrl}`;
  }
  let resolved: URL;
  let base: URL;
  try {
    resolved = new URL(resourceUrl);
    base = new URL(baseUrl);
  } catch {
    throw new Error('The PBX returned a download URL that could not be parsed.');
  }
  if (resolved.origin !== base.origin) {
    throw new Error(`The PBX returned a download URL outside ${base.origin}; refusing to follow it.`);
  }
  return resolved.toString();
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
