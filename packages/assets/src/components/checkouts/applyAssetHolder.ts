import type { CheckoutHolderKind } from '@alga-psa/types';
import { checkInAsset, checkOutAsset } from '../../actions/assetCheckoutActions';
import { assetActionErrorMessage, isAssetActionError } from '../../actions/assetActionErrors';

/** A holder selection as the form fields hold it; `id` is empty when no holder is chosen. */
export interface AssetHolderSelection {
  kind: CheckoutHolderKind;
  id: string;
}

/** The asset's current open checkout, as read from `getAssetCheckouts`. */
export interface AssetOpenHolder extends AssetHolderSelection {
  checkoutId: string;
  /** Resolved display name, used to label saved asset holders in the picker. */
  name: string | null;
  clientId: string | null;
}

export type ApplyAssetHolderResult =
  | { ok: true; changed: boolean }
  | { ok: false; message: string };

/**
 * S37 / F024: saves the asset form's holder field through the checkout engine.
 * - no current holder, one chosen: check out (source `manual`)
 * - holder changed: check out with transfer
 * - holder cleared: check in
 * - unchanged: do nothing
 * Engine rule violations (A3/A4) come back as the engine's own message; nothing is re-validated here.
 */
export async function applyAssetHolder(
  assetId: string,
  current: AssetOpenHolder | null,
  next: AssetHolderSelection,
  /** Status to keep on check-in; the form has already saved it, so the engine's default must not overwrite it. */
  keepStatus?: string,
): Promise<ApplyAssetHolderResult> {
  const nextId = next.id.trim();

  if (!nextId) {
    if (!current) return { ok: true, changed: false };
    const result = await checkInAsset(current.checkoutId, keepStatus ? { status: keepStatus } : {});
    if (isAssetActionError(result)) return { ok: false, message: assetActionErrorMessage(result) };
    return { ok: true, changed: true };
  }

  if (current && current.kind === next.kind && current.id === nextId) {
    return { ok: true, changed: false };
  }

  const result = await checkOutAsset(
    assetId,
    { kind: next.kind, id: nextId },
    { source: 'manual', transfer: Boolean(current) },
  );
  if (isAssetActionError(result)) return { ok: false, message: assetActionErrorMessage(result) };
  return { ok: true, changed: true };
}
