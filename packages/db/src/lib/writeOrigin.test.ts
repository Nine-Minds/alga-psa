import { describe, expect, it, vi } from 'vitest';

vi.mock('@alga-psa/core/logger', () => ({
  default: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));

import { registerAfterCommit, withTransaction } from '@alga-psa/db';
import {
  getWriteOrigin,
  runWithDefaultWriteOrigin,
  runWithWriteOrigin,
  withCurrentWriteOrigin,
} from './writeOrigin';

const webhook = { kind: 'inbound_webhook', id: 'hook-1' } as const;
const workflow = { kind: 'workflow', id: 'flow-1' } as const;

describe('write origin', () => {
  it('is unknown outside an entry point and restored after a nested one', async () => {
    expect(getWriteOrigin()).toBeUndefined();

    await runWithWriteOrigin(webhook, async () => {
      await runWithWriteOrigin(workflow, async () => {
        await Promise.resolve();
        expect(getWriteOrigin()).toEqual(workflow);
      });
      expect(getWriteOrigin()).toEqual(webhook);
    });

    expect(getWriteOrigin()).toBeUndefined();
  });

  it('applies a default only when no entry point set an origin', () => {
    expect(runWithDefaultWriteOrigin({ kind: 'ui' }, getWriteOrigin)).toEqual({ kind: 'ui' });
    expect(runWithWriteOrigin(webhook, () => runWithDefaultWriteOrigin({ kind: 'ui' }, getWriteOrigin))).toEqual(webhook);
  });

  it('adds the current origin to a payload, and leaves one recorded earlier alone', () => {
    const payload = { ticketId: 't' };
    expect(withCurrentWriteOrigin(payload)).toBe(payload);

    runWithWriteOrigin(workflow, () => {
      expect(withCurrentWriteOrigin(payload)).toEqual({ ticketId: 't', origin: workflow });
      expect(withCurrentWriteOrigin({ ticketId: 't', origin: webhook })).toEqual({ ticketId: 't', origin: webhook });
    });
  });

  it('runs an after-commit hook with the origin it was registered under', async () => {
    const trx = { commit: vi.fn(), rollback: vi.fn() } as any;
    const knex = { transaction: async (run: any) => { const result = await run(trx); await trx.commit(); return result; } } as any;
    const seen: unknown[] = [];

    // The transaction is opened, and committed, by a caller with another origin.
    await runWithWriteOrigin(workflow, () => withTransaction(knex, async (t) => {
      runWithWriteOrigin(webhook, () => registerAfterCommit(t, () => { seen.push(getWriteOrigin()); }));
      registerAfterCommit(t, () => { seen.push(getWriteOrigin()); });
    }));

    expect(seen).toEqual([webhook, workflow]);
  });
});
