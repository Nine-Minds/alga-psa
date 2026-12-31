import type { ApiClient } from "./client";
import type { ApiResult } from "./types";
import type { SuccessResponse } from "./tickets";
import type { MobileTheme } from "../ui/themeTokens";

export type FeatureCapabilities = {
  inventory: boolean;
  opportunities: boolean;
  opportunitiesCreate: boolean;
  clientsCreate: boolean;
  clientsUpdate: boolean;
  contactsCreate: boolean;
  contactsUpdate: boolean;
  /** Project read access; gates the actionable parts of the task screen. */
  projects: boolean;
  /** Asset read access; gates the Assets tab. */
  assets: boolean;
  /** Asset read + update; gates starting a site audit. */
  assetAudit: boolean;
  /** Asset read + update; gates check-in by scan on the asset detail screen. */
  assetsUpdate: boolean;
  /** Tenant setting: every "Don't notify the customer" checkbox starts ticked. */
  dontNotifyCustomerDefault: boolean;
  /**
   * The session reaches the operational surface only (a co-managed seat technician): tickets, projects,
   * assets and their own time. Every CRM, sales, inventory, scheduling and search screen is hidden.
   */
  operationalOnly: boolean;
};

/** Sent with `operationalOnly`: the one client the session works for and the boards it may open tickets on. */
export type OperationalScope = {
  client: { clientId: string; clientName: string } | null;
  creatableBoardIds: string[];
};

export type DateFieldPart = "day" | "month" | "year";

/**
 * How the server says this user's dates are written. Derived from the tenant's
 * (or, for a portal user, their client's) country — never from the device.
 */
export type DateFormatCapability = {
  country: string | null;
  order: DateFieldPart[];
  separator: string;
  hour12: boolean;
  datePattern: string;
  dateTimePattern: string;
};

export type MyCapabilities = {
  features: FeatureCapabilities;
  formatting?: DateFormatCapability;
  operationalScope?: OperationalScope | null;
  /** Absent on servers older than the tenant-theme release. */
  theme?: MobileTheme;
};

export const EMPTY_FEATURE_CAPABILITIES: FeatureCapabilities = {
  inventory: false,
  opportunities: false,
  opportunitiesCreate: false,
  clientsCreate: false,
  clientsUpdate: false,
  contactsCreate: false,
  contactsUpdate: false,
  projects: false,
  assets: false,
  assetAudit: false,
  assetsUpdate: false,
  dontNotifyCustomerDefault: false,
  operationalOnly: false,
};

/** Every flag the server did not send is off, so an older server hides the matching UI. */
export function parseFeatureCapabilities(features: unknown): FeatureCapabilities {
  const source = (features ?? {}) as Partial<Record<keyof FeatureCapabilities, unknown>>;
  return (Object.keys(EMPTY_FEATURE_CAPABILITIES) as (keyof FeatureCapabilities)[]).reduce(
    (acc, key) => ({ ...acc, [key]: source[key] === true }),
    { ...EMPTY_FEATURE_CAPABILITIES },
  );
}

/** Null unless the server sent a well-formed scope. */
export function parseOperationalScope(scope: unknown): OperationalScope | null {
  if (!scope || typeof scope !== "object") return null;
  const source = scope as { client?: unknown; creatableBoardIds?: unknown };
  const client = source.client as { clientId?: unknown; clientName?: unknown } | null | undefined;
  return {
    client:
      client && typeof client.clientId === "string" && typeof client.clientName === "string"
        ? { clientId: client.clientId, clientName: client.clientName }
        : null,
    creatableBoardIds: Array.isArray(source.creatableBoardIds)
      ? source.creatableBoardIds.filter((id): id is string => typeof id === "string")
      : [],
  };
}

export function getMyCapabilities(
  client: ApiClient,
  params: { apiKey: string; signal?: AbortSignal },
): Promise<ApiResult<SuccessResponse<MyCapabilities>>> {
  return client.request<SuccessResponse<MyCapabilities>>({
    method: "GET",
    path: "/api/v1/mobile/me/capabilities",
    signal: params.signal,
    headers: {
      "x-api-key": params.apiKey,
    },
  });
}
