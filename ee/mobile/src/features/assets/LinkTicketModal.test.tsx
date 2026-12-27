import React from "react";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: string) => (typeof fallback === "string" ? fallback : key),
  }),
}));

const mockListTickets = vi.fn();
vi.mock("../../api/tickets", () => ({
  listTickets: (...args: unknown[]) => mockListTickets(...args),
}));

vi.mock("../../api/assets", () => ({ linkAssetToTicket: vi.fn() }));
vi.mock("../../ui/toast/ToastProvider", () => ({ useToast: () => ({ showToast: vi.fn() }) }));

import { LinkTicketModal } from "./LinkTicketModal";

const ok = <T,>(data: T) => ({ ok: true as const, status: 200, data });
const apiClient = { request: vi.fn() } as never;

function hosts(tree: ReactTestRenderer, testID: string): ReactTestInstance[] {
  return tree.root.findAll((node) => typeof node.type === "string" && node.props.testID === testID);
}

function byLabel(tree: ReactTestRenderer, label: string): ReactTestInstance[] {
  return tree.root.findAll((node) => typeof node.type === "string" && node.props.accessibilityLabel === label);
}

async function renderModal() {
  let tree!: ReactTestRenderer;
  await act(async () => {
    tree = create(
      <LinkTicketModal
        visible
        client={apiClient}
        apiKey="key"
        assetId="asset-1"
        clientId="client-1"
        onClose={vi.fn()}
        onLinked={vi.fn()}
      />,
    );
  });
  return tree;
}

describe("LinkTicketModal", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockListTickets.mockResolvedValue(
      ok({
        data: [
          { ticket_id: "tk-1", ticket_number: "TK-100", title: "Onboard front desk", status_name: "Open", client_name: "Emerald City" },
        ],
        pagination: { page: 1, limit: 50, total: 1, totalPages: 1 },
      }),
    );
  });

  it("opens with the asset's own client's open tickets", async () => {
    const tree = await renderModal();
    expect(mockListTickets).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ filters: { is_open: true, client_id: "client-1" }, search: undefined }),
    );
    expect(hosts(tree, "asset-detail-link-ticket-option-tk-1")).toHaveLength(1);
  });

  /**
   * The same reason the inventory install picker searches server-side: a
   * number carried over from a previous PSA is an origin link, not a column of
   * the first page, so a client-side filter would never find it.
   */
  it("searches server-side so an imported source ticket number finds its ticket", async () => {
    vi.useFakeTimers();
    try {
      const tree = await renderModal();
      mockListTickets.mockResolvedValue(
        ok({
          data: [
            { ticket_id: "tk-9", ticket_number: "TK-900", title: "Replace switch", status_name: "Open", client_name: "Emerald City" },
          ],
          pagination: { page: 1, limit: 50, total: 1, totalPages: 1 },
        }),
      );
      await act(async () => byLabel(tree, "asset-detail-link-ticket-search")[0].props.onChangeText("MSPM-4821"));
      await act(async () => { await vi.advanceTimersByTimeAsync(300); });

      expect(mockListTickets).toHaveBeenLastCalledWith(
        expect.anything(),
        expect.objectContaining({ search: "MSPM-4821", filters: { is_open: true, client_id: "client-1" } }),
      );
      expect(hosts(tree, "asset-detail-link-ticket-option-tk-9")).toHaveLength(1);
      expect(hosts(tree, "asset-detail-link-ticket-option-tk-1")).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
