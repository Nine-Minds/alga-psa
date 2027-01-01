import type { ControlRegistry } from '@alga-psa/emulator-host';
import { z } from 'zod';
import type { ZoomPhoneCore } from './core';

export function register(registry: ControlRegistry, core: ZoomPhoneCore) {
  registry.seeder({
    name: 'user', description: 'Map a Zoom extension to an email address',
    params: z.object({ extension: z.number().int().positive(), email: z.string().email() }),
    run: ({ extension, email }) => { core.users.set(extension, email); },
  });
  registry.stateView({
    name: 'users', description: 'Zoom Phone extensions and emails',
    get: () => Object.fromEntries(core.users),
  });
  registry.action({
    name: 'validate', description: 'Send a signed endpoint validation challenge',
    params: z.object({ url: z.string().url(), plainToken: z.string().optional() }),
    run: ({ url, plainToken }) => core.send(url, 'endpoint.url_validation', { plainToken }),
  });
  registry.action({
    name: 'send', description: 'Send a signed Zoom Phone event with the supplied payload object',
    params: z.object({ url: z.string().url(), event: z.string().startsWith('phone.'), object: z.record(z.string(), z.unknown()) }),
    run: ({ url, event, object }) => core.send(url, event, object),
  });
}
