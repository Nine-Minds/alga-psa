import { getRunnerServiceToken } from '@shared/lib/serviceSecret';
import { BodyLimitError, readLimitedBody } from '@shared/lib/readLimitedBody';
import { NextRequest, NextResponse } from 'next/server';
import crypto from 'node:crypto';

import { getTenantFromSessionAuth, TenantAuthError, assertAccess, ExtensionGatewayAccessError } from 'server/src/lib/extensions/gateway/auth';
import {
  startExtensionExecution,
  finishExtensionExecution,
} from 'server/src/lib/extensions/gateway/executionAudit';
import { getTenantInstall, resolveVersion } from 'server/src/lib/extensions/gateway/registry';
import { filterRequestHeaders, filterResponseHeaders } from 'server/src/lib/extensions/gateway/headers';
import { getCurrentUser } from '@alga-psa/user-composition/actions';
import { createTenantKnex } from 'server/src/lib/db';
import { assertSessionProductAccess } from '@/lib/api/standaloneProductGuards';
import { tenantDb } from '@alga-psa/db';
import { isClientUserType } from '@alga-psa/types';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const ALLOWED_METHODS = 'GET,POST,PUT,PATCH,DELETE,OPTIONS';
const ALLOWED_HEADERS = 'content-type,x-request-id,x-idempotency-key';

const isEnterpriseEdition =
  (process.env.EDITION ?? '').toLowerCase() === 'ee' ||
  (process.env.NEXT_PUBLIC_EDITION ?? '').toLowerCase() === 'enterprise';

type EeInstallConfigModule = {
  getInstallConfig: (params: { tenantId: string; extensionId: string }) => Promise<{
    installId: string;
    versionId: string;
    contentHash: string;
    providers?: string[];
    secretEnvelope?: unknown;
    config?: Record<string, string>;
  } | null>;
};

type InstallContext = {
  installId: string;
  versionId: string;
  contentHash: string;
  providers: string[];
  secretEnvelope?: unknown;
  config: Record<string, string>;
};

let eeInstallConfigPromise: Promise<EeInstallConfigModule | null> | null = null;

async function loadEeInstallConfigModule(): Promise<EeInstallConfigModule | null> {
  if (!isEnterpriseEdition) {
    return null;
  }
  if (!eeInstallConfigPromise) {
    eeInstallConfigPromise = import('@enterprise/lib/extensions/installConfig')
      .then((mod) => mod as EeInstallConfigModule)
      .catch((error) => {
        console.error('[api/ext] failed to load EE installConfig module', error);
        return null;
      });
  }
  return eeInstallConfigPromise;
}

async function resolveInstallContext(tenantId: string, extensionId: string): Promise<InstallContext | null> {
  const eeModule = await loadEeInstallConfigModule();
  if (eeModule?.getInstallConfig) {
    try {
      const config = await eeModule.getInstallConfig({ tenantId, extensionId });
      if (config?.contentHash) {
        return {
          installId: config.installId,
          versionId: config.versionId,
          contentHash: config.contentHash,
          providers: config.providers ?? [],
          secretEnvelope: config.secretEnvelope,
          config: config.config ?? {},
        };
      }
    } catch (error) {
      console.error('[api/ext] failed to read install config via EE module', error);
    }
  }

  const install = await getTenantInstall(tenantId, extensionId);
  if (!install) {
    return null;
  }
  const { content_hash, version_id, install_id } = await resolveVersion(install);
  if (!content_hash) {
    return null;
  }
  return {
    installId: install_id,
    versionId: version_id,
    contentHash: content_hash,
    providers: [],
    config: {},
  };
}

interface UserInfo {
  user_id: string;
  user_email: string;
  user_name: string;
  company_name: string;
  user_type: string;
  client_id?: string;
}

function getOptionalStringField(source: unknown, key: string): string | undefined {
  if (!source || typeof source !== 'object') {
    return undefined;
  }
  const value = (source as { [field: string]: unknown })[key];
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

async function getUserInfo(tenantId: string): Promise<UserInfo | null> {
  const start = Date.now();
  try {
    const currentUser = await getCurrentUser();
    if (!currentUser || !currentUser.tenant || currentUser.tenant !== tenantId) {
      console.log('[api/ext] getUserInfo: no user or tenant mismatch');
      return null;
    }

    // Fetch tenant company name (and resolve client_id for client portal users).
    let companyName = '';
    let clientId: string | undefined;
    try {
      const { knex } = await createTenantKnex();
      const db = tenantDb(knex, tenantId);
      const tenant = await db.table('tenants')
        .select('client_name')
        .first();
      companyName = tenant?.client_name || '';

      const sessionClientId =
        getOptionalStringField(currentUser, 'client_id') ??
        getOptionalStringField(currentUser, 'clientId');

      if (sessionClientId) {
        clientId = sessionClientId;
      } else if (currentUser.user_type === 'client' && currentUser.contact_id) {
        const contact = await db.table('contacts')
          .select('client_id')
          .where({
            contact_name_id: currentUser.contact_id,
          })
          .first();
        clientId = contact?.client_id || undefined;
      }
    } catch (err) {
      console.error('[api/ext] Failed to fetch tenant company name/client id:', err);
    }

    const info = {
      user_id: currentUser.user_id,
      user_email: currentUser.email || '',
      user_name: `${currentUser.first_name || ''} ${currentUser.last_name || ''}`.trim(),
      company_name: companyName,
      user_type: currentUser.user_type,
      client_id: clientId,
    };
    console.log('[api/ext] getUserInfo completed', { elapsed: Date.now() - start });
    return info;
  } catch (err) {
    console.error('[api/ext] Failed to get user info:', err);
    return null;
  }
}

function normalizeOrigin(value: string | null): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return `${url.protocol}//${url.host}`.toLowerCase();
  } catch {
    return null;
  }
}

function extraAllowedOrigins(): string[] {
  const raw = process.env.EXT_GATEWAY_ALLOWED_ORIGINS;
  if (!raw) return [];
  return raw
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function pickCorsOrigin(req: NextRequest): string | null {
  const originHeader = req.headers.get('origin');
  if (!originHeader) return null;
  return originHeader;
}

function applyCorsHeaders(response: NextResponse, origin: string | null): NextResponse {
  if (!origin) return response;
  response.headers.set('access-control-allow-origin', origin);
  response.headers.set('access-control-allow-credentials', 'true');
  const vary = response.headers.get('vary');
  response.headers.set('vary', vary ? `${vary}, Origin` : 'Origin');
  return response;
}

function corsPreflight(origin: string | null): NextResponse {
  const headers = new Headers();
  if (origin) {
    headers.set('access-control-allow-origin', origin);
    headers.set('access-control-allow-credentials', 'true');
  }
  headers.set('access-control-allow-methods', ALLOWED_METHODS);
  headers.set('access-control-allow-headers', ALLOWED_HEADERS);
  headers.set('access-control-max-age', '180');
  headers.set('vary', 'Origin, Access-Control-Request-Headers');
  return new NextResponse(null, { status: 204, headers });
}

async function handle(req: NextRequest, ctx: { params: Promise<{ extensionId: string; path?: string[] }> }) {
  const start = Date.now();
  console.log('[api/ext] incoming request', {
    url: req.url,
    method: req.method,
    headers: {
      origin: req.headers.get('origin'),
      host: req.headers.get('host'),
    },
  });
  const corsOrigin = pickCorsOrigin(req);
  if (req.method.toUpperCase() === 'OPTIONS') {
    console.log('[api/ext] handling preflight', { origin: corsOrigin, url: req.url });
    return corsPreflight(corsOrigin);
  }

  const resolvedParams = await ctx.params;
  const { extensionId } = resolvedParams;
  const method = req.method.toUpperCase();
  const path = '/' + (resolvedParams.path || []).join('/');

  try {
    const deniedResponse = await assertSessionProductAccess({
      capability: 'extensions',
      allowedProducts: ['psa'],
    });
    if (deniedResponse) {
      return deniedResponse;
    }

    const tenantId = await getTenantFromSessionAuth(req);
    console.log('[api/ext] tenant resolved', { tenantId, extensionId, method, elapsed: Date.now() - start });

    const access = await assertAccess({ tenantId, extensionId, method, path });

    // Get user info for extension context. For client principals the emitted
    // user must be a client user carrying exactly the authorized client_id.
    let userInfo: UserInfo | null = null;
    try {
      userInfo = await getUserInfo(tenantId);
      console.log('[api/ext] user info resolved', { hasUserInfo: !!userInfo, userId: userInfo?.user_id, elapsed: Date.now() - start });
    } catch (userInfoError) {
      console.error('[api/ext] failed to get user info', { error: userInfoError, elapsed: Date.now() - start });
    }
    if (access.principal.kind === 'client') {
      if (!userInfo || !isClientUserType(userInfo.user_type)) {
        return applyCorsHeaders(
          NextResponse.json({ error: 'forbidden' }, { status: 403 }),
          corsOrigin
        );
      }
      userInfo.client_id = access.principal.clientId;
    }

    const requestId = req.headers.get('x-request-id') || crypto.randomUUID();
    const startedAt = Date.now();
    const logId = await startExtensionExecution({
      tenantId: access.tenantId,
      registryId: access.registryId,
      versionId: access.versionId,
      requestId,
      method,
      path,
      endpointTemplate: access.endpoint.path,
      principalKind: access.principal.kind,
      userId: access.principal.userId,
    });

    const install = await resolveInstallContext(access.tenantId, access.registryId);
    console.log('[api/ext] install context resolved', {
      hasInstall: !!install,
      versionId: install?.versionId,
      providers: install?.providers,
      elapsed: Date.now() - start
    });
    if (!install) {
      await finishExtensionExecution(logId, tenantId, {
        outcome: 'policy_denied',
        durationMs: Date.now() - startedAt,
      });
      return applyCorsHeaders(NextResponse.json({ error: 'not_installed' }, { status: 404 }), corsOrigin);
    }
    const install_id = String(install.installId ?? '').trim();
    if (!install_id) {
      console.error('[api/ext] resolved install context is missing installId', {
        tenantId,
        extensionId,
        install,
      });
      await finishExtensionExecution(logId, tenantId, {
        outcome: 'policy_denied',
        durationMs: Date.now() - startedAt,
      });
      return applyCorsHeaders(
        NextResponse.json({ error: 'bad_gateway', requestId }, { status: 502 }),
        corsOrigin
      );
    }
    if (install.installId !== access.installId || install.versionId !== access.versionId) {
      console.error('[api/ext] install state changed between authorization and hydration', {
        tenantId,
        extensionId,
        expectedInstallId: access.installId,
        expectedVersionId: access.versionId,
        actualInstallId: install.installId,
        actualVersionId: install.versionId,
      });
      await finishExtensionExecution(logId, tenantId, {
        outcome: 'policy_denied',
        durationMs: Date.now() - startedAt,
      });
      return applyCorsHeaders(
        NextResponse.json({ error: 'access_policy_unavailable' }, { status: 503 }),
        corsOrigin
      );
    }
    const { contentHash: content_hash, versionId: version_id, providers, secretEnvelope, config } = install;

    const headers = filterRequestHeaders(req.headers);
    headers['x-alga-tenant'] = tenantId;
    headers['x-alga-extension'] = access.registryId;
    const maxBody = 10 * 1024 * 1024; // 10MB cap
    let bodyB64: string | undefined;
    if (req.method !== 'GET') {
      try {
        bodyB64 = (await readLimitedBody(req, maxBody)).toString('base64');
      } catch (error) {
        if (!(error instanceof BodyLimitError)) throw error;
        await finishExtensionExecution(logId, tenantId, {
          outcome: 'policy_denied',
          durationMs: Date.now() - startedAt,
        });
        return applyCorsHeaders(
          NextResponse.json({ error: 'payload_too_large' }, { status: 413 }),
          corsOrigin
        );
      }
    }
    const idempotencyKey = req.method === 'GET' ? undefined : (req.headers.get('x-idempotency-key') || requestId);

    const runnerToken = getRunnerServiceToken();
    if (!runnerToken) throw new Error('Runner service credential is unavailable');
    const runnerUrl = process.env.RUNNER_BASE_URL || 'http://localhost:8080';
    const timeoutMs = Number(process.env.EXT_GATEWAY_TIMEOUT_MS || '30000');

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
      console.log('[api/ext] fetching from runner', {
        runnerUrl,
        requestId,
        tenantId,
        extensionId,
        method,
        path,
        installId: install_id,
        installIdLen: install_id.length,
        hasIdempotencyKey: Boolean(idempotencyKey),
        elapsed: Date.now() - start,
      });
      const resp = await fetch(`${runnerUrl}/v1/execute`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-request-id': requestId,
          'x-runner-service-token': runnerToken,
          'x-alga-tenant': tenantId,
          'x-alga-extension': access.registryId,
          ...(idempotencyKey ? { 'x-idempotency-key': idempotencyKey } : {}),
        },
        body: JSON.stringify({
          context: {
            request_id: requestId,
            tenant_id: tenantId,
            extension_id: access.registryId,
            install_id,
            content_hash,
            version_id,
            config,
          },
          http: { method, path, query: Object.fromEntries(req.nextUrl.searchParams.entries()), headers, body_b64: bodyB64 },
          limits: { timeout_ms: timeoutMs },
          ...(providers?.length ? { providers } : {}),
          ...(secretEnvelope ? { secret_envelope: secretEnvelope } : {}),
          ...(userInfo ? { user: userInfo } : {}),
        }),
        signal: controller.signal,
        redirect: 'error',
      });
      const rawBody = (await readLimitedBody(resp, 16 * 1024 * 1024)).toString('utf8');
      console.log('[api/ext] runner response received', { status: resp.status, elapsed: Date.now() - start });
      if (!rawBody) {
        console.error('[api/ext] runner returned empty body', { status: resp.status, requestId, tenantId, extensionId });
        await finishExtensionExecution(logId, tenantId, {
          outcome: 'error',
          status: resp.status,
          durationMs: Date.now() - startedAt,
          error: 'empty_response',
        });
        return applyCorsHeaders(
          NextResponse.json({ error: 'bad_gateway', requestId }, { status: 502 }),
          corsOrigin
        );
      }
      let payload: any;
      try {
        payload = JSON.parse(rawBody);
      } catch (parseError) {
        console.error('[api/ext] runner response was not JSON', {
          status: resp.status,
          requestId,
          tenantId,
          extensionId,
        });
        await finishExtensionExecution(logId, tenantId, {
          outcome: 'error',
          status: resp.status,
          durationMs: Date.now() - startedAt,
          error: 'invalid_response',
        });
        return applyCorsHeaders(
          NextResponse.json({ error: 'bad_gateway', requestId }, { status: 502 }),
          corsOrigin
        );
      }
      if (resp.status === 409 && payload.error === 'idempotency_conflict') {
        await finishExtensionExecution(logId, tenantId, { outcome: 'upstream_error', status: 409, durationMs: Date.now() - startedAt });
        return applyCorsHeaders(NextResponse.json({ error: 'idempotency_conflict' }, { status: 409 }), corsOrigin);
      }
      const effectiveStatus = typeof payload.status === 'number' ? payload.status : resp.status;
      if (resp.status >= 400) {
        console.error('[api/ext] runner transport failure', {
          status: resp.status,
          requestId,
          tenantId,
          extensionId,
        });
        await finishExtensionExecution(logId, tenantId, {
          outcome: 'error',
          status: resp.status,
          durationMs: Date.now() - startedAt,
          error: 'runner_transport_error',
        });
        return applyCorsHeaders(
          NextResponse.json({ error: 'bad_gateway', requestId }, { status: 502 }),
          corsOrigin
        );
      }
      const upstreamError = effectiveStatus >= 400;
      await finishExtensionExecution(logId, tenantId, {
        outcome: upstreamError ? 'upstream_error' : 'ok',
        status: effectiveStatus,
        durationMs: Date.now() - startedAt,
        error: upstreamError ? 'extension_error_status' : undefined,
      });
      const respHeaders = new Headers(filterResponseHeaders(resp.headers));
      const body = payload.body_b64 ? Buffer.from(payload.body_b64, 'base64') : undefined;
      return applyCorsHeaders(
        new NextResponse(body, { status: effectiveStatus, headers: respHeaders }),
        corsOrigin
      );
    } catch (err) {
      const isTimeout = err instanceof Error && err.name === 'AbortError';
      console.error('[api/ext] runner execution failed', { error: err, requestId, tenantId, extensionId });
      await finishExtensionExecution(logId, tenantId, {
        outcome: isTimeout ? 'timeout' : 'error',
        status: 502,
        durationMs: Date.now() - startedAt,
        error: isTimeout ? 'timeout' : 'runner_error',
      });
      return applyCorsHeaders(
        NextResponse.json({ error: 'bad_gateway', requestId }, { status: 502 }),
        corsOrigin
      );
    } finally {
      clearTimeout(timeout);
    }
  } catch (err) {
    if (err instanceof ExtensionGatewayAccessError) {
      const response = NextResponse.json({ error: err.code }, { status: err.status });
      if (err.code === 'rate_limited' && err.retryAfterSeconds) {
        response.headers.set('retry-after', String(err.retryAfterSeconds));
      }
      return applyCorsHeaders(response, corsOrigin);
    }
    if (err instanceof TenantAuthError) {
      return applyCorsHeaders(
        NextResponse.json({ error: err.code }, { status: err.status }),
        corsOrigin
      );
    }
    console.error('[api/ext] unhandled error in gateway', {
      error: err,
      extensionId,
      path,
      method,
      stack: err instanceof Error ? err.stack : undefined,
    });
    return applyCorsHeaders(
      NextResponse.json({ error: 'access_policy_unavailable' }, { status: 503 }),
      corsOrigin
    );
  }
}

export const GET = handle;
export const POST = handle;
export const PUT = handle;
export const PATCH = handle;
export const DELETE = handle;
export const OPTIONS = handle;
