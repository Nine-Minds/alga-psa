/**
 * SLA correction records (ee/docs/plans/2026-11-17-sla-correction-accountability, F002).
 *
 * A correction changes what a ticket's SLA record says happened (for example a
 * resolution marked breached that was in fact met). The record written here is
 * what lets a technician later see why an earlier breach alert and the present
 * outcome differ: who corrected it, when, why, and the values before and after.
 *
 * Guarantees:
 * - **Atomic with the ticket update.** `recordSlaCorrection` only accepts the
 *   caller's open transaction and never opens its own, so the record commits or
 *   rolls back together with the ticket change it describes.
 * - **Once per operation.** The caller supplies a stable operation identifier.
 *   A unique index on `(tenant, ticket_id, operation_id)` makes a retry a no-op
 *   in the database; a retry that carries different content is refused instead
 *   of being silently dropped.
 * - **Append-only.** This module inserts and reads. It has no update or delete
 *   path; a wrong correction is fixed by recording another correction.
 * - **Only correction data.** The record holds the actor, reason, phase and the
 *   before/after SLA values of that phase. Nothing else about the ticket.
 *
 * Authorization is the caller's job: run `authorizeTicketSlaCorrection`
 * (`@alga-psa/authorization/slaCorrectionAuthorization`) in the same
 * transaction before changing the ticket and recording the correction.
 *
 * Rows live in `sla_audit_log` beside the SLA events they explain, so the
 * existing tenant scoping, tenant deletion and detach-on-ticket-delete rules
 * already cover them.
 */

import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';

export const SLA_CORRECTION_EVENT_TYPE = 'sla_corrected';

export const SLA_CORRECTION_PHASES = ['response', 'resolution'] as const;
export type SlaCorrectionPhase = (typeof SLA_CORRECTION_PHASES)[number];

/**
 * The SLA values of one phase a correction may change, named after the ticket
 * columns without their `sla_<phase>_` prefix:
 * `met` (sla_<phase>_met), `at` (sla_<phase>_at), `due_at` (sla_<phase>_due_at).
 */
export const SLA_CORRECTION_VALUE_KEYS = ['met', 'at', 'due_at'] as const;
export type SlaCorrectionValueKey = (typeof SLA_CORRECTION_VALUE_KEYS)[number];

export interface SlaCorrectionValues {
  /** Whether the phase's SLA was met. */
  met?: boolean | null;
  /** When the phase was fulfilled (ISO 8601). */
  at?: string | null;
  /** When the phase was due (ISO 8601). */
  due_at?: string | null;
}

export const SLA_CORRECTION_REASON_MAX_LENGTH = 2000;
export const SLA_CORRECTION_OPERATION_ID_MAX_LENGTH = 128;
const OPERATION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;

export interface RecordSlaCorrectionInput {
  tenant: string;
  ticketId: string;
  /** Stable identifier of the correction operation; the same value on every retry. */
  operationId: string;
  /** The user making the correction. */
  actorUserId: string;
  phase: SlaCorrectionPhase;
  reason: string;
  /** The phase's SLA values before the correction. */
  prior: SlaCorrectionValues;
  /** The phase's SLA values after the correction. Same keys as `prior`. */
  corrected: SlaCorrectionValues;
}

export interface RecordSlaCorrectionResult {
  logId: string;
  /** False when this operation was already recorded and the call was a retry. */
  created: boolean;
  recordedAt: string;
}

export interface SlaCorrectionRecord {
  logId: string;
  ticketId: string;
  operationId: string;
  actorUserId: string | null;
  phase: SlaCorrectionPhase;
  reason: string;
  prior: SlaCorrectionValues;
  corrected: SlaCorrectionValues;
  recordedAt: string;
}

/** A retry reused an operation identifier with different content. */
export class SlaCorrectionOperationConflictError extends Error {
  constructor(operationId: string) {
    super(`SLA correction operation ${operationId} was already recorded with different content`);
    this.name = 'SlaCorrectionOperationConflictError';
  }
}

function normalizeInstant(value: unknown, field: string): string | null {
  if (value === null) return null;
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`SLA correction ${field} must be an ISO 8601 timestamp or null`);
  }
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(`SLA correction ${field} must be an ISO 8601 timestamp or null`);
  }
  return parsed.toISOString();
}

function normalizeValues(values: unknown, side: 'prior' | 'corrected'): SlaCorrectionValues {
  if (!values || typeof values !== 'object' || Array.isArray(values)) {
    throw new Error(`SLA correction ${side} values are required`);
  }
  const source = values as Record<string, unknown>;
  const unknownKey = Object.keys(source).find(
    (key) => !(SLA_CORRECTION_VALUE_KEYS as readonly string[]).includes(key),
  );
  if (unknownKey) {
    throw new Error(
      `SLA correction ${side} values may only carry ${SLA_CORRECTION_VALUE_KEYS.join(', ')}; got "${unknownKey}"`,
    );
  }

  // Keys are written in a fixed order so equal content always serializes equally.
  const normalized: SlaCorrectionValues = {};
  if (source.met !== undefined) {
    if (source.met !== null && typeof source.met !== 'boolean') {
      throw new Error(`SLA correction ${side}.met must be a boolean or null`);
    }
    normalized.met = source.met as boolean | null;
  }
  if (source.at !== undefined) normalized.at = normalizeInstant(source.at, `${side}.at`);
  if (source.due_at !== undefined) normalized.due_at = normalizeInstant(source.due_at, `${side}.due_at`);
  return normalized;
}

interface NormalizedCorrection {
  tenant: string;
  ticketId: string;
  operationId: string;
  actorUserId: string;
  phase: SlaCorrectionPhase;
  reason: string;
  prior: SlaCorrectionValues;
  corrected: SlaCorrectionValues;
}

function normalizeInput(input: RecordSlaCorrectionInput): NormalizedCorrection {
  if (!input.tenant) throw new Error('recordSlaCorrection requires an explicit tenant');
  if (!input.ticketId) throw new Error('recordSlaCorrection requires a ticketId');
  if (!input.actorUserId) throw new Error('recordSlaCorrection requires the acting user');

  const operationId = typeof input.operationId === 'string' ? input.operationId.trim() : '';
  if (
    !operationId
    || operationId.length > SLA_CORRECTION_OPERATION_ID_MAX_LENGTH
    || !OPERATION_ID_PATTERN.test(operationId)
  ) {
    throw new Error(
      `recordSlaCorrection requires a stable operationId (1-${SLA_CORRECTION_OPERATION_ID_MAX_LENGTH} characters: letters, digits, ".", "_", ":" or "-")`,
    );
  }

  if (!(SLA_CORRECTION_PHASES as readonly string[]).includes(input.phase)) {
    throw new Error(`SLA correction phase must be one of ${SLA_CORRECTION_PHASES.join(', ')}`);
  }

  const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
  if (!reason) throw new Error('SLA correction requires a reason');
  if (reason.length > SLA_CORRECTION_REASON_MAX_LENGTH) {
    throw new Error(`SLA correction reason must be at most ${SLA_CORRECTION_REASON_MAX_LENGTH} characters`);
  }

  const prior = normalizeValues(input.prior, 'prior');
  const corrected = normalizeValues(input.corrected, 'corrected');
  const priorKeys = Object.keys(prior);
  const correctedKeys = Object.keys(corrected);
  if (priorKeys.length === 0) throw new Error('SLA correction must name at least one value');
  if (priorKeys.length !== correctedKeys.length || priorKeys.some((key) => !correctedKeys.includes(key))) {
    throw new Error('SLA correction prior and corrected values must name the same fields');
  }
  const changed = (priorKeys as SlaCorrectionValueKey[]).some((key) => prior[key] !== corrected[key]);
  if (!changed) throw new Error('SLA correction must change at least one value');

  return {
    tenant: input.tenant,
    ticketId: input.ticketId,
    operationId,
    actorUserId: input.actorUserId,
    phase: input.phase,
    reason,
    prior,
    corrected,
  };
}

function toIso(value: unknown): string {
  return value instanceof Date ? value.toISOString() : String(value);
}

function parseEventData(value: unknown): Record<string, unknown> {
  if (!value) return {};
  if (typeof value === 'string') return JSON.parse(value) as Record<string, unknown>;
  return value as Record<string, unknown>;
}

function sameContent(stored: SlaCorrectionRecord, incoming: NormalizedCorrection): boolean {
  return stored.actorUserId === incoming.actorUserId
    && stored.phase === incoming.phase
    && stored.reason === incoming.reason
    && JSON.stringify(stored.prior) === JSON.stringify(incoming.prior)
    && JSON.stringify(stored.corrected) === JSON.stringify(incoming.corrected);
}

/** Build a correction record from an `sla_audit_log` row; null when the row is not a well-formed correction. */
export function slaCorrectionFromAuditRow(row: Record<string, unknown>): SlaCorrectionRecord | null {
  if (row.event_type !== SLA_CORRECTION_EVENT_TYPE) return null;
  const data = parseEventData(row.event_data);
  const phase = data.phase;
  if (typeof phase !== 'string' || !(SLA_CORRECTION_PHASES as readonly string[]).includes(phase)) return null;
  return {
    logId: row.log_id as string,
    ticketId: row.ticket_id as string,
    operationId: (row.operation_id as string | null) ?? '',
    actorUserId: (row.triggered_by as string | null) ?? null,
    phase: phase as SlaCorrectionPhase,
    reason: typeof data.reason === 'string' ? data.reason : '',
    prior: normalizeStoredValues(data.prior),
    corrected: normalizeStoredValues(data.corrected),
    recordedAt: toIso(row.created_at),
  };
}

function normalizeStoredValues(values: unknown): SlaCorrectionValues {
  const source = (values && typeof values === 'object' ? values : {}) as Record<string, unknown>;
  // Same fixed key order as normalizeValues so stored and incoming content compare equal.
  const stored: SlaCorrectionValues = {};
  if (source.met !== undefined) stored.met = source.met as boolean | null;
  if (source.at !== undefined) stored.at = source.at as string | null;
  if (source.due_at !== undefined) stored.due_at = source.due_at as string | null;
  return stored;
}

/**
 * Append one SLA correction record inside the caller's transaction.
 *
 * @param trx The open transaction that also carries the ticket update. A plain
 *            connection is refused: the record must not be able to commit
 *            without the ticket change, or the other way round.
 * @returns the record's id, and `created: false` when the same operation was
 *          already recorded (a retry) and nothing was written.
 * @throws SlaCorrectionOperationConflictError when the operation identifier was
 *         already used on this ticket with different content.
 */
export async function recordSlaCorrection(
  trx: Knex.Transaction,
  input: RecordSlaCorrectionInput,
): Promise<RecordSlaCorrectionResult> {
  if (!trx || !trx.isTransaction) {
    throw new Error('recordSlaCorrection must run inside the ticket update transaction');
  }
  const correction = normalizeInput(input);
  const scoped = tenantDb(trx, correction.tenant);

  // ON CONFLICT DO NOTHING (not a caught unique violation) keeps the caller's
  // transaction usable when the operation was already recorded.
  const inserted = await scoped.table('sla_audit_log')
    .insert({
      tenant: correction.tenant,
      ticket_id: correction.ticketId,
      event_type: SLA_CORRECTION_EVENT_TYPE,
      event_data: JSON.stringify({
        phase: correction.phase,
        reason: correction.reason,
        prior: correction.prior,
        corrected: correction.corrected,
      }),
      triggered_by: correction.actorUserId,
      operation_id: correction.operationId,
      // Statement time, not transaction start: two corrections in one transaction keep their order.
      created_at: trx.raw('clock_timestamp()'),
    })
    .onConflict(trx.raw('(tenant, ticket_id, operation_id) WHERE operation_id IS NOT NULL'))
    .ignore()
    .returning(['log_id', 'created_at']);

  const row = inserted[0] as { log_id: string; created_at: Date | string } | undefined;
  if (row) {
    return { logId: row.log_id, created: true, recordedAt: toIso(row.created_at) };
  }

  const existing = await scoped.table('sla_audit_log')
    .where({ ticket_id: correction.ticketId, operation_id: correction.operationId })
    .first();
  const stored = existing ? slaCorrectionFromAuditRow(existing as Record<string, unknown>) : null;
  if (!stored || !sameContent(stored, correction)) {
    throw new SlaCorrectionOperationConflictError(correction.operationId);
  }
  return { logId: stored.logId, created: false, recordedAt: stored.recordedAt };
}

/** The correction records of one ticket, oldest first. */
export async function readSlaCorrections(
  conn: Knex | Knex.Transaction,
  tenant: string,
  ticketId: string,
): Promise<SlaCorrectionRecord[]> {
  if (!tenant) throw new Error('readSlaCorrections requires tenant');
  if (!ticketId) throw new Error('readSlaCorrections requires ticketId');
  const rows = (await tenantDb(conn, tenant).table('sla_audit_log')
    .where({ ticket_id: ticketId, event_type: SLA_CORRECTION_EVENT_TYPE })
    .orderBy([
      { column: 'created_at', order: 'asc' },
      { column: 'log_id', order: 'asc' },
    ])) as Array<Record<string, unknown>>;
  return rows
    .map((row) => slaCorrectionFromAuditRow(row))
    .filter((record): record is SlaCorrectionRecord => record !== null);
}
