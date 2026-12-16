import React, { useCallback, useEffect, useRef, useState } from "react";
import { Modal, Pressable, RefreshControl, ScrollView, Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import type { NativeStackScreenProps } from "@react-navigation/native-stack";
import { useTheme } from "../ui/ThemeContext";
import type { Theme } from "../ui/themes";
import { Badge, Card, PrimaryButton, Separator, TextInput } from "../ui/components";
import { ErrorState, LoadingState } from "../ui/states";
import { RecordUnavailableState, isRecordUnavailableError } from "../ui/components/RecordUnavailableState";
import { formatDateShort } from "../ui/formatters/dateTime";
import { useToast } from "../ui/toast/ToastProvider";
import {
  getAsset,
  getAssetHistory,
  getAssetMaintenance,
  getAssetNotes,
  getAssetSoftware,
  getAssetTickets,
  recordAssetMaintenance,
  saveAssetNotes,
  type AssetDetail,
  type AssetSoftwareItem,
  type AssetTicketRow,
  type AssetWarrantyStatus,
  type MaintenanceHistoryItem,
  type MaintenanceSchedule,
} from "../api/assets";
import { checkinCheckout, listOpenAssetCheckouts, type Checkout, type CheckoutHolderKind } from "../api/checkouts";
import { lookupInventoryCode } from "../api/inventory";
import type { ApiError } from "../api/types";
import { AuditScanner } from "../features/assets/audit/AuditScanner";
import { classifyScannedCode } from "../features/inventory/scanRouting";
import { useCapabilities } from "../capabilities/CapabilitiesContext";
import { appendNoteBlock, blockDataToText } from "../features/assets/blockNote";
import { useInventoryApi } from "../features/inventory/hooks/useInventoryApi";
import { usePullToRefresh } from "../hooks/usePullToRefresh";
import { LinkTicketModal } from "../features/assets/LinkTicketModal";
import type { RootStackParamList } from "../navigation/types";

type Props = NativeStackScreenProps<RootStackParamList, "AssetDetail">;

type BadgeTone = "neutral" | "info" | "success" | "warning" | "danger";

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

/** A tenant's custom status slug reads as "In repair", not "in_repair". */
function humanizeStatus(value: string): string {
  return value.replace(/[_-]+/g, " ").replace(/^\w/, (c) => c.toUpperCase());
}

function warrantyBadge(
  status: AssetWarrantyStatus | undefined,
  t: (key: string, fallback: string) => string,
): { label: string; tone: BadgeTone } {
  switch (status) {
    case "active":
      return { label: t("warranty.active", "Under warranty"), tone: "success" };
    case "expiring_soon":
      return { label: t("warranty.expiringSoon", "Warranty expiring"), tone: "warning" };
    case "expired":
      return { label: t("warranty.expired", "Out of warranty"), tone: "danger" };
    default:
      return { label: t("warranty.unknown", "Warranty unknown"), tone: "neutral" };
  }
}

function maintenanceDueBadge(
  nextMaintenance: string | null | undefined,
  t: (key: string, fallback: string) => string,
): { label: string; tone: BadgeTone } | null {
  if (!nextMaintenance) return null;
  const due = new Date(nextMaintenance).getTime();
  if (Number.isNaN(due)) return null;
  const now = Date.now();
  if (due < now) return { label: t("maintenance.overdue", "Overdue"), tone: "warning" };
  if (due - now <= SEVEN_DAYS_MS) return { label: t("maintenance.dueSoon", "Due soon"), tone: "warning" };
  return null;
}

type TFn = (key: string, fallback: string) => string;

/**
 * Date-only due dates are stored as midnight UTC. Formatting the full ISO string would
 * shift the day west of UTC, so hand formatDateShort the bare calendar date instead.
 * Mirrors web isDateOnlyExpectedCheckin.
 */
function formatDueBack(value: string): string {
  const parsed = new Date(value);
  const dateOnly =
    !Number.isNaN(parsed.getTime()) &&
    parsed.getUTCHours() === 0 &&
    parsed.getUTCMinutes() === 0 &&
    parsed.getUTCSeconds() === 0 &&
    parsed.getUTCMilliseconds() === 0;
  return formatDateShort(dateOnly ? value.trim().slice(0, 10) : value);
}

/**
 * The check-in failure toast. Server error text is never shown: it can carry record ids
 * (a 409 reads `Checkout "<uuid>" is not open`). Network/timeout text is the client's own.
 */
function checkinErrorMessage(error: ApiError, t: TFn): string {
  if (error.kind === "permission" || (error.kind === "http" && error.status === 404)) {
    return t("holder.checkinDenied", "You can't check this device in.");
  }
  if (error.kind === "http" && error.status === 409) {
    return t("holder.alreadyCheckedIn", "This device was already checked in.");
  }
  if ((error.kind === "network" || error.kind === "timeout") && error.message) return error.message;
  return t("holder.checkinFailed", "Couldn't check the device in");
}

function holderKindLabel(kind: CheckoutHolderKind, t: TFn): string {
  switch (kind) {
    case "contact":
      return t("holder.kind.contact", "Contact");
    case "user":
      return t("holder.kind.user", "Technician");
    case "location":
      return t("holder.kind.location", "Location");
    case "client":
      return t("holder.kind.client", "Client");
    case "asset":
      return t("holder.kind.asset", "Device");
    default:
      return "";
  }
}

/** Never a raw id: the name when the server sent one, otherwise just the kind. */
function holderText(checkout: Checkout, t: TFn): string {
  const kind = holderKindLabel(checkout.holder_kind, t);
  const name = checkout.holder_name?.trim();
  if (name) return kind ? `${name} (${kind})` : name;
  return kind;
}

function acceptanceBadge(
  state: Checkout["acceptance_state"] | undefined,
  t: TFn,
): { label: string; tone: BadgeTone } | null {
  switch (state) {
    case "pending":
      return { label: t("holder.acceptance.pending", "Acceptance pending"), tone: "warning" };
    case "accepted":
      return { label: t("holder.acceptance.accepted", "Accepted"), tone: "success" };
    case "declined":
      return { label: t("holder.acceptance.declined", "Declined"), tone: "danger" };
    default:
      return null;
  }
}

function FieldRow({ label, value, testID }: { label: string; value: string; testID?: string }) {
  const theme = useTheme();
  return (
    <View testID={testID} style={{ flexDirection: "row", justifyContent: "space-between", paddingVertical: theme.spacing.xs }}>
      <Text style={{ ...theme.typography.caption, color: theme.colors.textSecondary }}>{label}</Text>
      <Text style={{ ...theme.typography.body, color: theme.colors.text, flexShrink: 1, textAlign: "right" }}>{value}</Text>
    </View>
  );
}

function SectionTitle({ theme, children }: { theme: Theme; children: string }) {
  return (
    <Text style={{ ...theme.typography.body, color: theme.colors.text, fontWeight: "600", marginBottom: theme.spacing.sm }}>
      {children}
    </Text>
  );
}

function EmptyLine({ theme, children }: { theme: Theme; children: string }) {
  return <Text style={{ ...theme.typography.body, color: theme.colors.textSecondary }}>{children}</Text>;
}

export function AssetDetailScreen({ route, navigation }: Props) {
  const { assetId, assetName } = route.params;
  const theme = useTheme();
  const { t } = useTranslation("assets");
  const { t: tInventory } = useTranslation("inventory");
  const { client, apiKey, baseUrl } = useInventoryApi();
  const { showToast } = useToast();
  const { features } = useCapabilities();

  // The open ledger checkout. `undefined` = not loaded or the read failed (older server, no permission): the
  // screen then keeps today's "Assigned to" line and offers no check-in. `null` = loaded, nobody holds it.
  const [checkout, setCheckout] = useState<Checkout | null | undefined>(undefined);
  const [scanOpen, setScanOpen] = useState(false);
  const [scanError, setScanError] = useState<string | null>(null);
  const [checkingIn, setCheckingIn] = useState(false);
  const checkingInRef = useRef(false);

  const [asset, setAsset] = useState<AssetDetail | null>(null);
  const [maintenance, setMaintenance] = useState<MaintenanceSchedule[]>([]);
  const [history, setHistory] = useState<MaintenanceHistoryItem[]>([]);
  const [tickets, setTickets] = useState<AssetTicketRow[]>([]);
  const [software, setSoftware] = useState<AssetSoftwareItem[]>([]);
  const [notesBlockData, setNotesBlockData] = useState<unknown | null>(null);
  // False when the notes GET failed: notesBlockData is then unknown (not "empty"),
  // and saving would PUT over the whole server-side document.
  const [notesLoaded, setNotesLoaded] = useState(false);
  const [status, setStatus] = useState<"loading" | "ready" | "error" | "unavailable">("loading");
  const [linkOpen, setLinkOpen] = useState(false);
  const [recordSchedule, setRecordSchedule] = useState<MaintenanceSchedule | null>(null);
  const [recordNote, setRecordNote] = useState("");
  const [recording, setRecording] = useState(false);
  const [noteOpen, setNoteOpen] = useState(false);
  const [noteDraft, setNoteDraft] = useState("");
  const [savingNote, setSavingNote] = useState(false);
  const abortRef = useRef<AbortController | null>(null);

  const fetchAll = useCallback(async () => {
    if (!client || !apiKey) return;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const [assetResult, maintResult, historyResult, ticketsResult, softwareResult, notesResult, checkoutResult] = await Promise.all([
      getAsset(client, { apiKey, assetId, signal: controller.signal }),
      getAssetMaintenance(client, { apiKey, assetId, signal: controller.signal }),
      getAssetHistory(client, { apiKey, assetId, signal: controller.signal }),
      getAssetTickets(client, { apiKey, assetId, signal: controller.signal }),
      getAssetSoftware(client, { apiKey, assetId, signal: controller.signal }),
      getAssetNotes(client, { apiKey, assetId, signal: controller.signal }),
      listOpenAssetCheckouts(client, { apiKey, assetId, signal: controller.signal }),
    ]);
    if (controller.signal.aborted) return;
    if (!assetResult.ok) {
      if (assetResult.error.kind === "canceled") return;
      if (isRecordUnavailableError(assetResult.error)) {
        // 403 and 404 look identical, and nothing about the record (including
        // the assetName route param) may be shown.
        setAsset(null);
        // The navigator derives the header title from the assetName route param;
        // replace it so the denied record's name is not shown there either.
        navigation.setOptions({ title: tInventory("asset.title", "Asset") });
        setStatus("unavailable");
        return;
      }
      setStatus("error");
      return;
    }
    setAsset(assetResult.data.data);
    // Each secondary section degrades to empty on its own failure.
    setMaintenance(maintResult.ok ? maintResult.data.data : []);
    setHistory(historyResult.ok ? historyResult.data.data : []);
    setTickets(ticketsResult.ok ? ticketsResult.data.data : []);
    setSoftware(softwareResult.ok ? softwareResult.data.data : []);
    setNotesBlockData(notesResult.ok ? notesResult.data.data.blockData : null);
    setNotesLoaded(notesResult.ok);
    setCheckout(
      checkoutResult.ok
        ? (checkoutResult.data.data ?? []).find((row) => row.state === "open" && !row.checked_in_at) ?? null
        : undefined,
    );
    setStatus("ready");
  }, [client, apiKey, assetId]);

  /** True only when the scanned code identifies THIS asset (tag, serial, its record URL, or the server lookup). */
  const scanMatchesAsset = useCallback(
    async (raw: string): Promise<boolean> => {
      if (!asset) return false;
      const code = raw.trim();
      if (!code) return false;
      const classified = classifyScannedCode(code, baseUrl);
      if (classified.kind === "foreign-record") return false;
      if (classified.kind === "record") {
        return classified.target.entityType === "asset" && classified.target.id === assetId;
      }
      const same = (candidate: unknown) =>
        typeof candidate === "string" && candidate.trim() !== "" && candidate.trim().toLowerCase() === code.toLowerCase();
      if (same(asset.asset_tag) || same(asset.serial_number)) return true;
      if (!client || !apiKey) return false;
      const lookup = await lookupInventoryCode(client, { apiKey, code });
      return lookup.ok && lookup.data.data.type === "asset" && lookup.data.data.asset.asset_id === assetId;
    },
    [asset, assetId, baseUrl, client, apiKey],
  );

  const handleCheckinScan = useCallback(
    async (code: string) => {
      if (checkingInRef.current || !client || !apiKey || !checkout) return;
      checkingInRef.current = true;
      setCheckingIn(true);
      setScanError(null);
      try {
        if (!(await scanMatchesAsset(code))) {
          setScanError(t("holder.scanMismatch", "That code doesn't match this device. Nothing was checked in."));
          return;
        }
        const result = await checkinCheckout(client, { apiKey, checkoutId: checkout.checkout_id });
        if (result.ok) {
          setScanOpen(false);
          showToast({ tone: "success", message: t("holder.checkedIn", "Device checked in") });
          await fetchAll();
        } else {
          setScanOpen(false);
          showToast({ tone: "error", message: checkinErrorMessage(result.error, t) });
          // The ledger may have moved on (someone else checked it in): show what is true now.
          if (result.error.kind !== "network" && result.error.kind !== "timeout") await fetchAll();
        }
      } finally {
        checkingInRef.current = false;
        setCheckingIn(false);
      }
    },
    [client, apiKey, checkout, scanMatchesAsset, showToast, t, fetchAll],
  );

  const submitMaintenanceDone = useCallback(async () => {
    if (!client || !apiKey || !recordSchedule) return;
    setRecording(true);
    const result = await recordAssetMaintenance(client, {
      apiKey,
      assetId,
      data: {
        schedule_id: recordSchedule.schedule_id,
        maintenance_type: (recordSchedule.maintenance_type as "preventive") ?? "preventive",
        description: recordNote.trim() || undefined,
      },
    });
    setRecording(false);
    if (result.ok) {
      showToast({ tone: "success", message: t("maintenance.recorded", "Maintenance recorded") });
      setRecordSchedule(null);
      setRecordNote("");
      void fetchAll();
    } else {
      showToast({
        tone: "error",
        message: result.error.message || t("maintenance.recordFailed", "Couldn't record maintenance"),
      });
    }
  }, [client, apiKey, assetId, recordSchedule, recordNote, showToast, t, fetchAll]);

  const submitAddNote = useCallback(async () => {
    // Never save without the current document: the PUT replaces all notes.
    if (!client || !apiKey || !notesLoaded) return;
    const note = noteDraft.trim();
    if (!note) return;
    setSavingNote(true);
    // Append to the existing document so web-authored rich content survives.
    const result = await saveAssetNotes(client, {
      apiKey,
      assetId,
      blockData: appendNoteBlock(notesBlockData, note),
    });
    setSavingNote(false);
    if (result.ok) {
      showToast({ tone: "success", message: t("notes.saved", "Note added") });
      setNoteOpen(false);
      setNoteDraft("");
      void fetchAll();
    } else {
      showToast({
        tone: "error",
        message: result.error.message || t("notes.saveFailed", "Couldn't save note"),
      });
    }
  }, [client, apiKey, assetId, noteDraft, notesBlockData, notesLoaded, showToast, t, fetchAll]);

  const refetchTickets = useCallback(async () => {
    if (!client || !apiKey) return;
    const result = await getAssetTickets(client, { apiKey, assetId });
    if (result.ok) setTickets(result.data.data);
  }, [client, apiKey, assetId]);

  const { refreshing, refresh } = usePullToRefresh(fetchAll);

  useEffect(() => {
    void fetchAll();
    return () => abortRef.current?.abort();
  }, [fetchAll]);

  if (status === "loading") return <LoadingState message={t("detail.loading", "Loading device")} />;
  if (status === "unavailable") {
    return <RecordUnavailableState onBack={() => navigation.goBack()} />;
  }
  if (status === "error" || !asset) {
    return (
      <ErrorState
        title={t("errors.unableToLoad", "Unable to load this device.")}
        action={
          <Text
            onPress={() => void fetchAll()}
            testID="asset-detail-retry"
            style={{ ...theme.typography.body, color: theme.colors.primary }}
          >
            {t("common.retry", "Retry")}
          </Text>
        }
      />
    );
  }

  const warranty = warrantyBadge(asset.warranty_status, t);
  const hasClient = Boolean(asset.client_id);
  const notesText = blockDataToText(notesBlockData);

  // One create form for every route in: the asset starts the ticket's device
  // selection instead of a separate create-from-asset dialog (alga-2026-0002785).
  const openCreateTicket = () => {
    navigation.navigate("CreateTicket", {
      clientId: asset.client_id,
      clientName: asset.client_name ?? undefined,
      assets: [{ asset_id: asset.asset_id, name: asset.name }],
    });
  };

  return (
    <View style={{ flex: 1, backgroundColor: theme.colors.background }}>
      <ScrollView
        style={{ flex: 1 }}
        contentContainerStyle={{ padding: theme.spacing.md, gap: theme.spacing.md }}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={refresh} />}
      >
        {/* Identity */}
        <Card>
          <Text style={{ ...theme.typography.title, color: theme.colors.text }}>{asset.name ?? assetName}</Text>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: theme.spacing.sm, marginTop: theme.spacing.sm }}>
            <Badge label={warranty.label} tone={warranty.tone} />
            {asset.status ? <Badge label={humanizeStatus(asset.status)} /> : null}
          </View>
          <View style={{ marginTop: theme.spacing.md }}>
            {asset.asset_tag ? <FieldRow label={t("identity.tag", "Tag")} value={asset.asset_tag} /> : null}
            {asset.serial_number ? <FieldRow label={t("identity.serial", "Serial")} value={asset.serial_number} /> : null}
            {asset.asset_type ? <FieldRow label={t("identity.type", "Type")} value={asset.asset_type} /> : null}
            {asset.client_name ? <FieldRow label={t("identity.client", "Client")} value={asset.client_name} /> : null}
            {/* FR-C6: who has the device, read-only on mobile. A shared
                workspace has users rather than one assignee, so its row is
                shown in addition to the holder line, never instead of it.
                Once the ledger read returns, the holder line always renders
                (the Check in button below depends on that). If the read
                failed, a shared workspace shows only its row; other assets
                fall back to the legacy "Assigned to" line. */}
            {asset.group?.kind === "shared_workspace" ? (
              <FieldRow
                label={t("identity.sharedWorkspace", "Shared workspace")}
                value={asset.group.name}
              />
            ) : null}
            {checkout === undefined ? (
              asset.group?.kind === "shared_workspace" ? null : (
                <FieldRow
                  label={t("identity.assignedTo", "Assigned to")}
                  value={asset.contact_name || t("identity.unassigned", "Unassigned")}
                />
              )
            ) : checkout === null ? (
              <FieldRow
                testID="asset-holder"
                label={t("holder.label", "Holder")}
                value={t("holder.none", "Not checked out")}
              />
            ) : (
              <View testID="asset-holder">
                <FieldRow label={t("holder.label", "Holder")} value={holderText(checkout, t)} />
                {checkout.expected_checkin_at ? (
                  <FieldRow
                    testID="asset-holder-due"
                    label={t("holder.due", "Due back")}
                    value={
                      formatDueBack(checkout.expected_checkin_at) +
                      (checkout.is_overdue ? ` (${t("holder.overdue", "Overdue")})` : "")
                    }
                  />
                ) : null}
                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: theme.spacing.sm }}>
                  {checkout.is_overdue ? <Badge label={t("holder.overdue", "Overdue")} tone="danger" /> : null}
                  {(() => {
                    const badge = acceptanceBadge(checkout.acceptance_state, t);
                    return badge ? <Badge label={badge.label} tone={badge.tone} /> : null;
                  })()}
                </View>
              </View>
            )}
            {asset.manufacturer ? <FieldRow label={t("identity.manufacturer", "Manufacturer")} value={asset.manufacturer} /> : null}
            {asset.model ? <FieldRow label={t("identity.model", "Model")} value={asset.model} /> : null}
            {asset.vendor_name ? <FieldRow label={t("identity.vendor", "Vendor")} value={asset.vendor_name} /> : null}
            {asset.group?.kind === "bundle" ? (
              <FieldRow label={t("identity.bundle", "Bundle")} value={asset.group.name} />
            ) : null}
            {asset.location ? <FieldRow label={t("identity.location", "Location")} value={asset.location} /> : null}
            {asset.warranty_end_date ? (
              <FieldRow label={t("identity.warrantyEnds", "Warranty ends")} value={asset.warranty_end_date.slice(0, 10)} />
            ) : null}
            {asset.purchase_date ? (
              <FieldRow label={t("identity.purchased", "Purchased")} value={formatDateShort(asset.purchase_date)} />
            ) : null}
            {/* Written by the site audit. The auditor is not here: `assets`
                carries only the date and result, and the History card below is
                maintenance history — the audit's asset_history row (with its
                changed_by) shows on the web. */}
            {typeof asset.last_audited_at === "string" && asset.last_audited_at ? (
              <FieldRow
                testID="asset-last-audited"
                label={t("audit.lastAudited", "Last audited")}
                value={[
                  formatDateShort(asset.last_audited_at),
                  typeof asset.last_audit_result === "string" && asset.last_audit_result
                    ? t(`audit.result.${asset.last_audit_result}`, asset.last_audit_result)
                    : null,
                ]
                  .filter(Boolean)
                  .join(" • ")}
              />
            ) : null}
          </View>
        </Card>

        {/* Actions */}
        <Card>
          <View style={{ gap: theme.spacing.sm }}>
            <View style={{ flexDirection: "row", gap: theme.spacing.sm }}>
              <View style={{ flex: 1 }}>
                <PrimaryButton onPress={() => setLinkOpen(true)} accessibilityLabel="asset-detail-link-ticket">
                  {t("actions.linkTicket", "Link to a ticket")}
                </PrimaryButton>
              </View>
              <View style={{ flex: 1 }}>
                <PrimaryButton
                  onPress={openCreateTicket}
                  disabled={!hasClient}
                  accessibilityLabel="asset-detail-create-ticket"
                >
                  {t("actions.createTicket", "Create a ticket")}
                </PrimaryButton>
              </View>
            </View>
            {features.assetsUpdate && checkout !== undefined && checkout !== null ? (
              <PrimaryButton
                testID="asset-checkin"
                onPress={() => {
                  setScanError(null);
                  setScanOpen(true);
                }}
                disabled={checkingIn}
                accessibilityLabel="asset-detail-checkin"
              >
                {t("holder.checkIn", "Check in")}
              </PrimaryButton>
            ) : null}
            {!hasClient ? (
              <Text style={{ ...theme.typography.caption, color: theme.colors.textSecondary, textAlign: "center" }}>
                {t("actions.noClient", "This device isn't linked to a client, so a ticket can't be created here.")}
              </Text>
            ) : null}
          </View>
        </Card>

        {/* Linked tickets */}
        <Card>
          <SectionTitle theme={theme}>{t("tickets.title", "Linked tickets")}</SectionTitle>
          {tickets.length === 0 ? (
            <EmptyLine theme={theme}>{t("tickets.empty", "No tickets linked to this device yet.")}</EmptyLine>
          ) : (
            tickets.map((ticket, index) => (
              <View key={ticket.ticket_id}>
                {index > 0 ? <Separator /> : null}
                <Pressable
                  onPress={() => navigation.navigate("TicketDetail", { ticketId: ticket.ticket_id })}
                  accessibilityRole="button"
                  accessibilityLabel={`asset-detail-ticket-${ticket.ticket_id}`}
                  testID={`asset-detail-ticket-${ticket.ticket_id}`}
                  style={({ pressed }) => ({ paddingVertical: theme.spacing.sm, opacity: pressed ? 0.7 : 1 })}
                >
                  <View style={{ flexDirection: "row", alignItems: "center", gap: theme.spacing.sm }}>
                    <Text style={{ ...theme.typography.body, color: theme.colors.text, flex: 1 }} numberOfLines={2}>
                      {ticket.title ?? ticket.ticket_number ?? ticket.ticket_id}
                    </Text>
                    {ticket.status_name ? <Badge label={ticket.status_name} /> : null}
                  </View>
                  <Text style={{ ...theme.typography.caption, color: theme.colors.textSecondary, marginTop: 2 }}>
                    {[ticket.ticket_number, ticket.relationship_type].filter(Boolean).join(" · ")}
                  </Text>
                </Pressable>
              </View>
            ))
          )}
        </Card>

        {/* Maintenance */}
        <Card>
          <SectionTitle theme={theme}>{t("maintenance.title", "Maintenance")}</SectionTitle>
          {maintenance.length === 0 ? (
            <EmptyLine theme={theme}>{t("maintenance.empty", "No maintenance scheduled.")}</EmptyLine>
          ) : (
            maintenance.map((schedule, index) => {
              const dueBadge = maintenanceDueBadge(schedule.next_maintenance, t);
              const meta = [
                schedule.maintenance_type,
                schedule.frequency,
                schedule.next_maintenance
                  ? t("maintenance.next", "Next {{date}}", { date: formatDateShort(schedule.next_maintenance) })
                  : null,
              ]
                .filter(Boolean)
                .join(" · ");
              return (
                <View key={schedule.schedule_id} testID={`asset-detail-maintenance-${schedule.schedule_id}`}>
                  {index > 0 ? <Separator /> : null}
                  <View style={{ paddingVertical: theme.spacing.sm }}>
                    <View style={{ flexDirection: "row", alignItems: "center", gap: theme.spacing.sm }}>
                      <Text style={{ ...theme.typography.body, color: theme.colors.text, flex: 1 }}>
                        {schedule.schedule_name}
                      </Text>
                      {dueBadge ? <Badge label={dueBadge.label} tone={dueBadge.tone} /> : null}
                    </View>
                    {meta ? (
                      <Text style={{ ...theme.typography.caption, color: theme.colors.textSecondary, marginTop: 2 }}>
                        {meta}
                      </Text>
                    ) : null}
                    {schedule.description ? (
                      <Text style={{ ...theme.typography.caption, color: theme.colors.textSecondary, marginTop: 2 }}>
                        {schedule.description}
                      </Text>
                    ) : null}
                    <Text
                      onPress={() => {
                        setRecordSchedule(schedule);
                        setRecordNote("");
                      }}
                      testID={`asset-detail-maintenance-done-${schedule.schedule_id}`}
                      style={{ ...theme.typography.body, color: theme.colors.primary, marginTop: theme.spacing.xs }}
                    >
                      {t("maintenance.markDone", "Mark done")}
                    </Text>
                  </View>
                </View>
              );
            })
          )}
        </Card>

        {/* Notes — a single BlockNote document shared with the web asset page */}
        <Card>
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
            <SectionTitle theme={theme}>{t("notes.title", "Notes")}</SectionTitle>
            {notesLoaded ? (
              <Text
                onPress={() => { setNoteDraft(""); setNoteOpen(true); }}
                testID="asset-detail-add-note"
                style={{ ...theme.typography.body, color: theme.colors.primary }}
              >
                {t("notes.add", "Add note")}
              </Text>
            ) : null}
          </View>
          {!notesLoaded ? (
            <EmptyLine theme={theme}>
              {t("notes.loadFailed", "Couldn't load notes, so notes can't be added right now.")}
            </EmptyLine>
          ) : notesText ? (
            <Text testID="asset-detail-notes-body" style={{ ...theme.typography.body, color: theme.colors.text, marginTop: theme.spacing.xs }}>
              {notesText}
            </Text>
          ) : (
            <EmptyLine theme={theme}>{t("notes.empty", "No notes on this device yet.")}</EmptyLine>
          )}
        </Card>

        {/* Stock provenance — only for assets that came from inventory. Links to
            the originating unit's movement trail (received → transfers → install). */}
        {asset.stock_unit_id ? (
          <Card>
            <SectionTitle theme={theme}>{t("provenance.title", "Stock provenance")}</SectionTitle>
            <Text style={{ ...theme.typography.body, color: theme.colors.textSecondary, marginTop: theme.spacing.xs }}>
              {t("provenance.body", "This device was deployed from your stock.")}
            </Text>
            <Text
              onPress={() => navigation.navigate("StockUnitDetail", { unitId: asset.stock_unit_id as string })}
              testID="asset-detail-view-provenance"
              accessibilityRole="button"
              style={{ ...theme.typography.body, color: theme.colors.primary, marginTop: theme.spacing.sm }}
            >
              {t("provenance.viewHistory", "View stock history")}
            </Text>
          </Card>
        ) : null}

        {/* Service history */}
        <Card>
          <SectionTitle theme={theme}>{t("history.title", "Service history")}</SectionTitle>
          {history.length === 0 ? (
            <EmptyLine theme={theme}>{t("history.empty", "No service history yet.")}</EmptyLine>
          ) : (
            history.map((item, index) => {
              const meta = [item.performed_at ? formatDateShort(item.performed_at) : null, item.performed_by_user_name]
                .filter(Boolean)
                .join(" · ");
              return (
                <View key={item.history_id} testID={`asset-detail-history-${item.history_id}`}>
                  {index > 0 ? <Separator /> : null}
                  <View style={{ paddingVertical: theme.spacing.sm }}>
                    <Text style={{ ...theme.typography.body, color: theme.colors.text }}>
                      {item.maintenance_type ?? item.description ?? t("history.title", "Service history")}
                    </Text>
                    {item.description && item.maintenance_type ? (
                      <Text style={{ ...theme.typography.caption, color: theme.colors.textSecondary, marginTop: 2 }}>
                        {item.description}
                      </Text>
                    ) : null}
                    {meta ? (
                      <Text style={{ ...theme.typography.caption, color: theme.colors.textSecondary, marginTop: 2 }}>
                        {meta}
                      </Text>
                    ) : null}
                  </View>
                </View>
              );
            })
          )}
        </Card>

        {/* Installed software (RMM-discovered; empty for unmanaged devices) */}
        {software.length > 0 ? (
          <Card>
            <SectionTitle theme={theme}>{t("software.title", "Installed software")}</SectionTitle>
            {software.map((item, index) => (
              <View key={item.software_id} testID={`asset-detail-software-${item.software_id}`}>
                {index > 0 ? <Separator /> : null}
                <View style={{ paddingVertical: theme.spacing.sm }}>
                  <Text style={{ ...theme.typography.body, color: theme.colors.text }}>
                    {item.name}
                    {item.version ? `  ${item.version}` : ""}
                  </Text>
                  {item.publisher ? (
                    <Text style={{ ...theme.typography.caption, color: theme.colors.textSecondary, marginTop: 2 }}>
                      {item.publisher}
                    </Text>
                  ) : null}
                </View>
              </View>
            ))}
          </Card>
        ) : null}
      </ScrollView>

      <Modal
        visible={recordSchedule !== null}
        transparent
        animationType="fade"
        onRequestClose={() => setRecordSchedule(null)}
      >
        <View style={{ flex: 1, justifyContent: "center", padding: theme.spacing.xl, backgroundColor: "rgba(0,0,0,0.45)" }}>
          <View style={{ backgroundColor: theme.colors.card, borderRadius: theme.borderRadius.md, padding: theme.spacing.lg, gap: theme.spacing.md }}>
            <Text style={{ ...theme.typography.title, color: theme.colors.text }}>
              {t("maintenance.markDoneTitle", "Record maintenance")}
            </Text>
            <Text style={{ ...theme.typography.caption, color: theme.colors.textSecondary }}>
              {recordSchedule?.schedule_name ?? ""}
            </Text>
            <TextInput
              value={recordNote}
              onChangeText={setRecordNote}
              label={t("maintenance.noteLabel", "What did you do?")}
              placeholder={t("maintenance.notePlaceholder", "Optional note")}
              multiline
              accessibilityLabel="asset-detail-maintenance-note"
            />
            <PrimaryButton
              onPress={() => void submitMaintenanceDone()}
              disabled={recording}
              accessibilityLabel="asset-detail-maintenance-record-submit"
            >
              {t("maintenance.recordDone", "Record as done")}
            </PrimaryButton>
            <Text
              onPress={() => setRecordSchedule(null)}
              testID="asset-detail-maintenance-record-cancel"
              style={{ ...theme.typography.body, color: theme.colors.textSecondary, textAlign: "center", padding: theme.spacing.xs }}
            >
              {t("common.cancel", "Cancel")}
            </Text>
          </View>
        </View>
      </Modal>

      <Modal
        visible={noteOpen}
        transparent
        animationType="fade"
        onRequestClose={() => setNoteOpen(false)}
      >
        <View style={{ flex: 1, justifyContent: "center", padding: theme.spacing.xl, backgroundColor: "rgba(0,0,0,0.45)" }}>
          <View style={{ backgroundColor: theme.colors.card, borderRadius: theme.borderRadius.md, padding: theme.spacing.lg, gap: theme.spacing.md }}>
            <Text style={{ ...theme.typography.title, color: theme.colors.text }}>
              {t("notes.addTitle", "Add a note")}
            </Text>
            <TextInput
              value={noteDraft}
              onChangeText={setNoteDraft}
              label={t("notes.label", "Note")}
              placeholder={t("notes.placeholder", "What should the team know about this device?")}
              multiline
              accessibilityLabel="asset-detail-note-input"
            />
            <PrimaryButton
              onPress={() => void submitAddNote()}
              disabled={savingNote || noteDraft.trim().length === 0}
              accessibilityLabel="asset-detail-note-submit"
            >
              {t("notes.save", "Save note")}
            </PrimaryButton>
            <Text
              onPress={() => setNoteOpen(false)}
              testID="asset-detail-note-cancel"
              style={{ ...theme.typography.body, color: theme.colors.textSecondary, textAlign: "center", padding: theme.spacing.xs }}
            >
              {t("common.cancel", "Cancel")}
            </Text>
          </View>
        </View>
      </Modal>

      <AuditScanner
        visible={scanOpen}
        busy={checkingIn}
        error={scanError}
        onScan={(code) => void handleCheckinScan(code)}
        onClose={() => setScanOpen(false)}
      />

      <LinkTicketModal
        visible={linkOpen}
        client={client}
        apiKey={apiKey}
        assetId={assetId}
        clientId={asset.client_id}
        onClose={() => setLinkOpen(false)}
        onLinked={() => void refetchTickets()}
        onCreateInstead={hasClient ? () => { setLinkOpen(false); openCreateTicket(); } : undefined}
      />

    </View>
  );
}
