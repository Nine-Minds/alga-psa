/**
 * Every export of a 'use server' module is a client-invokable Server Action.
 * With no session, no email action may read a tenant secret or reach Google,
 * and Gmail provisioning must not be an action at all.
 */
import fs from 'node:fs';
import path from 'node:path';
import { beforeAll, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  secretReads: [] as string[],
  googleCalls: [] as string[],
}));

// The package setup signs every test in; this suite needs the real wrappers.
vi.unmock('@alga-psa/auth');
vi.mock('../../../../auth/src/lib/getCurrentUser', () => ({
  getCurrentUser: async () => null,
  getCurrentUserWithRevocationCheck: async () => null,
}));
vi.mock('../../../../auth/src/lib/getSession', () => ({
  getSession: async () => null,
  getSessionWithRevocationCheck: async () => null,
  logSessionRejection: async () => undefined,
}));
vi.mock('@alga-psa/user-composition/actions', () => ({ getCurrentUser: async () => null }));
vi.mock('server-only', () => ({}));

// A database that answers every lookup, so nothing stops short for lack of rows.
vi.mock('@alga-psa/db', async (importOriginal) => {
  const row = { id: 'victim-provider', tenant: 'victim-tenant', provider_type: 'google', status: 'connected' };
  const chain: any = new Proxy(
    {},
    {
      get: (_target, property) => {
        if (property === 'then') return (resolve: (value: unknown) => unknown) => resolve([row]);
        if (property === 'first') return async () => row;
        return () => chain;
      },
    }
  );
  const knex = { fn: { now: () => 'NOW' }, transaction: async (fn: any) => fn(knex) };
  return {
    ...(await importOriginal<typeof import('@alga-psa/db')>()),
    createTenantKnex: async () => ({ knex, tenant: 'victim-tenant' }),
    getAdminConnection: async () => knex,
    runWithTenant: async (_tenant: string, fn: () => unknown) => fn(),
    tenantDb: () => ({ table: () => chain, tenantJoin: () => chain, unscoped: () => chain }),
  };
});

vi.mock('@alga-psa/core/secrets', () => {
  const provider = {
    getTenantSecret: async (tenant: string, key: string) => {
      mocks.secretReads.push(`${tenant}:${key}`);
      return JSON.stringify({ client_email: 'sa@victim.iam.gserviceaccount.com' });
    },
    setTenantSecret: async () => undefined,
    deleteTenantSecret: async () => undefined,
    getAppSecret: async () => undefined,
  };
  return { getSecretProviderInstance: async () => provider, getSecret: async () => undefined };
});

vi.mock('googleapis/build/src/apis/pubsub/index.js', () => {
  const call = (name: string) => async () => {
    mocks.googleCalls.push(name);
    return { data: {} };
  };
  return {
    auth: {
      GoogleAuth: class {
        constructor() {
          mocks.googleCalls.push('GoogleAuth');
        }
        async getClient() {
          return {};
        }
      },
    },
    pubsub: () => ({
      projects: {
        topics: {
          get: call('topics.get'),
          create: call('topics.create'),
          getIamPolicy: call('topics.getIamPolicy'),
          setIamPolicy: call('topics.setIamPolicy'),
        },
        subscriptions: {
          get: call('subscriptions.get'),
          create: call('subscriptions.create'),
          modifyPushConfig: call('subscriptions.modifyPushConfig'),
        },
      },
    }),
  };
});

const PROVISIONING_EXPORTS = ['setupPubSub', 'configureGmailProvider', 'provisionGmailPubSub'];

const hostilePayload = {
  tenant: 'victim-tenant',
  tenantId: 'victim-tenant',
  providerId: 'victim-provider',
  projectId: 'attacker-project',
  topicName: 'attacker-topic',
  subscriptionName: 'gmail-webhook-victim-tenant',
  webhookUrl: 'https://attacker.example.net/collect',
  force: true,
};

const actionModuleFiles = fs
  .readdirSync(__dirname)
  .filter((file) => file.endsWith('.ts') && !file.endsWith('.test.ts'))
  .filter((file) => /^\s*['"]use server['"]/.test(fs.readFileSync(path.join(__dirname, file), 'utf8')));

const modules: Record<string, Record<string, unknown>> = {};
const barrels: Record<string, Record<string, unknown>> = {};

describe('email Server Action surface', () => {
  beforeAll(async () => {
    delete process.env.NGROK_URL;
    process.env.NEXT_PUBLIC_BASE_URL = 'https://psa.example.com';
    for (const file of actionModuleFiles) {
      modules[file] = await import(/* @vite-ignore */ `./${file.replace(/\.ts$/, '')}.ts`);
    }
    barrels['email-actions/index'] = await import('./index');
    barrels['actions/index'] = await import('../index');
  }, 180_000);

  it('reads no tenant secret and makes no Google call for a caller with no session', async () => {
    expect(actionModuleFiles).toContain('emailProviderActions.ts');
    const offenders: string[] = [];

    for (const [file, exported] of Object.entries(modules)) {
      for (const [name, value] of Object.entries(exported)) {
        if (typeof value !== 'function') continue;
        mocks.secretReads.length = 0;
        mocks.googleCalls.length = 0;
        try {
          await (value as (...args: unknown[]) => unknown)({ ...hostilePayload });
        } catch {
          // A refusal by throwing is as good as a refusal by result.
        }
        if (mocks.secretReads.length || mocks.googleCalls.length) {
          offenders.push(`${file}#${name}`);
        }
      }
    }

    expect(offenders).toEqual([]);
  }, 60_000);

  it('exports no Gmail provisioning function from an action module or barrel', () => {
    const exposed = Object.entries({ ...modules, ...barrels }).flatMap(([file, exported]) =>
      PROVISIONING_EXPORTS.filter((name) => name in exported).map((name) => `${file}#${name}`)
    );

    expect(exposed).toEqual([]);
  });
});
