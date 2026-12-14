import type {
  AssetCheckoutRecord,
  AssetCheckoutViewer,
  AssetStatus,
  CheckoutAcceptanceState,
  CheckoutHolderKind,
  CheckoutSource,
} from '@alga-psa/types';
import type { BadgeVariant } from '@alga-psa/ui/components/Badge';
import { calendarDateToLocalDate } from '../../lib/calendarDate';

export type TranslateFn = (key: string, options?: Record<string, unknown>) => string;

/**
 * Default holder kinds offered in `CheckOutDialog` (S13 + S22 `client`).
 * Narrower flows (e.g. S19 license seat restrictions) pass `allowedHolderKinds`.
 */
export const DEFAULT_CHECKOUT_HOLDER_KINDS: readonly CheckoutHolderKind[] = [
  'contact',
  'user',
  'location',
  'asset',
  'client',
];

/** Shared SWR cache key for an asset's checkout ledger (invalidated by `matchAssetCacheKeys([assetId])`). */
export function assetCheckoutsCacheKey(assetId: string): readonly ['asset', string, 'checkouts'] {
  return ['asset', assetId, 'checkouts'] as const;
}

/**
 * Formats an `expected_checkin_at` ISO string as a local calendar date without
 * UTC-midnight off-by-one-day drift.
 */
export function formatExpectedCheckinDate(iso: string | null | undefined): string | null {
  const local = calendarDateToLocalDate(iso);
  return local ? local.toLocaleDateString() : null;
}

/** Formats an instant timestamp (e.g. `checked_out_at`, `checked_in_at`) for display. */
export function formatCheckoutInstant(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  return date.toLocaleDateString();
}

/**
 * Mirrors `resolveCheckInStatus` in `shared/models/assetCheckoutModel.ts`:
 * first active `'deployable'` status ordered by `display_order ASC, label ASC`,
 * falling back to `'active'` when unseeded or `currentStatus` when statuses exist
 * without an active deployable entry.
 */
export function resolveDefaultCheckInStatus(
  statuses: AssetStatus[] | null,
  currentStatus?: string | null
): string {
  if (!statuses || statuses.length === 0) {
    return 'active';
  }
  const deployable = statuses
    .filter((status) => status.is_active && status.kind === 'deployable')
    .sort((a, b) => {
      const orderDiff = (a.display_order ?? 0) - (b.display_order ?? 0);
      if (orderDiff !== 0) return orderDiff;
      return a.label.localeCompare(b.label);
    });
  if (deployable[0]?.slug) {
    return deployable[0].slug;
  }
  return currentStatus?.trim() || 'active';
}

export function acceptanceBadgeVariant(state: CheckoutAcceptanceState): BadgeVariant | null {
  switch (state) {
    case 'pending':
      return 'warning';
    case 'accepted':
      return 'success';
    case 'declined':
      return 'error';
    case 'not_required':
    default:
      return null;
  }
}

export function acceptanceStateLabel(t: TranslateFn, state: CheckoutAcceptanceState): string {
  switch (state) {
    case 'pending':
      return t('assetCheckouts.acceptance.pending', { defaultValue: 'Acceptance pending' });
    case 'accepted':
      return t('assetCheckouts.acceptance.accepted', { defaultValue: 'Accepted' });
    case 'declined':
      return t('assetCheckouts.acceptance.declined', { defaultValue: 'Declined' });
    case 'not_required':
    default:
      return t('assetCheckouts.acceptance.notRequired', { defaultValue: 'Not required' });
  }
}

export function holderKindLabel(t: TranslateFn, kind: CheckoutHolderKind): string {
  switch (kind) {
    case 'contact':
      return t('assetCheckouts.holderKinds.contact', { defaultValue: 'Contact' });
    case 'user':
      return t('assetCheckouts.holderKinds.user', { defaultValue: 'User' });
    case 'location':
      return t('assetCheckouts.holderKinds.location', { defaultValue: 'Location' });
    case 'asset':
      return t('assetCheckouts.holderKinds.asset', { defaultValue: 'Asset' });
    case 'client':
      return t('assetCheckouts.holderKinds.client', { defaultValue: 'Client' });
  }
}

export function checkoutSourceLabel(t: TranslateFn, source: CheckoutSource): string {
  const defaults: Record<CheckoutSource, string> = {
    manual: 'Manual',
    api: 'API',
    rmm: 'RMM',
    bundle: 'Bundle',
    import: 'Import',
    merge: 'Merge',
    system: 'System',
    request: 'Request',
    receiving: 'Receiving',
    delivery: 'Delivery',
    staging: 'Staging',
  };
  return t(`assetCheckouts.sources.${source}`, { defaultValue: defaults[source] ?? source });
}

/** What the signed-in user can do with a `requested` checkout (S25 / PRD A10). */
export type RequestedCheckoutControl = 'approve' | 'pending' | 'badge_only';

/**
 * Mirrors the engine's separation of duties for display only (`assertActorCanApproveCheckout`):
 * the requester sees a pending state, an approver who is neither requester nor the user holder
 * sees Approve/Reject, everyone else sees the badge. The server stays the authority.
 */
export function requestedCheckoutControl(
  checkout: Pick<AssetCheckoutRecord, 'state' | 'requested_by' | 'holder_kind' | 'holder_id'>,
  viewer: AssetCheckoutViewer | null | undefined
): RequestedCheckoutControl | null {
  if (checkout.state !== 'requested') return null;
  if (!viewer) return 'badge_only';
  if (checkout.requested_by && checkout.requested_by === viewer.user_id) return 'pending';
  const heldByViewer = checkout.holder_kind === 'user' && checkout.holder_id === viewer.user_id;
  if (viewer.can_approve && !heldByViewer) return 'approve';
  return 'badge_only';
}

/** What the signed-in user sees for an open checkout under strict custody (S25 / PRD A11). */
export type StrictCustodyControl =
  | 'none'
  /** Holder, no request yet: Request check-in. */
  | 'request_checkin'
  /** Holder, request already made: waiting for an approver. */
  | 'checkin_pending'
  /** Approver who is not the holder, request made: "Check-in requested by X" + Check in. */
  | 'approver_checkin'
  /** Strict custody blocks this viewer from closing the checkout (holder, or non-approver with a pending request). */
  | 'blocked';

export function strictCustodyControl(
  checkout: Pick<AssetCheckoutRecord, 'state' | 'holder_kind' | 'holder_id' | 'checkin_requested_by'>,
  viewer: AssetCheckoutViewer | null | undefined
): StrictCustodyControl {
  if (!viewer?.strict_custody || checkout.state !== 'open') return 'none';
  const heldByViewer = checkout.holder_kind === 'user' && checkout.holder_id === viewer.user_id;
  const requested = Boolean(checkout.checkin_requested_by);
  if (heldByViewer) return requested ? 'checkin_pending' : 'request_checkin';
  if (requested) return viewer.can_approve ? 'approver_checkin' : 'blocked';
  return 'none';
}
