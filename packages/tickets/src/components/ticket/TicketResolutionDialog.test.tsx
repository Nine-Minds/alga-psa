/* @vitest-environment jsdom */
/// <reference types="@testing-library/jest-dom/vitest" />

import React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import TicketResolutionDialog from "./TicketResolutionDialog";
import { TicketDataSourceProvider } from "./TicketDataSourceContext";
import { nativeTicketDataSource } from "../../lib/nativeTicketDataSource";
import { composeTicketDataSource } from "../../lib/ticketDataSource";

const DEFAULT_BLOCK = [
  {
    type: "paragraph",
    props: {
      textAlignment: "left",
      backgroundColor: "default",
      textColor: "default",
    },
    content: [{ type: "text", text: "", styles: {} }],
  },
];

const uploadSessionMock = vi.hoisted(() => ({
  deleteTrackedDraftClipboardImages: vi.fn(),
  isDeletingDraftImages: false,
  keepDraftClipboardImages: vi.fn(),
  requestDiscard: vi.fn(),
  resetDraftTracking: vi.fn(),
  setShowDraftCancelDialog: vi.fn(),
  showDraftCancelDialog: false,
  uploadFile: vi.fn(),
}));

vi.mock("next/dynamic", () => ({
  default: () =>
    function MockTextEditor({
      initialContent,
      onContentChange,
      footerActions,
    }: {
      initialContent: typeof DEFAULT_BLOCK;
      onContentChange: (blocks: typeof DEFAULT_BLOCK) => void;
      footerActions?: React.ReactNode;
    }) {
      const [value, setValue] = React.useState(
        initialContent[0]?.content[0]?.text ?? "",
      );

      return (
        <div>
          <textarea
            aria-label="Resolution"
            value={value}
            onChange={(event) => {
              const nextValue = event.target.value;
              setValue(nextValue);
              onContentChange(
                nextValue
                  ? [
                      {
                        ...DEFAULT_BLOCK[0],
                        content: [{ type: "text", text: nextValue, styles: {} }],
                      },
                    ]
                  : DEFAULT_BLOCK,
              );
            }}
          />
          {/* The real editor renders this slot next to Attach files; the
              Cc/Bcc toggle lives there. */}
          {footerActions}
        </div>
      );
    },
}));

vi.mock("../../actions/clientLookupActions", () => ({
  getContactsByClient: vi.fn(async () => []),
}));

vi.mock("@alga-psa/user-composition/actions/userQueryActions", () => ({
  getAllUsers: vi.fn(async () => []),
}));

vi.mock("@alga-psa/ui/editor", () => ({ TextEditor: vi.fn() }));

vi.mock("@alga-psa/user-composition/actions", () => ({
  searchUsersForMentions: vi.fn(),
}));

vi.mock("./TicketConversation", () => ({
  DEFAULT_BLOCK: [
    {
      type: "paragraph",
      props: {
        textAlignment: "left",
        backgroundColor: "default",
        textColor: "default",
      },
      content: [{ type: "text", text: "", styles: {} }],
    },
  ],
}));

vi.mock("./useTicketRichTextUploadSession", () => ({
  useTicketRichTextUploadSession: () => uploadSessionMock,
}));

vi.mock("@alga-psa/ui/lib/i18n/client", () => ({
  useTranslation: () => ({
    t: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}));

// The real Radix switch needs ResizeObserver, which jsdom lacks; this keeps the
// suite on the internal-flag behavior rather than the design system.
vi.mock("@alga-psa/ui/components/Switch", () => ({
  Switch: ({
    id,
    checked,
    onCheckedChange,
    disabled,
  }: {
    id: string;
    checked: boolean;
    onCheckedChange: (checked: boolean) => void;
    disabled?: boolean;
  }) => (
    <button
      id={id}
      type="button"
      role="switch"
      aria-checked={checked}
      disabled={disabled}
      onClick={() => onCheckedChange(!checked)}
    />
  ),
}));

vi.mock("@alga-psa/ui/components/CustomSelect", () => ({
  default: ({
    id,
    label,
    value,
    options,
    onValueChange,
    disabled,
  }: {
    id: string;
    label: string;
    value: string | null;
    options: { value: string; label: string }[];
    onValueChange: (value: string) => void;
    disabled?: boolean;
  }) => (
    <label>
      {label}
      <select
        id={id}
        value={value ?? ""}
        onChange={(event) => onValueChange(event.target.value)}
        disabled={disabled}
      >
        <option value="">Select a close status</option>
        {options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
    </label>
  ),
}));

describe("TicketResolutionDialog", () => {
  it("requires a close status, then submits blocks and suppression", async () => {
    const onConfirm = vi.fn().mockResolvedValue(true);

    render(
      <TicketResolutionDialog
        id="ticket-resolution-close"
        isOpen
        ticketId="ticket-1"
        statusOptions={[
          { value: "resolved", label: "Resolved" },
          { value: "closed", label: "Closed" },
        ]}
        onClose={vi.fn()}
        onConfirm={onConfirm}
      />,
    );
    uploadSessionMock.resetDraftTracking.mockClear();

    expect(
      screen.getByText(
        "Choose a close status. Add a resolution, or leave it blank to close without one.",
      ),
    ).toBeInTheDocument();
    const confirm = screen.getByRole("button", { name: "Resolve and close" });
    expect(confirm).toBeDisabled();

    fireEvent.change(screen.getByLabelText("Resolution"), {
      target: { value: "  Replaced the failed switch.  " },
    });
    expect(confirm).toBeDisabled();

    fireEvent.change(screen.getByLabelText("Close status"), {
      target: { value: "resolved" },
    });
    expect(confirm).toBeEnabled();
    fireEvent.click(confirm);

    expect(onConfirm).toHaveBeenCalledWith(
      "resolved",
      [
        {
          ...DEFAULT_BLOCK[0],
          content: [
            {
              type: "text",
              text: "  Replaced the failed switch.  ",
              styles: {},
            },
          ],
        },
      ],
      {
        suppressContactNotifications: false,
        suppressInternalNotifications: false,
      },
      false,
      undefined,
    );
    await waitFor(() => {
      expect(uploadSessionMock.resetDraftTracking).toHaveBeenCalledOnce();
    });
  });

  // A resolution is optional: picking a close status is the only requirement.
  it("closes with no resolution when the editor is left empty", async () => {
    const onConfirm = vi.fn().mockResolvedValue(true);

    render(
      <TicketResolutionDialog
        id="ticket-resolution-close"
        isOpen
        ticketId="ticket-1"
        statusOptions={[{ value: "closed", label: "Closed" }]}
        onClose={vi.fn()}
        onConfirm={onConfirm}
      />,
    );

    const confirm = screen.getByRole("button", { name: "Resolve and close" });
    expect(confirm).toBeEnabled();
    fireEvent.click(confirm);

    expect(onConfirm).toHaveBeenCalledWith(
      "closed",
      DEFAULT_BLOCK,
      {
        suppressContactNotifications: false,
        suppressInternalNotifications: false,
      },
      false,
      undefined,
    );
    await waitFor(() => expect(onConfirm).toHaveBeenCalledOnce());
  });

  // Whitespace is not a resolution; the close still goes through without one.
  it("treats a whitespace-only resolution as empty", () => {
    const onConfirm = vi.fn().mockResolvedValue(true);

    render(
      <TicketResolutionDialog
        id="ticket-resolution-close"
        isOpen
        ticketId="ticket-1"
        statusOptions={[{ value: "closed", label: "Closed" }]}
        onClose={vi.fn()}
        onConfirm={onConfirm}
      />,
    );

    fireEvent.change(screen.getByLabelText("Resolution"), {
      target: { value: "   " },
    });
    fireEvent.click(screen.getByRole("button", { name: "Resolve and close" }));

    expect(onConfirm).toHaveBeenCalledWith(
      "closed",
      [
        {
          ...DEFAULT_BLOCK[0],
          content: [{ type: "text", text: "   ", styles: {} }],
        },
      ],
      expect.any(Object),
      false,
      undefined,
    );
  });

  it("keeps draft image tracking until the async resolution save succeeds", async () => {
    let finishSave: ((saved: boolean) => void) | undefined;
    const onConfirm = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          finishSave = resolve;
        }),
    );

    render(
      <TicketResolutionDialog
        id="ticket-resolution-close"
        isOpen
        ticketId="ticket-1"
        statusOptions={[{ value: "closed", label: "Closed" }]}
        onClose={vi.fn()}
        onConfirm={onConfirm}
      />,
    );
    uploadSessionMock.resetDraftTracking.mockClear();

    fireEvent.change(screen.getByLabelText("Resolution"), {
      target: { value: "Resolved" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Resolve and close" }));

    expect(onConfirm).toHaveBeenCalledOnce();
    expect(uploadSessionMock.resetDraftTracking).not.toHaveBeenCalled();

    finishSave?.(true);
    await waitFor(() => {
      expect(uploadSessionMock.resetDraftTracking).toHaveBeenCalledOnce();
    });
  });

  it("keeps uploaded images tracked when the resolution save fails", async () => {
    const onConfirm = vi.fn().mockResolvedValue(false);

    render(
      <TicketResolutionDialog
        id="ticket-resolution-close"
        isOpen
        ticketId="ticket-1"
        statusOptions={[{ value: "closed", label: "Closed" }]}
        onClose={vi.fn()}
        onConfirm={onConfirm}
      />,
    );
    uploadSessionMock.resetDraftTracking.mockClear();

    fireEvent.change(screen.getByLabelText("Resolution"), {
      target: { value: "Resolved" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Resolve and close" }));

    await waitFor(() => expect(onConfirm).toHaveBeenCalledOnce());
    expect(uploadSessionMock.resetDraftTracking).not.toHaveBeenCalled();
  });

  it("resets the draft, status choice, and suppression whenever the dialog is opened again", () => {
    const props = {
      id: "ticket-resolution-close",
      ticketId: "ticket-1",
      statusOptions: [
        { value: "resolved", label: "Resolved" },
        { value: "closed", label: "Closed" },
      ],
      onClose: vi.fn(),
      onConfirm: vi.fn().mockResolvedValue(true),
    };
    const { rerender } = render(<TicketResolutionDialog {...props} isOpen />);

    fireEvent.change(screen.getByLabelText("Close status"), {
      target: { value: "closed" },
    });
    fireEvent.change(screen.getByLabelText("Resolution"), {
      target: { value: "Temporary draft" },
    });
    fireEvent.click(
      screen.getByRole("checkbox", { name: "Don't notify the customer" }),
    );
    rerender(<TicketResolutionDialog {...props} isOpen={false} />);
    rerender(<TicketResolutionDialog {...props} isOpen />);

    expect(screen.getByLabelText("Close status")).toHaveValue("");
    expect(screen.getByLabelText("Resolution")).toHaveValue("");
    expect(
      screen.getByRole("checkbox", { name: "Don't notify the customer" }),
    ).not.toBeChecked();
    expect(
      screen.getByRole("checkbox", {
        name: "Also don't notify agents and watchers",
      }),
    ).not.toBeChecked();
  });

  it("preserves the draft when navigating to a close-rule action", () => {
    const props = {
      id: "ticket-resolution-close",
      ticketId: "ticket-1",
      statusOptions: [
        { value: "resolved", label: "Resolved" },
        { value: "closed", label: "Closed" },
      ],
      onClose: vi.fn(),
      onConfirm: vi.fn().mockResolvedValue(true),
    };
    const { rerender } = render(<TicketResolutionDialog {...props} isOpen />);
    fireEvent.change(screen.getByLabelText("Close status"), { target: { value: "closed" } });
    fireEvent.change(screen.getByLabelText("Resolution"), { target: { value: "Retained draft" } });
    fireEvent.click(screen.getByRole("checkbox", { name: "Don't notify the customer" }));
    uploadSessionMock.resetDraftTracking.mockClear();

    rerender(<TicketResolutionDialog {...props} isOpen={false} preserveDraftOnReopen />);
    rerender(<TicketResolutionDialog {...props} isOpen preserveDraftOnReopen />);
    expect(screen.getByLabelText("Close status")).toHaveValue("closed");
    expect(screen.getByLabelText("Resolution")).toHaveValue("Retained draft");
    expect(screen.getByRole("checkbox", { name: "Don't notify the customer" })).toBeChecked();
    expect(uploadSessionMock.resetDraftTracking).not.toHaveBeenCalled();
  });

  it("preselects the only available close status", () => {
    render(
      <TicketResolutionDialog
        id="ticket-resolution-close"
        isOpen
        ticketId="ticket-1"
        statusOptions={[{ value: "closed", label: "Closed" }]}
        onClose={vi.fn()}
        onConfirm={vi.fn().mockResolvedValue(true)}
      />,
    );

    expect(screen.getByLabelText("Close status")).toHaveValue("closed");
  });

  it("submits contact and internal notification suppression", () => {
    const onConfirm = vi.fn().mockResolvedValue(true);
    render(
      <TicketResolutionDialog
        id="ticket-resolution-close"
        isOpen
        ticketId="ticket-1"
        statusOptions={[{ value: "closed", label: "Closed" }]}
        onClose={vi.fn()}
        onConfirm={onConfirm}
      />,
    );

    const contactSuppression = screen.getByRole("checkbox", {
      name: "Don't notify the customer",
    });
    const internalSuppression = screen.getByRole("checkbox", {
      name: "Also don't notify agents and watchers",
    });
    expect(contactSuppression).not.toBeChecked();
    expect(internalSuppression).toBeDisabled();

    fireEvent.click(contactSuppression);
    expect(internalSuppression).toBeEnabled();
    fireEvent.click(internalSuppression);
    fireEvent.change(screen.getByLabelText("Resolution"), {
      target: { value: "Resolved" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Resolve and close" }));

    expect(onConfirm).toHaveBeenCalledWith(
      "closed",
      expect.any(Array),
      {
        suppressContactNotifications: true,
        suppressInternalNotifications: true,
      },
      false,
      undefined,
    );
  });

  // An internal resolution satisfies the board's resolution-comment close rule
  // without the body reaching the client portal or the close email.
  it("submits the resolution as internal when the toggle is on", () => {
    const onConfirm = vi.fn().mockResolvedValue(true);
    render(
      <TicketResolutionDialog
        id="ticket-resolution-close"
        isOpen
        ticketId="ticket-1"
        statusOptions={[{ value: "closed", label: "Closed" }]}
        onClose={vi.fn()}
        onConfirm={onConfirm}
      />,
    );

    const internalToggle = screen.getByRole("switch", { name: "Mark as Internal" });
    expect(internalToggle).toHaveAttribute("aria-checked", "false");
    fireEvent.click(internalToggle);
    fireEvent.change(screen.getByLabelText("Resolution"), {
      target: { value: "Swapped the PSU; no client-facing detail." },
    });
    fireEvent.click(screen.getByRole("button", { name: "Resolve and close" }));

    expect(onConfirm).toHaveBeenCalledWith(
      "closed",
      expect.any(Array),
      {
        suppressContactNotifications: false,
        suppressInternalNotifications: false,
      },
      true,
      undefined,
    );
  });

  describe("one-off Cc/Bcc", () => {
    const ccBccProps = {
      id: "ticket-resolution-close",
      ticketId: "ticket-1",
      clientId: "client-1",
      allowEmailRecipients: true,
      statusOptions: [{ value: "closed", label: "Closed" }],
      onClose: vi.fn(),
    };
    const toggle = () =>
      document.getElementById(
        "ticket-resolution-close-ticket-comment-cc-bcc-toggle",
      )!;
    const ccInput = () =>
      document.getElementById(
        "ticket-resolution-close-ticket-comment-cc-input-input",
      ) as HTMLInputElement;
    const bccInput = () =>
      document.getElementById(
        "ticket-resolution-close-ticket-comment-bcc-input-input",
      ) as HTMLInputElement;

    it("T073: sends the Cc and Bcc entered on the resolution", () => {
      const onConfirm = vi.fn().mockResolvedValue(true);
      render(<TicketResolutionDialog {...ccBccProps} isOpen onConfirm={onConfirm} />);

      fireEvent.click(toggle());
      fireEvent.change(ccInput(), { target: { value: "vendor@acme.test" } });
      fireEvent.keyDown(ccInput(), { key: "Enter" });
      fireEvent.change(bccInput(), { target: { value: "boss@msp.test" } });
      fireEvent.keyDown(bccInput(), { key: "Enter" });
      fireEvent.change(screen.getByLabelText("Resolution"), {
        target: { value: "Replaced the switch." },
      });
      fireEvent.click(screen.getByRole("button", { name: "Resolve and close" }));

      expect(onConfirm).toHaveBeenCalledWith(
        "closed",
        expect.any(Array),
        expect.any(Object),
        false,
        { cc: ["vendor@acme.test"], bcc: ["boss@msp.test"] },
      );
    });

    it("T074: an internal resolution never carries the entered recipients", () => {
      const onConfirm = vi.fn().mockResolvedValue(true);
      render(<TicketResolutionDialog {...ccBccProps} isOpen onConfirm={onConfirm} />);

      fireEvent.click(toggle());
      fireEvent.change(ccInput(), { target: { value: "vendor@acme.test" } });
      fireEvent.keyDown(ccInput(), { key: "Enter" });
      fireEvent.click(screen.getByRole("switch", { name: "Mark as Internal" }));
      // Hidden, not discarded: turning Internal off brings the row back.
      expect(ccInput()).toBeNull();
      fireEvent.change(screen.getByLabelText("Resolution"), {
        target: { value: "Swapped the PSU." },
      });
      fireEvent.click(screen.getByRole("button", { name: "Resolve and close" }));

      expect(onConfirm).toHaveBeenCalledWith(
        "closed",
        expect.any(Array),
        expect.any(Object),
        true,
        undefined,
      );
    });

    it("T075: an invalid address blocks the close until it is fixed", () => {
      const onConfirm = vi.fn().mockResolvedValue(true);
      render(<TicketResolutionDialog {...ccBccProps} isOpen onConfirm={onConfirm} />);

      fireEvent.change(screen.getByLabelText("Resolution"), {
        target: { value: "Replaced the switch." },
      });
      const confirm = screen.getByRole("button", { name: "Resolve and close" });
      expect(confirm).toBeEnabled();

      fireEvent.click(toggle());
      fireEvent.change(ccInput(), { target: { value: "not-an-address" } });
      fireEvent.keyDown(ccInput(), { key: "Enter" });
      expect(confirm).toBeDisabled();

      fireEvent.change(ccInput(), { target: { value: "vendor@acme.test" } });
      fireEvent.keyDown(ccInput(), { key: "Enter" });
      expect(confirm).toBeEnabled();
    });

    // The recipients travel on the resolution comment's metadata, so with no
    // comment to carry them they would be silently dropped.
    it("blocks a no-resolution close while recipients are entered", () => {
      const onConfirm = vi.fn().mockResolvedValue(true);
      render(<TicketResolutionDialog {...ccBccProps} isOpen onConfirm={onConfirm} />);

      const confirm = screen.getByRole("button", { name: "Resolve and close" });
      expect(confirm).toBeEnabled();

      fireEvent.click(toggle());
      fireEvent.change(ccInput(), { target: { value: "vendor@acme.test" } });
      fireEvent.keyDown(ccInput(), { key: "Enter" });
      expect(confirm).toBeDisabled();
      fireEvent.submit(document.getElementById("ticket-resolution-close-form")!);
      expect(onConfirm).not.toHaveBeenCalled();

      fireEvent.change(screen.getByLabelText("Resolution"), {
        target: { value: "Replaced the switch." },
      });
      expect(confirm).toBeEnabled();
    });

    it("T076: reopening the dialog clears the recipients from the last close", () => {
      const props = { ...ccBccProps, onConfirm: vi.fn().mockResolvedValue(true) };
      const { rerender } = render(<TicketResolutionDialog {...props} isOpen />);

      fireEvent.click(toggle());
      fireEvent.change(ccInput(), { target: { value: "vendor@acme.test" } });
      fireEvent.keyDown(ccInput(), { key: "Enter" });

      rerender(<TicketResolutionDialog {...props} isOpen={false} />);
      rerender(<TicketResolutionDialog {...props} isOpen />);

      // Collapsed again, so no stale count badge and no stale chips.
      expect(ccInput()).toBeNull();
      fireEvent.click(toggle());
      expect(ccInput().value).toBe("");
      expect(
        document.getElementById("ticket-resolution-close-email-recipients")!
          .textContent,
      ).not.toContain("vendor@acme.test");
    });

    it("leaves the recipients out when the host does not allow them", () => {
      const onConfirm = vi.fn().mockResolvedValue(true);
      render(
        <TicketResolutionDialog
          {...ccBccProps}
          allowEmailRecipients={false}
          isOpen
          onConfirm={onConfirm}
        />,
      );

      expect(toggle()).toBeNull();
      fireEvent.change(screen.getByLabelText("Resolution"), {
        target: { value: "Replaced the switch." },
      });
      fireEvent.click(screen.getByRole("button", { name: "Resolve and close" }));

      expect(onConfirm).toHaveBeenCalledWith(
        "closed",
        expect.any(Array),
        expect.any(Object),
        false,
        undefined,
      );
    });
  });

  it("resets the internal toggle whenever the dialog is opened again", () => {
    const props = {
      id: "ticket-resolution-close",
      ticketId: "ticket-1",
      statusOptions: [{ value: "closed", label: "Closed" }],
      onClose: vi.fn(),
      onConfirm: vi.fn().mockResolvedValue(true),
    };
    const { rerender } = render(<TicketResolutionDialog {...props} isOpen />);

    fireEvent.click(screen.getByRole("switch", { name: "Mark as Internal" }));
    expect(screen.getByRole("switch", { name: "Mark as Internal" })).toHaveAttribute(
      "aria-checked",
      "true",
    );

    rerender(<TicketResolutionDialog {...props} isOpen={false} />);
    rerender(<TicketResolutionDialog {...props} isOpen />);

    expect(screen.getByRole("switch", { name: "Mark as Internal" })).toHaveAttribute(
      "aria-checked",
      "false",
    );
  });

  describe("with audiences in the conversation config", () => {
    const renderWithAudiences = (onConfirm: ReturnType<typeof vi.fn>, audiences: ("requester" | "shared_it" | "organization_private")[]) =>
      render(
        <TicketDataSourceProvider dataSource={composeTicketDataSource(nativeTicketDataSource, { conversation: { audiences } })}>
          <TicketResolutionDialog
            id="ticket-resolution-close"
            isOpen
            ticketId="ticket-1"
            statusOptions={[{ value: "closed", label: "Closed" }]}
            onClose={vi.fn()}
            onConfirm={onConfirm as never}
          />
        </TicketDataSourceProvider>,
      );
    const audienceSelect = () => document.getElementById("ticket-resolution-close-audience-select") as HTMLSelectElement;

    it("replaces the Internal switch, starts on the narrowest native audience, and passes the choice through", () => {
      const onConfirm = vi.fn().mockResolvedValue(true);
      renderWithAudiences(onConfirm, ["requester", "shared_it", "organization_private"]);
      const confirm = screen.getByRole("button", { name: "Resolve and close" });

      expect(screen.queryByRole("switch", { name: /internal/i })).toBeNull();
      // Shared IT cannot carry a resolution: only the native audiences are offered here.
      expect(Array.from(audienceSelect().options).map((o) => o.value)).toEqual(["", "requester", "organization_private"]);
      expect(audienceSelect().value).toBe("organization_private");
      expect(confirm).toBeEnabled();

      fireEvent.change(audienceSelect(), { target: { value: "requester" } });
      fireEvent.click(confirm);
      expect(onConfirm).toHaveBeenCalledTimes(1);
      const args = onConfirm.mock.calls[0];
      expect(args[0]).toBe("closed");
      expect(args[3]).toBe(false);
      expect(args[5]).toBe("requester");
    });

    it("a seat technician, offered Requester and Shared IT, resolves to Requester by default", () => {
      const onConfirm = vi.fn().mockResolvedValue(true);
      renderWithAudiences(onConfirm, ["requester", "shared_it"]);
      expect(audienceSelect().value).toBe("requester");
      fireEvent.click(screen.getByRole("button", { name: "Resolve and close" }));
      expect(onConfirm.mock.calls[0][5]).toBe("requester");
    });

    it("keeps the legacy Internal switch and passes no audience without config", () => {
      const onConfirm = vi.fn().mockResolvedValue(true);
      renderWithAudiences(onConfirm, []);
      expect(audienceSelect()).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "Resolve and close" }));
      expect(onConfirm.mock.calls[0]).toHaveLength(5);
    });
  });
});
