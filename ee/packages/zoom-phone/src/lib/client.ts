import { setTimeout as delay } from 'node:timers/promises';
import { emulatorOrigin, zoomToken, ZoomError, type ZoomCredentials } from './token';

export interface ZoomUser {
  email: string;
  extension_number: string | number;
}

export class ZoomPhoneClient {
  constructor(private readonly credentials: ZoomCredentials) {}

  private async get(url: string, forceToken = false) {
    let token = await zoomToken(this.credentials, forceToken);
    let refreshed = false;
    let retries = 0;
    for (;;) {
      const response = await fetch(url, {
        headers: { Authorization: `Bearer ${token}` },
        redirect: 'error',
        signal: AbortSignal.timeout(60000),
      });
      if (response.ok) return response;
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

  async download(url: string) {
    // A signed event still must not be able to forward our token to another host.
    const target = new URL(url);
    const emulator = emulatorOrigin();
    const trusted = emulator ? target.origin === emulator :
      target.protocol === 'https:' && !target.port && /(^|\.)zoom\.us$/.test(target.hostname);
    if (!trusted || target.username || target.password) throw new ZoomError('requestFailed');
    const response = await this.get(target.href);
    return Buffer.from(await response.arrayBuffer());
  }
}
