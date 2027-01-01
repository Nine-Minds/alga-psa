/**
 * HTTP mapping for checkout-engine errors, shared by the license and checkout REST controllers.
 */
import type { AssetCheckoutErrorCode } from '@alga-psa/shared/models/assetCheckoutModel';

// Partial: codes not listed fall back to 400 VALIDATION_ERROR in the controllers' mapError().
export const CHECKOUT_ERROR_MAP: Partial<Record<AssetCheckoutErrorCode, { status: number; code: string }>> = {
  license_not_found: { status: 404, code: 'NOT_FOUND' },
  asset_not_found: { status: 404, code: 'NOT_FOUND' },
  checkout_not_found: { status: 404, code: 'NOT_FOUND' },
  holder_not_found: { status: 404, code: 'NOT_FOUND' },
  product_not_found: { status: 404, code: 'NOT_FOUND' },
  insufficient_stock: { status: 409, code: 'CONFLICT' },
  no_seats_available: { status: 409, code: 'CONFLICT' },
  license_not_reassignable: { status: 409, code: 'CONFLICT' },
  checkout_not_open: { status: 409, code: 'CONFLICT' },
  already_checked_out: { status: 409, code: 'CONFLICT' },
  unsupported_item_kind: { status: 400, code: 'VALIDATION_ERROR' },
  invalid_holder_kind: { status: 400, code: 'VALIDATION_ERROR' },
  missing_default_company: { status: 400, code: 'VALIDATION_ERROR' },
  holder_client_mismatch: { status: 400, code: 'VALIDATION_ERROR' },
  shared_mailbox_contact: { status: 400, code: 'VALIDATION_ERROR' },
  inactive_user: { status: 400, code: 'VALIDATION_ERROR' },
  non_msp_user: { status: 400, code: 'VALIDATION_ERROR' },
  inactive_location: { status: 400, code: 'VALIDATION_ERROR' },
  self_holder: { status: 400, code: 'VALIDATION_ERROR' },
  asset_holder_cycle: { status: 400, code: 'VALIDATION_ERROR' },
  invalid_status: { status: 400, code: 'VALIDATION_ERROR' },
  invalid_location: { status: 400, code: 'VALIDATION_ERROR' },
  invalid_source: { status: 400, code: 'VALIDATION_ERROR' },
  product_not_tracked: { status: 400, code: 'VALIDATION_ERROR' },
  unsupported_product_role: { status: 400, code: 'VALIDATION_ERROR' },
  serialized_product_not_supported: { status: 400, code: 'VALIDATION_ERROR' },
  invalid_quantity: { status: 400, code: 'VALIDATION_ERROR' },
  invalid_stock_location: { status: 400, code: 'VALIDATION_ERROR' },
  invalid_timestamp: { status: 400, code: 'VALIDATION_ERROR' },
  checkout_not_requested: { status: 409, code: 'CONFLICT' },
  approver_required: { status: 403, code: 'FORBIDDEN' },
  checkin_approver_required: { status: 403, code: 'FORBIDDEN' },
  self_approval_forbidden: { status: 403, code: 'FORBIDDEN' },
  self_custody_forbidden: { status: 403, code: 'FORBIDDEN' },
  checkin_request_forbidden: { status: 403, code: 'FORBIDDEN' },
  strict_custody_disabled: { status: 409, code: 'CONFLICT' },
};
