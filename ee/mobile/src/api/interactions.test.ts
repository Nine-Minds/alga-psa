import { describe, expect, it, vi } from "vitest";
import { createInteraction, listInteractionTypes, listInteractions, pickableInteractionTypes } from "./interactions";
import type { ApiClient } from "./client";

function mockClient(response: unknown = { ok: true, data: { data: [] } }): ApiClient {
  return { request: vi.fn().mockResolvedValue(response) } as unknown as ApiClient;
}

const apiKey = "api-key-1";

describe("interactions api", () => {
  it("passes scheduling times and multiple assignees to REST v1", async () => {
    const client = mockClient();
    const data = {
      type_id: "call-type",
      client_id: "cl-1",
      create_schedule_entry: true,
      start_time: "2026-10-01T12:00:00.000Z",
      end_time: "2026-10-01T12:30:00.000Z",
      schedule_assigned_user_ids: ["user-1", "user-2"],
    };
    await createInteraction(client, { apiKey, data });
    expect(client.request).toHaveBeenCalledWith(expect.objectContaining({
      method: "POST", path: "/api/v1/interactions", body: data,
    }));
  });

  it("types calls GET /api/v1/interaction-types", async () => {
    const client = mockClient();
    await listInteractionTypes(client, { apiKey });
    expect(client.request).toHaveBeenCalledWith({
      method: "GET",
      path: "/api/v1/interaction-types",
      signal: undefined,
      headers: { "x-api-key": apiKey },
    });
  });

  it("pickable types are the tenant's own, or everything when the tenant has none", () => {
    const system = { type_id: "sys-call", type_name: "Call", is_system: true };
    const tenant = { type_id: "t-call", type_name: "Call", is_system: false };
    expect(pickableInteractionTypes([system, tenant])).toEqual([tenant]);
    expect(pickableInteractionTypes([system])).toEqual([system]);
  });

  it("list filters by opportunity", async () => {
    const client = mockClient();
    await listInteractions(client, { apiKey, page: 1, limit: 50, opportunityId: "opp-1" });
    expect(client.request).toHaveBeenCalledWith(
      expect.objectContaining({
        method: "GET",
        path: "/api/v1/interactions",
        query: expect.objectContaining({ opportunity_id: "opp-1" }),
      }),
    );
  });

  it("create posts a Call interaction linked to opportunity, client and contact", async () => {
    const client = mockClient();
    await createInteraction(client, {
      apiKey,
      data: {
        type_id: "call-type",
        title: "Called Marisol",
        notes: "Discussed renewal",
        duration: 12,
        opportunity_id: "opp-1",
        client_id: "cl-1",
        contact_name_id: "ct-1",
      },
    });
    expect(client.request).toHaveBeenCalledWith(
      expect.objectContaining({
        method: "POST",
        path: "/api/v1/interactions",
        body: expect.objectContaining({
          type_id: "call-type",
          opportunity_id: "opp-1",
          client_id: "cl-1",
          contact_name_id: "ct-1",
          duration: 12,
        }),
      }),
    );
  });
});
