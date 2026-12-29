'use server';

import { effectiveBufferedCap, serverActionFileLimitBytes } from '@alga-psa/storage/ingest/bufferedCap';
import { UploadSizeLimitError } from '@alga-psa/storage/ingest/errors';
import { bundleLimits } from '../extensions/bundles/limits';
import { withPublisher, BundleHttpError } from '../extensions/bundles/publisherAuth';
import { abortBundle, finalizeBundle, stageBundle, type FinalizeParams } from '../extensions/bundles/publication';
import { DuplicateExtensionVersionError, ExtensionEntryRefusedError } from '../extensions/registry-v2';

function uploadLimit() {
  return effectiveBufferedCap(bundleLimits.compressed, serverActionFileLimitBytes(), 'EXT_BUNDLE_UPLOAD_CAP_BYTES');
}

export async function extGetUploadLimit() {
  return { maxBytes: uploadLimit() };
}

export const extUploadProxy = withPublisher(async (publisher, formData: FormData) => {
  const file = formData.get('file');
  const size = Number(formData.get('size'));
  const max = uploadLimit();
  if (size > max || (file instanceof File && file.size > max)) throw new UploadSizeLimitError(max);
  if (!(file instanceof File)) throw new BundleHttpError(400, 'BAD_REQUEST', 'A bundle file is required');
  const declaredHash = formData.get('declaredHash');
  return stageBundle(publisher, {
    filename: String(formData.get('filename') ?? ''),
    size,
    declaredHash: typeof declaredHash === 'string' && declaredHash ? declaredHash : undefined,
    contentType: file.type,
    stream: file.stream(),
  });
});

const guardedFinalize = withPublisher(finalizeBundle);

type FinalizeResult = Awaited<ReturnType<typeof finalizeBundle>>;
type FinalizeUploadResponse = { success: true; data: FinalizeResult }
  | { success: false; error: { message: string; code?: string; details?: unknown } };

export async function extFinalizeUpload(params: FinalizeParams & { responseMode: 'result' }): Promise<FinalizeUploadResponse>;
export async function extFinalizeUpload(params: FinalizeParams & { responseMode?: 'throw' }): Promise<FinalizeResult>;
export async function extFinalizeUpload(params: FinalizeParams & { responseMode?: 'throw' | 'result' }): Promise<FinalizeResult | FinalizeUploadResponse> {
  try {
    const result = await guardedFinalize(params);
    return params.responseMode === 'result' ? { success: true, data: result } : result;
  } catch (error) {
    if (params?.responseMode !== 'result') throw error;
    if (error instanceof DuplicateExtensionVersionError) {
      // The installer names the version in its own language.
      return { success: false, error: { message: error.message, code: error.code, details: { version: error.version } } };
    }
    if (error instanceof ExtensionEntryRefusedError) {
      return { success: false, error: { message: error.message, code: error.code } };
    }
    if (error instanceof BundleHttpError) {
      return { success: false, error: { message: error.message, code: error.code, details: error.details } };
    }
    return { success: false, error: { message: 'Failed to finalize extension bundle' } };
  }
}

export const extAbortUpload = withPublisher((publisher, params: { stagingId: string; reason?: string }) =>
  abortBundle(publisher, params?.stagingId));
