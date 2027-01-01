import { createServer } from 'node:http';
import { once } from 'node:events';
import { createHmac } from 'node:crypto';
import { EmulatorHost } from '@alga-psa/emulator-host';
import { expect, it, vi } from 'vitest';
import { ZoomPhoneClient } from '../../../../ee/packages/zoom-phone/src/lib/client';
import { zoomTranscriptText } from '../../../../ee/packages/zoom-phone/src/lib/events';
import { zoomToken } from '../../../../ee/packages/zoom-phone/src/lib/token';
import { handleZoomWebhook } from '../../../../ee/packages/zoom-phone/src/lib/webhook';
import emulator, { credentials } from '../src';

it('T010 connects the adapter to the emulator, validates, signs events and serves protected media', async () => {
  const host = new EmulatorHost({ emulators: [emulator], controlPort: 0, ports: { 'zoom-phone': 0 } });
  const enqueue = vi.fn();
  const receiver = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const request = new Request('https://receiver.test', {
      method: 'POST', headers: req.headers as HeadersInit, body: Buffer.concat(chunks),
    });
    const result = await handleZoomWebhook(request, 'tenant', {
      secret: async () => credentials.webhookSecret, activeAccount: async () => credentials.accountId,
      resolveTenantSlug: async () => 'tenant', checkRateLimit: async () => ({ allowed: true }), enqueue,
    });
    res.writeHead(result.status);
    res.end(await result.text());
  });
  receiver.listen(0, '127.0.0.1');
  await once(receiver, 'listening');
  try {
    const { ports, controlPort } = await host.start();
    const url = `http://127.0.0.1:${(receiver.address() as { port: number }).port}/events`;
    const origin = `http://127.0.0.1:${ports['zoom-phone']}`;
    vi.stubEnv('ZOOM_PHONE_EMULATOR_URL', origin);
    const control = async (path: string, input: object) => {
      const response = await fetch(`http://127.0.0.1:${controlPort}/control/zoom-phone/${path}`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input),
      });
      expect(response.status).toBe(200);
      return (await response.json()).result;
    };
    const client = new ZoomPhoneClient(credentials);
    await expect(new ZoomPhoneClient({ ...credentials, clientSecret: 'invalid' }).testConnection()).rejects.toThrow('badCredentials');
    await client.testConnection();
    await control('seed/user', { extension: 123, email: 'agent@example.org' });
    expect(await client.users()).toEqual([{ extension_number: 123, email: 'agent@example.org' }]);
    const challenge = await control('actions/validate', { url, plainToken: 'challenge' });
    expect(JSON.parse(challenge.body)).toEqual({
      plainToken: 'challenge',
      encryptedToken: createHmac('sha256', credentials.webhookSecret).update('challenge').digest('hex'),
    });
    const element = { call_id: 'call', call_element_id: 'element', caller_did_number: '+12025550100' };
    const voicemail = { ...element, id: 'vm', download_url: origin + '/audio/vm' };
    await control('actions/send', { url, event: 'phone.callee_call_element_completed', object: { call_elements: [element] } });
    await control('actions/send', { url, event: 'phone.voicemail_received', object: voicemail });
    expect(enqueue).toHaveBeenCalledTimes(2);
    expect(await client.callElement('element')).toEqual(element);
    expect(await client.voicemail('vm')).toEqual(voicemail);
    expect((await fetch(voicemail.download_url)).status).toBe(401);
    expect((await client.download(voicemail.download_url)).toString('ascii', 0, 4)).toBe('RIFF');
    const transcript = origin + '/transcript/recording';
    const authorization = 'Bearer ' + await zoomToken(credentials);
    expect((await fetch(transcript, { headers: { authorization }, redirect: 'manual' })).status).toBe(302);
    expect(zoomTranscriptText((await client.download(transcript)).toString()))
      .toBe('[00:00:00] 101: Please call back.\n[00:00:01] Will do.');
  } finally {
    vi.unstubAllEnvs();
    receiver.close();
    await host.stop();
  }
});
