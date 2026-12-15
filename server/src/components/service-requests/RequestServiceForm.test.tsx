/** @vitest-environment jsdom */

import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import "@testing-library/jest-dom";
import { RequestServiceForm } from "./RequestServiceForm";
import { CLIENT_SUBMISSION_KEY_FIELD_NAME } from "./clientSubmissionKey";
import type { BasicFormField } from "../../lib/service-requests/formSchema";

describe("RequestServiceForm long-text fields", () => {
  afterEach(() => cleanup());

  it("submits typed and defaulted answers through FormData and exposes required validity", async () => {
    const user = userEvent.setup();
    const action = vi.fn();
    render(
      <RequestServiceForm
        action={action}
        fields={[
          { key: "details", type: "long-text", label: "Details" },
          { key: "context", type: "long-text", label: "Context" },
          { key: "reason", type: "long-text", label: "Reason", required: true },
        ]}
        initialValues={{ context: "Initial context", reason: "Initial reason" }}
        labels={{
          selectPlaceholder: "Select",
          datePlaceholder: "Date",
          submit: "Submit request",
          requiredField: "This field is required.",
        }}
        clientSubmissionKey="attempt-1"
      />,
    );

    const details = screen.getByRole("textbox", { name: "Details" });
    const context = screen.getByRole("textbox", { name: "Context" });
    const reason = screen.getByRole("textbox", { name: "Reason *" });
    expect(details).toHaveValue("");
    expect(context).toHaveValue("Initial context");
    expect(reason).toHaveValue("Initial reason");
    await user.type(details, "Typed details");
    await user.type(context, " edited");
    await user.type(reason, " appended");
    expect(details).toHaveValue("Typed details");
    expect(context).toHaveValue("Initial context edited");
    expect(reason).toHaveValue("Initial reason appended");

    const form = details.closest("form")!;
    expect(form.noValidate).toBe(true);
    expect((reason as HTMLTextAreaElement).required).toBe(true);
    await user.clear(reason);
    expect(form.checkValidity()).toBe(false);
    await user.type(reason, "Edited required answer");
    expect(form.checkValidity()).toBe(true);

    await user.click(screen.getByRole("button", { name: "Submit request" }));
    expect(action).toHaveBeenCalledTimes(1);
    const submittedData = action.mock.calls[0][0] as FormData;
    expect(submittedData.get("details")).toBe("Typed details");
    expect(submittedData.get("context")).toBe("Initial context edited");
    expect(submittedData.get("reason")).toBe("Edited required answer");
    expect(submittedData.get(CLIENT_SUBMISSION_KEY_FIELD_NAME)).toBe(
      "attempt-1",
    );
  });

  it("allows an optional defaulted long-text answer to be cleared and submitted empty", async () => {
    const user = userEvent.setup();
    const action = vi.fn();
    render(
      <RequestServiceForm
        action={action}
        fields={[{ key: "notes", type: "long-text", label: "Notes" }]}
        initialValues={{ notes: "Default notes" }}
        labels={{
          selectPlaceholder: "Select",
          datePlaceholder: "Date",
          submit: "Submit request",
          requiredField: "This field is required.",
        }}
        clientSubmissionKey="attempt-2"
      />,
    );

    const notes = screen.getByRole("textbox", { name: "Notes" });
    expect(notes).toHaveValue("Default notes");
    await user.clear(notes);
    expect(notes).toHaveValue("");
    await user.click(screen.getByRole("button", { name: "Submit request" }));

    expect(action).toHaveBeenCalledTimes(1);
    const submittedData = action.mock.calls[0][0] as FormData;
    expect(submittedData.get("notes")).toBe("");
  });
});

const vpnReason = () => document.getElementById("request-service-field-vpn_reason");

describe("RequestServiceForm live conditional visibility", () => {
  afterEach(() => cleanup());

  const labels = {
    selectPlaceholder: "Select",
    datePlaceholder: "Date",
    submit: "Submit request",
    requiredField: "This field is required.",
  };
  const visibility = {
    enabled: true,
    rules: [{ fieldKey: "vpn_reason", source: "needs_vpn", operator: "is-true" as const }],
    context: { requesterUserId: "user-1", clientId: "client-1", contactId: null },
  };
  const fields: BasicFormField[] = [
    { key: "needs_vpn", type: "checkbox", label: "Needs VPN" },
    { key: "vpn_reason", type: "short-text", label: "VPN Reason", required: true },
  ];

  it("mounts and unmounts the dependent field as soon as the controller changes", async () => {
    const user = userEvent.setup();
    render(
      <RequestServiceForm
        action={vi.fn()}
        fields={fields}
        initialValues={{}}
        visibility={visibility}
        labels={labels}
        clientSubmissionKey="k"
      />,
    );
    expect(vpnReason()).toBeNull();
    await user.click(screen.getByRole("checkbox", { name: "Needs VPN" }));
    expect(vpnReason()).not.toBeNull();
    await user.click(screen.getByRole("checkbox", { name: "Needs VPN" }));
    expect(vpnReason()).toBeNull();
  });

  it("omits hidden keys from FormData and does not enforce hidden required fields", async () => {
    const user = userEvent.setup();
    const action = vi.fn();
    render(
      <RequestServiceForm
        action={action}
        fields={fields}
        initialValues={{}}
        visibility={visibility}
        labels={labels}
        clientSubmissionKey="k"
      />,
    );
    const form = screen.getByRole("button", { name: "Submit request" }).closest("form")!;
    expect(form.checkValidity()).toBe(true);
    await user.click(screen.getByRole("button", { name: "Submit request" }));
    const data = action.mock.calls[0][0] as FormData;
    expect(data.has("vpn_reason")).toBe(false);

    await user.click(screen.getByRole("checkbox", { name: "Needs VPN" }));
    expect(form.checkValidity()).toBe(false);
    await user.type(vpnReason()!, "Remote");
    expect(form.checkValidity()).toBe(true);
    await user.click(screen.getByRole("button", { name: "Submit request" }));
    expect((action.mock.calls[1][0] as FormData).get("vpn_reason")).toBe("Remote");
  });

  it("renders every field when visibility is disabled", () => {
    render(
      <RequestServiceForm
        action={vi.fn()}
        fields={fields}
        initialValues={{}}
        visibility={{ ...visibility, enabled: false }}
        labels={labels}
        clientSubmissionKey="k"
      />,
    );
    expect(vpnReason()).not.toBeNull();
  });

  it("blocks submit on a revealed, empty required field and keeps the client's answers", async () => {
    const user = userEvent.setup();
    const action = vi.fn();
    render(
      <RequestServiceForm
        action={action}
        fields={[{ key: "summary", type: "short-text", label: "Summary" }, ...fields]}
        initialValues={{}}
        visibility={visibility}
        labels={labels}
        clientSubmissionKey="k"
      />,
    );
    await user.type(document.getElementById("request-service-field-summary")!, "New starter");
    await user.click(screen.getByRole("checkbox", { name: "Needs VPN" }));
    await user.click(screen.getByRole("button", { name: "Submit request" }));

    expect(action).not.toHaveBeenCalled();
    expect(screen.getByRole("alert")).toHaveTextContent("This field is required.");
    expect(vpnReason()).toHaveFocus();
    expect(document.getElementById("request-service-field-summary")!).toHaveValue("New starter");
    expect(screen.getByRole("checkbox", { name: "Needs VPN" })).toBeChecked();

    await user.type(vpnReason()!, "Remote");
    expect(screen.queryByRole("alert")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Submit request" }));
    expect(action).toHaveBeenCalledTimes(1);
    expect((action.mock.calls[0][0] as FormData).get("vpn_reason")).toBe("Remote");
  });

  it("does not treat an unchecked required checkbox as missing (matches the server)", async () => {
    const user = userEvent.setup();
    const action = vi.fn();
    render(
      <RequestServiceForm
        action={action}
        fields={[{ key: "agree", type: "checkbox", label: "Agree", required: true }]}
        initialValues={{}}
        labels={labels}
        clientSubmissionKey="k"
      />,
    );
    await user.click(screen.getByRole("button", { name: "Submit request" }));
    expect(action).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("RequestServiceForm conditional sections", () => {
  afterEach(() => cleanup());

  const labels = {
    selectPlaceholder: "Select",
    datePlaceholder: "Date",
    submit: "Submit request",
    requiredField: "This field is required.",
  };
  const fields: BasicFormField[] = [
    { key: "needs_laptop", type: "checkbox", label: "Needs a laptop?" },
    {
      key: "hardware",
      type: "section",
      label: "Hardware",
      visibleWhen: [{ source: "needs_laptop", operator: "is-true" }],
    },
    { key: "laptop_model", type: "short-text", label: "Laptop model", required: true },
  ];
  const visibility = {
    enabled: true,
    rules: [{ fieldKey: "hardware", source: "needs_laptop", operator: "is-true" as const }],
    context: { requesterUserId: "user-1", clientId: "client-1", contactId: null },
  };

  it("hides the section and the questions it owns, and submits neither", async () => {
    const user = userEvent.setup();
    const action = vi.fn();
    render(
      <RequestServiceForm
        action={action}
        fields={fields}
        initialValues={{}}
        visibility={visibility}
        labels={labels}
        clientSubmissionKey="k"
      />,
    );

    expect(screen.queryByRole("heading", { name: "Hardware" })).toBeNull();
    expect(document.getElementById("request-service-field-laptop_model")).toBeNull();

    // The hidden question is required, yet submitting is not blocked by it.
    await user.click(screen.getByRole("button", { name: "Submit request" }));
    expect(screen.queryByRole("alert")).toBeNull();

    await user.click(screen.getByRole("checkbox", { name: "Needs a laptop?" }));
    expect(screen.getByRole("heading", { name: "Hardware" })).toBeInTheDocument();
    expect(document.getElementById("request-service-field-laptop_model")).not.toBeNull();
  });
});

describe("RequestServiceForm appearance", () => {
  afterEach(() => cleanup());

  const labels = {
    selectPlaceholder: "Select",
    datePlaceholder: "Date",
    submit: "Submit request",
    requiredField: "This field is required.",
  };

  it("paints the submit button in the author's accent, with a readable label", () => {
    render(
      <RequestServiceForm
        action={vi.fn()}
        fields={[{ key: "details", type: "long-text", label: "Details" }]}
        settings={{ appearance: { accent: "#0b4f9c" } }}
        initialValues={{}}
        labels={labels}
        clientSubmissionKey="attempt-1"
      />,
    );

    const submit = document.getElementById("request-service-submit") as HTMLButtonElement;
    expect(submit.style.backgroundColor).toBe("rgb(11, 79, 156)");
    expect(submit.style.color).toBe("rgb(255, 255, 255)");
  });

  it("leaves the portal's own button styling alone when no accent is set", () => {
    render(
      <RequestServiceForm
        action={vi.fn()}
        fields={[{ key: "details", type: "long-text", label: "Details" }]}
        initialValues={{}}
        labels={labels}
        clientSubmissionKey="attempt-1"
      />,
    );

    const submit = document.getElementById("request-service-submit") as HTMLButtonElement;
    expect(submit.getAttribute("style")).toBeNull();
  });
});

describe("RequestServiceForm lookup fields", () => {
  afterEach(() => cleanup());

  const labels = {
    selectPlaceholder: "Select",
    datePlaceholder: "Date",
    submit: "Submit request",
    requiredField: "This field is required.",
    unsupportedField: "This question is not available.",
  };
  const lookupOptions = {
    manager: [
      { id: "11111111-1111-4111-8111-111111111111", label: "Jane Manager", secondaryLabel: "jane@example.com" },
      { id: "22222222-2222-4222-8222-222222222222", label: "Sam Supervisor" },
    ],
  };

  it("renders the contact picker over the server-resolved options and posts the chosen id", async () => {
    const user = userEvent.setup();
    const action = vi.fn();
    render(
      <RequestServiceForm
        action={action}
        fields={[{ key: "manager", type: "lookup", label: "Manager", required: true, lookup: { entity: "contact", scope: "requester-client" } }]}
        initialValues={{}}
        lookupOptions={lookupOptions}
        labels={labels}
        clientSubmissionKey="attempt-1"
      />,
    );

    // The question is labelled like every other field (the shared picker draws no label of its own).
    // ...and the label names the picker for assistive tech.
    await user.click(screen.getByRole("button", { name: "Manager *" }));
    // Only the scoped options are offered; there is no other source of contacts in the form.
    expect(screen.getByText("Sam Supervisor")).toBeInTheDocument();
    await user.click(screen.getByText("Jane Manager"));
    await user.click(screen.getByRole("button", { name: "Submit request" }));

    expect(action).toHaveBeenCalledTimes(1);
    const submitted = action.mock.calls[0][0] as FormData;
    expect(submitted.get("manager")).toBe("11111111-1111-4111-8111-111111111111");
  });

  it("treats an empty required lookup like any empty required field", async () => {
    const user = userEvent.setup();
    const action = vi.fn();
    render(
      <RequestServiceForm
        action={action}
        fields={[{ key: "manager", type: "lookup", label: "Manager", required: true, lookup: { entity: "contact", scope: "requester-client" } }]}
        initialValues={{}}
        lookupOptions={lookupOptions}
        labels={labels}
        clientSubmissionKey="attempt-1"
      />,
    );

    await user.click(screen.getByRole("button", { name: "Submit request" }));
    expect(action).not.toHaveBeenCalled();
    expect(screen.getByRole("alert")).toHaveTextContent("This field is required.");
  });

  it("renders a user lookup with the user picker", async () => {
    const user = userEvent.setup();
    render(
      <RequestServiceForm
        action={vi.fn()}
        fields={[{ key: "manager", type: "lookup", label: "Owner", lookup: { entity: "user", scope: "tenant" } }]}
        initialValues={{}}
        lookupOptions={lookupOptions}
        labels={labels}
        clientSubmissionKey="attempt-1"
      />,
    );

    // One label for the question, not the picker's own heading on top of it.
    expect(screen.getAllByText("Owner")).toHaveLength(1);
    await user.click(screen.getByRole("button", { name: "Owner" }));
    expect(screen.getByText("Jane Manager")).toBeInTheDocument();
  });

  it("draws a question of an unsupported type as an inert row: no input, never required, nothing posted", async () => {
    const user = userEvent.setup();
    const action = vi.fn();
    render(
      <RequestServiceForm
        action={action}
        fields={[
          { key: "hologram", type: "hologram" as BasicFormField["type"], label: "Satisfaction score", required: true },
          { key: "summary", type: "short-text", label: "Summary" },
        ]}
        initialValues={{ hologram: "5" }}
        labels={labels}
        clientSubmissionKey="attempt-1"
      />,
    );

    // A required question the form cannot ask is not marked required.
    expect(screen.getByText("Satisfaction score")).toBeInTheDocument();
    expect(screen.queryByText(/Satisfaction score \*/)).toBeNull();
    expect(screen.queryByText("*", { exact: false })).toBeNull();
    expect(screen.getByText("This question is not available.")).toBeInTheDocument();
    expect(screen.queryByRole("textbox", { name: /Satisfaction score/ })).toBeNull();

    await user.click(screen.getByRole("button", { name: "Submit request" }));
    expect(action).toHaveBeenCalledTimes(1);
    const submitted = action.mock.calls[0][0] as FormData;
    expect(submitted.has("hologram")).toBe(false);
  });
});
