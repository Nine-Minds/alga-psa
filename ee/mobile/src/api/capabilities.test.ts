import { describe, expect, it, vi } from "vitest";
import { EMPTY_FEATURE_CAPABILITIES, getMyCapabilities, parseFeatureCapabilities, parseOperationalScope, type MyCapabilities } from "./capabilities";
import type { ApiClient } from "./client";
import { ALGA_THEME_TOKENS } from "../ui/themes";

function mockClient(response: unknown): ApiClient {
  return { request: vi.fn().mockResolvedValue(response) } as unknown as ApiClient;
}

describe("capabilities api", () => {
  it("calls GET /api/v1/mobile/me/capabilities with the api key", async () => {
    const client = mockClient({ ok: true, data: { data: { features: { ...EMPTY_FEATURE_CAPABILITIES, inventory: true } } } });
    const signal = new AbortController().signal;

    await getMyCapabilities(client, { apiKey: "api-key-1", signal });

    expect(client.request).toHaveBeenCalledWith({
      method: "GET",
      path: "/api/v1/mobile/me/capabilities",
      signal,
      headers: {
        "x-api-key": "api-key-1",
      },
    });
  });

  it("T030 types a response with and without the theme block", () => {
    const withoutTheme: MyCapabilities = {
      features: { ...EMPTY_FEATURE_CAPABILITIES, inventory: true },
    };
    const withTheme: MyCapabilities = {
      features: { ...EMPTY_FEATURE_CAPABILITIES, inventory: true },
      theme: {
        pairId: "forest",
        label: "Forest",
        light: ALGA_THEME_TOKENS.light,
        dark: ALGA_THEME_TOKENS.dark,
        version: "forest-v1",
      },
    };

    expect(withoutTheme.theme).toBeUndefined();
    expect(withTheme.theme?.pairId).toBe("forest");
  });

  it("S42 defaults assetsUpdate to false on an older server and ignores non-booleans", () => {
    expect(parseFeatureCapabilities({ assets: true }).assetsUpdate).toBe(false);
    expect(parseFeatureCapabilities({ assetsUpdate: "yes" }).assetsUpdate).toBe(false);
    expect(parseFeatureCapabilities({ assetsUpdate: true }).assetsUpdate).toBe(true);
  });

  it("turns on only the flags the server sent as true", () => {
    expect(parseFeatureCapabilities({ inventory: true, clientsCreate: true, contactsUpdate: "yes" })).toEqual({
      ...EMPTY_FEATURE_CAPABILITIES,
      inventory: true,
      clientsCreate: true,
    });
    expect(parseFeatureCapabilities(undefined)).toEqual(EMPTY_FEATURE_CAPABILITIES);
  });

  it("T004 defaults assets and assetAudit to false on an older server and ignores non-booleans", () => {
    expect(parseFeatureCapabilities({ inventory: true })).toMatchObject({
      assets: false,
      assetAudit: false,
    });
    expect(parseFeatureCapabilities({ assets: "yes", assetAudit: 1 })).toMatchObject({
      assets: false,
      assetAudit: false,
    });
    expect(parseFeatureCapabilities({ assets: true, assetAudit: true })).toMatchObject({
      assets: true,
      assetAudit: true,
    });
  });

  it("reads operationalOnly only when the server sends true, so an older server keeps the full app", () => {
    expect(parseFeatureCapabilities({}).operationalOnly).toBe(false);
    expect(parseFeatureCapabilities({ operationalOnly: "yes" }).operationalOnly).toBe(false);
    expect(parseFeatureCapabilities({ operationalOnly: true }).operationalOnly).toBe(true);
  });

  it("parses the operational scope and drops anything malformed", () => {
    expect(parseOperationalScope({
      client: { clientId: "c1", clientName: "Acme" },
      creatableBoardIds: ["b1", 7, "b2"],
    })).toEqual({ client: { clientId: "c1", clientName: "Acme" }, creatableBoardIds: ["b1", "b2"] });
    expect(parseOperationalScope({ client: { clientId: 1 } })).toEqual({ client: null, creatableBoardIds: [] });
    expect(parseOperationalScope(null)).toBeNull();
  });
});
