/**
 * Pure agreement-identity + acceptance policy for the clickwrap surface
 * (task 29.8.73).
 *
 * This module is intentionally dependency-free so both server code (the
 * acceptance actions, the appliance-license install gate) and UI bundles (the
 * client-portal clickwrap) can import it. The *text* of the agreement lives in
 * `packages/client-portal/src/agreements/masterTerms.tsx`; this module holds the
 * stable identity (id / version / effective date) and the content hash that
 * pins an acceptance to the exact rendered text.
 *
 * Version discipline: when the Master Terms body changes, bump
 * `MASTER_TERMS_VERSION` AND recompute `MASTER_TERMS_CONTENT_HASH`. A unit test
 * in the client-portal package renders `<MasterTermsBody />` and asserts the
 * hash still matches, so an edit without a deliberate bump fails CI.
 */

/** Tenant table that records acceptances (append-only). */
export const AGREEMENT_ACCEPTANCE_TABLE = 'agreement_acceptances';

export const MASTER_TERMS_AGREEMENT_ID = 'nine-minds-master-terms';
export const MASTER_TERMS_VERSION = '2026-04-22';
export const MASTER_TERMS_EFFECTIVE_DATE = '2026-04-22';
export const MASTER_TERMS_TITLE = 'NINE MINDS MASTER TERMS';
export const MASTER_TERMS_SHORT_TITLE = 'Master Terms';

/**
 * sha256 (hex) of the canonical rendered text of the Master Terms body. Kept in
 * lockstep with `MASTER_TERMS_VERSION`; see module doc.
 */
export const MASTER_TERMS_CONTENT_HASH =
  '1fac92f148900954f7a33835c76c8cda8c65e657992409a3afa016829c776917';

export interface CurrentMasterTerms {
  agreementId: string;
  version: string;
  effectiveDate: string;
  title: string;
  shortTitle: string;
  contentHash: string;
}

/** The agreement version every acceptance / install gate is compared against. */
export const CURRENT_MASTER_TERMS: CurrentMasterTerms = Object.freeze({
  agreementId: MASTER_TERMS_AGREEMENT_ID,
  version: MASTER_TERMS_VERSION,
  effectiveDate: MASTER_TERMS_EFFECTIVE_DATE,
  title: MASTER_TERMS_TITLE,
  shortTitle: MASTER_TERMS_SHORT_TITLE,
  contentHash: MASTER_TERMS_CONTENT_HASH,
});

/** The literal a reader must type to accept. */
export const ACCEPTANCE_CONFIRMATION_WORD = 'yes';

/**
 * Server-side rule for the typed confirmation: the stored value must read
 * `yes` once surrounding whitespace is trimmed and case is ignored. The raw
 * value the user typed is what gets stored (case preserved); this predicate is
 * the acceptance criterion applied both before writing and (via a DB CHECK)
 * structurally.
 */
export function isAcceptableTypedConfirmation(value: unknown): value is string {
  return typeof value === 'string' && value.trim().toLowerCase() === ACCEPTANCE_CONFIRMATION_WORD;
}

// ---------------------------------------------------------------------------
// Scroll-completion evidence
// ---------------------------------------------------------------------------

export type ScrollCompletionMethod = 'scrolled' | 'fits-without-scroll';

export interface ScrollEvidence {
  /** Identity of the terms displayed when these metrics were captured. */
  agreementId: string;
  version: string;
  contentHash: string;
  /** How the reader reached the end of the document. */
  method: ScrollCompletionMethod;
  /** Always true for a stored acceptance; evidence is advisory, never sole. */
  reachedEnd: boolean;
  viewportHeight: number;
  scrollHeight: number;
  scrollTop: number;
  recordedAt: string;
}

/**
 * Distance (px) from the true bottom that still counts as "reached the end".
 * Accounts for fractional scroll positions and sub-pixel rounding.
 */
export const SCROLL_END_TOLERANCE_PX = 4;

/**
 * Pure scroll-gate resolution, shared by the UI and its tests.
 *
 * Returns the completion method when the content has been fully read, and
 * `null` otherwise:
 *  - content that fits without scrolling counts as read immediately
 *    (`fits-without-scroll`) — never an accessibility trap for short content;
 *  - content that overflows requires the reader to scroll to the bottom. Scroll
 *    events fire for mouse-wheel, keyboard (arrows/space/PageDown) and
 *    programmatic scrolling alike, so keyboard-only readers satisfy the gate.
 */
export function resolveScrollCompletion(input: {
  scrollTop: number;
  scrollHeight: number;
  viewportHeight: number;
  tolerancePx?: number;
}): ScrollCompletionMethod | null {
  const { scrollTop, scrollHeight, viewportHeight } = input;
  // The tolerance exists only to absorb sub-pixel rounding, so a caller may make
  // the gate stricter but never looser than the module constant — otherwise a
  // huge caller-supplied `tolerancePx` would let a reader at the top of an
  // overflowing document count as having reached the end.
  const tolerance = Math.min(input.tolerancePx ?? SCROLL_END_TOLERANCE_PX, SCROLL_END_TOLERANCE_PX);

  if (
    !Number.isFinite(scrollHeight) ||
    !Number.isFinite(viewportHeight) ||
    !Number.isFinite(scrollTop) ||
    scrollHeight <= 0 ||
    viewportHeight <= 0 ||
    scrollTop < 0 ||
    scrollTop > Math.max(0, scrollHeight - viewportHeight) + SCROLL_END_TOLERANCE_PX
  ) {
    // Metrics are not measurable yet (pre-layout / hidden container).
    return null;
  }
  if (scrollHeight <= viewportHeight) {
    return 'fits-without-scroll';
  }
  if (scrollTop + viewportHeight >= scrollHeight - tolerance) {
    return 'scrolled';
  }
  return null;
}

/** Validate completion semantics. Browser metrics remain a client attestation. */
export function isScrollEvidenceAcceptable(value: unknown): value is ScrollEvidence {
  if (typeof value !== 'object' || value === null) return false;
  const ev = value as Record<string, unknown>;
  if (ev.reachedEnd !== true) return false;
  for (const key of ['agreementId', 'version', 'contentHash'] as const) {
    if (typeof ev[key] !== 'string' || ev[key].length === 0) return false;
  }
  if (ev.method !== 'scrolled' && ev.method !== 'fits-without-scroll') return false;
  for (const key of ['viewportHeight', 'scrollHeight', 'scrollTop'] as const) {
    if (typeof ev[key] !== 'number' || !Number.isFinite(ev[key]) || (ev[key] as number) < 0) {
      return false;
    }
  }
  if (typeof ev.recordedAt !== 'string' || !Number.isFinite(Date.parse(ev.recordedAt))) return false;
  return resolveScrollCompletion({
    viewportHeight: ev.viewportHeight as number,
    scrollHeight: ev.scrollHeight as number,
    scrollTop: ev.scrollTop as number,
  }) === ev.method;
}

/** Bind a new acceptance to the actual published terms, rejecting stale pages. */
export function isCurrentTermsScrollEvidence(value: unknown): value is ScrollEvidence {
  if (!isScrollEvidenceAcceptable(value)) return false;
  return value.agreementId === CURRENT_MASTER_TERMS.agreementId &&
    value.version === CURRENT_MASTER_TERMS.version &&
    value.contentHash === CURRENT_MASTER_TERMS.contentHash;
}
