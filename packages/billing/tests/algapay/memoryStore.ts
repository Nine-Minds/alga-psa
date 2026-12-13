import { randomUUID } from 'node:crypto';
import type { AlgapayConnectionRow } from '@alga-psa/db';
import type { AlgaPayConnectionStore, AlgaPayConnectionTx } from '../../src/services/algapay/connectionStore';
import type { AlgaPaySecretStore } from '../../src/services/algapay/connectionService';

/** In-memory persistence port that records every DB write so tests can assert no secret reaches it. */
export function createMemoryStore(now: () => Date) {
  let rows = new Map<string, AlgapayConnectionRow>();
  const writes: unknown[] = [];
  let chain: Promise<unknown> = Promise.resolve();
  let seq = 0;

  const tx: AlgaPayConnectionTx = {
    async findLatest(tenant) {
      const mine = [...rows.values()].filter((r) => r.tenant === tenant);
      mine.sort((a, b) => (a.created_at.getTime() - b.created_at.getTime()) || 0);
      return mine.length ? mine[mine.length - 1] : null;
    },
    async findById(tenant, id) {
      const r = rows.get(id);
      return r && r.tenant === tenant ? r : null;
    },
    async insert(tenant, values) {
      const row: AlgapayConnectionRow = {
        tenant,
        connection_id: randomUUID(),
        terms_ref: null,
        last_sync_at: null,
        revoked_at: null,
        created_at: new Date(now().getTime() + seq++),
        updated_at: now(),
        ...values,
      };
      writes.push(JSON.parse(JSON.stringify(row)));
      rows.set(row.connection_id, row);
      return row;
    },
    async update(tenant, id, patch) {
      const r = rows.get(id);
      if (!r || r.tenant !== tenant) throw new Error('row not found');
      writes.push(JSON.parse(JSON.stringify(patch)));
      const next = { ...r, ...patch, updated_at: now() };
      rows.set(id, next);
      return next;
    },
  };

  const store: AlgaPayConnectionStore = {
    transaction(_tenant, fn) {
      const run = chain.then(async () => {
        const snapshot = new Map(rows);
        try {
          return await fn(tx);
        } catch (e) {
          rows = snapshot;
          throw e;
        }
      });
      chain = run.catch(() => undefined);
      return run;
    },
    async latest(tenant) {
      return tx.findLatest(tenant);
    },
  };
  return { store, writes, rows: () => [...rows.values()] };
}

export function createMemorySecrets() {
  const data = new Map<string, string>();
  const key = (t: string, n: string) => `${t}/${n}`;
  const secrets: AlgaPaySecretStore = {
    async get(t, n) {
      return data.get(key(t, n));
    },
    async set(t, n, v) {
      data.set(key(t, n), v);
    },
    async delete(t, n) {
      data.delete(key(t, n));
    },
  };
  return { secrets, data };
}
