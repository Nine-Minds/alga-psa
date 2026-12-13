import { getSecretProviderInstance } from '@alga-psa/core/secrets';
import { isYeastarEmulatorModeEnabled } from '../emulatorMode';
import {
  defaultYeastarPbxConfig,
  getYeastarProviderConfig,
  getYeastarProviderState,
  updateYeastarConfig,
  YEASTAR_PBX_SECRET_NAME,
  YEASTAR_WEBHOOK_SECRET_NAME,
  type YeastarProviderState,
} from '../providerState';
import { createYeastarPbxClient, YeastarPbxError } from './client';
import {
  invalidateYeastarToken,
  trimBaseUrl,
  YeastarTokenError,
  type YeastarFetch,
  type YeastarTokenStore,
} from './token';

export interface SaveYeastarPbxCredentialsInput {
  baseUrl: string;
  clientId: string;
  /** Omitted or blank keeps the stored secret. */
  clientSecret?: string | null;
}

export function validateYeastarPbxBaseUrl(raw: string): { ok: true; baseUrl: string } | { ok: false; error: string } {
  const trimmed = trimBaseUrl(raw ?? '');
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return { ok: false, error: 'Enter the PBX address as a full URL, for example https://pbx.example.ras.yeastar.com.' };
  }
  if (url.protocol === 'https:') return { ok: true, baseUrl: trimmed };
  if (url.protocol === 'http:' && isYeastarEmulatorModeEnabled()) return { ok: true, baseUrl: trimmed };
  return { ok: false, error: 'The PBX address must use https://.' };
}

export async function saveYeastarPbxCredentials(
  tenantId: string,
  input: SaveYeastarPbxCredentialsInput,
): Promise<YeastarProviderState> {
  const validated = validateYeastarPbxBaseUrl(input.baseUrl);
  if (validated.ok === false) {
    throw new Error(validated.error);
  }
  const clientId = (input.clientId ?? '').trim();
  if (!clientId) {
    throw new Error('Enter the Client ID from the PBX API application.');
  }
  const loaded = await getYeastarProviderConfig(tenantId);
  if (!loaded) {
    throw new Error('Enable Yeastar before saving PBX credentials.');
  }

  const secret = (input.clientSecret ?? '').trim();
  let clientSecretRef = loaded.config.pbx.clientSecretRef;
  if (secret) {
    const secretProvider = await getSecretProviderInstance();
    await secretProvider.setTenantSecret(tenantId, YEASTAR_PBX_SECRET_NAME, secret);
    clientSecretRef = YEASTAR_PBX_SECRET_NAME;
  }
  if (!clientSecretRef) {
    throw new Error('Enter the Client Secret from the PBX API application.');
  }

  await updateYeastarConfig(tenantId, (config) => ({
    ...config,
    pbx: {
      ...config.pbx,
      baseUrl: validated.baseUrl,
      clientId,
      clientSecretRef,
      // Credentials changed: the previous verdict no longer applies.
      status: 'not_configured',
      lastError: null,
    },
  }));
  await invalidateYeastarToken(tenantId);
  return getYeastarProviderState(tenantId);
}

/**
 * Stores the 32-character secret the PBX generated for its Webhook Event
 * Push. Pasting a new one drops the previous verification stamp: until a test
 * event arrives signed with this secret, we have not seen it work.
 */
export async function saveYeastarWebhookSecret(
  tenantId: string,
  webhookSecret: string,
): Promise<YeastarProviderState> {
  const secret = (webhookSecret ?? '').trim();
  if (!secret) {
    throw new Error('Paste the signing secret the PBX generated for the webhook.');
  }
  const loaded = await getYeastarProviderConfig(tenantId);
  if (!loaded) {
    throw new Error('Enable Yeastar before saving the webhook secret.');
  }
  const secretProvider = await getSecretProviderInstance();
  await secretProvider.setTenantSecret(tenantId, YEASTAR_WEBHOOK_SECRET_NAME, secret);
  await updateYeastarConfig(tenantId, (config) => ({
    ...config,
    webhookSecretRef: YEASTAR_WEBHOOK_SECRET_NAME,
    webhookVerifiedAt: null,
  }));
  return getYeastarProviderState(tenantId);
}

/** The signing secret for an inbound delivery, or null when none is stored. */
export async function resolveYeastarWebhookSecret(
  tenantId: string,
  webhookSecretRef: string | null,
): Promise<string | null> {
  if (!webhookSecretRef) return null;
  const secretProvider = await getSecretProviderInstance();
  return (await secretProvider.getTenantSecret(tenantId, webhookSecretRef)) ?? null;
}

export async function clearYeastarPbxCredentials(tenantId: string): Promise<YeastarProviderState> {
  const loaded = await getYeastarProviderConfig(tenantId);
  if (loaded) {
    const secretProvider = await getSecretProviderInstance();
    if (loaded.config.pbx.clientSecretRef) {
      await secretProvider.deleteTenantSecret(tenantId, loaded.config.pbx.clientSecretRef);
    }
    if (loaded.config.webhookSecretRef) {
      await secretProvider.deleteTenantSecret(tenantId, loaded.config.webhookSecretRef);
    }
    await updateYeastarConfig(tenantId, (config) => ({
      ...config,
      pbx: defaultYeastarPbxConfig(),
      webhookSecretRef: null,
      webhookVerifiedAt: null,
    }));
  }
  await invalidateYeastarToken(tenantId);
  return getYeastarProviderState(tenantId);
}

export interface TestYeastarPbxConnectionOptions {
  fetchImpl?: YeastarFetch;
  store?: YeastarTokenStore;
}

export interface YeastarConnectionProbe {
  status: 'connected' | 'error';
  /** True when the PBX answered at all: a refusal is reachable, a timeout is not. */
  reachable: boolean;
  error: string | null;
}

/**
 * Token first, then one read-only `extension/list` probe. A transport failure
 * (status 0) means the PBX is unreachable from our servers, which is a
 * different problem for the admin than credentials the PBX refused.
 */
export async function probeYeastarPbx(
  tenantId: string,
  options: TestYeastarPbxConnectionOptions = {},
): Promise<YeastarConnectionProbe> {
  try {
    const client = await createYeastarPbxClient(tenantId, { ...options, expectFailures: true });
    // Force a fresh token so the probe reflects the credentials as saved.
    await client.accessToken(true);
    await client.get('/extension/list', { page: 1, page_size: 1 });
    return { status: 'connected', reachable: true, error: null };
  } catch (error) {
    const unreachable =
      (error instanceof YeastarPbxError && error.status === 0) ||
      (error instanceof YeastarTokenError && error.status === null);
    const message = error instanceof Error ? error.message : String(error);
    return { status: 'error', reachable: !unreachable, error: message };
  }
}

export async function testYeastarPbxConnection(
  tenantId: string,
  options: TestYeastarPbxConnectionOptions = {},
): Promise<YeastarProviderState> {
  const loaded = await getYeastarProviderConfig(tenantId);
  if (!loaded) {
    throw new Error('Enable Yeastar before testing the PBX connection.');
  }
  if (!loaded.config.pbx.baseUrl || !loaded.config.pbx.clientId || !loaded.config.pbx.clientSecretRef) {
    throw new Error('Save the PBX credentials before testing the connection.');
  }
  const probe = await probeYeastarPbx(tenantId, options);
  await updateYeastarConfig(tenantId, (config) => ({
    ...config,
    pbx: {
      ...config.pbx,
      status: probe.status,
      reachable: probe.reachable,
      lastCheckedAt: new Date().toISOString(),
      lastError: probe.error,
    },
  }));
  return getYeastarProviderState(tenantId);
}
