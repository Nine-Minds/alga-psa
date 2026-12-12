import {
  ALGAPAY_FINANCIAL_EVENT_TYPES,
  ALGAPAY_SUPPORTED_FINANCIAL_SCHEMA_VERSIONS,
  formatEventCursor,
} from './constants';
import type { AlgaPayEventEnvelope } from './schemas';

const KNOWN_FINANCIAL_TYPE_SET = new Set<string>(ALGAPAY_FINANCIAL_EVENT_TYPES);
const FINANCIAL_EVENT_PREFIXES = ['payment.', 'refund.', 'dispute.', 'payout.'] as const;

export function isFinancialEventType(type: string): boolean {
  if (KNOWN_FINANCIAL_TYPE_SET.has(type)) return true;
  return FINANCIAL_EVENT_PREFIXES.some((prefix) => type.startsWith(prefix));
}

export type EventStreamAnomaly =
  | {
      kind: 'sequence_gap';
      event: AlgaPayEventEnvelope;
      expectedSequence: number;
      actualSequence: number;
    }
  | {
      kind: 'out_of_order';
      event: AlgaPayEventEnvelope;
      expectedSequence: number;
      actualSequence: number;
    }
  | {
      kind: 'unknown_financial_schema_version';
      event: AlgaPayEventEnvelope;
      schemaVersion: string;
    };

export interface EvaluateEventBatchOptions {
  /** Last contiguously applied sequence (0 before any event is processed). */
  lastSequence: number;
  /** Event IDs already applied locally. */
  seenEventIds: ReadonlySet<string>;
  /** Supported schema versions for financial events (defaults to ["1.0"]). */
  supportedFinancialSchemaVersions?: ReadonlySet<string>;
}

export interface EventBatchEvaluationResult {
  action: 'continue' | 'stop_and_snapshot_repair';
  accepted: AlgaPayEventEnvelope[];
  duplicates: AlgaPayEventEnvelope[];
  anomalies: EventStreamAnomaly[];
  lastAcceptedSequence: number;
  nextCursor: string;
}

/**
 * Pure evaluator for an ordered page of AlgaPay events.
 *
 * Enforces CONTRACT.md recovery semantics:
 * - Already-seen event_ids are classified as duplicates and skipped safely.
 * - Unknown financial schema_versions stop processing immediately and signal snapshot repair.
 * - Sequence gaps or out-of-order sequences stop advancing the cursor and signal snapshot repair.
 */
export function evaluateEventBatch(
  events: readonly AlgaPayEventEnvelope[],
  options: EvaluateEventBatchOptions,
): EventBatchEvaluationResult {
  if (!Number.isInteger(options.lastSequence) || options.lastSequence < 0) {
    throw new RangeError(`lastSequence must be a non-negative integer, got ${String(options.lastSequence)}`);
  }

  const supportedVersions =
    options.supportedFinancialSchemaVersions ?? new Set(ALGAPAY_SUPPORTED_FINANCIAL_SCHEMA_VERSIONS);
  const seen = new Set(options.seenEventIds);

  const accepted: AlgaPayEventEnvelope[] = [];
  const duplicates: AlgaPayEventEnvelope[] = [];
  const anomalies: EventStreamAnomaly[] = [];
  let currentSequence = options.lastSequence;

  for (const event of events) {
    if (seen.has(event.event_id)) {
      duplicates.push(event);
      continue;
    }

    if (isFinancialEventType(event.type) && !supportedVersions.has(event.schema_version)) {
      anomalies.push({
        kind: 'unknown_financial_schema_version',
        event,
        schemaVersion: event.schema_version,
      });
      break;
    }

    const expectedSequence = currentSequence + 1;
    if (event.sequence > expectedSequence) {
      anomalies.push({
        kind: 'sequence_gap',
        event,
        expectedSequence,
        actualSequence: event.sequence,
      });
      break;
    }

    if (event.sequence < expectedSequence) {
      anomalies.push({
        kind: 'out_of_order',
        event,
        expectedSequence,
        actualSequence: event.sequence,
      });
      break;
    }

    accepted.push(event);
    seen.add(event.event_id);
    currentSequence = event.sequence;
  }

  return {
    action: anomalies.length > 0 ? 'stop_and_snapshot_repair' : 'continue',
    accepted,
    duplicates,
    anomalies,
    lastAcceptedSequence: currentSequence,
    nextCursor: formatEventCursor(currentSequence),
  };
}
