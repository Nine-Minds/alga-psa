import React, { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { listActivities, type MobileActivityType } from "../../../api/activities";
import { getProjectTask } from "../../../api/projectTasks";
import { search } from "../../../api/search";
import type { ServiceOption, WorkItemType } from "../../../api/timeEntries";
import { useCapabilities } from "../../../capabilities/CapabilitiesContext";
import { EntityPickerModal, type EntityPickerItem } from "../../../ui/components/EntityPickerModal";
import { useTimer } from "../TimerContext";
import { ServicePickerModal } from "./ServicePickerModal";

/** The stopwatch API only starts on these. */
type TimerWorkItem = { workItemId: string; workItemType: Extract<WorkItemType, "ticket" | "project_task"> };

const MIN_QUERY_LENGTH = 2;
const PAGE_SIZE = 20;

// Picker rows carry the type in the id, since a ticket and a task can share nothing else.
const encode = (item: TimerWorkItem) => `${item.workItemType}:${item.workItemId}`;
function decode(id: string): TimerWorkItem | null {
  const [type, workItemId] = id.split(":");
  if (!workItemId || (type !== "ticket" && type !== "project_task")) return null;
  return { workItemType: type, workItemId };
}

/**
 * Home's "Start timer": choose a ticket or project task, then a service, then start.
 * Before a search it lists the user's open tickets and tasks; a search covers all of them.
 */
export function StartTimerPicker({ visible, onClose }: { visible: boolean; onClose: () => void }) {
  const { t } = useTranslation("timeEntries");
  const timer = useTimer();
  const { features } = useCapabilities();
  const [items, setItems] = useState<EntityPickerItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<TimerWorkItem | null>(null);
  const requestRef = useRef(0);

  const { client, apiKey } = timer;
  const withTasks = Boolean(features.projects);
  const typeLabel = useCallback(
    (type: TimerWorkItem["workItemType"]) => t(type === "ticket" ? "workItemTypes.ticket" : "workItemTypes.projectTask"),
    [t],
  );
  const subtitle = useCallback(
    (type: TimerWorkItem["workItemType"], detail?: string | null) =>
      [typeLabel(type), detail].filter(Boolean).join(" · "),
    [typeLabel],
  );

  const load = useCallback(
    async (query: string) => {
      if (!client || !apiKey) return;
      const request = ++requestRef.current;
      setLoading(true);
      setError(null);
      let next: EntityPickerItem[] | null = null;
      if (query.length >= MIN_QUERY_LENGTH) {
        const result = await search(client, {
          apiKey,
          query,
          types: withTasks ? ["ticket", "project_task"] : ["ticket"],
          limit: PAGE_SIZE,
        });
        if (result.ok) {
          next = result.data.data.results.flatMap((row) =>
            row.type === "ticket" || row.type === "project_task"
              ? [{ id: encode({ workItemType: row.type, workItemId: row.id }), label: row.title, subtitle: subtitle(row.type, row.subtitle) }]
              : [],
          );
        }
      } else {
        const types: MobileActivityType[] = withTasks ? ["ticket", "projectTask"] : ["ticket"];
        const result = await listActivities(client, { apiKey, page: 1, pageSize: PAGE_SIZE, type: types, status: "open" });
        if (result.ok) {
          next = result.data.data.flatMap((activity) => {
            if (activity.type === "ticket") {
              const label = activity.ticketNumber ? `${activity.ticketNumber} • ${activity.title}` : activity.title;
              return [{ id: encode({ workItemType: "ticket", workItemId: activity.sourceId }), label, subtitle: subtitle("ticket", activity.clientName) }];
            }
            if (activity.type === "projectTask") {
              return [{ id: encode({ workItemType: "project_task", workItemId: activity.sourceId }), label: activity.title, subtitle: subtitle("project_task", activity.projectName) }];
            }
            return [];
          });
        }
      }
      if (request !== requestRef.current) return;
      setLoading(false);
      if (next) setItems(next);
      else setError(t("timer.workItemPicker.loadError"));
    },
    [apiKey, client, subtitle, t, withTasks],
  );

  // Load once per opening; `load` changes with the translator, which must not refetch.
  const loadRef = useRef(load);
  loadRef.current = load;
  useEffect(() => {
    if (!visible) return;
    setItems([]);
    void loadRef.current("");
  }, [visible]);

  const startOn = (item: TimerWorkItem, service: ServiceOption) => {
    void timer.start({ ...item, service });
  };

  const onSelect = async (id: string) => {
    const item = decode(id);
    if (!item) return;
    onClose();
    // A task times against its own service (or its phase's/project's), as on the task screen.
    if (item.workItemType === "project_task" && client && apiKey) {
      const task = await getProjectTask(client, { apiKey, taskId: item.workItemId });
      const serviceId = task.ok ? task.data.data.effective_service_id ?? task.data.data.service_id : null;
      if (task.ok && serviceId && task.data.data.service_name) {
        startOn(item, { service_id: serviceId, service_name: task.data.data.service_name });
        return;
      }
    }
    if (timer.defaultService) startOn(item, timer.defaultService);
    else setPending(item);
  };

  return (
    <>
      <EntityPickerModal
        visible={visible}
        title={t("timer.workItemPicker.title")}
        searchPlaceholder={t(withTasks ? "timer.workItemPicker.search" : "timer.workItemPicker.searchTickets")}
        emptyLabel={t("timer.workItemPicker.empty")}
        items={items}
        loading={loading}
        error={error}
        onSearch={(query) => void load(query)}
        onSelect={(id) => void onSelect(id)}
        onClose={onClose}
      />
      <ServicePickerModal
        visible={pending !== null}
        client={client}
        apiKey={apiKey}
        onSelect={(service) => {
          const item = pending;
          setPending(null);
          if (item) startOn(item, service);
        }}
        onClose={() => setPending(null)}
      />
    </>
  );
}
