/**
 * Which file store this process is actually talking to, in words.
 *
 * `migration_prepare` runs wherever it was claimed — a web pod in Community
 * Edition, the Temporal worker in Enterprise — and each host picks its storage
 * provider from its own environment (`STORAGE_DEFAULT_PROVIDER`, and
 * `EDITION=enterprise` for s3). A host that was never given the server's
 * storage configuration silently falls back to the local provider under its own
 * working directory, where none of the uploaded sources exist, so every import
 * fails as if the operator's files had been deleted.
 *
 * Every storage read failure in the prepare path therefore says which store it
 * looked in. The sentence lands in the job's failure diagnostics and in the
 * host's log, which is where a misconfigured worker is diagnosed from.
 */
import { getStorageConfig } from '@alga-psa/storage/config/storage';

export async function describeStorageTarget(): Promise<string> {
  try {
    const config = await getStorageConfig();
    const provider = config.providers[config.defaultProvider];
    if (provider?.type === 'local') return `provider=local basePath=${provider.basePath}`;
    if (provider?.type === 's3') return `provider=s3 bucket=${provider.bucket ?? 'unset'}`;
    return `provider=${config.defaultProvider}`;
  } catch (error) {
    return `provider unavailable: ${error instanceof Error ? error.message : String(error)}`;
  }
}
