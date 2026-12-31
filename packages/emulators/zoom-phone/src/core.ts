import { createHmac } from 'node:crypto';
import type { HostEnv } from '@alga-psa/emulator-host';

export const credentials = {
  accountId: 'algasim-zoom', clientId: 'algasim-client',
  clientSecret: 'algasim-secret', webhookSecret: 'algasim-webhook',
};

export class ZoomPhoneCore {
  readonly users = new Map<number, string>();
  readonly elements = new Map<string, object>();
  readonly voicemails = new Map<string, object>();
  readonly tokens = new Map<string, number>();

  constructor(private readonly env: HostEnv) {}

  reset() {
    this.users.clear();
    this.elements.clear();
    this.voicemails.clear();
    this.tokens.clear();
  }

  issueToken() {
    const token = 'zoom-' + this.env.rng().toString(36).slice(2);
    this.tokens.set(token, this.env.clock.now().getTime() + 3600000);
    return token;
  }

  authorized(header?: string) {
    const token = header?.match(/^Bearer (.+)$/)?.[1];
    return token && (this.tokens.get(token) ?? 0) > this.env.clock.now().getTime();
  }

  async send(url: string, event: string, object: Record<string, unknown> = {}) {
    const now = this.env.clock.now().getTime();
    const ts = String(Math.floor(now / 1000));
    if (Array.isArray(object.call_elements)) {
      for (const element of object.call_elements) this.elements.set(element.call_element_id, element);
    }
    if (event === 'phone.voicemail_received') this.voicemails.set(String(object.id), object);
    const payload = event === 'endpoint.url_validation'
      ? { plainToken: object.plainToken ?? 'algasim-challenge' }
      : { account_id: credentials.accountId, object };
    const body = JSON.stringify({ event, event_ts: now, payload });
    const signature = createHmac('sha256', credentials.webhookSecret).update(`v0:${ts}:${body}`).digest('hex');
    const result = await fetch(url, {
      method: 'POST', body, redirect: 'error', signal: AbortSignal.timeout(5000),
      headers: { 'content-type': 'application/json', 'x-zm-request-timestamp': ts, 'x-zm-signature': 'v0=' + signature },
    });
    return { status: result.status, body: await result.text() };
  }
}

// One second of 440 Hz mono PCM, playable through the normal download path.
export function audio() {
  const bytes = Buffer.alloc(44 + 16000);
  bytes.write('RIFF');
  bytes.writeUInt32LE(bytes.length - 8, 4);
  bytes.write('WAVEfmt ', 8);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(8000, 24);
  bytes.writeUInt32LE(16000, 28);
  bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write('data', 36);
  bytes.writeUInt32LE(16000, 40);
  for (let i = 0; i < 8000; i++) bytes.writeInt16LE(Math.round(3000 * Math.sin(2 * Math.PI * 440 * i / 8000)), 44 + i * 2);
  return bytes;
}
