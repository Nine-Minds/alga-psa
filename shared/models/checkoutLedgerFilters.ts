import type { Knex } from 'knex';
import type { CheckoutHolderKind, CheckoutItemKind } from '@alga-psa/types';
import { openCheckoutOverdueSql } from './checkoutOverdue';

/**
 * The ledger filter semantics shared by the REST list (`GET /api/v1/checkouts`, S35) and the MSP Checkouts screen
 * (S38). One definition of "open", "overdue" and "closed", and of the inclusive date-only upper bound, so the screen
 * and the endpoint can never disagree about which rows match.
 */

export const CHECKOUT_LIST_STATUSES = ['open', 'overdue', 'closed', 'requested'] as const;
export type CheckoutListStatus = (typeof CHECKOUT_LIST_STATUSES)[number];

export const CHECKOUT_ACCEPTANCE_FILTER_STATES = ['not_required', 'pending', 'accepted', 'declined'] as const;
export type CheckoutAcceptanceFilter = (typeof CHECKOUT_ACCEPTANCE_FILTER_STATES)[number];

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

export interface CheckoutLedgerFilters {
  item_kind?: CheckoutItemKind;
  holder_kind?: CheckoutHolderKind;
  client_id?: string;
  item_id?: string;
  holder_id?: string;
  status?: CheckoutListStatus;
  acceptance?: CheckoutAcceptanceFilter;
  /** `YYYY-MM-DD` or an ISO timestamp, inclusive lower bound on `checked_out_at`. */
  from?: string;
  /** `YYYY-MM-DD` (the whole day is included) or an ISO timestamp (inclusive upper bound) on `checked_out_at`. */
  to?: string;
}

/**
 * Applies the ledger filters to a query over `checkouts as co`. `allowedKinds` is the set of item kinds the caller
 * holds the coarse read permission for.
 */
export function applyCheckoutLedgerFilters<T extends Knex.QueryBuilder>(
  candidates: T,
  filters: CheckoutLedgerFilters,
  allowedKinds: readonly CheckoutItemKind[],
  timezone: string,
): T {
  candidates.whereIn('co.item_kind', allowedKinds as CheckoutItemKind[]);
  if (filters.item_kind) candidates.where('co.item_kind', filters.item_kind);
  if (filters.holder_kind) candidates.where('co.holder_kind', filters.holder_kind);
  if (filters.client_id) candidates.where('co.client_id', filters.client_id);
  if (filters.item_id) candidates.where('co.item_id', filters.item_id);
  if (filters.holder_id) candidates.where('co.holder_id', filters.holder_id);
  if (filters.acceptance) candidates.where('co.acceptance_state', filters.acceptance);
  if (filters.status === 'open') candidates.where('co.state', 'open').whereNull('co.checked_in_at');
  else if (filters.status === 'overdue') candidates.whereRaw(openCheckoutOverdueSql('co', timezone));
  else if (filters.status === 'closed') candidates.where('co.state', 'closed');
  else if (filters.status === 'requested') candidates.where('co.state', 'requested');
  if (filters.from) candidates.where('co.checked_out_at', '>=', new Date(filters.from).toISOString());
  if (filters.to) {
    const upper = new Date(filters.to);
    if (DATE_ONLY.test(filters.to)) {
      upper.setUTCDate(upper.getUTCDate() + 1);
      candidates.where('co.checked_out_at', '<', upper.toISOString());
    } else {
      candidates.where('co.checked_out_at', '<=', upper.toISOString());
    }
  }
  return candidates;
}
