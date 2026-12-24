/** Client-safe vocabulary of the chain-of-custody timeline (S45). The read model itself is server-only. */

export type CustodyHistoryKind =
  | 'checkout_requested'
  | 'checkout_approved'
  | 'checkout_rejected'
  | 'checked_out'
  | 'checked_in'
  | 'checkin_requested'
  | 'acceptance_requested'
  | 'acceptance_accepted'
  | 'acceptance_declined'
  | 'acceptance_cancelled'
  | 'received'
  | 'custody_opened'
  | 'custody_closed'
  | 'custody_moved'
  | 'custody_handed_off'
  | 'custody_shipped'
  | 'custody_returned'
  | 'delivered'
  | 'deployed'
  | 'staging_reserved'
  | 'staging_staged'
  | 'staging_installed'
  | 'staging_released';

export const CUSTODY_HISTORY_KIND_TEXT: Record<CustodyHistoryKind, string> = {
  checkout_requested: 'Checkout requested',
  checkout_approved: 'Checkout approved',
  checkout_rejected: 'Checkout rejected',
  checked_out: 'Checked out',
  checked_in: 'Checked in',
  checkin_requested: 'Check-in requested',
  acceptance_requested: 'Acceptance requested',
  acceptance_accepted: 'Acceptance accepted',
  acceptance_declined: 'Acceptance declined',
  acceptance_cancelled: 'Acceptance request cancelled',
  received: 'Received into custody',
  custody_opened: 'Custody opened',
  custody_closed: 'Custody closed',
  custody_moved: 'Moved',
  custody_handed_off: 'Handed off',
  custody_shipped: 'Shipped',
  custody_returned: 'Returned',
  delivered: 'Delivered',
  deployed: 'Deployed',
  staging_reserved: 'Reserved for project staging',
  staging_staged: 'Staged',
  staging_installed: 'Installed from staging',
  staging_released: 'Released from staging',
};

