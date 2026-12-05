/**
 * Sync fingerprints for the Hudu two-way sync (Phase 3, pure).
 *
 * Two jobs:
 *
 * 1. ECHO SUPPRESSION. Every write stores a stable hash of the payload it
 *    applied. Before writing again in the opposite direction we compare the
 *    incoming payload's hash against that fingerprint: equal ⇒ the "change" is
 *    our own write coming back, so it is skipped. Without this a two-way sync
 *    ping-pongs one record forever, each side seeing the other's `updated_at`
 *    advance.
 *
 * 2. NEWEST-WINS. `resolveSyncWinner` compares each side's `updated_at` against
 *    the timestamps recorded at the last sync and reports which side actually
 *    moved. Both moved ⇒ a conflict the caller resolves with its configured
 *    winner.
 *
 * The hash is FNV-1a over the canonically-serialized payload: short, stable
 * across processes (no crypto import, no Node-version-specific digest) and only
 * ever compared for equality — never a security boundary.
 */

/**
 * Canonical JSON: object keys sorted so key order cannot change the hash, and
 * both `undefined` AND `null` entries dropped — "field absent" and "field
 * explicitly empty" describe the same record, and the push payload omits empty
 * values, so hashing them differently would make echo suppression miss.
 */
function canonicalize(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (Array.isArray(value)) return value.map(canonicalize);
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined && item !== null)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return Object.fromEntries(entries.map(([key, item]) => [key, canonicalize(item)]));
  }
  return value;
}

/** Stable 32-bit FNV-1a hash of a payload, hex-encoded. Equality use only. */
export function huduPayloadHash(payload: unknown): string {
  const text = JSON.stringify(canonicalize(payload));
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

export type HuduSyncWinner = 'none' | 'alga' | 'hudu' | 'conflict';

export interface ResolveSyncWinnerInput {
  /** Current `updated_at` on each side (ISO strings; nullish ⇒ "unknown, treat as unchanged"). */
  algaUpdatedAt?: string | Date | null;
  huduUpdatedAt?: string | Date | null;
  /** The same two values as recorded at the end of the last sync. */
  lastAlgaUpdatedAt?: string | null;
  lastHuduUpdatedAt?: string | null;
}

function toMillis(value: string | Date | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const date = value instanceof Date ? value : new Date(value);
  const millis = date.getTime();
  return Number.isNaN(millis) ? null : millis;
}

/**
 * Which side changed since the last sync. A never-synced pair (no recorded
 * timestamps) counts as "both unknown" and resolves by the newer `updated_at`,
 * which is the only honest answer on a first run.
 */
export function resolveSyncWinner(input: ResolveSyncWinnerInput): HuduSyncWinner {
  const alga = toMillis(input.algaUpdatedAt);
  const hudu = toMillis(input.huduUpdatedAt);
  const lastAlga = toMillis(input.lastAlgaUpdatedAt);
  const lastHudu = toMillis(input.lastHuduUpdatedAt);

  if (lastAlga === null && lastHudu === null) {
    if (alga === null && hudu === null) return 'none';
    if (hudu === null) return 'alga';
    if (alga === null) return 'hudu';
    if (alga === hudu) return 'none';
    return alga > hudu ? 'alga' : 'hudu';
  }

  const algaChanged = alga !== null && (lastAlga === null || alga > lastAlga);
  const huduChanged = hudu !== null && (lastHudu === null || hudu > lastHudu);

  if (algaChanged && huduChanged) return 'conflict';
  if (algaChanged) return 'alga';
  if (huduChanged) return 'hudu';
  return 'none';
}

/** The fingerprint fields every mapping metadata blob carries. */
export interface HuduSyncFingerprintMetadata {
  last_pull_hash?: string | null;
  last_push_hash?: string | null;
  hudu_updated_at?: string | null;
  alga_updated_at?: string | null;
}

/**
 * The "as of the last sync" half of a winner decision, read from a mapping row.
 *
 * A link that has never actually SYNCED — no fingerprint stamped in either
 * direction — has no history to compare against, so both recorded timestamps
 * are reported as unknown and resolveSyncWinner falls back to newest-wins on
 * the live pair. That is the only honest answer for a first link, and the plan
 * promises it.
 *
 * Reading the creation metadata as history instead is a trap: a row the pull
 * creates carries Hudu's `updated_at` and no AlgaPSA one, which makes
 * `algaChanged` true and `huduChanged` false for ANY pair of live timestamps —
 * so the first two_way run declared AlgaPSA the winner and pushed its (older)
 * values over the Hudu person it had just linked, with no conflict flag and no
 * record of what Hudu held before.
 */
export function recordedSyncTimestamps(
  metadata: HuduSyncFingerprintMetadata | null | undefined
): Pick<ResolveSyncWinnerInput, 'lastAlgaUpdatedAt' | 'lastHuduUpdatedAt'> {
  const everSynced = Boolean(metadata?.last_pull_hash) || Boolean(metadata?.last_push_hash);
  if (!everSynced) {
    return { lastAlgaUpdatedAt: null, lastHuduUpdatedAt: null };
  }
  return {
    lastAlgaUpdatedAt: metadata?.alga_updated_at ?? null,
    lastHuduUpdatedAt: metadata?.hudu_updated_at ?? null,
  };
}
