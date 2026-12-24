import { describe, expect, it, vi } from "vitest";
import { checkinCheckout, listOpenAssetCheckouts } from "./checkouts";
import type { ApiClient } from "./client";

function mockClient(): ApiClient {
  return { request: vi.fn().mockResolvedValue({ ok: true, data: { data: [] } }) } as unknown as ApiClient;
}

describe("checkouts api", () => {
  it("lists the open ledger rows of one asset", async () => {
    const client = mockClient();
    const signal = new AbortController().signal;
    await listOpenAssetCheckouts(client, { apiKey: "k", assetId: "a-1", signal });
    expect(client.request).toHaveBeenCalledWith({
      method: "GET",
      path: "/api/v1/checkouts",
      signal,
      query: { item_kind: "asset", item_id: "a-1", status: "open", limit: 5 },
      headers: { "x-api-key": "k" },
    });
  });

  it("checks in with POST on the checkout id, with and without a note", async () => {
    const client = mockClient();
    await checkinCheckout(client, { apiKey: "k", checkoutId: "co/1" });
    expect(client.request).toHaveBeenLastCalledWith(
      expect.objectContaining({ method: "POST", path: "/api/v1/checkouts/co%2F1/checkin", body: {}, headers: { "x-api-key": "k" } }),
    );
    await checkinCheckout(client, { apiKey: "k", checkoutId: "co-1", note: " scratched " });
    expect(client.request).toHaveBeenLastCalledWith(expect.objectContaining({ body: { note: "scratched" } }));
  });
});
