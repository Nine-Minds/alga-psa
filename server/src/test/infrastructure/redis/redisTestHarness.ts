/**
 * Harness for the real-Redis connection suites (`vitest.redis.config.ts`).
 *
 * Every client the suite creates is tagged, so counting and killing never touch
 * other users of the same Redis. Traffic goes through a local TCP proxy, which
 * lets a test cut or stall the connection without changing Redis.
 */
import { readFileSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import knexFactory, { type Knex } from 'knex';

export const REDIS_TARGET = {
  host: process.env.REDIS_HOST || '127.0.0.1',
  port: Number(process.env.REDIS_PORT || 6379),
};

function secretFromRepo(name: string): string | undefined {
  try {
    return readFileSync(path.resolve(__dirname, '../../../../../secrets', name), 'utf8').trim();
  } catch {
    return undefined;
  }
}

export function redisPassword(): string | undefined {
  return process.env.REDIS_PASSWORD || secretFromRepo('redis_password');
}

export function createProxy() {
  const sockets = new Set<net.Socket>();
  let mode: 'forward' | 'down' | 'stall' = 'forward';
  const server = net.createServer((socket) => {
    socket.on('error', () => undefined);
    if (mode === 'down') {
      socket.destroy();
      return;
    }
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    // Accept the TCP connection but never answer, so the handshake hangs.
    if (mode === 'stall') {
      socket.resume(); // so the client's close is observed
      return;
    }
    const upstream = net.connect(REDIS_TARGET);
    upstream.on('error', () => socket.destroy());
    upstream.on('close', () => socket.destroy());
    socket.on('close', () => upstream.destroy());
    socket.pipe(upstream).pipe(socket);
  });
  const cut = () => sockets.forEach((socket) => socket.destroy());
  return {
    async listen(): Promise<number> {
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      return (server.address() as net.AddressInfo).port;
    },
    open: () => sockets.size,
    down() {
      mode = 'down';
      cut();
    },
    stall() {
      mode = 'stall';
    },
    restore() {
      mode = 'forward';
    },
    async close() {
      cut();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** A scratch database holding only the extension storage table. */
export async function createStorageDatabase(): Promise<{ knex: Knex; drop(): Promise<void> }> {
  const connection = {
    host: '127.0.0.1',
    port: 5432,
    user: 'postgres',
    password: secretFromRepo('postgres_password') || process.env.DB_PASSWORD_ADMIN,
  };
  const name = `redis_conn_test_${process.pid}_${Date.now()}`;
  const admin = knexFactory({ client: 'pg', connection: { ...connection, database: 'postgres' } });
  await admin.raw('CREATE DATABASE ??', [name]);
  const knex = knexFactory({ client: 'pg', connection: { ...connection, database: name } });
  await knex.raw(`
    CREATE TABLE extension_storage (
      extension_id uuid NOT NULL,
      tenant_id uuid NOT NULL,
      key text NOT NULL,
      value jsonb NOT NULL,
      expires_at timestamptz,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE (extension_id, tenant_id, key)
    )
  `);
  return {
    knex,
    async drop() {
      await knex.destroy();
      await admin.raw('DROP DATABASE ?? WITH (FORCE)', [name]);
      await admin.destroy();
    },
  };
}
