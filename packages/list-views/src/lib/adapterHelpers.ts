import type {
  ListViewDroppedReference,
  ListViewSettings,
} from '@alga-psa/types';

/**
 * Small, list-agnostic pieces every ListViewAdapter needs, so each list's
 * adapter is only the translation between its own live state and the envelope.
 */

/** JSON with object keys sorted at every depth — equal documents compare equal. */
export function stableStringify(value: unknown): string {
  return JSON.stringify(sortKeysDeep(value));
}

function sortKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeysDeep);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value as Record<string, unknown>)
        .sort()
        .map((key) => [key, sortKeysDeep((value as Record<string, unknown>)[key])]),
    );
  }
  return value;
}

/**
 * `differs` expressed through `capture` and `apply`: the live state differs
 * from a view when capturing it gives a different document than capturing the
 * state the view would produce. Comparing captured projections means anything
 * a view does not store (search text, current page) can never make it read as changed.
 *
 * The search rule, for every list: search text is never view state. No adapter
 * captures it, applying a view clears it, and the view menu and save dialog tell
 * the user so (`searchText` on useListViews).
 *
 * The width rule, for every list: the default view (null) keeps no column widths.
 * The table remembers those per person, so a resized column does not differ from it.
 */
export function differsByCapture<TLive, F>(
  capture: (live: TLive) => ListViewSettings<F>,
  apply: (settings: ListViewSettings<F> | null, live: TLive) => TLive,
  live: TLive,
  settings: ListViewSettings<F> | null,
): boolean {
  const project = (state: TLive) => {
    const captured = capture(state);
    return stableStringify(settings ? captured : { ...captured, columns: { ...captured.columns, sizing: undefined } });
  };
  return project(live) !== project(apply(settings, live));
}

/**
 * Drop keys whose value states no constraint: undefined, null, '' and [].
 * `falseIsNoOp` names boolean filters whose `false` means "no constraint".
 */
const isEmptyGroup = (value: unknown): boolean =>
  typeof value === 'object' && value !== null && Array.isArray((value as { clauses?: unknown }).clauses) && (value as { clauses: unknown[] }).clauses.length === 0;

export function compactFilters<F extends object>(
  filters: F,
  options: { exclude?: readonly string[]; falseIsNoOp?: readonly string[] } = {},
): Partial<F> {
  const exclude = new Set(options.exclude ?? []);
  const falseIsNoOp = new Set(options.falseIsNoOp ?? []);
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(filters as Record<string, unknown>)) {
    if (exclude.has(key)) continue;
    if (value === undefined || value === null || value === '') continue;
    if (Array.isArray(value) && value.length === 0) continue;
    // An empty predicate group constrains nothing.
    if (isEmptyGroup(value)) continue;
    if (value === false && falseIsNoOp.has(key)) continue;
    out[key] = value;
  }
  return out as Partial<F>;
}

/**
 * Collects references a view held that no longer resolve.
 *
 * `known` of `undefined` means "cannot validate" (the universe is not loaded),
 * which must keep the value, never drop it.
 */
export class DroppedReferenceCollector {
  private readonly counts = new Map<string, number>();

  /** Keeps the ids present in `known` (and any `sentinels`); records the rest as dropped. */
  keepList(
    field: string,
    values: readonly string[] | undefined,
    known: ReadonlySet<string> | undefined,
    sentinels: readonly string[] = [],
  ): string[] | undefined {
    if (!values) return undefined;
    if (!known) return [...values];
    const kept = values.filter((value) => sentinels.includes(value) || known.has(value));
    this.record(field, values.length - kept.length);
    return kept.length > 0 ? kept : undefined;
  }

  keepScalar(
    field: string,
    value: string | undefined,
    known: ReadonlySet<string> | undefined,
    sentinels: readonly string[] = [],
  ): string | undefined {
    if (value === undefined) return undefined;
    if (!known || sentinels.includes(value) || known.has(value)) return value;
    this.record(field, 1);
    return undefined;
  }

  /** Adds references dropped before client-side sanitization (e.g. during migration). */
  add(entries: readonly ListViewDroppedReference[]): void {
    for (const { field, count } of entries) this.record(field, count);
  }

  /** Records references a caller dropped itself (e.g. predicate clauses). */
  recordDropped(field: string, count: number) {
    this.record(field, count);
  }

  private record(field: string, count: number) {
    if (count > 0) this.counts.set(field, (this.counts.get(field) ?? 0) + count);
  }

  get dropped(): ListViewDroppedReference[] {
    return Array.from(this.counts, ([field, count]) => ({ field, count }));
  }
}

/** Remove keys set to undefined, so a sanitized document compares like a captured one. */
export function withoutUndefined<T extends object>(value: T): T {
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).filter(([, entry]) => entry !== undefined),
  ) as T;
}
