import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { EmulatorHost } from '@alga-psa/emulator-host';
import { verifyYeastarSignature } from '@alga-psa/ee-yeastar/lib/signature';
import yeastarEmulator, { MAX_VALID_TOKENS } from '../src/index';

let host: EmulatorHost;
let base: string;
let control: string;

const APP = { clientId: 'alga', clientSecret: 'shh-secret' };
const SECRET = 'KxA9t2Qb7ZmR4nP1sVfL6yJ3dH8cW5eT';
const UA = { 'user-agent': 'AlgaPSA-Telephony/1.0' };

async function controlPost(path: string, body?: unknown): Promise<any> {
  const response = await fetch(`${control}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  });
  return response.json();
}

const seed = (name: string, params: unknown) => controlPost(`/control/yeastar/seed/${name}`, params);
const action = (name: string, params?: unknown) => controlPost(`/control/yeastar/actions/${name}`, params);
const state = async (name: string): Promise<any> =>
  (await (await fetch(`${control}/control/yeastar/state/${name}`)).json()).result;

async function token(credentials = APP): Promise<{ status: number; body: any }> {
  const response = await fetch(`${base}/openapi/v1.0/get_token`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...UA },
    body: JSON.stringify({ username: credentials.clientId, password: credentials.clientSecret }),
  });
  return { status: response.status, body: await response.json().catch(() => null) };
}

async function accessToken(): Promise<string> {
  const { body } = await token();
  return body.access_token;
}

function api(path: string, accessTokenValue: string | null, query: Record<string, string> = {}): string {
  const params = new URLSearchParams(query);
  if (accessTokenValue) params.set('access_token', accessTokenValue);
  return `${base}/openapi/v1.0${path}?${params.toString()}`;
}

beforeAll(async () => {
  host = new EmulatorHost({ emulators: [yeastarEmulator], controlPort: 0, ports: { yeastar: 0 } });
  const { controlPort, ports } = await host.start();
  base = `http://127.0.0.1:${ports.yeastar}`;
  control = `http://127.0.0.1:${controlPort}`;
});

afterAll(async () => {
  await host?.stop();
});

beforeEach(async () => {
  await controlPost('/control/yeastar/reset');
  await seed('pbx-app', APP);
});

describe('Yeastar emulator — Open API', () => {
  it('T010: get_token answers the documented envelope and refuses bad credentials', async () => {
    const ok = await token();
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ errcode: 0, access_token_expire_time: 1800, refresh_token_expire_time: 86400 });
    expect(ok.body.access_token).toEqual(expect.any(String));

    const bad = await token({ clientId: 'alga', clientSecret: 'wrong' });
    // Yeastar reports failures as HTTP 200 with a non-zero errcode.
    expect(bad.status).toBe(200);
    expect(bad.body.errcode).not.toBe(0);
  });

  it('T010: a request without a User-Agent is refused, as the PBX requires one', async () => {
    // fetch() always sends a User-Agent, so the bare node:http client is the
    // only way to prove the PBX rejects a request that omits it.
    const status = await new Promise<number>((resolve, reject) => {
      const url = new URL(`${base}/openapi/v1.0/get_token`);
      const request = http.request(
        {
          hostname: url.hostname,
          port: url.port,
          path: url.pathname,
          method: 'POST',
          headers: { 'content-type': 'application/json' },
        },
        (response) => {
          response.resume();
          resolve(response.statusCode ?? 0);
        },
      );
      request.on('error', reject);
      request.end(JSON.stringify({ username: APP.clientId, password: APP.clientSecret }));
    });
    expect(status).toBe(403);
  });

  it('T010: refresh_token rotates the pair and the retired refresh token stops working', async () => {
    const first = (await token()).body;
    const refreshed = await (
      await fetch(`${base}/openapi/v1.0/refresh_token`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...UA },
        body: JSON.stringify({ refresh_token: first.refresh_token }),
      })
    ).json();
    expect(refreshed.errcode).toBe(0);
    expect(refreshed.access_token).not.toBe(first.access_token);

    const reused = await (
      await fetch(`${base}/openapi/v1.0/refresh_token`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...UA },
        body: JSON.stringify({ refresh_token: first.refresh_token }),
      })
    ).json();
    expect(reused.errcode).not.toBe(0);
  });

  it('T010: the valid-token count never exceeds eight, however many are requested', async () => {
    const tokens: string[] = [];
    for (let i = 0; i < MAX_VALID_TOKENS + 4; i += 1) {
      tokens.push(await accessToken());
    }
    const view = await state('tokens');
    expect(view.valid).toBeLessThanOrEqual(MAX_VALID_TOKENS);

    // The oldest tokens were evicted to stay inside the cap: the newest still works.
    const newest = tokens[tokens.length - 1];
    const listed = await (await fetch(api('/extension/list', newest), { headers: UA })).json();
    expect(listed.errcode).toBe(0);

    const oldest = await (await fetch(api('/extension/list', tokens[0]), { headers: UA })).json();
    expect(oldest.errcode).not.toBe(0);
  });

  it('T010: extension/list pages the seeded extensions and needs a live token', async () => {
    await seed('extension', { number: '1000', email: 'ada@msp.test', callerIdName: 'Ada Byron' });
    await seed('extension', { number: '1001', email: 'dorothy@msp.test', callerIdName: 'Dorothy Gale' });

    const tokenValue = await accessToken();
    const all = await (await fetch(api('/extension/list', tokenValue), { headers: UA })).json();
    expect(all.total_number).toBe(2);
    expect(all.data.map((row: any) => row.number)).toEqual(['1000', '1001']);

    const page2 = await (
      await fetch(api('/extension/list', tokenValue, { page: '2', page_size: '1' }), { headers: UA })
    ).json();
    expect(page2.data.map((row: any) => row.number)).toEqual(['1001']);

    const unauthorized = await (await fetch(api('/extension/list', 'not-a-token'), { headers: UA })).json();
    expect(unauthorized.errcode).not.toBe(0);
  });

  it('T010: recording/download hands back a URL whose bytes need the token too', async () => {
    await seed('recording', { file: 'rec-1.wav', bytesBase64: Buffer.from('audio-bytes').toString('base64') });
    const tokenValue = await accessToken();

    const lookup = await (
      await fetch(api('/recording/download', tokenValue, { file: 'rec-1.wav' }), { headers: UA })
    ).json();
    expect(lookup.errcode).toBe(0);
    expect(lookup.download_resource_url).toContain('/resource/fetch');

    const bytes = await fetch(`${base}${lookup.download_resource_url}&access_token=${tokenValue}`, { headers: UA });
    expect(bytes.status).toBe(200);
    expect(Buffer.from(await bytes.arrayBuffer()).toString()).toBe('audio-bytes');

    const missing = await (
      await fetch(api('/recording/download', tokenValue, { file: 'nope.wav' }), { headers: UA })
    ).json();
    expect(missing.errcode).not.toBe(0);
  });

  it('T010: call/dial records the dial and refuses an unknown extension', async () => {
    await seed('extension', { number: '1000', email: 'ada@msp.test' });
    const tokenValue = await accessToken();

    const dialed = await (
      await fetch(api('/call/dial', tokenValue), {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...UA },
        body: JSON.stringify({ caller: '1000', callee: '15551230000' }),
      })
    ).json();
    expect(dialed.errcode).toBe(0);
    expect(await state('dials')).toEqual([
      expect.objectContaining({ caller: '1000', callee: '15551230000' }),
    ]);

    const refused = await (
      await fetch(api('/call/dial', tokenValue), {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...UA },
        body: JSON.stringify({ caller: '9999', callee: '15551230000' }),
      })
    ).json();
    expect(refused.errcode).not.toBe(0);
  });

  it('token-invalid refuses new tokens while already-issued ones keep working', async () => {
    await seed('extension', { number: '1000' });
    const tokenValue = await accessToken();
    await controlPost('/control/yeastar/faults/token-invalid/arm');

    expect((await token()).body.errcode).not.toBe(0);
    const listed = await (await fetch(api('/extension/list', tokenValue), { headers: UA })).json();
    expect(listed.errcode).toBe(0);

    await controlPost('/control/yeastar/faults/token-invalid/disarm');
    expect((await token()).body.errcode).toBe(0);
  });
});

describe('Yeastar emulator — Webhook Event Push', () => {
  /** A stand-in app that records what the PBX pushed and answers 200. */
  function appSink() {
    const received: Array<{ signature: string | null; raw: string }> = [];
    const core = host.instance('yeastar').core as any;
    core.fetchImpl = async (_url: string, init: any) => {
      received.push({ signature: init.headers['x-signature'] ?? null, raw: init.body });
      return { status: 200, json: async () => ({ ok: true }), text: async () => '{"ok":true}' };
    };
    return received;
  }

  beforeEach(async () => {
    await action('configure', {
      baseUrl: 'https://app.example.test',
      tenantSlug: 'abcdef012345',
      signingSecret: SECRET,
    });
  });

  it('T010: the test event is signed with the configured secret and posted to the events route', async () => {
    const received = appSink();
    const exchange = await action('send-test-event');

    expect(exchange.result.request.path).toBe('/api/telephony/yeastar/abcdef012345/events');
    expect(exchange.result.response.status).toBe(200);
    expect(received).toHaveLength(1);
    expect(verifyYeastarSignature(received[0].raw, received[0].signature, SECRET)).toBe(true);
    expect(JSON.parse(received[0].raw)).toEqual({ event: 'test', sn: expect.any(String) });
  });

  it('T010: a signed 30012 carries msg as a JSON string, with the recording when named', async () => {
    const received = appSink();
    await action('send-call-end', {
      callFrom: '+15551230000',
      callTo: '1000',
      callDuration: 65,
      talkDuration: 42,
      recording: 'rec-1.wav',
    });

    const body = JSON.parse(received[0].raw);
    expect(body.type).toBe(30012);
    expect(typeof body.msg).toBe('string');
    expect(JSON.parse(body.msg)).toMatchObject({
      call_from: '+15551230000',
      call_to: '1000',
      call_duration: 65,
      talk_duration: 42,
      status: 'ANSWERED',
      type: 'inbound',
      recording: 'rec-1.wav',
    });
    expect(verifyYeastarSignature(received[0].raw, received[0].signature, SECRET)).toBe(true);
  });

  it('T010: a signed 30011 carries the ringing extension member and the trunk-side caller', async () => {
    const received = appSink();
    await action('send-call-state', {
      extension: '1000',
      memberStatus: 'RING',
      callerNumber: '+15557654321',
      callerName: 'Dorothy Gale',
    });

    const body = JSON.parse(received[0].raw);
    expect(body.type).toBe(30011);
    const msg = JSON.parse(body.msg);
    expect(msg.members).toEqual([
      { inbound: { from: '+15557654321', from_name: 'Dorothy Gale', to: '1000', member_status: 'ANSWER' } },
      { extension: { number: '1000', member_status: 'RING' } },
    ]);
    expect(verifyYeastarSignature(received[0].raw, received[0].signature, SECRET)).toBe(true);
  });

  it('T010: a tampered body no longer matches the signature the PBX sent', async () => {
    const received = appSink();
    await action('send-test-event');
    expect(verifyYeastarSignature(`${received[0].raw} `, received[0].signature, SECRET)).toBe(false);
    expect(verifyYeastarSignature(received[0].raw, received[0].signature, 'another-secret-entirely-32-chars')).toBe(false);
  });

  it('T010: sending before configure is refused instead of posting nowhere', async () => {
    await controlPost('/control/yeastar/reset');
    await seed('pbx-app', APP);
    const refused = await action('send-test-event');
    expect(refused.error ?? refused.message ?? JSON.stringify(refused)).toMatch(/configure/i);
  });
});

describe('Yeastar emulator registration', () => {
  it('T010: build-image.sh, compose.yml and the README register yeastar on 4120', () => {
    // The suite depends on this package, so leaving it out of build-image.sh
    // breaks the container the README tells people to run; and the README is
    // the only place that names YEASTAR_EMULATOR_MODE and the port together.
    const dir = path.resolve(__dirname, '..', '..');
    const buildImage = fs.readFileSync(path.join(dir, 'build-image.sh'), 'utf8');
    const compose = fs.readFileSync(path.join(dir, 'compose.yml'), 'utf8');
    const readme = fs.readFileSync(path.join(dir, 'README.md'), 'utf8');
    expect(buildImage).toMatch(/PACKAGES=\([^)]*\byeastar\b/);
    expect(compose).toContain('4120:4120');
    expect(readme).toContain('@alga-psa/emulator-yeastar');
    // Action1 holds 4110, so pin the port to the yeastar row: a bare '4120'
    // would pass on a neighbour's port.
    expect(readme).toContain('`@alga-psa/emulator-yeastar` | 4120');
    expect(readme).toContain('http://localhost:4120');
    expect(readme).toContain('YEASTAR_EMULATOR_MODE=true');
  });
});
