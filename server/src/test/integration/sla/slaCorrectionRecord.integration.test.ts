/**
 * SLA correction accountability, T002 (ee/docs/plans/2026-11-17-sla-correction-accountability).
 *
 * The correction record is written once per operation and only together with the ticket update:
 * a retry leaves one entry, and a failed transaction leaves none. Real database, nothing mocked.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { createRequire } from 'node:module';
import { createTestDbConnection } from '../../../../test-utils/dbConfig';
import {
  SLA_CORRECTION_EVENT_TYPE,
  SlaCorrectionOperationConflictError,
  readSlaCorrections,
  recordSlaCorrection,
  type RecordSlaCorrectionInput,
} from '@alga-psa/shared/lib/sla/slaCorrections';
import {
  cleanupTenant,
  createSlaCorrectionFixture,
  insertSlaTicket,
  type SlaCorrectionFixture,
} from './helpers/slaCorrectionFixture';

const require = createRequire(import.meta.url);
const operationIdMigration = require('../../../../migrations/20261201000100_add_sla_audit_log_operation_id.cjs');

const HOOK_TIMEOUT = 240_000;
const DUE_AT = '2026-11-20T10:00:00.000Z';
const RESOLVED_AT = '2026-11-20T11:30:00.000Z';
const CORRECTED_AT = '2026-11-20T09:45:00.000Z';

describe('SLA correction record: once per operation, atomic with the ticket update', () => {
  let db: Knex;
  let fixture: SlaCorrectionFixture;
  let other: SlaCorrectionFixture;

  const correctionRows = (ticketId: string, tenant = fixture.tenant) =>
    db('sla_audit_log').where({ tenant, ticket_id: ticketId, event_type: SLA_CORRECTION_EVENT_TYPE });
  const correctionCount = async (ticketId: string) => (await correctionRows(ticketId)).length;

  function correction(ticketId: string, overrides: Partial<RecordSlaCorrectionInput> = {}): RecordSlaCorrectionInput {
    return {
      tenant: fixture.tenant,
      ticketId,
      operationId: `op-${uuidv4()}`,
      actorUserId: fixture.managerId,
      phase: 'resolution',
      reason: 'Customer confirmed the fix before the deadline; the close was logged late.',
      prior: { met: false, at: RESOLVED_AT },
      corrected: { met: true, at: CORRECTED_AT },
      ...overrides,
    };
  }

  const breachedTicket = (label: string) => insertSlaTicket(db, fixture, label, {
    sla_resolution_due_at: DUE_AT, sla_resolution_at: RESOLVED_AT, sla_resolution_met: false,
  });

  beforeAll(async () => {
    db = await createTestDbConnection();
    fixture = await createSlaCorrectionFixture(db, 'SLA correction record');
    other = await createSlaCorrectionFixture(db, 'SLA correction record other');
  }, HOOK_TIMEOUT);

  afterAll(async () => {
    if (!db) return;
    for (const tenant of [fixture?.tenant, other?.tenant].filter(Boolean) as string[]) await cleanupTenant(db, tenant);
    await db.destroy();
  }, HOOK_TIMEOUT);

  it('the migration added a nullable operation_id and a unique index scoped to tenant and ticket', async () => {
    const column = (await db('sla_audit_log').columnInfo()).operation_id;
    expect(column).toMatchObject({ nullable: true, type: 'character varying' });

    const { rows } = await db.raw(
      `SELECT indexdef FROM pg_indexes WHERE tablename = 'sla_audit_log' AND indexname = 'sla_audit_log_ticket_operation_uq'`,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].indexdef).toMatch(/UNIQUE INDEX/);
    expect(rows[0].indexdef).toMatch(/\(tenant, ticket_id, operation_id\)/);
    expect(rows[0].indexdef).toMatch(/WHERE \(operation_id IS NOT NULL\)/);
  });

  it('records the actor, reason, phase, time and before/after values with the ticket update', async () => {
    const ticketId = await breachedTicket('RECORD');
    const input = correction(ticketId);
    const before = Date.now();

    const result = await db.transaction(async (trx) => {
      await trx('tickets').where({ tenant: fixture.tenant, ticket_id: ticketId })
        .update({ sla_resolution_met: true, sla_resolution_at: CORRECTED_AT });
      return recordSlaCorrection(trx, input);
    });
    expect(result.created).toBe(true);

    const rows = await correctionRows(ticketId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      log_id: result.logId,
      triggered_by: fixture.managerId,
      operation_id: input.operationId,
      event_data: {
        phase: 'resolution',
        reason: input.reason,
        prior: { met: false, at: RESOLVED_AT },
        corrected: { met: true, at: CORRECTED_AT },
      },
    });
    // Only correction data is captured.
    expect(Object.keys(rows[0].event_data).sort()).toEqual(['corrected', 'phase', 'prior', 'reason']);
    expect(new Date(rows[0].created_at).getTime()).toBeGreaterThanOrEqual(before - 5_000);

    const ticket = await db('tickets').where({ tenant: fixture.tenant, ticket_id: ticketId }).first();
    expect(ticket.sla_resolution_met).toBe(true);

    expect(await readSlaCorrections(db, fixture.tenant, ticketId)).toEqual([{
      logId: result.logId,
      ticketId,
      operationId: input.operationId,
      actorUserId: fixture.managerId,
      phase: 'resolution',
      reason: input.reason,
      prior: { met: false, at: RESOLVED_AT },
      corrected: { met: true, at: CORRECTED_AT },
      recordedAt: result.recordedAt,
    }]);
  });

  it('retrying the same correction within ticket scope leaves one entry', async () => {
    const ticketId = await breachedTicket('RETRY');
    const input = correction(ticketId);

    const first = await db.transaction((trx) => recordSlaCorrection(trx, input));
    const retry = await db.transaction((trx) => recordSlaCorrection(trx, { ...input }));
    const thirdAttempt = await db.transaction((trx) => recordSlaCorrection(trx, { ...input, reason: `  ${input.reason}  ` }));

    expect(first.created).toBe(true);
    expect(retry).toEqual({ logId: first.logId, created: false, recordedAt: first.recordedAt });
    expect(thirdAttempt.created).toBe(false);
    expect(await correctionCount(ticketId)).toBe(1);
  });

  it('concurrent retries of one operation leave one entry', async () => {
    const ticketId = await breachedTicket('RACE');
    const input = correction(ticketId);

    const results = await Promise.all(
      Array.from({ length: 6 }, () => db.transaction((trx) => recordSlaCorrection(trx, input))),
    );

    expect(results.filter((result) => result.created)).toHaveLength(1);
    expect(new Set(results.map((result) => result.logId)).size).toBe(1);
    expect(await correctionCount(ticketId)).toBe(1);
  });

  it('refuses a retry that reuses the operation with different content, and keeps the transaction usable', async () => {
    const ticketId = await breachedTicket('CONFLICT');
    const input = correction(ticketId);
    await db.transaction((trx) => recordSlaCorrection(trx, input));

    await db.transaction(async (trx) => {
      await expect(recordSlaCorrection(trx, { ...input, reason: 'A different story' }))
        .rejects.toBeInstanceOf(SlaCorrectionOperationConflictError);
      await expect(recordSlaCorrection(trx, { ...input, actorUserId: fixture.secondManagerId }))
        .rejects.toBeInstanceOf(SlaCorrectionOperationConflictError);
      await expect(recordSlaCorrection(trx, { ...input, corrected: { met: true, at: DUE_AT } }))
        .rejects.toBeInstanceOf(SlaCorrectionOperationConflictError);
      // The refusal did not abort the caller's transaction.
      expect(await trx('tickets').where({ tenant: fixture.tenant, ticket_id: ticketId }).first('ticket_id')).toBeTruthy();
    });

    const rows = await correctionRows(ticketId);
    expect(rows).toHaveLength(1);
    expect(rows[0].event_data.reason).toBe(input.reason);
  });

  it('the operation identifier is scoped to the ticket: another ticket records its own entry', async () => {
    const first = await breachedTicket('SCOPE-A');
    const second = await breachedTicket('SCOPE-B');
    const operationId = `op-${uuidv4()}`;

    const a = await db.transaction((trx) => recordSlaCorrection(trx, correction(first, { operationId })));
    const b = await db.transaction((trx) => recordSlaCorrection(trx, correction(second, { operationId })));

    expect(a.created).toBe(true);
    expect(b.created).toBe(true);
    expect(await correctionCount(first)).toBe(1);
    expect(await correctionCount(second)).toBe(1);
  });

  it('a failed transaction leaves no entry and no ticket change', async () => {
    const ticketId = await breachedTicket('ROLLBACK');
    const input = correction(ticketId);

    await expect(db.transaction(async (trx) => {
      await trx('tickets').where({ tenant: fixture.tenant, ticket_id: ticketId })
        .update({ sla_resolution_met: true, sla_resolution_at: CORRECTED_AT });
      const result = await recordSlaCorrection(trx, input);
      expect(result.created).toBe(true);
      throw new Error('simulated failure after the correction was recorded');
    })).rejects.toThrow('simulated failure');

    expect(await correctionCount(ticketId)).toBe(0);
    const ticket = await db('tickets').where({ tenant: fixture.tenant, ticket_id: ticketId }).first();
    expect(ticket.sla_resolution_met).toBe(false);
    expect(new Date(ticket.sla_resolution_at).toISOString()).toBe(RESOLVED_AT);

    // The rolled-back operation can be retried and records once.
    const retry = await db.transaction((trx) => recordSlaCorrection(trx, input));
    expect(retry.created).toBe(true);
    expect(await correctionCount(ticketId)).toBe(1);
  });

  it('refuses to write outside a transaction', async () => {
    const ticketId = await breachedTicket('NOTRX');
    await expect(recordSlaCorrection(db as unknown as Knex.Transaction, correction(ticketId)))
      .rejects.toThrow('must run inside the ticket update transaction');
    expect(await correctionCount(ticketId)).toBe(0);
  });

  it('rejects incomplete or irrelevant correction data before writing', async () => {
    const ticketId = await breachedTicket('INVALID');
    const attempt = (overrides: Record<string, unknown>) =>
      db.transaction((trx) => recordSlaCorrection(trx, correction(ticketId, overrides as Partial<RecordSlaCorrectionInput>)));

    await expect(attempt({ reason: '   ' })).rejects.toThrow('requires a reason');
    await expect(attempt({ operationId: '' })).rejects.toThrow('stable operationId');
    await expect(attempt({ operationId: 'has spaces' })).rejects.toThrow('stable operationId');
    await expect(attempt({ phase: 'billing' })).rejects.toThrow('phase must be one of');
    await expect(attempt({ actorUserId: '' })).rejects.toThrow('acting user');
    await expect(attempt({ prior: { met: false, title: 'Printer down' }, corrected: { met: true } }))
      .rejects.toThrow('may only carry');
    await expect(attempt({ prior: { met: false }, corrected: { met: true, at: CORRECTED_AT } }))
      .rejects.toThrow('same fields');
    await expect(attempt({ prior: { met: true }, corrected: { met: true } })).rejects.toThrow('change at least one value');
    await expect(attempt({ prior: { at: 'yesterday' }, corrected: { at: CORRECTED_AT } })).rejects.toThrow('ISO 8601');

    expect(await correctionCount(ticketId)).toBe(0);
  });

  it('cannot be recorded against a ticket of another tenant', async () => {
    const foreignTicket = await insertSlaTicket(db, other, 'FOREIGN');
    await expect(db.transaction((trx) => recordSlaCorrection(trx, correction(foreignTicket)))).rejects.toThrow();
    expect(await db('sla_audit_log').where({ ticket_id: foreignTicket })).toHaveLength(0);
  });

  it('the migration is re-runnable and its down removes only what it added', async () => {
    const ticketId = await breachedTicket('MIGRATION');
    await db.transaction((trx) => recordSlaCorrection(trx, correction(ticketId)));
    const indexExists = async () => (await db.raw(
      `SELECT 1 FROM pg_indexes WHERE tablename = 'sla_audit_log' AND indexname = 'sla_audit_log_ticket_operation_uq'`,
    )).rows.length === 1;

    await operationIdMigration.up(db);
    expect(await indexExists()).toBe(true);
    expect(await correctionCount(ticketId)).toBe(1);

    await operationIdMigration.down(db);
    expect(await db.schema.hasColumn('sla_audit_log', 'operation_id')).toBe(false);
    expect(await indexExists()).toBe(false);
    // The audit rows themselves survive the rollback.
    expect(await correctionCount(ticketId)).toBe(1);

    await operationIdMigration.up(db);
    expect(await db.schema.hasColumn('sla_audit_log', 'operation_id')).toBe(true);
    expect(await indexExists()).toBe(true);
  });
});
