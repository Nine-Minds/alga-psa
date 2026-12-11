import { useEffect, useRef, useState } from "react";
import { getTicketPriorities, updateTicketPriority, type TicketNotificationSuppressionOptions, type TicketPriority } from "../../../api/tickets";
import { getClientMetadataHeaders } from "../../../device/clientMetadata";
import { invalidateTicketsListCache } from "../../../cache/ticketsCache";
import { getCachedTicketPriorities, setCachedTicketPriorities } from "../../../cache/referenceDataCache";
import type { TicketDetailDeps } from "../types";
import { getApiErrorMessage, ticketUpdateSuccessMessage } from "../utils";

/**
 * The priorities a ticket can move to when its board is unknown: the same family (ITIL or custom) as its
 * current priority, because the server refuses a priority of the other family for the ticket's board and the
 * current one already matches it. Everything when the ticket has no priority, or the server (or cache)
 * carries no ITIL flag.
 *
 * With a board id the list comes from the server already narrowed to that board (R3), which also answers the
 * case this heuristic cannot: a ticket with no priority yet on a board that uses ITIL priorities.
 */
export function prioritiesOfSameFamily(options: TicketPriority[], currentPriorityId: string | null | undefined): TicketPriority[] {
  const current = options.find((p) => p.priority_id === currentPriorityId);
  if (current?.is_from_itil_standard === undefined) return options;
  return options.filter((p) => p.is_from_itil_standard === undefined || p.is_from_itil_standard === current.is_from_itil_standard);
}

export function useTicketPriority(
  deps: TicketDetailDeps & {
    fetchTicket: () => Promise<void>;
    currentPriorityId?: string | null;
    /** The ticket's board, so the server can answer with the priorities that board uses. */
    boardId?: string | null;
  },
) {
  const { client, session, ticketId, t, showToast, fetchTicket } = deps;

  const [priorityPickerOpen, setPriorityPickerOpen] = useState(false);
  const tenantKey = `${session?.tenantId ?? "unknownTenant"}:${deps.boardId ?? ""}`;
  const [loadedOptions, setLoadedOptions] = useState<{ key: string; options: TicketPriority[] } | null>(null);
  const priorityOptions = loadedOptions?.key === tenantKey ? loadedOptions.options : [];
  const requestVersion = useRef(0);
  const [priorityOptionsLoading, setPriorityOptionsLoading] = useState(false);
  const [priorityOptionsError, setPriorityOptionsError] = useState<string | null>(null);
  const [priorityUpdating, setPriorityUpdating] = useState(false);
  const [priorityUpdateError, setPriorityUpdateError] = useState<string | null>(null);

  useEffect(() => {
    // A refreshed ticket may have moved boards while this hook stayed mounted.
    setLoadedOptions(null);
    setPriorityPickerOpen(false);
    setPriorityOptionsLoading(false);
    setPriorityOptionsError(null);
    return () => { requestVersion.current += 1; };
  }, [tenantKey]);

  const openPriorityPicker = async () => {
    if (!client || !session) return;
    setPriorityPickerOpen(true);
    if (priorityOptions.length > 0) return;
    const version = ++requestVersion.current;
    setPriorityOptionsError(null);
    const cached = getCachedTicketPriorities(tenantKey);
    if (Array.isArray(cached) && cached.length > 0) {
      setLoadedOptions({ key: tenantKey, options: cached as TicketPriority[] });
      setPriorityOptionsLoading(false);
      return;
    }
    setPriorityOptionsLoading(true);
    try {
      const res = await getTicketPriorities(client, { apiKey: session.accessToken, boardId: deps.boardId ?? null });
      if (version !== requestVersion.current) return;
      if (!res.ok) {
        setPriorityOptionsError(t("detail.errors.unableToLoadPriorities"));
        return;
      }
      setLoadedOptions({ key: tenantKey, options: res.data.data });
      setCachedTicketPriorities(tenantKey, res.data.data);
    } catch {
      if (version === requestVersion.current) {
        setPriorityOptionsError(t("detail.errors.unableToLoadPriorities"));
      }
    } finally {
      if (version === requestVersion.current) setPriorityOptionsLoading(false);
    }
  };

  const submitPriority = async (priorityId: string, notificationSuppression?: TicketNotificationSuppressionOptions) => {
    if (!client || !session) return;
    if (priorityUpdating) return;
    setPriorityUpdateError(null);
    setPriorityUpdating(true);
    try {
      const auditHeaders = await getClientMetadataHeaders();
      const res = await updateTicketPriority(client, {
        apiKey: session.accessToken,
        ticketId,
        priority_id: priorityId,
        notificationSuppression,
        auditHeaders,
      });
      if (!res.ok) {
        if (res.error.kind === "permission") {
          setPriorityUpdateError(t("detail.errors.priorityPermission"));
          return;
        }
        if (res.error.kind === "validation") {
          const msg = getApiErrorMessage(res.error.body);
          setPriorityUpdateError(msg ?? t("detail.errors.priorityValidation"));
          return;
        }
        setPriorityUpdateError(t("detail.errors.priorityGeneric"));
        return;
      }
      invalidateTicketsListCache();
      await fetchTicket();
      setPriorityPickerOpen(false);
      showToast({
        message: ticketUpdateSuccessMessage(t, notificationSuppression, t("detail.priority")),
        tone: "success",
      });
    } finally {
      setPriorityUpdating(false);
    }
  };

  return {
    priorityPickerOpen,
    setPriorityPickerOpen,
    // Already narrowed by the server when the board is known; the heuristic is the fallback.
    priorityOptions: deps.boardId
      ? priorityOptions
      : prioritiesOfSameFamily(priorityOptions, deps.currentPriorityId),
    priorityOptionsLoading,
    priorityOptionsError,
    priorityUpdating,
    priorityUpdateError,
    openPriorityPicker,
    submitPriority,
  };
}
