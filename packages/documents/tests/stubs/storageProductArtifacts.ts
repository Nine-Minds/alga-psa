/**
 * Stub for `@alga-psa/storage/productArtifacts` in documents unit tests.
 *
 * The real guard queries the file store; action tests mock their database, so
 * every file is treated as ordinary tenant content here. Kept apart from the
 * catch-all storage stub so a `vi.mock` of `@alga-psa/storage/StorageService`
 * does not replace it.
 */

export const EXPORT_ARTIFACT_METADATA_KEY = 'alga_artifact';

export class ProductArtifactAccessError extends Error {}

export const isProductArtifact = (): boolean => false;
export const assertServableFile = (): void => undefined;
export const assertFilesCanBackDocument = async (): Promise<void> => undefined;
export const productArtifactFileIds = async (): Promise<Set<string>> => new Set();
export const tenantExportArtifactMetadata = (input: { exportJobId: string }) => ({
  [EXPORT_ARTIFACT_METADATA_KEY]: 'tenant-export',
  export_job_id: input.exportJobId,
});
