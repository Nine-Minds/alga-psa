import { z } from 'zod';
import type { ControlRegistry } from '@alga-psa/emulator-host';
import type { YeastarEmulatorCore } from './core';

export function register(reg: ControlRegistry, core: YeastarEmulatorCore): void {
  // ---- Webhook Event Push (dials AlgaPSA) ----
  reg.action({
    name: 'configure',
    description: 'Point the emulated PBX at a tenant: app base URL, tenant slug, and the webhook signing secret',
    params: z.object({
      baseUrl: z.string().optional(),
      tenantSlug: z.string().optional(),
      signingSecret: z.string().optional(),
    }),
    run: (input) => core.configure(input),
  });

  reg.action({
    name: 'send-test-event',
    description: 'Send the PBX Test button payload ({"event":"test"}) with a valid X-Signature',
    run: () => core.sendTestEvent(),
  });

  reg.action({
    name: 'send-call-state',
    description: 'Send a signed 30011 Call Status Changed for one extension member (ALERT/RING/ANSWER/BYE)',
    params: z.object({
      callId: z.string().optional(),
      extension: z.string(),
      memberStatus: z.string(),
      callerNumber: z.string().optional(),
      callerName: z.string().optional(),
    }),
    run: (input) => core.sendCallState(input),
  });

  reg.action({
    name: 'send-call-end',
    description: 'Send a signed 30012 Call End Details, optionally naming a recording file',
    params: z.object({
      callId: z.string().optional(),
      type: z.enum(['inbound', 'outbound', 'internal']).optional(),
      status: z.string().optional(),
      callFrom: z.string(),
      callTo: z.string(),
      callDuration: z.number().int().nonnegative().optional(),
      talkDuration: z.number().int().nonnegative().optional(),
      timeStart: z.string().optional(),
      recording: z.string().optional(),
    }),
    run: (input) => core.sendCallEnd(input),
  });

  // ---- PBX seeds ----
  reg.seeder({
    name: 'pbx-app',
    description: 'An API application the PBX accepts at POST openapi/v1.0/get_token',
    params: z.object({ clientId: z.string(), clientSecret: z.string() }),
    run: (input) => core.seedApp(input),
  });

  reg.seeder({
    name: 'extension',
    description: 'An extension listed by GET openapi/v1.0/extension/list',
    params: z.object({
      number: z.string(),
      email: z.string().optional(),
      callerIdName: z.string().optional(),
      status: z.string().optional(),
    }),
    run: (input) => core.seedExtension(input),
  });

  reg.seeder({
    name: 'recording',
    description: 'A call recording file; bytesBase64 sets what the download URL streams',
    params: z.object({
      file: z.string(),
      callId: z.string().optional(),
      timeStart: z.string().optional(),
      bytesBase64: z.string().optional(),
    }),
    run: (input) => core.seedRecording(input),
  });

  // ---- Faults ----
  reg.fault({
    name: 'token-invalid',
    description: 'get_token and refresh_token answer errcode 10003 while armed (issued tokens keep working)',
    arm: () => {
      core.tokenInvalid = true;
    },
    disarm: () => {
      core.tokenInvalid = false;
    },
  });

  // ---- State views ----
  reg.stateView({
    name: 'config',
    description: 'The configured push target (signing secret masked)',
    get: () => core.redactedTarget(),
  });

  reg.stateView({
    name: 'exchanges',
    description: 'Every event the PBX pushed, with its signature and the app response status',
    get: () => core.exchanges,
  });

  reg.stateView({
    name: 'extensions',
    description: 'Seeded extensions as extension/list returns them',
    get: () => [...core.extensions.values()],
  });

  reg.stateView({
    name: 'recordings',
    description: 'Seeded recordings (metadata only)',
    get: () => [...core.recordings.values()],
  });

  reg.stateView({
    name: 'tokens',
    description: 'Issued tokens (masked) with the valid count, which the PBX caps at eight',
    get: () => core.redactedTokens(),
  });

  reg.stateView({
    name: 'dials',
    description: 'Every call/dial the PBX received, with caller extension and callee',
    get: () => core.dials,
  });
}
