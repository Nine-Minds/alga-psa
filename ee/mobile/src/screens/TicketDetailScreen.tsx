import { formatPhoneForDisplay, formatPhoneLabel } from "../../../../packages/validation/src/lib/phone";
import type { NativeStackScreenProps } from "@react-navigation/native-stack";
import { Linking, Pressable, RefreshControl, ScrollView, Text, TextInput, View, type ScrollViewInstance } from "react-native";
import { DisplayTagBadges, type DisplayTag } from "../ui/components/DisplayTagBadges";
import { mergePartyDisplayTags } from "./ticketRowTags";
import { buildMapsUrl } from "../urls/mapsUrl";
import { useTranslation } from "react-i18next";
import type { RootStackParamList } from "../navigation/types";
import { useTheme } from "../ui/ThemeContext";
import { DETAIL_TWO_COLUMN_MIN_WIDTH, detailSideColumnWidth, useWindowLayout } from "../ui/layout";
import { useAuth } from "../auth/AuthContext";
import { getAppConfig } from "../config/appConfig";
import { createApiClient } from "../api";
import { listUsers, getUserDisplayName } from "../api/users";
import { listContacts } from "../api/contacts";
import type { CommentRecipientSuggestion } from "../features/ticketDetail/components/CommentEmailRecipients";
import type { MentionSuggestionItem } from "../features/ticketRichText/MentionSuggestionList";
import { ErrorState, LoadingState } from "../ui/states";
import { RecordUnavailableState } from "../ui/components/RecordUnavailableState";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNetworkStatus } from "../network/useNetworkStatus";
import { isOffline as isOfflineStatus } from "../network/isOffline";
import { useToast } from "../ui/toast/ToastProvider";
import { Avatar } from "../ui/components/Avatar";
import { formatDateTimeWithRelative } from "../ui/formatters/dateTime";
import type { TicketRichTextQaScenario } from "../qa/ticketRichTextQa";

// Hooks
import { useTicketData } from "../features/ticketDetail/hooks/useTicketData";
import { useCommentDraft } from "../features/ticketDetail/hooks/useCommentDraft";
import { useDescriptionEditor } from "../features/ticketDetail/hooks/useDescriptionEditor";
import { useTicketStatus } from "../features/ticketDetail/hooks/useTicketStatus";
import { useTicketPriority } from "../features/ticketDetail/hooks/useTicketPriority";
import { useTicketCategory } from "../features/ticketDetail/hooks/useTicketCategory";
import { useTicketDueDate } from "../features/ticketDetail/hooks/useTicketDueDate";
import { useTicketWatch } from "../features/ticketDetail/hooks/useTicketWatch";
import { useTimeEntry } from "../features/ticketDetail/hooks/useTimeEntry";
import { useTicketAssignment } from "../features/ticketDetail/hooks/useTicketAssignment";
import { useTicketTitle } from "../features/ticketDetail/hooks/useTicketTitle";
import { useTicketContact } from "../features/ticketDetail/hooks/useTicketContact";
import { useTicketTags } from "../features/ticketDetail/hooks/useTicketTags";
import { useTicketChecklist } from "../features/ticketDetail/hooks/useTicketChecklist";
import { useTicketQa } from "../features/ticketDetail/hooks/useTicketQa";
import { useTicketBundle } from "../features/ticketDetail/hooks/useTicketBundle";
import { isBundleWorkflowLocked } from "./ticketsBundle";

// Components
import { ActionChip } from "../features/ticketDetail/components/ActionChip";
import { KeyValue } from "../features/ticketDetail/components/KeyValue";
import { TicketMetaBar } from "../features/ticketDetail/components/TicketMetaBar";
import { BundleBanner } from "../features/ticketDetail/components/BundleBanner";
import { MoreActionsSheet } from "../features/ticketDetail/components/MoreActionsSheet";
import { CallsEmailsSection } from "../features/ticketDetail/components/CallsEmailsSection";
import { CallPromptHost } from "../features/interactions/components/CallPromptHost";
import { usePlaceCall } from "../features/interactions/hooks/usePlaceCall";
import { resyncScheduleReminders } from "../notifications/reminderSync";
import { DueDateModal } from "../features/ticketDetail/components/DueDateModal";
import { TimeEntryModal } from "../features/ticketDetail/components/TimeEntryModal";
import { PriorityPickerModal } from "../features/ticketDetail/components/PriorityPickerModal";
import { CategoryPickerModal } from "../features/ticketDetail/components/CategoryPickerModal";
import { StatusPickerModal } from "../features/ticketDetail/components/StatusPickerModal";
import { AgentPickerModal } from "../features/ticketDetail/components/AgentPickerModal";
import { ContactPickerModal } from "../features/ticketDetail/components/ContactPickerModal";
import { ContactFormModal } from "../features/contacts/components/ContactFormModal";
import { useCapabilities } from "../capabilities/CapabilitiesContext";
import {
  activeTicketNotificationSuppression,
  TicketUpdateFooter,
} from "../features/ticketDetail/components/TicketUpdateFooter";
import { useTicketNotificationSuppression } from "../features/ticketDetail/components/useTicketNotificationSuppression";
import { TagsSection } from "../features/ticketDetail/components/TagsSection";
import { ClientNotesSection } from "../features/clients/components/ClientNotesSection";
import { TagPickerModal } from "../features/ticketDetail/components/TagPickerModal";
import { ChecklistSection } from "../features/ticketDetail/components/ChecklistSection";
import { TicketTimerChip } from "../features/timer/components/TicketTimerChip";
import { useTimer } from "../features/timer/TimerContext";

// Utils
import { getDueDateIso, getWatcherUserIds, isoToDateInput, stringOrDash } from "../features/ticketDetail/utils";
import { selectedTicketCategoryId, ticketCategoryLabel } from "../features/ticketDetail/ticketCategory";

// Re-exports for backward compatibility
export { CommentComposer } from "../features/ticketDetail/components/CommentComposer";
export { CommentsSection } from "../features/ticketDetail/components/CommentsSection";
export { DescriptionSection } from "../features/ticketDetail/components/DescriptionSection";
export { extractDescription } from "../features/ticketDetail/utils";

// Lazy imports for sections used in JSX
import { CommentComposer } from "../features/ticketDetail/components/CommentComposer";
import { CommentsSection } from "../features/ticketDetail/components/CommentsSection";
import { DescriptionSection } from "../features/ticketDetail/components/DescriptionSection";
import { DocumentsSection } from "../features/ticketDetail/components/DocumentsSection";
import { ticketDocumentsPath } from "../api/documents";
import { MaterialsSection } from "../features/ticketDetail/components/MaterialsSection";
import { AssetsSection } from "../features/ticketDetail/components/AssetsSection";
import { TimeEntriesSection } from "../features/ticketDetail/components/TimeEntriesSection";
import { TicketDetailsSection } from "../features/ticketDetail/components/TicketDetailsSection";

type Props = NativeStackScreenProps<RootStackParamList, "TicketDetail">;

export function TicketDetailScreen({ route, navigation }: Props) {
  const config = useMemo(() => getAppConfig(), []);
  const { session, refreshSession } = useAuth();
  return (
    <TicketDetailBody
      ticketId={route.params.ticketId}
      qaScenario={route.params.qaScenario}
      config={config}
      session={session}
      refreshSession={refreshSession}
      navigation={navigation}
    />
  );
}

export function TicketDetailBody({
  ticketId,
  qaScenario,
  initialWidth,
  config,
  session,
  refreshSession,
  navigation,
}: {
  ticketId: string;
  qaScenario?: TicketRichTextQaScenario;
  /** Expected container width before the first layout pass (a split pane is narrower than the window). */
  initialWidth?: number;
  config: ReturnType<typeof getAppConfig>;
  session: ReturnType<typeof useAuth>["session"];
  refreshSession: ReturnType<typeof useAuth>["refreshSession"];
  navigation?: Props["navigation"];
}) {
  const client = useMemo(() => {
    if (!config.ok || !session) return null;
    return createApiClient({
      baseUrl: config.baseUrl,
      getTenantId: () => session.tenantId,
      getUserAgentTag: () => "mobile/ticket-detail",
      onAuthError: refreshSession,
    });
  }, [config, refreshSession, session]);

  const theme = useTheme();
  const { colors, spacing, typography } = theme;
  const { showToast } = useToast();
  const { t } = useTranslation("tickets");
  const { features } = useCapabilities();
  // A co-managed seat technician: no user directory, client notes, tags, interactions or materials.
  const operationalOnly = features.operationalOnly;
  const [newContactOpen, setNewContactOpen] = useState(false);
  const [createdContact, setCreatedContact] = useState<{ id: string; name: string; email?: string | null } | null>(null);
  const placeCallAndPrompt = usePlaceCall();
  // The "log this call?" prompt writes an interaction, which an operational-only session cannot.
  const placeCall = useCallback(
    (call: Parameters<typeof placeCallAndPrompt>[0]) => {
      if (operationalOnly) void Linking.openURL(`tel:${call.phone}`).catch(() => undefined);
      else placeCallAndPrompt(call);
    },
    [operationalOnly, placeCallAndPrompt],
  );
  const [callsReloadKey, setCallsReloadKey] = useState(0);
  const network = useNetworkStatus();
  const isOffline = isOfflineStatus(network);
  const scrollRef = useRef<ScrollViewInstance>(null);
  const sectionsYRef = useRef(0);
  const checklistYRef = useRef(0);
  const columnsYRef = useRef(0);
  // Wide containers (iPad, opened foldable) put the conversation on the left and
  // the record's details, tags, documents and time on the right. Measured from
  // the scroll view itself, so a split pane and a full screen both decide by
  // the room they actually have.
  const { width: windowWidth } = useWindowLayout();
  const [containerWidth, setContainerWidth] = useState(initialWidth ?? windowWidth);
  const twoColumn = containerWidth >= DETAIL_TWO_COLUMN_MIN_WIDTH;
  const sideColumnWidth = detailSideColumnWidth(containerWidth);
  // Explicit, not flex: 1. After a rotation into two columns, a flexed column
  // kept the width its expanded comment WebViews measured at and pushed the
  // side column off screen.
  const mainColumnWidth = containerWidth - spacing.xl * 3 - sideColumnWidth;
  const sideYRef = useRef(0);
  // Sections start collapsed whenever the record renders as one column, so the
  // page stays short; only the two-column layout opens every tile.
  const sectionsStartCollapsed = !twoColumn;

  const imageAuth = useMemo(() => {
    if (!config.ok || !session) return undefined;
    return { baseUrl: config.baseUrl, apiKey: session.accessToken };
  }, [config, session]);

  const mentionUsersCache = useRef<MentionSuggestionItem[]>([]);

  const handleMentionSearch = useCallback(async (query: string, signal: AbortSignal): Promise<MentionSuggestionItem[]> => {
    if (!client || !session) return [];
    const results: MentionSuggestionItem[] = [];
    if (!query || "everyone".includes(query.toLowerCase())) {
      results.push({ user_id: "@everyone", username: "everyone", display_name: "Everyone", avatar_url: null });
    }

    // Fetch all internal users on first empty query, then filter client-side
    // for subsequent typed queries. This avoids issues where the server search
    // endpoint may not match partial names the same way.
    if (operationalOnly) return results;
    if (!query) {
      const res = await listUsers(client, { apiKey: session.accessToken, limit: 50, signal });
      if (res.ok) {
        const mapped = res.data.data.map((u) => ({
          user_id: u.user_id,
          username: u.username,
          display_name: getUserDisplayName(u),
          avatar_url: u.avatarUrl,
        }));
        mentionUsersCache.current = mapped;
        results.push(...mapped);
      }
    } else {
      const lowerQuery = query.toLowerCase();
      // Client-side filter from cached users
      const filtered = mentionUsersCache.current.filter((u) =>
        u.display_name.toLowerCase().includes(lowerQuery)
        || u.username.toLowerCase().includes(lowerQuery)
      );
      if (filtered.length > 0) {
        results.push(...filtered);
      } else {
        // Fall back to server search if cache has no matches
        const res = await listUsers(client, { apiKey: session.accessToken, search: query, limit: 10, signal });
        if (res.ok) {
          for (const u of res.data.data) {
            results.push({
              user_id: u.user_id,
              username: u.username,
              display_name: getUserDisplayName(u),
              avatar_url: u.avatarUrl,
            });
          }
        }
      }
    }
    return results;
  }, [client, operationalOnly, session]);

  const deps = { client, session, ticketId, showToast, t };

  // --- Hooks ---
  const ticketData = useTicketData(deps);
  const { ticket, initialLoading, error, unavailable, comments, commentsError, refreshing, refresh, fetchTicket, fetchComments, setComments } = ticketData;

  const commentDraftHook = useCommentDraft({ ...deps, isOffline, fetchTicket, fetchComments, setComments });

  // Cc/Bcc suggestions: the ticket client's contacts, matched server-side on
  // the typed name or address. Contacts without an email can't be copied.
  const handleRecipientSearch = useCallback(async (
    query: string,
    signal: AbortSignal,
  ): Promise<CommentRecipientSuggestion[]> => {
    const clientId = (ticket as Record<string, unknown> | null)?.client_id as string | undefined;
    if (!client || !session || !clientId) return [];
    const res = await listContacts(client, {
      apiKey: session.accessToken,
      page: 1,
      limit: 10,
      search: query,
      client_id: clientId,
      signal,
    });
    if (!res.ok) return [];
    return res.data.data
      .filter((contact) => Boolean(contact.email))
      .map((contact) => ({ email: contact.email as string, name: contact.full_name }));
  }, [client, session, ticket]);
  const descEditor = useDescriptionEditor({ ...deps, ticket, setTicket: ticketData.setTicket });
  const checklistHook = useTicketChecklist(deps);
  const boardId = ticket?.board_id as string | undefined;
  const statusHook = useTicketStatus({
    ...deps,
    fetchTicket,
    boardId,
    onChecklistBlocked: () => {
      void checklistHook.fetchChecklist();
      scrollRef.current?.scrollTo({ y: Math.max(0, columnsYRef.current + (twoColumn ? sideYRef.current : sectionsYRef.current) + checklistYRef.current - spacing.md), animated: true });
    },
  });
  const priorityHook = useTicketPriority({ ...deps, fetchTicket, currentPriorityId: ticket?.priority_id ?? null, boardId: boardId ?? null });
  const categoryHook = useTicketCategory({ ...deps, fetchTicket, boardId });
  const dueDateHook = useTicketDueDate({ ...deps, ticket, fetchTicket });
  const watchHook = useTicketWatch({ ...deps, ticket, fetchTicket });
  const [timeEntriesRefreshKey, setTimeEntriesRefreshKey] = useState(0);
  const timeEntryHook = useTimeEntry(deps, {
    onCreated: () => setTimeEntriesRefreshKey((value) => value + 1),
  });
  const timer = useTimer();
  const timerLastStoppedAt = timer.lastStopped?.workItemId === ticketId ? timer.lastStopped.at : null;
  useEffect(() => {
    if (timerLastStoppedAt !== null) setTimeEntriesRefreshKey((value) => value + 1);
  }, [timerLastStoppedAt]);
  const assignmentHook = useTicketAssignment({ ...deps, fetchTicket });
  const bundleHook = useTicketBundle({ client, session, ticketId, ticket });
  const bundleLocked = isBundleWorkflowLocked(ticket, bundleHook.bundle);
  const notifyBundleLocked = useCallback(() => {
    showToast({ message: t("detail.bundle.locked"), tone: "info" });
  }, [showToast, t]);
  const openBundleTicket = useCallback((targetTicketId: string) => {
    navigation?.push("TicketDetail", { ticketId: targetTicketId });
  }, [navigation]);
  const contactHook = useTicketContact({ ...deps, fetchTicket });
  const tagsHook = useTicketTags(deps);
  const titleHook = useTicketTitle({ ...deps, ticket, setTicket: ticketData.setTicket });
  const qaHook = useTicketQa({
    qaScenario,
    ticketId,
    ticket,
    comments,
    initialLoading,
    draftLoaded: commentDraftHook.draftLoaded,
    persistDescriptionContent: descEditor.persistDescriptionContent,
    submitCommentPayload: commentDraftHook.submitCommentPayload,
    startDescriptionEditing: descEditor.startDescriptionEditing,
    setDescriptionDraft: descEditor.setDescriptionDraft,
    setDescriptionPlainText: descEditor.setDescriptionPlainText,
    setCommentDraft: commentDraftHook.setCommentDraft,
    setCommentDraftPlainText: commentDraftHook.setCommentDraftPlainText,
  });

  // --- Set nav header to ticket number ---
  useEffect(() => {
    if (ticket?.ticket_number && navigation) {
      navigation.setOptions({ title: ticket.ticket_number });
    }
  }, [ticket?.ticket_number, navigation]);

  const [composerCollapsed, setComposerCollapsed] = useState(true);
  const [moreActionsOpen, setMoreActionsOpen] = useState(false);
  const {
    suppression: titleSuppression,
    setSuppression: setTitleSuppression,
    reset: resetTitleSuppression,
  } = useTicketNotificationSuppression();

  const renderEntityValue = useCallback((
    name: string | null | undefined,
    imageUri: string | null | undefined,
    accessibilityLabel: string,
    displayTags?: readonly DisplayTag[] | null,
  ) => (
    <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: spacing.sm }}>
      <Avatar
        name={name ?? undefined}
        imageUri={imageUri ?? undefined}
        authToken={session?.accessToken}
        size="sm"
        accessibilityLabel={accessibilityLabel}
      />
      <Text style={{ ...typography.body, color: colors.text, flexShrink: 1 }}>
        {stringOrDash(name)}
      </Text>
      <DisplayTagBadges tags={displayTags} />
    </View>
  ), [colors.text, session?.accessToken, spacing.sm, typography.body]);

  // --- Guard returns ---
  if (!config.ok) {
    return <ErrorState title={t("common:configurationError")} description={config.error} />;
  }
  if (!session) {
    return <ErrorState title={t("common:signedOut")} description={t("common:signInAgain")} />;
  }
  if (initialLoading && !ticket) {
    return <LoadingState message={t("detail.loadingTicket")} />;
  }
  if (unavailable && !ticket) {
    return <RecordUnavailableState onBack={navigation ? () => navigation.goBack() : undefined} />;
  }
  if (error && !ticket) {
    return <ErrorState title={error.title} description={error.description} />;
  }
  if (!ticket) {
    return <ErrorState title={t("detail.ticketNotFound")} description={t("detail.ticketUnavailable")} />;
  }

  const ticketClientId = (ticket as Record<string, unknown>).client_id as string | null | undefined;
  const ticketContactId = (ticket as Record<string, unknown>).contact_name_id as string | null | undefined;
  const contactPhone = ticket.contact_phone?.trim() || null;
  const clientPhone = ticket.client_phone?.trim() || null;

  // --- Derived values ---
  const statusLabel = statusHook.pendingStatusId
    ? (statusHook.statusOptions.find((s) => s.status_id === statusHook.pendingStatusId)?.name ??
      ticket.status_name ??
      t("common:unknown"))
    : (ticket.status_name ?? t("common:unknown"));

  const meUserId = session.user?.id;
  const isWatching = meUserId ? getWatcherUserIds(ticket).includes(meUserId) : false;

  const checklistBlock = (
    <View onLayout={(event) => { checklistYRef.current = event.nativeEvent.layout.y; }}>
      <ChecklistSection
        items={checklistHook.items}
        loading={checklistHook.loading}
        hidden={checklistHook.hidden}
        error={checklistHook.error}
        actionError={checklistHook.actionError}
        adding={checklistHook.adding}
        updatingIds={checklistHook.updatingIds}
        onAdd={checklistHook.addItem}
        onToggle={(item) => { void checklistHook.toggleItem(item); }}
        initiallyCollapsed={sectionsStartCollapsed}
      />
    </View>
  );

  // --- Render ---
  return (
    <>
      <ScrollView
        ref={scrollRef}
        style={{ flex: 1, backgroundColor: colors.background }}
        contentContainerStyle={{ padding: twoColumn ? spacing.xl : spacing.lg }}
        onLayout={(event) => setContainerWidth(event.nativeEvent.layout.width)}
        refreshControl={<RefreshControl
          refreshing={refreshing}
          onRefresh={() => { void Promise.all([refresh(), tagsHook.fetchTags(), checklistHook.fetchChecklist(), bundleHook.fetchBundle()]); }}
        />}
        keyboardShouldPersistTaps="handled"
      >
        {error ? (
          <View
            style={{
              padding: spacing.md,
              borderRadius: 12,
              backgroundColor: colors.badge.warning.bg,
              borderWidth: 1,
              borderColor: colors.warning,
              marginBottom: spacing.md,
            }}
          >
            <Text style={{ ...typography.caption, color: colors.badge.warning.text, fontWeight: "700" }}>{error.title}</Text>
            <Text style={{ ...typography.caption, color: colors.badge.warning.text, marginTop: 2 }}>{error.description}</Text>
          </View>
        ) : null}

        {qaHook.qaStatus ? (
          <View
            style={{
              padding: spacing.md,
              borderRadius: 12,
              backgroundColor:
                qaHook.qaStatus.state === "failed"
                  ? colors.badge.danger.bg
                  : qaHook.qaStatus.state === "passed"
                    ? colors.badge.success.bg
                    : colors.badge.info.bg,
              borderWidth: 1,
              borderColor:
                qaHook.qaStatus.state === "failed"
                  ? colors.danger
                  : qaHook.qaStatus.state === "passed"
                    ? colors.success
                    : colors.info,
              marginBottom: spacing.md,
            }}
          >
            <Text style={{ ...typography.caption, color: colors.text, fontWeight: "700" }}>
              QA {qaHook.qaStatus.scenario}
            </Text>
            <Text style={{ ...typography.caption, color: colors.text, marginTop: 2 }}>
              {qaHook.qaStatus.state.toUpperCase()} - {qaHook.qaStatus.step}
            </Text>
            {qaHook.qaStatus.detail ? (
              <Text style={{ ...typography.caption, color: colors.textSecondary, marginTop: 2 }}>
                {qaHook.qaStatus.detail}
              </Text>
            ) : null}
          </View>
        ) : null}

        <CallPromptHost
          origin={{ kind: "ticket", id: ticketId }}
          client={client}
          apiKey={session.accessToken}
          userId={meUserId ?? null}
          onLogged={() => {
            setCallsReloadKey((key) => key + 1);
            void resyncScheduleReminders({ accessToken: session.accessToken, tenantId: session.tenantId, userId: session.user?.id, refreshSession });
          }}
        />
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: spacing.xs }}>
          <Text style={{ ...typography.caption, color: colors.textSecondary }}>
            {ticket.ticket_number}
            {ticket.client_name ? ` • ${ticket.client_name}` : ""}
            {ticket.contact_name ? ` • ${ticket.contact_name}` : ""}
          </Text>
          <DisplayTagBadges tags={mergePartyDisplayTags(ticket.contact_tags, ticket.client_tags)} />
        </View>
        {titleHook.titleEditing ? (
          <View style={{ marginTop: 2 }}>
            <View>
              <TextInput
                value={titleHook.titleDraft}
                onChangeText={titleHook.setTitleDraft}
                editable={!titleHook.titleSaving}
                autoFocus
                style={{
                  ...typography.title,
                  flex: 1,
                  color: colors.text,
                  borderWidth: 1,
                  borderColor: colors.border,
                  borderRadius: 8,
                  paddingHorizontal: spacing.sm,
                  paddingVertical: spacing.xs,
                  backgroundColor: colors.card,
                }}
                returnKeyType="done"
              />
            </View>
            {titleHook.titleError ? (
              <Text style={{ ...typography.caption, color: colors.danger, marginTop: spacing.xs }}>
                {titleHook.titleError}
              </Text>
            ) : null}
            <TicketUpdateFooter
              idPrefix="ticket-title-update"
              suppression={titleSuppression}
              onSuppressionChange={setTitleSuppression}
              onCancel={() => {
                titleHook.cancelTitleEditing();
                resetTitleSuppression();
              }}
              onApply={() => {
                void titleHook.saveTitle(activeTicketNotificationSuppression(titleSuppression)).then((saved) => {
                  if (saved) resetTitleSuppression();
                });
              }}
              applyLabel={t("detail.saveTitle", "Save title")}
              applyDisabled={!titleHook.titleDraft.trim() || titleHook.titleDraft.trim() === ticket.title}
              busy={titleHook.titleSaving}
            />
          </View>
        ) : (
          <Pressable
            onPress={() => {
              resetTitleSuppression();
              titleHook.startTitleEditing();
            }}
            accessibilityRole="button"
            accessibilityLabel={t("detail.editTitle")}
          >
            <Text accessibilityRole="header" style={{ ...typography.title, marginTop: 2, color: colors.text }}>
              {ticket.title}
            </Text>
          </Pressable>
        )}

        {bundleHook.bundleRole !== "standalone" ? (
          <View style={{ marginTop: spacing.sm }}>
            <BundleBanner
              role={bundleHook.bundleRole}
              bundle={bundleHook.bundle}
              masterTicketNumber={(ticket.bundle_master_ticket_number as string | null | undefined) ?? null}
              childCount={Number(ticket.bundle_child_count ?? 0)}
              onOpenTicket={navigation ? openBundleTicket : undefined}
            />
          </View>
        ) : null}

        <View style={{ marginTop: spacing.sm }}>
          <TicketMetaBar
            statusLabel={statusLabel}
            statusIsClosed={Boolean(ticket.status_is_closed)}
            priorityName={ticket.priority_name ?? null}
            assignedToName={ticket.assigned_to_name ?? null}
            dueDateIso={getDueDateIso(ticket)}
            assigneeDisabled={operationalOnly || assignmentHook.assignmentUpdating || bundleLocked}
            statusDisabled={bundleLocked}
            priorityDisabled={bundleLocked}
            onStatusPress={bundleLocked ? notifyBundleLocked : () => { void statusHook.openStatusPicker(); }}
            onPriorityPress={bundleLocked ? notifyBundleLocked : () => { void priorityHook.openPriorityPicker(); }}
            onAssigneePress={bundleLocked ? notifyBundleLocked : assignmentHook.openAgentPicker}
            onDuePress={() => {
              dueDateHook.setDueDateDraft(isoToDateInput(getDueDateIso(ticket)) ?? "");
              dueDateHook.setDueDateOpen(true);
            }}
          />
        </View>

        <View
          style={twoColumn ? { flexDirection: "row", alignItems: "flex-start", gap: spacing.xl } : undefined}
          onLayout={(event) => { columnsYRef.current = event.nativeEvent.layout.y; }}
        >
          <View style={twoColumn ? { width: mainColumnWidth } : undefined}>
            <View style={{ marginTop: spacing.md }}>
              <DescriptionSection
                ticket={ticket}
                isEditing={descEditor.descriptionEditing}
                draftContent={descEditor.descriptionDraft}
                draftPlainText={descEditor.descriptionPlainText}
                saving={descEditor.descriptionSaving}
                error={descEditor.descriptionError}
                editorRef={descEditor.descriptionEditorRef}
                onLinkPress={qaHook.handleRichTextLinkPress}
                qaAutoPressFirstLink={qaHook.qaAutoPressLink}
                imageAuth={imageAuth}
                onStartEditing={descEditor.startDescriptionEditing}
                onCancelEditing={descEditor.cancelDescriptionEditing}
                onSave={(notificationSuppression) => descEditor.saveDescription(notificationSuppression)}
                onMentionSearch={handleMentionSearch}
                mentionBaseUrl={config.ok ? config.baseUrl : null}
                mentionAuthToken={session?.accessToken}
                onDraftChange={(nextContent, nextPlainText) => {
                  descEditor.setDescriptionDraft(nextContent);
                  descEditor.setDescriptionPlainText(nextPlainText);
                }}
              />
            </View>

            <View style={{ flexDirection: "row", flexWrap: "wrap", marginTop: spacing.md, gap: spacing.sm }}>
              {operationalOnly ? null : (
                <>
                  <TicketTimerChip ticketId={ticketId} />
                  <ActionChip
                    label={t("detail.addTime")}
                    onPress={() => { timeEntryHook.openTimeEntryModal(); }}
                  />
                </>
              )}
              <ActionChip
                label={t("detail.more", { defaultValue: "More" })}
                onPress={() => setMoreActionsOpen(true)}
              />
            </View>

            {watchHook.watchError ? (
              <Text style={{ ...typography.caption, color: colors.danger, marginTop: spacing.sm }}>
                {watchHook.watchError}
              </Text>
            ) : null}

            {assignmentHook.assignmentError ? (
              <Text style={{ ...typography.caption, color: colors.danger, marginTop: spacing.sm }}>
                {assignmentHook.assignmentError}
              </Text>
            ) : null}

            <View
              style={{ marginTop: spacing.lg }}
              onLayout={(event) => { sectionsYRef.current = event.nativeEvent.layout.y; }}
            >
              {twoColumn ? null : (
                <>
                  {checklistBlock}
                  <View style={{ height: spacing.sm }} />
                </>
              )}
              <CommentsSection
                comments={comments}
                visibleCount={commentDraftHook.commentsVisibleCount}
                onLoadMore={() => commentDraftHook.setCommentsVisibleCount((c) => c + 20)}
                error={commentsError}
                onLinkPress={qaHook.handleRichTextLinkPress}
                imageAuth={imageAuth}
                baseUrl={config.ok ? config.baseUrl : null}
                ticketId={ticketId}
                onCommentUpdated={() => void fetchComments()}
                onSubmitReply={commentDraftHook.submitReply}
                initiallyCollapsed={sectionsStartCollapsed}
              />
              <View style={{ height: spacing.sm }} />
              <CommentComposer
                draftContent={commentDraftHook.commentDraft}
                draftPlainText={commentDraftHook.commentDraftPlainText}
                isInternal={commentDraftHook.commentIsInternal}
                onChangeIsInternal={commentDraftHook.setCommentIsInternal}
                isResolution={commentDraftHook.commentIsResolution}
                onChangeIsResolution={(value) => {
                  commentDraftHook.setCommentIsResolution(value);
                  if (!value) {
                    commentDraftHook.setCommentCloseStatusId(null);
                  } else if (statusHook.statusOptions.length === 0) {
                    void statusHook.openStatusPicker();
                    statusHook.setStatusPickerOpen(false);
                  }
                }}
                closedStatuses={bundleLocked ? [] : statusHook.statusOptions.filter((s) => s.is_closed)}
                closeStatusId={commentDraftHook.commentCloseStatusId}
                scheduleAt={commentDraftHook.commentScheduleAt}
                onChangeScheduleAt={commentDraftHook.setCommentScheduleAt}
                cc={commentDraftHook.commentCc}
                bcc={commentDraftHook.commentBcc}
                onChangeCc={commentDraftHook.setCommentCc}
                onChangeBcc={commentDraftHook.setCommentBcc}
                onSearchRecipients={handleRecipientSearch}
                onChangeCloseStatusId={commentDraftHook.setCommentCloseStatusId}
                onSend={(notificationSuppression) => void commentDraftHook.sendComment(notificationSuppression)}
                sending={commentDraftHook.commentSending}
                offline={isOffline}
                error={commentDraftHook.commentSendError}
                editorRef={commentDraftHook.commentEditorRef}
                onDraftChange={(nextContent, nextPlainText) => {
                  commentDraftHook.setCommentDraft(nextContent);
                  commentDraftHook.setCommentDraftPlainText(nextPlainText);
                }}
                collapsed={composerCollapsed}
                onToggleCollapse={() => setComposerCollapsed((v) => !v)}
                onMentionSearch={handleMentionSearch}
                mentionBaseUrl={config.ok ? config.baseUrl : null}
                mentionAuthToken={session?.accessToken}
              />
            </View>

          </View>
          <View
            style={twoColumn ? { width: sideColumnWidth, marginTop: spacing.md } : { marginTop: spacing.lg }}
            onLayout={(event) => { sideYRef.current = event.nativeEvent.layout.y; }}
          >
            {twoColumn ? (
              <>
                {checklistBlock}
                <View style={{ height: spacing.sm }} />
              </>
            ) : null}
            <TicketDetailsSection initiallyCollapsed={sectionsStartCollapsed}>
            <KeyValue
              label={t("detail.contact")}
              value={renderEntityValue(
                ticket.contact_name,
                typeof ticket.contact_avatar_url === "string" ? ticket.contact_avatar_url : null,
                t("detail.contact"),
                ticket.contact_tags,
              )}
            >
              {contactPhone ? (
                <Pressable
                  testID="ticket-detail-call-contact"
                  onPress={() => placeCall({
                    origin: { kind: "ticket", id: ticketId },
                    phone: formatPhoneForDisplay(contactPhone).e164 || contactPhone,
                    name: ticket.contact_name ?? null,
                    contactId: ticketContactId ?? null,
                    clientId: ticketClientId ?? null,
                    ticketId,
                  })}
                  accessibilityRole="button"
                  accessibilityLabel={t("detail.callContact", { name: ticket.contact_name ?? "" })}
                  style={{ marginTop: spacing.xs, paddingVertical: spacing.xs }}
                >
                  <Text style={{ ...typography.caption, color: colors.primary }}>
                    {t("detail.contactPhone")}: {formatPhoneLabel(formatPhoneForDisplay(ticket.contact_phone), t("detail.phoneExtension", { defaultValue: "ext." }))}
                  </Text>
                </Pressable>
              ) : null}
              {ticket.contact_email ? (
                <Pressable
                  onPress={() => void Linking.openURL(`mailto:${ticket.contact_email}`)}
                  accessibilityRole="button"
                  accessibilityLabel={t("detail.emailContact", { name: ticket.contact_name ?? "" })}
                  style={{ marginTop: spacing.xs, paddingVertical: spacing.xs }}
                >
                  <Text style={{ ...typography.caption, color: colors.primary }}>
                    {t("detail.contactEmail")}: {ticket.contact_email}
                  </Text>
                </Pressable>
              ) : null}
              <View style={{ flexDirection: "row", flexWrap: "wrap", marginTop: spacing.sm, gap: spacing.sm }}>
                <ActionChip
                  label={t("detail.changeContact")}
                  disabled={contactHook.contactUpdating}
                  onPress={contactHook.openContactPicker}
                />
              </View>
              {contactHook.contactError ? (
                <Text style={{ ...typography.caption, color: colors.danger, marginTop: spacing.sm }}>
                  {contactHook.contactError}
                </Text>
              ) : null}
            </KeyValue>
            <View style={{ height: spacing.sm }} />
            <KeyValue
              label={t("detail.client")}
              value={renderEntityValue(
                ticket.client_name,
                typeof ticket.client_logo_url === "string" ? ticket.client_logo_url : null,
                t("detail.client"),
                ticket.client_tags,
              )}
            >
              {clientPhone ? (
                <Pressable
                  testID="ticket-detail-call-client"
                  onPress={() => placeCall({
                    origin: { kind: "ticket", id: ticketId },
                    phone: formatPhoneForDisplay(clientPhone).e164 || clientPhone,
                    name: ticket.client_name ?? null,
                    contactId: null,
                    clientId: ticketClientId ?? null,
                    ticketId,
                  })}
                  accessibilityRole="button"
                  style={{ marginTop: spacing.xs, paddingVertical: spacing.xs }}
                >
                  <Text style={{ ...typography.caption, color: colors.primary }}>
                    {t("detail.contactPhone")}: {formatPhoneLabel(formatPhoneForDisplay(ticket.client_phone), t("detail.phoneExtension", { defaultValue: "ext." }))}
                  </Text>
                </Pressable>
              ) : null}
              {ticket.client_email ? (
                <Pressable
                  onPress={() => void Linking.openURL(`mailto:${ticket.client_email}`)}
                  accessibilityRole="button"
                  style={{ marginTop: spacing.xs, paddingVertical: spacing.xs }}
                >
                  <Text style={{ ...typography.caption, color: colors.primary }}>
                    {t("detail.contactEmail")}: {ticket.client_email}
                  </Text>
                </Pressable>
              ) : null}
              {ticket.location_name ? (
                <Pressable
                  onPress={() => void Linking.openURL(buildMapsUrl(ticket.location_address || ticket.location_name || ""))}
                  accessibilityRole="button"
                  accessibilityLabel={t("detail.openInMaps")}
                  style={{ marginTop: spacing.xs, paddingVertical: spacing.xs }}
                >
                  <Text style={{ ...typography.caption, color: colors.textSecondary }}>{t("detail.location")}</Text>
                  <Text style={{ ...typography.caption, color: colors.primary, marginTop: 2 }}>{ticket.location_name}</Text>
                  {ticket.location_address ? (
                    <Text style={{ ...typography.caption, color: colors.primary, marginTop: 2 }}>{ticket.location_address}</Text>
                  ) : null}
                </Pressable>
              ) : null}
              {ticketClientId && !operationalOnly ? (
                <ClientNotesSection
                  variant="inline"
                  client={client}
                  apiKey={session.accessToken}
                  clientId={ticketClientId}
                  titleKey="notes.ticketTitle"
                />
              ) : null}
            </KeyValue>
            <View style={{ height: spacing.sm }} />
            <KeyValue
              label={t("detail.category")}
              value={stringOrDash(ticketCategoryLabel(ticket))}
            >
              <View style={{ flexDirection: "row", flexWrap: "wrap", marginTop: spacing.sm, gap: spacing.sm }}>
                <ActionChip
                  label={t("detail.changeCategory")}
                  disabled={categoryHook.categoryUpdating}
                  onPress={() => void categoryHook.openCategoryPicker()}
                />
              </View>
              {categoryHook.categoryUpdateError && !categoryHook.categoryPickerOpen ? (
                <Text style={{ ...typography.caption, color: colors.danger, marginTop: spacing.sm }}>
                  {categoryHook.categoryUpdateError}
                </Text>
              ) : null}
            </KeyValue>
            <View style={{ height: spacing.sm }} />
            <KeyValue label={t("detail.created")} value={formatDateTimeWithRelative(ticket.entered_at)} />
            <View style={{ height: spacing.sm }} />
            <KeyValue label={t("detail.updated")} value={formatDateTimeWithRelative(ticket.updated_at)} />
            <View style={{ height: spacing.sm }} />
            <KeyValue label={t("detail.due")} value={formatDateTimeWithRelative(getDueDateIso(ticket))} />
            <View style={{ height: spacing.sm }} />
            <KeyValue label={t("detail.closed")} value={formatDateTimeWithRelative(ticket.closed_at)} />
            </TicketDetailsSection>
            <View style={{ height: spacing.sm }} />
            {operationalOnly ? null : (
              <>
                <TagsSection
                  tags={tagsHook.tags}
                  loading={tagsHook.tagsLoading}
                  hidden={tagsHook.tagsHidden}
                  error={tagsHook.tagsError}
                  actionError={tagsHook.tagPickerOpen ? null : tagsHook.tagActionError}
                  updating={tagsHook.tagUpdating}
                  onAddPress={tagsHook.openTagPicker}
                  initiallyCollapsed={sectionsStartCollapsed}
                />
                <View style={{ height: spacing.sm }} />
                <CallsEmailsSection
                  client={client}
                  apiKey={session.accessToken}
                  userId={meUserId ?? session.user?.id ?? null}
                  ticketId={ticketId}
                  clientId={ticketClientId}
                  contactNameId={ticketContactId}
                  reloadKey={callsReloadKey}
                  onLogged={() => {
                    // A logged interaction may have booked a calendar entry: arm its
                    // local reminder now instead of waiting for the next launch/resume.
                    void resyncScheduleReminders({ accessToken: session.accessToken, tenantId: session.tenantId, userId: session.user?.id, refreshSession });
                  }}
                  initiallyCollapsed={sectionsStartCollapsed}
                />
                <View style={{ height: spacing.sm }} />
              </>
            )}
            <DocumentsSection
              client={client}
              apiKey={session.accessToken}
              documentsPath={ticketDocumentsPath(ticketId)}
              baseUrl={config.ok ? config.baseUrl : null}
              initiallyCollapsed={sectionsStartCollapsed}
              canDelete={!operationalOnly}
            />
            <View style={{ height: spacing.sm }} />
            {operationalOnly ? null : (
              <>
                <MaterialsSection
                  client={client}
                  apiKey={session.accessToken}
                  ticketId={ticketId}
                  initiallyCollapsed={sectionsStartCollapsed}
                />
                <View style={{ height: spacing.sm }} />
              </>
            )}
            <AssetsSection
              client={client}
              apiKey={session.accessToken}
              ticketId={ticketId}
              initiallyCollapsed={sectionsStartCollapsed}
            />
            <View style={{ height: spacing.sm }} />
            <TimeEntriesSection
              client={client}
              apiKey={session.accessToken}
              ticketId={ticketId}
              refreshKey={timeEntriesRefreshKey}
              meUserId={meUserId}
              onAddPress={operationalOnly ? undefined : () => { timeEntryHook.openTimeEntryModal(); }}
              initiallyCollapsed={sectionsStartCollapsed}
            />
          </View>
        </View>
      </ScrollView>

      <MoreActionsSheet
        visible={moreActionsOpen}
        onClose={() => setMoreActionsOpen(false)}
        baseUrl={config.ok ? config.baseUrl : null}
        ticketId={ticket.ticket_id}
        ticketNumber={ticket.ticket_number}
        isWatching={isWatching}
        watchUpdating={watchHook.watchUpdating}
        watchDisabled={!meUserId}
        onToggleWatch={() => { void watchHook.toggleWatch(); }}
      />

      <DueDateModal
        visible={dueDateHook.dueDateOpen}
        currentDueDateIso={getDueDateIso(ticket)}
        updating={dueDateHook.dueDateUpdating}
        error={dueDateHook.dueDateError}
        onSave={(iso, notificationSuppression) => void dueDateHook.submitDueDateIso(iso, notificationSuppression)}
        onClose={() => dueDateHook.setDueDateOpen(false)}
      />

      <TimeEntryModal
        visible={timeEntryHook.timeEntryOpen}
        date={timeEntryHook.timeEntryDate}
        onChangeDate={timeEntryHook.setTimeEntryDate}
        startTime={timeEntryHook.timeEntryStartTime}
        onChangeStartTime={timeEntryHook.setTimeEntryStartTime}
        endTime={timeEntryHook.timeEntryEndTime}
        onChangeEndTime={timeEntryHook.setTimeEntryEndTime}
        notes={timeEntryHook.timeEntryNotes}
        onChangeNotes={timeEntryHook.setTimeEntryNotes}
        serviceId={timeEntryHook.timeEntryServiceId}
        onChangeServiceId={timeEntryHook.setTimeEntryServiceId}
        client={client}
        apiKey={session?.accessToken ?? null}
        updating={timeEntryHook.timeEntryUpdating}
        error={timeEntryHook.timeEntryError}
        onClose={() => timeEntryHook.setTimeEntryOpen(false)}
        onSubmit={() => void timeEntryHook.submitTimeEntry()}
      />

      <PriorityPickerModal
        visible={priorityHook.priorityPickerOpen}
        loading={priorityHook.priorityOptionsLoading}
        error={priorityHook.priorityOptionsError}
        priorities={priorityHook.priorityOptions}
        currentPriorityId={ticket.priority_id ?? null}
        updating={priorityHook.priorityUpdating}
        updateError={priorityHook.priorityUpdateError}
        onApply={(id, notificationSuppression) => void priorityHook.submitPriority(id, notificationSuppression)}
        onClose={() => priorityHook.setPriorityPickerOpen(false)}
      />

      <CategoryPickerModal
        visible={categoryHook.categoryPickerOpen}
        loading={categoryHook.categoryOptionsLoading}
        error={categoryHook.categoryOptionsError}
        categories={categoryHook.categoryOptions}
        currentCategoryId={selectedTicketCategoryId(ticket)}
        updating={categoryHook.categoryUpdating}
        updateError={categoryHook.categoryUpdateError}
        onApply={(categoryId, notificationSuppression) => void categoryHook.submitCategory(categoryId, notificationSuppression)}
        onClose={() => categoryHook.setCategoryPickerOpen(false)}
      />

      <StatusPickerModal
        visible={statusHook.statusPickerOpen}
        loading={statusHook.statusOptionsLoading}
        error={statusHook.statusOptionsError}
        statuses={statusHook.statusOptions}
        currentStatusId={ticket.status_id ?? null}
        updating={statusHook.statusUpdating}
        updateError={statusHook.statusUpdateError}
        onApply={(id, notificationSuppression) => void statusHook.submitStatus(id, notificationSuppression)}
        onClose={() => statusHook.setStatusPickerOpen(false)}
      />

      <AgentPickerModal
        visible={assignmentHook.agentPickerOpen}
        updating={assignmentHook.assignmentUpdating}
        updateError={assignmentHook.assignmentError}
        currentAssignedToId={ticket.assigned_to}
        currentAssignedToName={ticket.assigned_to_name}
        onApply={(userId, notificationSuppression) => {
          if (userId) void assignmentHook.assignToUser(userId, notificationSuppression);
          else void assignmentHook.unassign(notificationSuppression).then((updated) => {
            if (updated) assignmentHook.closeAgentPicker();
          });
        }}
        onClose={assignmentHook.closeAgentPicker}
        client={client}
        apiKey={session?.accessToken ?? ""}
        baseUrl={config.ok ? config.baseUrl : null}
      />

      <TagPickerModal
        visible={tagsHook.tagPickerOpen}
        updating={tagsHook.tagUpdating}
        updateError={tagsHook.tagActionError}
        appliedTagTexts={tagsHook.tags.map((tag) => tag.tag_text)}
        onApply={(tagTexts) => { void tagsHook.applyTags(tagTexts); }}
        onClose={tagsHook.closeTagPicker}
        client={client}
        apiKey={session?.accessToken ?? ""}
      />

      <ContactPickerModal
        visible={contactHook.contactPickerOpen}
        updating={contactHook.contactUpdating}
        updateError={contactHook.contactError}
        currentContactId={(ticket as Record<string, unknown>).contact_name_id as string | null | undefined}
        currentContactName={ticket.contact_name}
        clientId={ticketClientId}
        onApply={(contactNameId, notificationSuppression) => {
          if (contactNameId) void contactHook.selectContact(contactNameId, notificationSuppression);
          else void contactHook.removeContact(notificationSuppression);
        }}
        onClose={() => {
          setCreatedContact(null);
          contactHook.closeContactPicker();
        }}
        onCreateContact={features.contactsCreate && ticketClientId ? () => {
          contactHook.closeContactPicker();
          setNewContactOpen(true);
        } : undefined}
        preselect={createdContact}
        client={client}
        apiKey={session?.accessToken ?? ""}
        baseUrl={config.ok ? config.baseUrl : null}
      />
      <ContactFormModal
        visible={newContactOpen}
        mode="create"
        client={client}
        apiKey={session?.accessToken ?? ""}
        baseUrl={config.ok ? config.baseUrl : null}
        presetClient={ticketClientId ? { id: ticketClientId, name: ticket.client_name ?? "" } : null}
        lockClient
        onClose={() => setNewContactOpen(false)}
        onSaved={(created) => {
          // Back to the picker with the new contact selected, so the notification
          // choice is made the same way as for an existing contact.
          setCreatedContact({ id: created.contact_name_id, name: created.full_name, email: created.email ?? null });
          contactHook.openContactPicker();
        }}
      />
    </>
  );
}
