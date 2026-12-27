import { createHash } from 'node:crypto';

export interface ZoomCredentials {
  accountId: string;
  clientId: string;
  clientSecret: string;
}

export class ZoomError extends Error {
  constructor(public readonly reason: 'badCredentials' | 'missingScopes' | 'requestFailed' | 'fileTooLarge') {
    super(reason);
  }
}

const cache = new Map<string, { token: string; expires: number }>();

export function emulatorOrigin() {
  return process.env.ZOOM_PHONE_EMULATOR_URL?.replace(/\/$/, '');
}

export async function zoomToken(credentials: ZoomCredentials, force = false): Promise<string> {
  const base = emulatorOrigin() || 'https://zoom.us';
  const { clientId, clientSecret, accountId } = credentials;
  const key = createHash('sha256').update(JSON.stringify([base, accountId, clientId, clientSecret])).digest('hex');
  const cached = cache.get(key);
  if (!force && cached && Date.now() < cached.expires) return cached.token;

  const response = await fetch(`${base}/oauth/token`, {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(10000),
    headers: { Authorization: 'Basic ' + Buffer.from(`${clientId}:${clientSecret}`).toString('base64') },
    body: new URLSearchParams({ grant_type: 'account_credentials', account_id: accountId }),
  });
  if (!response.ok) throw new ZoomError([400, 401].includes(response.status) ? 'badCredentials' : 'requestFailed');
  const { access_token, expires_in } = await response.json();
  if (!access_token) throw new ZoomError('badCredentials');
  const expires = Date.now() + (Math.min(3600, expires_in ?? 3600) - 60) * 1000;
  for (const [id, entry] of cache) if (entry.expires <= Date.now()) cache.delete(id);
  cache.set(key, { token: access_token, expires });
  return access_token;
}
