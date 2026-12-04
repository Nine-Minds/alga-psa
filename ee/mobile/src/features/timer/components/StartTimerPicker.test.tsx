import React from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { beforeEach, describe, expect, it, vi } from "vitest";

Object.assign(globalThis, { React });

const mocks = vi.hoisted(() => ({
  listActivities: vi.fn(),
  search: vi.fn(),
  getProjectTask: vi.fn(),
  start: vi.fn(),
  features: { projects: true } as Record<string, boolean>,
  defaultService: null as { service_id: string; service_name: string } | null,
}));

vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock("../../../api/activities", () => ({ listActivities: (...args: unknown[]) => mocks.listActivities(...args) }));
vi.mock("../../../api/search", () => ({ search: (...args: unknown[]) => mocks.search(...args) }));
vi.mock("../../../api/projectTasks", () => ({ getProjectTask: (...args: unknown[]) => mocks.getProjectTask(...args) }));
vi.mock("../../../capabilities/CapabilitiesContext", () => ({ useCapabilities: () => ({ features: mocks.features }) }));
vi.mock("../TimerContext", () => ({
  useTimer: () => ({
    client: { request: vi.fn() },
    apiKey: "api-key",
    defaultService: mocks.defaultService,
    start: (...args: unknown[]) => mocks.start(...args),
  }),
}));
vi.mock("../../../ui/components/EntityPickerModal", () => ({
  EntityPickerModal: (props: Record<string, unknown>) => React.createElement("MockEntityPicker", props),
}));
vi.mock("./ServicePickerModal", () => ({
  ServicePickerModal: (props: Record<string, unknown>) => React.createElement("MockServicePicker", props),
}));

import { StartTimerPicker } from "./StartTimerPicker";

const SERVICE = { service_id: "svc-1", service_name: "Remote Support" };
const activityPage = {
  ok: true,
  data: {
    data: [
      { type: "ticket", sourceId: "ticket-1", title: "Printer jam", ticketNumber: "T-100", clientName: "Acme" },
      { type: "projectTask", sourceId: "task-1", title: "Migrate mailboxes", projectName: "M365 rollout" },
      { type: "schedule", sourceId: "sched-1", title: "Standup" },
    ],
  },
};

async function render(onClose = vi.fn()): Promise<ReactTestRenderer> {
  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(<StartTimerPicker visible onClose={onClose} />);
  });
  return renderer;
}

const picker = (r: ReactTestRenderer) => r.root.find((n) => (n.type as unknown) === "MockEntityPicker");
const servicePicker = (r: ReactTestRenderer) => r.root.find((n) => (n.type as unknown) === "MockServicePicker");

describe("StartTimerPicker", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.features = { projects: true };
    mocks.defaultService = null;
    mocks.listActivities.mockResolvedValue(activityPage);
  });

  it("lists the user's open tickets and project tasks, and nothing else", async () => {
    const r = await render();
    expect(mocks.listActivities).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ type: ["ticket", "projectTask"], status: "open" }),
    );
    expect(picker(r).props.items).toEqual([
      { id: "ticket:ticket-1", label: "T-100 • Printer jam", subtitle: "workItemTypes.ticket · Acme" },
      { id: "project_task:task-1", label: "Migrate mailboxes", subtitle: "workItemTypes.projectTask · M365 rollout" },
    ]);
  });

  it("offers tickets only without the projects capability", async () => {
    mocks.features = { projects: false };
    mocks.search.mockResolvedValue({ ok: true, data: { data: { results: [] } } });
    const r = await render();
    expect(mocks.listActivities).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ type: ["ticket"] }));

    await act(async () => picker(r).props.onSearch("printer"));
    expect(mocks.search).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ query: "printer", types: ["ticket"] }));
  });

  it("searches all tickets and tasks once the query is long enough", async () => {
    mocks.search.mockResolvedValue({
      ok: true,
      data: { data: { results: [
        { type: "ticket", id: "ticket-2", title: "VPN down", subtitle: "Globex" },
        { type: "client", id: "client-1", title: "Globex" },
      ] } },
    });
    const r = await render();
    await act(async () => picker(r).props.onSearch("vpn"));

    expect(mocks.search).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ query: "vpn", types: ["ticket", "project_task"] }),
    );
    expect(picker(r).props.items).toEqual([
      { id: "ticket:ticket-2", label: "VPN down", subtitle: "workItemTypes.ticket · Globex" },
    ]);
  });

  it("starts on the picked ticket with the remembered service", async () => {
    mocks.defaultService = SERVICE;
    const onClose = vi.fn();
    const r = await render(onClose);
    await act(async () => picker(r).props.onSelect("ticket:ticket-1"));

    expect(onClose).toHaveBeenCalled();
    expect(mocks.start).toHaveBeenCalledWith({ workItemId: "ticket-1", workItemType: "ticket", service: SERVICE });
  });

  it("starts a project task on the task's own service", async () => {
    mocks.defaultService = SERVICE;
    mocks.getProjectTask.mockResolvedValue({
      ok: true,
      data: { data: { task_id: "task-1", effective_service_id: "svc-task", service_name: "Project work" } },
    });
    const r = await render();
    await act(async () => picker(r).props.onSelect("project_task:task-1"));

    expect(mocks.start).toHaveBeenCalledWith({
      workItemId: "task-1",
      workItemType: "project_task",
      service: { service_id: "svc-task", service_name: "Project work" },
    });
  });

  it("asks for a service when none is remembered, then starts", async () => {
    const r = await render();
    await act(async () => picker(r).props.onSelect("ticket:ticket-1"));
    expect(mocks.start).not.toHaveBeenCalled();
    expect(servicePicker(r).props.visible).toBe(true);

    await act(async () => servicePicker(r).props.onSelect(SERVICE));
    expect(mocks.start).toHaveBeenCalledWith({ workItemId: "ticket-1", workItemType: "ticket", service: SERVICE });
    expect(servicePicker(r).props.visible).toBe(false);
  });

  it("shows an error when the list cannot load", async () => {
    mocks.listActivities.mockResolvedValue({ ok: false, error: { kind: "server", status: 500, message: "boom" } });
    const r = await render();
    expect(picker(r).props.error).toBe("timer.workItemPicker.loadError");
  });
});
