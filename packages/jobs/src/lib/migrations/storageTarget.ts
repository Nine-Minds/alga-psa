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
 * looked in, in two resolutions. {@link describeStorageTarget} names the
 * provider and nothing else, because it travels in `migration_jobs.error`,
 * which the job detail renders verbatim to any tenant user with
 * `import_export:manage`: a bucket name or a server path is this deployment's
 * business, not theirs. {@link storageTargetDetails} adds where that provider
 * reads from and goes to the host's log, which is where a misconfigured worker
 * is actually diagnosed from.
 */
import { getStorageConfig } from '@alga-psa/storage/config/storage';

/** The provider this process would read from. Safe to show an operator. */
export async function describeStorageTarget(): Promise<string> {
  try {
    const config = await getStorageConfig();
    const provider = config.providers[config.defaultProvider];
    return `provider=${provider?.type ?? config.defaultProvider}`;
  } catch (error) {
    return `provider unavailable: ${error instanceof Error ? error.message : String(error)}`;
  }
}

/** The same, plus the path or bucket behind it. For logs only. */
export async function storageTargetDetails(): Promise<string> {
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
