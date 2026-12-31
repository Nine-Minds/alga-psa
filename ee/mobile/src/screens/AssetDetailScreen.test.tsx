import React from "react";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (_key: string, fallback?: string) => fallback ?? _key }),
}));

const mockGetAsset = vi.fn();
const mockGetMaintenance = vi.fn();
const mockGetHistory = vi.fn();
const mockGetTickets = vi.fn();
const mockGetSoftware = vi.fn();
const mockRecordMaintenance = vi.fn();
const mockGetNotes = vi.fn();
const mockSaveNotes = vi.fn();
const mockLink = vi.fn();
vi.mock("../api/assets", () => ({
  getAsset: (...args: unknown[]) => mockGetAsset(...args),
  getAssetMaintenance: (...args: unknown[]) => mockGetMaintenance(...args),
  getAssetHistory: (...args: unknown[]) => mockGetHistory(...args),
  getAssetTickets: (...args: unknown[]) => mockGetTickets(...args),
  getAssetSoftware: (...args: unknown[]) => mockGetSoftware(...args),
  recordAssetMaintenance: (...args: unknown[]) => mockRecordMaintenance(...args),
  getAssetNotes: (...args: unknown[]) => mockGetNotes(...args),
  saveAssetNotes: (...args: unknown[]) => mockSaveNotes(...args),
  linkAssetToTicket: (...args: unknown[]) => mockLink(...args),
}));

const mockListTickets = vi.fn();
const mockGetStatuses = vi.fn();
vi.mock("../api/tickets", () => ({
  listTickets: (...args: unknown[]) => mockListTickets(...args),
  getTicketStatuses: (...args: unknown[]) => mockGetStatuses(...args),
}));

const mockListBoards = vi.fn();
vi.mock("../api/referenceData", () => ({
  listBoards: (...args: unknown[]) => mockListBoards(...args),
}));

const mockListPriorities = vi.fn();
vi.mock("../api/priorities", () => ({
  listPriorities: (...args: unknown[]) => mockListPriorities(...args),
}));

const stableApi = { client: { request: vi.fn() } as never, apiKey: "k", baseUrl: "https://psa.example.com" };
vi.mock("../features/inventory/hooks/useInventoryApi", () => ({
  useInventoryApi: () => stableApi,
}));

const mockListCheckouts = vi.fn();
const mockCheckin = vi.fn();
vi.mock("../api/checkouts", () => ({
  listOpenAssetCheckouts: (...args: unknown[]) => mockListCheckouts(...args),
  checkinCheckout: (...args: unknown[]) => mockCheckin(...args),
}));

const mockLookup = vi.fn();
vi.mock("../api/inventory", () => ({
  lookupInventoryCode: (...args: unknown[]) => mockLookup(...args),
}));

let mockFeatures: Record<string, boolean> = { assetsUpdate: true };
vi.mock("../capabilities/CapabilitiesContext", () => ({
  useCapabilities: () => ({ features: mockFeatures }),
}));

// The scanner's own camera is covered by its tests; here it just hands codes back.
let scannerProps: { visible: boolean; error: string | null; onScan: (code: string) => void } | null = null;
vi.mock("../features/assets/audit/AuditScanner", () => ({
  AuditScanner: (props: { visible: boolean; error: string | null; onScan: (code: string) => void }) => {
    scannerProps = props;
    return null;
  },
}));

const mockShowToast = vi.fn();
vi.mock("../ui/toast/ToastProvider", () => ({
  useToast: () => ({ showToast: mockShowToast }),
}));

import { AssetDetailScreen } from "./AssetDetailScreen";
import { formatDateShort } from "../ui/formatters/dateTime";

const pagination = { page: 1, limit: 50, total: 1, totalPages: 1, hasNext: false, hasPrev: false };

const asset = {
  asset_id: "asset-1",
  asset_tag: "TAG-1",
  name: "Dell Latitude",
  serial_number: "SN-9",
  asset_type: "Workstation",
  status: "active",
  client_id: "client-1",
  client_name: "Acme Corp",
  location: "HQ",
  warranty_end_date: "2030-01-01T00:00:00Z",
  warranty_status: "active",
  purchase_date: "2024-01-01",
};

const inThreeDays = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString();

const maintenance = {
  schedule_id: "sch-1",
  schedule_name: "Quarterly cleanup",
  maintenance_type: "Preventive",
  frequency: "Quarterly",
  next_maintenance: inThreeDays,
  description: "Blow out dust",
};

const history = {
  history_id: "his-1",
  maintenance_type: "Repair",
  description: "Replaced SSD",
  performed_at: "2025-06-01",
  performed_by_user_name: "Jane Tech",
};

const linkedTicket = {
  ticket_id: "lt-1",
  ticket_number: "TKT-001",
  title: "Won't boot",
  status_name: "Open",
  relationship_type: "affected",
};

function ok<T>(data: T) {
  return { ok: true as const, status: 200, data };
}

async function renderScreen(
  navigate: ReturnType<typeof vi.fn> = vi.fn(),
  goBack: ReturnType<typeof vi.fn> = vi.fn(),
  setOptions: ReturnType<typeof vi.fn> = vi.fn(),
): Promise<ReactTestRenderer> {
  let tree!: ReactTestRenderer;
  await act(async () => {
    tree = create(
      <AssetDetailScreen
        route={{ key: "r", name: "AssetDetail", params: { assetId: "asset-1", assetName: "Device" } } as never}
        navigation={{ navigate, goBack, setOptions } as never}
      />,
    );
  });
  return tree;
}

const hosts = (tree: ReactTestRenderer, testID: string): ReactTestInstance[] =>
  tree.root.findAll((node) => typeof node.type === "string" && node.props.testID === testID);

const byLabel = (tree: ReactTestRenderer, label: string): ReactTestInstance[] =>
  tree.root.findAll((node) => typeof node.type === "string" && node.props.accessibilityLabel === label);

function allText(tree: ReactTestRenderer): string {
  const out: string[] = [];
  for (const node of tree.root.findAll((n) => typeof n.type === "string")) {
    const children = node.props.children;
    const push = (value: unknown) => {
      if (typeof value === "string") out.push(value);
    };
    if (Array.isArray(children)) children.forEach(push);
    else push(children);
  }
  return out.join(" | ");
}

describe("AssetDetailScreen", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockFeatures = { assetsUpdate: true };
    scannerProps = null;
    mockListCheckouts.mockResolvedValue(ok({ data: [] }));
    mockCheckin.mockResolvedValue(ok({ data: {} }));
    mockLookup.mockResolvedValue(ok({ data: { type: "none", candidates: [] } }));
    mockGetAsset.mockResolvedValue(ok({ data: asset }));
    mockGetMaintenance.mockResolvedValue(ok({ data: [maintenance] }));
    mockGetHistory.mockResolvedValue(ok({ data: [history] }));
    mockGetTickets.mockResolvedValue(ok({ data: [linkedTicket] }));
    mockGetSoftware.mockResolvedValue(ok({ data: [] }));
    mockRecordMaintenance.mockResolvedValue(ok({ data: {} }));
    mockGetNotes.mockResolvedValue(ok({ data: { document: null, blockData: null, lastUpdated: null } }));
    mockSaveNotes.mockResolvedValue(ok({ data: {} }));
    mockLink.mockResolvedValue(ok({ data: {} }));
    mockListTickets.mockResolvedValue(
      ok({
        data: [{ ticket_id: "tkt-1", ticket_number: "TKT-500", title: "Printer jam", status_name: "Open", client_name: "Acme Corp" }],
        pagination,
      }),
    );
    mockGetStatuses.mockResolvedValue(ok({ data: [{ status_id: "status-1", board_id: "board-1", name: "New", is_closed: false }] }));
    mockListBoards.mockResolvedValue(ok({ data: [{ board_id: "board-1", board_name: "Helpdesk" }], pagination }));
    mockListPriorities.mockResolvedValue(ok({ data: [{ priority_id: "prio-1", priority_name: "High" }], pagination }));
  });

  it("T072 shows Last audited only when the payload carries it", async () => {
    expect(hosts(await renderScreen(), "asset-last-audited")).toHaveLength(0);

    mockGetAsset.mockResolvedValue(
      ok({ data: { ...asset, last_audited_at: "2026-10-16T10:00:00Z", last_audit_result: "present" } }),
    );
    const tree = await renderScreen();
    expect(hosts(tree, "asset-last-audited")).toHaveLength(1);
    // The result label comes from assets.audit.result.*; this harness's t()
    // echoes the key's default, which is the raw slug.
    expect(allText(tree)).toContain("Last audited");
    expect(allText(tree)).toMatch(/Oct 16, 2026 . present/);
  });

  it("renders identity from the asset fixture", async () => {
    const tree = await renderScreen();
    const text = allText(tree);
    expect(text).toContain("Dell Latitude");
    expect(text).toContain("Acme Corp");
    // Warranty badge maps active -> "Under warranty".
    expect(byLabel(tree, "Under warranty").length).toBeGreaterThan(0);
  });

  it("renders maintenance, history and linked tickets from fixtures", async () => {
    const tree = await renderScreen();
    const text = allText(tree);
    expect(text).toContain("Quarterly cleanup");
    expect(text).toContain("Replaced SSD");
    expect(text).toContain("Won't boot");
    expect(hosts(tree, "asset-detail-ticket-lt-1").length).toBe(1);
    expect(hosts(tree, "asset-detail-maintenance-sch-1").length).toBe(1);
    expect(hosts(tree, "asset-detail-history-his-1").length).toBe(1);
  });

  it("shows empty states when sections are empty", async () => {
    mockGetMaintenance.mockResolvedValue(ok({ data: [] }));
    mockGetHistory.mockResolvedValue(ok({ data: [] }));
    mockGetTickets.mockResolvedValue(ok({ data: [] }));
    const tree = await renderScreen();
    const text = allText(tree);
    expect(text).toContain("No tickets linked to this device yet.");
    expect(text).toContain("No maintenance scheduled.");
    expect(text).toContain("No service history yet.");
  });

  it("still renders when the maintenance fetch fails", async () => {
    mockGetMaintenance.mockResolvedValue({ ok: false, status: 500, error: { kind: "server", message: "boom", status: 500 } });
    const tree = await renderScreen();
    const text = allText(tree);
    // Screen degrades the maintenance section but keeps the rest.
    expect(text).toContain("Dell Latitude");
    expect(text).toContain("No maintenance scheduled.");
  });

  it("links an existing ticket to the asset, scoped to the asset's client", async () => {
    const tree = await renderScreen();

    await act(async () => byLabel(tree, "asset-detail-link-ticket")[0].props.onPress());
    await act(async () => {});

    // The ticket list is filtered to the asset's owning client, not all tenants.
    expect(mockListTickets).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ filters: expect.objectContaining({ is_open: true, client_id: "client-1" }) }),
    );

    const row = hosts(tree, "asset-detail-link-ticket-option-tkt-1")[0];
    expect(row).toBeTruthy();
    await act(async () => row.props.onPress());

    expect(mockLink).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ ticketId: "tkt-1", assetId: "asset-1" }),
    );
  });

  it("hands off from the link picker to create-a-ticket when none fits", async () => {
    const navigate = vi.fn();
    const tree = await renderScreen(navigate);

    await act(async () => byLabel(tree, "asset-detail-link-ticket")[0].props.onPress());
    await act(async () => {});

    // The "can't find it?" escape hatch closes the picker and opens the create form.
    await act(async () => hosts(tree, "asset-detail-link-ticket-create-instead")[0].props.onPress());
    await act(async () => {});

    expect(navigate).toHaveBeenCalledWith("CreateTicket", expect.objectContaining({ clientId: "client-1" }));
  });

  it("opens the shared create form with this asset already picked", async () => {
    const navigate = vi.fn();
    const tree = await renderScreen(navigate);

    await act(async () => byLabel(tree, "asset-detail-create-ticket")[0].props.onPress());
    await act(async () => {});

    // One create form for every route in: the asset seeds the device picker
    // rather than a separate create-from-asset dialog (alga-2026-0002785).
    expect(navigate).toHaveBeenCalledWith("CreateTicket", {
      clientId: "client-1",
      clientName: "Acme Corp",
      assets: [{ asset_id: "asset-1", name: "Dell Latitude" }],
    });
  });

  it("links to the stock movement trail for an inventory-sourced asset", async () => {
    mockGetAsset.mockResolvedValue(ok({ data: { ...asset, stock_unit_id: "unit-7" } }));
    const navigate = vi.fn();
    const tree = await renderScreen(navigate);

    const link = hosts(tree, "asset-detail-view-provenance")[0];
    expect(link).toBeTruthy();
    act(() => link.props.onPress());
    expect(navigate).toHaveBeenCalledWith("StockUnitDetail", { unitId: "unit-7" });
  });

  it("hides stock provenance for a manually created asset", async () => {
    const tree = await renderScreen();
    expect(hosts(tree, "asset-detail-view-provenance").length).toBe(0);
  });

  it("renders installed software when the RMM reports it", async () => {
    mockGetSoftware.mockResolvedValue(
      ok({ data: [{ software_id: "sw-1", name: "Google Chrome", version: "120.0", publisher: "Google LLC" }] }),
    );
    const tree = await renderScreen();
    const text = allText(tree);
    expect(text).toContain("Google Chrome");
    expect(text).toContain("Google LLC");
    expect(hosts(tree, "asset-detail-software-sw-1").length).toBe(1);
  });

  it("records a scheduled maintenance task as done", async () => {
    const tree = await renderScreen();

    await act(async () => hosts(tree, "asset-detail-maintenance-done-sch-1")[0].props.onPress());
    await act(async () => {});

    act(() => byLabel(tree, "asset-detail-maintenance-note")[0].props.onChangeText("Blew out dust"));
    await act(async () => byLabel(tree, "asset-detail-maintenance-record-submit")[0].props.onPress());

    expect(mockRecordMaintenance).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        assetId: "asset-1",
        data: expect.objectContaining({ schedule_id: "sch-1", description: "Blew out dust" }),
      }),
    );
    // Records refetch maintenance + history after a successful write.
    expect(mockGetMaintenance).toHaveBeenCalledTimes(2);
  });

  it("renders existing notes flattened from BlockNote content", async () => {
    mockGetNotes.mockResolvedValue(
      ok({
        data: {
          document: {},
          blockData: [{ type: "paragraph", content: [{ type: "text", text: "Left in rack B4" }] }],
          lastUpdated: "2026-07-17T00:00:00Z",
        },
      }),
    );
    const tree = await renderScreen();
    expect(allText(tree)).toContain("Left in rack B4");
  });

  it("shows an empty state when the device has no notes", async () => {
    const tree = await renderScreen();
    expect(allText(tree)).toContain("No notes on this device yet.");
  });

  it("appends a new note without clobbering existing content", async () => {
    mockGetNotes.mockResolvedValue(
      ok({
        data: {
          document: {},
          blockData: [{ type: "heading", content: [{ type: "text", text: "Runbook" }] }],
          lastUpdated: null,
        },
      }),
    );
    const tree = await renderScreen();

    await act(async () => hosts(tree, "asset-detail-add-note")[0].props.onPress());
    act(() => byLabel(tree, "asset-detail-note-input")[0].props.onChangeText("Swapped PSU"));
    await act(async () => byLabel(tree, "asset-detail-note-submit")[0].props.onPress());

    expect(mockSaveNotes).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        assetId: "asset-1",
        blockData: [
          { type: "heading", content: [{ type: "text", text: "Runbook" }] },
          expect.objectContaining({ type: "paragraph", content: [expect.objectContaining({ text: "Swapped PSU" })] }),
        ],
      }),
    );
    // Refetches after a successful save.
    expect(mockGetNotes).toHaveBeenCalledTimes(2);
  });

  it("blocks Add note and never saves when the notes read fails", async () => {
    mockGetNotes.mockResolvedValue({
      ok: false,
      status: 500,
      error: { kind: "http", status: 500, message: "Failed to get asset notes" },
    });
    const tree = await renderScreen();

    expect(hosts(tree, "asset-detail-add-note")).toHaveLength(0);
    expect(allText(tree)).toContain("Couldn't load notes");
    expect(allText(tree)).not.toContain("No notes on this device yet.");
    expect(mockSaveNotes).not.toHaveBeenCalled();
  });

  it("keeps Add note available when the notes read succeeds", async () => {
    const tree = await renderScreen();
    expect(hosts(tree, "asset-detail-add-note")).toHaveLength(1);
    expect(allText(tree)).not.toContain("Couldn't load notes");
  });

  describe.each([
    ["403", { kind: "permission", status: 403, message: "Permission denied: Cannot read asset" }],
    ["404", { kind: "http", status: 404, message: "Asset not found" }],
  ])("unavailable record (%s)", (_label, error) => {
    it("shows the unavailable state with no record content, not the route assetName, and no Retry", async () => {
      mockGetAsset.mockResolvedValue({ ok: false, status: (error as { status: number }).status, error });
      const goBack = vi.fn();
      const setOptions = vi.fn();
      const tree = await renderScreen(vi.fn(), goBack, setOptions);
      const text = allText(tree);
      // The header title is derived from the assetName param; it must be replaced.
      expect(setOptions).toHaveBeenCalledWith({ title: "Asset" });
      expect(JSON.stringify(setOptions.mock.calls)).not.toContain("Device");
      expect(text).toContain("Not found, or you don't have access");
      expect(text).not.toContain("Device"); // assetName route param
      expect(text).not.toContain("Dell Latitude");
      expect(hosts(tree, "asset-detail-retry")).toHaveLength(0);
      act(() => hosts(tree, "record-unavailable-back")[0].props.onPress());
      expect(goBack).toHaveBeenCalled();
    });
  });

  it("keeps Retry for network, timeout and server errors", async () => {
    for (const error of [
      { kind: "network", message: "Network request failed" },
      { kind: "timeout", message: "Request timed out" },
      { kind: "server", status: 500, message: "boom" },
    ]) {
      mockGetAsset.mockResolvedValue({ ok: false, error });
      const tree = await renderScreen();
      expect(hosts(tree, "asset-detail-retry")).toHaveLength(1);
      expect(allText(tree)).not.toContain("Not found, or you don't have access");
    }
  });
  describe("S42 holder line and check-in by scan", () => {
    const openCheckout = {
      checkout_id: "co-1",
      item_kind: "asset",
      item_id: "asset-1",
      holder_kind: "contact",
      holder_id: "contact-1",
      holder_name: "Jane Doe",
      expected_checkin_at: "2030-03-05",
      checked_in_at: null,
      state: "open",
      acceptance_state: "pending",
      is_overdue: false,
    };
    const withCheckout = (over: Record<string, unknown> = {}) =>
      mockListCheckouts.mockResolvedValue(ok({ data: [{ ...openCheckout, ...over }] }));
    const press = async (node: ReactTestInstance) => {
      await act(async () => {
        node.props.onPress();
      });
    };
    const openScanner = async (tree: ReactTestRenderer) => {
      await press(hosts(tree, "asset-checkin")[0]);
      expect(scannerProps?.visible).toBe(true);
    };

    it("T034 shows the holder name, due date and acceptance badge, never an id", async () => {
      withCheckout();
      const tree = await renderScreen();
      const text = allText(tree);
      expect(mockListCheckouts).toHaveBeenCalledWith(
        stableApi.client,
        expect.objectContaining({ apiKey: "k", assetId: "asset-1" }),
      );
      expect(text).toContain("Holder");
      expect(text).toContain("Jane Doe (Contact)");
      expect(text).toContain("Mar 5, 2030");
      expect(byLabel(tree, "Acceptance pending").length).toBeGreaterThan(0);
      expect(text).not.toContain("contact-1");
      expect(text).not.toContain("Assigned to");
    });

    it("shows a midnight-UTC due date as its own calendar day west of UTC", async () => {
      const previousTz = process.env.TZ;
      process.env.TZ = "America/Los_Angeles";
      try {
        withCheckout({ expected_checkin_at: "2030-03-05T00:00:00.000Z" });
        const tree = await renderScreen();
        expect(hosts(tree, "asset-holder-due")).toHaveLength(1);
        const due = allText(tree);
        expect(due).toContain(formatDateShort("2030-03-05"));
        expect(due).not.toContain(formatDateShort("2030-03-04"));

        withCheckout({ expected_checkin_at: "2030-03-05T17:30:00.000Z" });
        const timed = await renderScreen();
        expect(allText(timed)).toContain(formatDateShort("2030-03-05T17:30:00.000Z"));
      } finally {
        if (previousTz === undefined) delete process.env.TZ;
        else process.env.TZ = previousTz;
      }
    });

    it("T034 marks an overdue checkout and handles a non-contact holder", async () => {
      withCheckout({ holder_kind: "location", holder_name: "Server room", is_overdue: true, acceptance_state: "not_required" });
      const tree = await renderScreen();
      const text = allText(tree);
      expect(text).toContain("Server room (Location)");
      expect(text).toContain("Mar 5, 2030 (Overdue)");
      expect(byLabel(tree, "Overdue").length).toBeGreaterThan(0);
      expect(byLabel(tree, "Acceptance pending")).toHaveLength(0);
      expect(byLabel(tree, "Accepted")).toHaveLength(0);
    });

    it("T034 shows only the kind when the holder has no readable name", async () => {
      withCheckout({ holder_kind: "asset", holder_name: null, acceptance_state: "declined" });
      const tree = await renderScreen();
      expect(allText(tree)).toContain("Device");
      expect(byLabel(tree, "Declined").length).toBeGreaterThan(0);
    });

    it("T034 says so when nobody holds the asset", async () => {
      const tree = await renderScreen();
      expect(allText(tree)).toContain("Not checked out");
      expect(hosts(tree, "asset-checkin")).toHaveLength(0);
    });

    it("keeps the Assigned to line when the ledger cannot be read", async () => {
      mockListCheckouts.mockResolvedValue({ ok: false, error: { kind: "http", status: 404, message: "nope" } });
      mockGetAsset.mockResolvedValue(ok({ data: { ...asset, contact_name: "Old Assignee" } }));
      const tree = await renderScreen();
      expect(allText(tree)).toContain("Assigned to");
      expect(allText(tree)).toContain("Old Assignee");
      expect(hosts(tree, "asset-checkin")).toHaveLength(0);
    });

    describe("shared-workspace assets", () => {
      const sharedAsset = () =>
        mockGetAsset.mockResolvedValue(
          ok({ data: { ...asset, contact_name: "Old Assignee", group: { kind: "shared_workspace", name: "Front Desk Pool" } } }),
        );

      it("shows the workspace row, holder line and Check in for an open checkout", async () => {
        sharedAsset();
        withCheckout();
        const tree = await renderScreen();
        const text = allText(tree);
        expect(text).toContain("Shared workspace");
        expect(text).toContain("Front Desk Pool");
        expect(hosts(tree, "asset-holder")).toHaveLength(1);
        expect(hosts(tree, "asset-holder-due")).toHaveLength(1);
        expect(text).toContain("Jane Doe (Contact)");
        expect(byLabel(tree, "Acceptance pending").length).toBeGreaterThan(0);
        expect(hosts(tree, "asset-checkin")).toHaveLength(1);
      });

      it("shows the workspace row and Not checked out, without Check in, when nobody holds it", async () => {
        sharedAsset();
        const tree = await renderScreen();
        const text = allText(tree);
        expect(text).toContain("Front Desk Pool");
        expect(text).toContain("Not checked out");
        expect(hosts(tree, "asset-checkin")).toHaveLength(0);
      });

      it("shows only the workspace row when the ledger read fails", async () => {
        sharedAsset();
        mockListCheckouts.mockResolvedValue({ ok: false, error: { kind: "http", status: 404, message: "nope" } });
        const tree = await renderScreen();
        const text = allText(tree);
        expect(text).toContain("Front Desk Pool");
        expect(hosts(tree, "asset-holder")).toHaveLength(0);
        expect(text).not.toContain("Not checked out");
        expect(text).not.toContain("Assigned to");
        expect(text).not.toContain("Old Assignee");
        expect(hosts(tree, "asset-checkin")).toHaveLength(0);
      });
    });

    it("T034 hides Check in without asset update permission", async () => {
      withCheckout();
      mockFeatures = { assetsUpdate: false };
      const tree = await renderScreen();
      expect(hosts(tree, "asset-checkin")).toHaveLength(0);
    });

    it("T034 a matching scan checks in and the screen refreshes to no holder", async () => {
      withCheckout();
      const tree = await renderScreen();
      await openScanner(tree);
      mockListCheckouts.mockResolvedValue(ok({ data: [] }));
      await act(async () => {
        scannerProps!.onScan(" tag-1 ");
      });
      expect(mockCheckin).toHaveBeenCalledTimes(1);
      expect(mockCheckin).toHaveBeenCalledWith(stableApi.client, { apiKey: "k", checkoutId: "co-1" });
      expect(mockShowToast).toHaveBeenCalledWith(expect.objectContaining({ tone: "success" }));
      expect(allText(tree)).toContain("Not checked out");
      expect(hosts(tree, "asset-checkin")).toHaveLength(0);
    });

    it("accepts the serial number and this asset's record URL", async () => {
      withCheckout();
      const tree = await renderScreen();
      await openScanner(tree);
      await act(async () => {
        scannerProps!.onScan("sn-9");
      });
      expect(mockCheckin).toHaveBeenCalledTimes(1);

      mockCheckin.mockClear();
      const tree2 = await renderScreen();
      await openScanner(tree2);
      await act(async () => {
        scannerProps!.onScan("https://psa.example.com/msp/assets/asset-1");
      });
      expect(mockCheckin).toHaveBeenCalledTimes(1);
    });

    it("T034 a mismatched scan makes no check-in call and shows an error", async () => {
      withCheckout();
      const tree = await renderScreen();
      await openScanner(tree);
      await act(async () => {
        scannerProps!.onScan("OTHER-TAG");
      });
      expect(mockCheckin).not.toHaveBeenCalled();
      expect(scannerProps?.error).toContain("doesn't match");
      expect(allText(tree)).toContain("Jane Doe");

      await act(async () => {
        scannerProps!.onScan("https://psa.example.com/msp/assets/other-asset");
      });
      await act(async () => {
        scannerProps!.onScan("https://evil.example.org/msp/assets/asset-1");
      });
      expect(mockCheckin).not.toHaveBeenCalled();
    });

    it("T034 a check-in API error shows a toast and keeps the holder", async () => {
      withCheckout();
      mockCheckin.mockResolvedValue({ ok: false, status: 403, error: { kind: "permission", status: 403, message: "denied" } });
      const tree = await renderScreen();
      await openScanner(tree);
      await act(async () => {
        scannerProps!.onScan("TAG-1");
      });
      expect(mockShowToast).toHaveBeenCalledWith(
        expect.objectContaining({ tone: "error", message: "You can't check this device in." }),
      );
      expect(allText(tree)).toContain("Jane Doe");
    });

    it.each([
      ["409 already checked in", { kind: "http", status: 409, message: 'Checkout "0b7e1f9a-1111-4222-8333-944455556666" is not open' }, "This device was already checked in."],
      ["500 server error", { kind: "server", status: 500, message: 'select "x" from "asset_checkout_settings" failed' }, "Couldn't check the device in"],
    ])("never shows server error text on a check-in failure (%s)", async (_label, error, expected) => {
      withCheckout();
      mockCheckin.mockResolvedValue({ ok: false, status: error.status, error });
      const tree = await renderScreen();
      await openScanner(tree);
      await act(async () => {
        scannerProps!.onScan("TAG-1");
      });
      expect(mockShowToast).toHaveBeenCalledWith(expect.objectContaining({ tone: "error", message: expected }));
      const shown = mockShowToast.mock.calls.map((call) => String(call[0]?.message)).join(" ");
      expect(shown).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-|asset_checkout_settings/);
    });

    it("surfaces a network failure's message", async () => {
      withCheckout();
      mockCheckin.mockResolvedValue({ ok: false, error: { kind: "network", message: "Offline" } });
      const tree = await renderScreen();
      await openScanner(tree);
      await act(async () => {
        scannerProps!.onScan("TAG-1");
      });
      expect(mockShowToast).toHaveBeenCalledWith(expect.objectContaining({ tone: "error", message: "Offline" }));
    });

    it("does not submit twice while a check-in is in flight", async () => {
      withCheckout();
      let release!: (value: unknown) => void;
      mockCheckin.mockReturnValue(new Promise((resolve) => { release = resolve; }));
      const tree = await renderScreen();
      await openScanner(tree);
      await act(async () => {
        void scannerProps!.onScan("TAG-1");
        void scannerProps!.onScan("TAG-1");
      });
      expect(mockCheckin).toHaveBeenCalledTimes(1);
      await act(async () => {
        release(ok({ data: {} }));
      });
    });
  });
});
