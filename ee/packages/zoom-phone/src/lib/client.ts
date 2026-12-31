import { setTimeout as delay } from 'node:timers/promises';
import { fetchPublicBytes, ResponseTooLargeError } from '@alga-psa/core/net/safeFetch';
import { emulatorOrigin, zoomToken, ZoomError, type ZoomCredentials } from './token';

export interface ZoomUser {
  email: string;
  extension_number: string | number;
}

const redirectStatuses = new Set([301, 302, 303, 307, 308]);
const maxRedirects = 3;
// Over three and a half hours of audio at 128 kbps. Files are held in memory.
export const maxMediaBytes = 200 * 1024 * 1024;
const storedMedia = {
  accept: '*/*',
  // Storage hosts often omit the type or send a generic one. HTML is never media.
  allowedContentTypes: ['audio/', 'application/json', 'application/octet-stream', 'binary/octet-stream', 'text/plain', ''],
  maxBytes: maxMediaBytes,
  timeoutMs: 60000,
};

// Only these hosts may receive the account token.
function isZoomHost(target: URL) {
  const emulator = emulatorOrigin();
  return emulator ? target.origin === emulator :
    target.protocol === 'https:' && !target.port && /(^|\.)zoom\.us$/.test(target.hostname);
}

async function readMedia(response: Response) {
  if (Number(response.headers.get('content-length')) > maxMediaBytes) {
    await response.body?.cancel();
    throw new ResponseTooLargeError(maxMediaBytes);
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = response.body?.getReader();
  for (let part = await reader?.read(); part?.value; part = await reader?.read()) {
    total += part.value.byteLength;
    if (total > maxMediaBytes) {
      await reader?.cancel();
      throw new ResponseTooLargeError(maxMediaBytes);
    }
    chunks.push(part.value);
  }
  return Buffer.concat(chunks);
}

export class ZoomPhoneClient {
  constructor(private readonly credentials: ZoomCredentials) {}

  private async get(url: string, forceToken = false, allowRedirect = false) {
    let token = await zoomToken(this.credentials, forceToken);
    let refreshed = false;
    let retries = 0;
    for (;;) {
      const response = await fetch(url, {
        headers: { Authorization: `Bearer ${token}` },
        redirect: 'manual',
        signal: AbortSignal.timeout(60000),
      });
      if (response.ok || (allowRedirect && redirectStatuses.has(response.status))) return response;
      if (response.status === 401 && !refreshed) {
        refreshed = true;
        token = await zoomToken(this.credentials, true);
        continue;
      }
      if (response.status === 429 && retries < 3) {
        const seconds = Number(response.headers.get('retry-after')) || 2 ** retries;
        retries++;
        if (seconds > 30) throw new ZoomError('requestFailed');
        await delay(seconds * 1000);
        continue;
      }
      const error = await response.json().catch(() => ({}));
      if (response.status === 403 || error.code === 4711 || /scope/i.test(error.message)) {
        throw new ZoomError('missingScopes');
      }
      throw new ZoomError(response.status === 401 ? 'badCredentials' : 'requestFailed');
    }
  }

  private async phone(path: string, forceToken = false) {
    const base = emulatorOrigin() || 'https://api.zoom.us';
    return (await this.get(`${base}/v2/phone/${path}`, forceToken)).json();
  }

  async testConnection() {
    await this.phone('users?page_size=1', true);
  }

  async users(): Promise<ZoomUser[]> {
    const users: ZoomUser[] = [];
    let cursor = '';
    const seen = new Set<string>();
    do {
      if (seen.has(cursor)) throw new ZoomError('requestFailed');
      seen.add(cursor);
      const query = new URLSearchParams({ page_size: '100' });
      if (cursor) query.set('next_page_token', cursor);
      const page = await this.phone(`users?${query}`);
      users.push(...page.users);
      cursor = page.next_page_token;
    } while (cursor);
    return users;
  }

  callElement(id: string) {
    return this.phone(`call_element/${encodeURIComponent(id)}`);
  }

  voicemail(id: string) {
    return this.phone(`voice_mails/${encodeURIComponent(id)}`);
  }

  // Zoom answers transcript downloads with a redirect to the stored file.
  async download(url: string) {
    try {
      return await this.downloadMedia(url);
    } catch (error) {
      throw error instanceof ResponseTooLargeError ? new ZoomError('fileTooLarge') : error;
    }
  }

  private async downloadMedia(url: string) {
    let target = new URL(url);
    for (let hop = 0; hop <= maxRedirects; hop++) {
      if (target.username || target.password) throw new ZoomError('requestFailed');
      if (!isZoomHost(target)) {
        // Only Zoom itself may send us elsewhere, and never with our token.
        if (!hop || target.protocol !== 'https:') throw new ZoomError('requestFailed');
        return (await fetchPublicBytes(target.href, storedMedia)).bytes;
      }
      const response = await this.get(target.href, false, true);
      if (response.ok) {
        // A sign-in page is not media.
        if (response.headers.get('content-type')?.startsWith('text/html')) throw new ZoomError('requestFailed');
        return readMedia(response);
      }
      await response.body?.cancel();
      const location = response.headers.get('location');
      if (!location) throw new ZoomError('requestFailed');
      target = new URL(location, target);
    }
    throw new ZoomError('requestFailed');
  }
}
