import { beforeEach, describe, expect, it, vi } from "vitest";

const { getAdminConnectionMock } = vi.hoisted(() => ({
  getAdminConnectionMock: vi.fn(() => {
    throw new Error("getAdminConnection should not be invoked for empty selections");
  }),
}));

vi.mock("@alga-psa/db/admin", () => ({
  getAdminConnection: getAdminConnectionMock,
}));

vi.mock("@/lib/db", () => ({
  createTenantKnex: vi.fn(async () => ({ knex: {}, tenant: "test-tenant" })),
}));

vi.mock("@alga-psa/users/actions", () => ({
  getCurrentUser: vi.fn(async () => ({ user_id: "user-1", user_type: "internal" })),
}));

vi.mock("@alga-psa/auth", () => ({
  hasPermission: vi.fn(async () => true),
  withAuth: (fn: unknown) => fn,
}));

vi.mock("@/lib/analytics/posthog", () => ({
  analytics: { capture: vi.fn() },
}));

import {
  executeBulkSsoAssignment,
  previewBulkSsoAssignment,
} from "../../lib/actions/ssoActions";

const getAdminConnection = getAdminConnectionMock;

describe("previewBulkSsoAssignment", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("short-circuits when no providers are selected", async () => {
    const result = await previewBulkSsoAssignment({
      providers: [],
      userIds: ["user-123"],
      mode: "link",
    });

    expect(result.summary.scannedUsers).toBe(0);
    expect(result.summary.providers).toHaveLength(0);
    expect(result.selectedUserIds).toEqual(["user-123"]);
    expect(getAdminConnection).not.toHaveBeenCalled();
  });

  it("short-circuits when no user ids are provided", async () => {
    const result = await previewBulkSsoAssignment({
      providers: ["google"],
      userIds: [],
      mode: "unlink",
    });

    expect(result.summary.scannedUsers).toBe(0);
    expect(result.selectedUserIds).toHaveLength(0);
    expect(getAdminConnection).not.toHaveBeenCalled();
  });
});

describe("executeBulkSsoAssignment", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("uses onConflict(...).ignore() instead of merge so concurrent genuine Entra OID links cannot be overwritten with email placeholders", async () => {
    const ignoreMock = vi.fn(async () => undefined);
    const mergeMock = vi.fn(async () => undefined);
    const onConflictMock = vi.fn(() => ({
      ignore: ignoreMock,
      merge: mergeMock,
    }));
    const insertMock = vi.fn(() => ({
      onConflict: onConflictMock,
    }));

    const existingUserId = "user-already-linked";
    const racingUserId = "user-racing-oid";

    const adminDb: any = vi.fn((table: string) => {
      if (table === "users") {
        const chain: any = {
          select: vi.fn(() => chain),
          where: vi.fn(() => chain),
          whereIn: vi.fn(async () => [
            {
              tenant: "tenant-1",
              user_id: existingUserId,
              email: "existing@contoso.com",
              is_inactive: false,
            },
            {
              tenant: "tenant-1",
              user_id: racingUserId,
              email: "racing@contoso.com",
              is_inactive: false,
            },
          ]),
        };
        return chain;
      }

      if (table === "user_auth_accounts") {
        const selectChain: any = {
          select: vi.fn(() => selectChain),
          where: vi.fn(() => selectChain),
          whereIn: vi.fn(() => selectChain),
          insert: insertMock,
          then: (resolve: (value: unknown) => unknown) =>
            Promise.resolve([
              {
                tenant: "tenant-1",
                user_id: existingUserId,
                provider: "microsoft",
                provider_email: "existing@contoso.com",
              },
            ]).then(resolve),
        };
        return selectChain;
      }

      throw new Error(`Unexpected table ${table}`);
    });
    adminDb.fn = { now: vi.fn(() => "db-now") };

    const result = await executeBulkSsoAssignment(
      {
        providers: ["microsoft"],
        userIds: [existingUserId, racingUserId],
        userType: "internal",
        mode: "link",
      },
      {
        tenant: "tenant-1",
        actorUserId: "admin-1",
        adminDb,
      }
    );

    expect(result.summary.providers).toEqual([
      {
        provider: "microsoft",
        candidates: 2,
        linked: 1,
        alreadyLinked: 1,
        skippedInactive: 0,
      },
    ]);
    expect(insertMock).toHaveBeenCalledTimes(1);
    expect(insertMock).toHaveBeenCalledWith([
      expect.objectContaining({
        tenant: "tenant-1",
        user_id: racingUserId,
        provider: "microsoft",
        provider_account_id: "racing@contoso.com",
        provider_email: "racing@contoso.com",
      }),
    ]);
    expect(onConflictMock).toHaveBeenCalledWith(["tenant", "user_id", "provider"]);
    expect(ignoreMock).toHaveBeenCalledTimes(1);
    expect(mergeMock).not.toHaveBeenCalled();
  });
});
