import { EmulatorHost } from '@alga-psa/emulator-host';
import action1 from '../src/index';
import type { Action1EmulatorCore } from '../src/core';

export const CLIENT_ID = 'algasim-action1-client';
export const CLIENT_SECRET = 'algasim-action1-secret';
export const API = '/api/3.0';

export async function startAction1() {
  const host = new EmulatorHost({ emulators: [action1], controlPort: 0, ports: { action1: 0 } });
  const { controlPort, ports } = await host.start();
  const control = `http://127.0.0.1:${controlPort}`;
  const vendor = `http://127.0.0.1:${ports.action1}`;
  const call = async (kind: 'seed' | 'actions', name: string, params: unknown = {}) => {
    const response = await fetch(`${control}/control/action1/${kind}/${name}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(params),
    });
    const json = (await response.json()) as { ok: boolean; result?: any; error?: string };
    if (!json.ok) throw new Error(`${kind}/${name} failed: ${json.error}`);
    return json.result;
  };
  /** The documented client-credentials grant, JSON encoded. */
  const token = async (clientId = CLIENT_ID, clientSecret = CLIENT_SECRET) => {
    const response = await fetch(`${vendor}${API}/oauth2/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_id: clientId, client_secret: clientSecret }),
    });
    return { status: response.status, body: (await response.json()) as any };
  };
  return {
    host,
    control,
    vendor,
    core: host.instance('action1').core as Action1EmulatorCore,
    seed: (name: string, params?: unknown) => call('seed', name, params),
    action: (name: string, params?: unknown) => call('actions', name, params),
    token,
    bearer: async () => `Bearer ${(await token()).body.access_token as string}`,
    get: async (path: string, authorization: string) => {
      const response = await fetch(`${vendor}${API}${path}`, { headers: { authorization } });
      return { status: response.status, headers: response.headers, body: (await response.json()) as any };
    },
    post: async (path: string, authorization: string, payload: unknown = {}) => {
      const response = await fetch(`${vendor}${API}${path}`, {
        method: 'POST',
        headers: { authorization, 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      return { status: response.status, headers: response.headers, body: (await response.json()) as any };
    },
    arm: async (name: string, params: unknown = {}) => {
      const response = await fetch(`${control}/control/action1/faults/${name}/arm`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(params),
      });
      if (response.status !== 200) throw new Error(`arm ${name} failed: ${await response.text()}`);
    },
    disarm: async (name: string) => {
      await fetch(`${control}/control/action1/faults/${name}/disarm`, { method: 'POST' });
    },
    state: async (view: string) =>
      ((await (await fetch(`${control}/control/action1/state/${view}`)).json()) as { result: any }).result,
    reset: () => fetch(`${control}/control/action1/reset`, { method: 'POST' }),
  };
}
