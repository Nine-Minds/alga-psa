import { Readable } from 'node:stream';
import type { Knex } from 'knex';
import { Agent, fetch as undiciFetch } from 'undici';
import { tenantDb } from '@alga-psa/db';
import logger from '@alga-psa/core/logger';
import { assertPublicUrl, UnsafeUrlError, type SafeFetchDeps } from '@alga-psa/core/net/safeFetch';
import { StorageService } from '@alga-psa/storage/StorageService';
import { isHeldForTenantImport, TenantImportActiveError, unlessHeld } from '@alga-psa/jobs/lib/migrations/tenantHold';
import { MIGRATION_PREPARE_JOB } from '@alga-psa/jobs/lib/migrations/migrationJobNames';
import {
  MspManagerUploadError,
  mspManagerImportNamespace,
} from '@alga-psa/jobs/lib/migrations/mspManagerUpload';
import {
  SNIPEIT_PULL_FEEDS,
  SnipeItPullError,
  normalizeSnipeItApiBaseUrl,
  pullSnipeItFeeds,
} from '@alga-psa/migration-connectors';
import { getJobRunner } from '@/lib/jobs/JobRunnerFactory';
import { initializeJobRunner } from '@/lib/jobs/initializeJobRunner';
import type { CreatedMigrationJob } from './migrationJobCreation';

const SNIPEIT_REQUEST_TIMEOUT_MS = 30_000;

/**
 * Build a `fetch`-compatible transport for server-side Snipe-IT pulls that:
 * - Enforces public-only SSRF validation (`assertPublicUrl`) on every request
 * - Pins the TCP connection to the validated DNS address (prevents DNS rebinding)
 * - Refuses redirects (`redirect: 'error'`) so Bearer tokens never leave the origin
 * - Restricts requests to read-only GETs
 */
export function createSafeSnipeItFetch(deps: SafeFetchDeps = {}): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();
    if (method !== 'GET') {
      throw new Error('Snipe-IT pull transport only allows read-only GET requests.');
    }

    const { url, address, family } = await assertPublicUrl(rawUrl, deps);
    const dispatcher = new Agent({
      connect: {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        lookup: (_hostname: string, options: any, callback: any) => {
          if (options?.all) callback(null, [{ address, family }]);
          else callback(null, address, family);
        },
      },
    });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), SNIPEIT_REQUEST_TIMEOUT_MS);
    try {
      const response = await undiciFetch(url, {
        method: 'GET',
        headers: init?.headers as Record<string, string> | undefined,
        redirect: 'error',
        signal: controller.signal,
        dispatcher,
      });
      return response as unknown as Response;
    } finally {
      clearTimeout(timer);
      void dispatcher.close().catch(() => undefined);
    }
  }) as typeof fetch;
}

export interface CreateSnipeItApiJobInput {
  baseUrl: unknown;
  apiToken: unknown;
  sourceAccountKey?: unknown;
  /** Optional injectable fetch for tests; defaults to SSRF-protected safe fetch. */
  fetchImpl?: typeof fetch;
}

/**
 * Pull Snipe-IT part-1 feeds via the read-only API, store the resulting JSON
 * feeds in object storage (with zero credentials), create the `migration_jobs`
 * row (`source_type: 'snipeit'`), and schedule `migration_prepare`.
 */
export async function createSnipeItApiMigrationJob(
  knex: Knex,
  tenant: string,
  userId: string,
  input: CreateSnipeItApiJobInput,
): Promise<CreatedMigrationJob> {
  const baseUrl = typeof input.baseUrl === 'string' ? input.baseUrl.trim() : '';
  const apiToken = typeof input.apiToken === 'string' ? input.apiToken.trim() : '';
  if (!baseUrl) {
    throw new MspManagerUploadError('AMP_SNIPEIT_URL_INVALID');
  }
  if (!apiToken) {
    throw new MspManagerUploadError('AMP_SNIPEIT_TOKEN_MISSING');
  }

  let normalizedUrl: URL;
  try {
    normalizedUrl = normalizeSnipeItApiBaseUrl(baseUrl);
  } catch {
    throw new MspManagerUploadError('AMP_SNIPEIT_URL_INVALID');
  }

  const accountKey =
    typeof input.sourceAccountKey === 'string' && input.sourceAccountKey.trim().length > 0
      ? input.sourceAccountKey.trim()
      : 'default';
  // Validates key format and throws AMP_MSP_ACCOUNT_INVALID on bad characters.
  mspManagerImportNamespace(tenant, accountKey);

  if (await isHeldForTenantImport(knex, tenant)) throw new TenantImportActiveError();

  // When no test fetchImpl is injected, verify SSRF safety up front before pulling.
  if (!input.fetchImpl) {
    try {
      await assertPublicUrl(normalizedUrl.toString());
    } catch (error) {
      if (error instanceof UnsafeUrlError) {
        throw new MspManagerUploadError('AMP_SNIPEIT_URL_UNSAFE');
      }
      throw new MspManagerUploadError('AMP_SNIPEIT_URL_INVALID');
    }
  }

  let pulled: Awaited<ReturnType<typeof pullSnipeItFeeds>>;
  try {
    pulled = await pullSnipeItFeeds({
      baseUrl: normalizedUrl.toString(),
      apiToken,
      fetchImpl: input.fetchImpl ?? createSafeSnipeItFetch(),
    });
  } catch (error) {
    if (error instanceof UnsafeUrlError || (error instanceof Error && error.cause instanceof UnsafeUrlError)) {
      throw new MspManagerUploadError('AMP_SNIPEIT_URL_UNSAFE');
    }
    if (error instanceof SnipeItPullError) {
      if (error.code === 'auth_failed') throw new MspManagerUploadError('AMP_SNIPEIT_AUTH_FAILED');
      if (error.code === 'rate_limited') throw new MspManagerUploadError('AMP_SNIPEIT_RATE_LIMITED');
      if (error.code === 'invalid_url') throw new MspManagerUploadError('AMP_SNIPEIT_URL_INVALID');
      if (error.code === 'missing_token') throw new MspManagerUploadError('AMP_SNIPEIT_TOKEN_MISSING');
      if (error.code === 'redirect_refused') throw new MspManagerUploadError('AMP_SNIPEIT_URL_UNSAFE');
    }
    logger.warn('[migrations] Snipe-IT API pull failed', {
      tenant,
      host: normalizedUrl.hostname,
      error: error instanceof Error ? error.message : String(error),
    });
    throw new MspManagerUploadError('AMP_SNIPEIT_PULL_FAILED');
  }

  // Serialize pulled JSON feeds (never containing any credentials).
  const serializedFeeds = SNIPEIT_PULL_FEEDS.map((feed) => {
    const rows = pulled.data[feed] ?? [];
    const bytes = Buffer.from(`${JSON.stringify({ total: rows.length, rows })}\n`, 'utf8');
    return { name: `${feed}.json`, bytes };
  });

  const uploadedFileIds: string[] = [];
  for (const feed of serializedFeeds) {
    const stored = await StorageService.uploadStream(
      tenant,
      Readable.from([feed.bytes]),
      feed.name,
      {
        mime_type: 'application/json',
        uploaded_by_id: userId,
        size: feed.bytes.byteLength,
        origin: 'system-artifact',
      },
    );
    uploadedFileIds.push(stored.file_id);
  }

  await initializeJobRunner();
  const runner = await getJobRunner();

  const [inserted] = await unlessHeld(knex, tenant, async (trx) => tenantDb(trx, tenant)
    .table('migration_jobs')
    .insert({
      tenant,
      owner_user_id: userId,
      source_file_ids: JSON.stringify(uploadedFileIds),
      source_file_id: null,
      source_file_name: 'Snipe-IT',
      source_type: 'snipeit',
      source_account_key: accountKey,
      entity_type: null,
      state: 'uploaded',
    })
    .returning('migration_job_id')).catch(async (error: unknown) => {
    // A hold can begin while the source is read. No job will name the copy, so it goes.
    await Promise.allSettled(uploadedFileIds.map((fileId) => StorageService.deleteSystemArtifact(tenant, fileId, userId)));
    throw error;
  });
  const migrationJobId = inserted.migration_job_id ?? inserted;

  try {
    await runner.scheduleJob(MIGRATION_PREPARE_JOB, {
      tenantId: tenant,
      userId,
      migrationJobId,
      metadata: { user_id: userId, migrationJobId },
    });
  } catch (error) {
    logger.error('[migrations] could not schedule Snipe-IT preparation', { tenant, migrationJobId, error });
    await tenantDb(knex, tenant)
      .table('migration_jobs')
      .where({ migration_job_id: migrationJobId, state: 'uploaded' })
      .update({
        state: 'failed',
        failure_code: 'scheduling_failed',
        error: 'Preparation could not be scheduled',
        updated_at: knex.fn.now(),
      });
    throw error;
  }

  return { migrationJobId, state: 'uploaded' };
}
