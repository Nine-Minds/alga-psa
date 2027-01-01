import type { ApiClient } from "./client";
import type { ApiResult } from "./types";

// Checkout ledger REST layer (S35). Mobile only reads an asset's open checkout and closes it by scan.

export type CheckoutHolderKind = "contact" | "user" | "location" | "asset" | "client";
export type CheckoutAcceptanceState = "not_required" | "pending" | "accepted" | "declined";
export type CheckoutState = "requested" | "open" | "closed" | "rejected";

export type Checkout = {
  checkout_id: string;
  item_kind: "asset" | "license" | "product";
  item_id: string;
  holder_kind: CheckoutHolderKind;
  holder_id: string;
  /** Display name of the holder; null when unreadable. Absent on servers older than S42. */
  holder_name?: string | null;
  expected_checkin_at: string | null;
  checked_in_at: string | null;
  state: CheckoutState;
  acceptance_state: CheckoutAcceptanceState;
  is_overdue: boolean;
};

type CheckoutListResponse = {
  success?: boolean;
  data: Checkout[];
  pagination?: { page: number; limit: number; total: number };
};

export function listOpenAssetCheckouts(
  client: ApiClient,
  params: { apiKey: string; assetId: string; signal?: AbortSignal },
): Promise<ApiResult<CheckoutListResponse>> {
  return client.request<CheckoutListResponse>({
    method: "GET",
    path: "/api/v1/checkouts",
    signal: params.signal,
    query: { item_kind: "asset", item_id: params.assetId, status: "open", limit: 5 },
    headers: { "x-api-key": params.apiKey },
  });
}

export function checkinCheckout(
  client: ApiClient,
  params: { apiKey: string; checkoutId: string; note?: string; signal?: AbortSignal },
): Promise<ApiResult<{ success?: boolean; data: Checkout }>> {
  const note = params.note?.trim();
  return client.request<{ success?: boolean; data: Checkout }>({
    method: "POST",
    path: `/api/v1/checkouts/${encodeURIComponent(params.checkoutId)}/checkin`,
    signal: params.signal,
    body: note ? { note } : {},
    headers: { "x-api-key": params.apiKey },
  });
}
