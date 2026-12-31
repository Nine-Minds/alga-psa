'use client';

/* eslint-disable custom-rules/no-feature-to-feature-imports -- Client portal ticket details intentionally compose ticket feature UI for customer-facing support workflows. */

import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { Dialog, DialogContent } from '@alga-psa/ui/components/Dialog';
import { RichTextViewer } from '@alga-psa/ui/editor';
import LoadingIndicator from '@alga-psa/ui/components/LoadingIndicator';
import { Card } from '@alga-psa/ui/components/Card';
import { TicketDocumentsSection, TicketConversation, TicketAppointmentRequests, TicketOriginBadge, type ITicketAppointmentRequest } from '@alga-psa/tickets/components';
import { Badge } from '@alga-psa/ui/components/Badge';
import { Link2 } from 'lucide-react';
import { PortalTicketExternalLinks } from './PortalTicketExternalLinks';
import { linkedAssetTypeLabel } from './linkedAssetTypeLabel';
import { AssetDetails } from '../assets/AssetDetails';
import { getClientAssetById } from '@alga-psa/client-portal/actions';
import type { Asset, ProductCode } from '@alga-psa/types';
import { ResponseStateBadge } from '@alga-psa/ui/components';
import { getTicketOrigin } from '@alga-psa/tickets/lib/ticketOrigin';
import { useInboundEmailView } from '@alga-psa/ui/components/EmailHtmlViewer';
import { originalEmailToggleLabels } from '@alga-psa/tickets/lib/inboundEmailOriginalView';
import { useInboundEmailViewPreference } from '@alga-psa/tickets/hooks/useInboundEmailViewPreference';
import { getTicketingDisplaySettings } from '@alga-psa/tickets/actions/ticketDisplaySettings';
import UserAvatar from '@alga-psa/ui/components/UserAvatar';
import TeamAvatar from '@alga-psa/ui/components/TeamAvatar';
import { Tooltip } from '@alga-psa/ui/components/Tooltip';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import {
  getClientTicketDetails,
  getClientTicketDocuments,
  getClientDocumentFolders,
  addClientTicketComment,
  updateClientTicketComment,
  deleteClientTicketComment,
  updateTicketStatus,
  getAppointmentRequestsByTicketId
} from '@alga-psa/client-portal/actions';
import { formatDistanceToNow, format } from 'date-fns';
import { getDateFnsLocale } from '@alga-psa/ui';
import { TicketResponseState } from '@alga-psa/types';
import type { ClientTicketDetailResponse, ClientTicketDocument } from '../../actions/client-portal-actions/clientTicketProjection';
import { IComment } from '@alga-psa/types';
import { IDocument } from '@alga-psa/types';
import { PartialBlock } from '@blocknote/core';
import { getCurrentUser } from '@alga-psa/user-composition/actions';
import { getTeamAvatarUrlsBatchAction } from '@alga-psa/teams/actions';
import { IStatus } from '@alga-psa/types';
import { derivePortalStatusOptions } from './portalStatusOptions';
import { ConfirmationDialog } from '@alga-psa/ui/components/ConfirmationDialog';
import toast from 'react-hot-toast';
import {
  getErrorMessage,
  handleError,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';

interface TicketDetailsProps {
  ticketId: string;
  isOpen: boolean;
  onClose: () => void;
  asStandalone?: boolean; // When true, renders without Dialog wrapper
  back?: React.ReactNode; // The page's back control, first in the header row
  // Pre-fetched data from server component (required)
  initialTicket: ClientTicketDetailResponse;
  initialDocuments: ClientTicketDocument[];
  initialStatusOptions: IStatus[];
  productCode?: ProductCode;
}

const isReturnedActionError = (
  value: unknown
): value is { readonly actionError: string } | { readonly permissionError: string } =>
  isActionMessageError(value) || isActionPermissionError(value);

export function TicketDetails({
  ticketId,
  isOpen,
  onClose,
  asStandalone = false,
  back,
  initialTicket,
  initialDocuments,
  initialStatusOptions,
  productCode = 'psa'
}: TicketDetailsProps) {
  const { t, i18n } = useTranslation('features/tickets');
  const { t: tCommon } = useTranslation('common');
  const dateLocale = getDateFnsLocale(i18n.language);
  const isAlgaDeskPortal = productCode === 'algadesk';
  // Use pre-fetched data from server component
  const [ticket, setTicket] = useState<ClientTicketDetailResponse>(initialTicket);
  const [documents, setDocuments] = useState<ClientTicketDocument[]>(initialDocuments);
  const [error, setError] = useState<string | null>(null);
  const [currentUser, setCurrentUser] = useState<{ id: string; name?: string | null; email?: string | null; avatarUrl?: string | null } | null>(null);
  const [activeTab, setActiveTab] = useState('all-comments');
  const [isEditing, setIsEditing] = useState(false);
  const [currentComment, setCurrentComment] = useState<IComment | null>(null);
  const [editorKey, setEditorKey] = useState(0);
  // Force remount of TicketConversation when needed
  const [conversationVersion, setConversationVersion] = useState(0);
  // Local overrides for comments to ensure immediate UI reflection
  const [commentOverrides, setCommentOverrides] = useState<Record<string, { note?: string; updated_at?: string }>>({});
  const [statusOptions] = useState<IStatus[]>(initialStatusOptions);
  /**
   * FR-E7b: a ticket visible only because it is about a device in my shared
   * workspace is read-only — the write actions resolve it without the
   * workspace clause and answer "Ticket not found".
   */
  const canInteract = (ticket as { can_interact?: boolean }).can_interact !== false;
  const originalEmailSrc = useMemo(() => ticket.has_original_email ? `/api/tickets/${ticket.ticket_id}/email-html` : null, [ticket]);
  // Same stored per-user preference as the MSP screen drives the Text / Email
  // switcher on every inbound-email body below.
  useInboundEmailViewPreference();
  // In the Description label row, not above the body, so it costs no height; an
  // empty description renders no body for the switcher to act on.
  const emailView = useInboundEmailView({
    id: 'portal-ticket-description-original-email',
    src: ticket.attributes?.description ? originalEmailSrc : null,
    labels: originalEmailToggleLabels(t),
    switcherClassName: 'ml-auto',
  });
  // Re-derive on every current-status change: the server seeds the initial list
  // with the ticket's current restricted status, but once the ticket moves the
  // restricted status must stop being offered as a target without a reload.
  const portalStatusOptions = useMemo(
    () => derivePortalStatusOptions(statusOptions, ticket.status_id),
    [statusOptions, ticket.status_id]
  );
  const [responseStateTrackingEnabled, setResponseStateTrackingEnabled] = useState<boolean>(true);
  const [ticketToUpdateStatus, setTicketToUpdateStatus] = useState<{ ticketId: string; newStatusId: string; currentStatusName: string; newStatusName: string; } | null>(null);
  const [linkedAssetPreview, setLinkedAssetPreview] = useState<{
    asset: Asset | null;
    loading: boolean;
    error: string | null;
    fallbackName: string;
    /**
     * What the ticket itself says about the asset. Shown when the viewer is not
     * allowed to open the device (a contact-scoped user sees a ticket's linked
     * devices even when they are assigned to someone else), so the pill never
     * dead-ends on "Asset not found".
     */
    summary?: { name: string; asset_tag: string | null; asset_type: string | null } | null;
  } | null>(null);
  const handleReturnedActionError = useCallback((result: unknown) => {
    const message = getErrorMessage(result);
    setError(message);
    handleError(result, message);
    return message;
  }, []);
  const [newCommentContent, setNewCommentContent] = useState<PartialBlock[]>([{ 
    type: "paragraph",
    props: {
      textAlignment: "left",
      backgroundColor: "default",
      textColor: "default"
    },
    content: [{
      type: "text",
      text: "",
      styles: {}
    }]
  }]);
  // Client-scoped folder fetcher: returns only folders from client-visible documents
  const getClientFolders = useCallback(async (): Promise<string[]> => {
    const folderTree = await getClientDocumentFolders();
    const paths: string[] = [];
    const collectPaths = (nodes: typeof folderTree) => {
      for (const node of nodes) {
        paths.push(node.path);
        if (node.children?.length) collectPaths(node.children);
      }
    };
    collectPaths(folderTree);
    return paths.sort();
  }, []);

  const refreshTicketDocuments = useCallback(async () => {
    if (!ticketId) return;
    try {
      const docs = await getClientTicketDocuments(ticketId);
      if (isReturnedActionError(docs)) {
        handleReturnedActionError(docs);
        return;
      }
      setDocuments((docs || []) as unknown as ClientTicketDocument[]);
    } catch (error) {
      console.error('Failed to refresh ticket documents after clipboard upload:', error);
    }
  }, [ticketId, handleReturnedActionError]);
  // No component-level pending state needed; we'll keep optimistic data within the save handler scope

  // State for appointment requests
  const [appointments, setAppointments] = useState<ITicketAppointmentRequest[]>([]);
  const [appointmentsLoading, setAppointmentsLoading] = useState(true);
  const ticketOrigin = useMemo(() => getTicketOrigin(ticket as any), [ticket]);
  const ticketOriginLabels = useMemo(() => ({
    internal: t('origin.internal', 'Created internally'),
    clientPortal: t('origin.clientPortal', 'Created via client portal'),
    inboundEmail: t('origin.inboundEmail', 'Created via inbound email'),
    api: t('origin.api', 'Created via API'),
    recurring: t('origin.recurring', 'Created by recurring schedule'),
    imported: t('origin.import', 'Created via import'),
    other: t('origin.other', 'Created via other'),
  }), [t]);

  // Team avatar URL state
  const [teamAvatarUrl, setTeamAvatarUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!ticket.assigned_team_id || !ticket.tenant) {
      setTeamAvatarUrl(null);
      return;
    }
    const fetchTeamAvatar = async () => {
      try {
        const result = await getTeamAvatarUrlsBatchAction([ticket.assigned_team_id!], ticket.tenant!);
        const urls: Map<string, string | null> = result instanceof Map ? result : new Map(Object.entries(result) as [string, string | null][]);
        setTeamAvatarUrl(urls.get(ticket.assigned_team_id!) ?? null);
      } catch {
        setTeamAvatarUrl(null);
      }
    };
    fetchTeamAvatar();
  }, [ticket.assigned_team_id, ticket.tenant]);

  // Load response state tracking setting
  useEffect(() => {
    getTicketingDisplaySettings()
      .then((s) => setResponseStateTrackingEnabled(s?.responseStateTrackingEnabled ?? true))
      .catch(() => {});
  }, []);

  // Fetch appointment requests for this ticket
  useEffect(() => {
    const fetchAppointments = async () => {
      if (isAlgaDeskPortal) {
        setAppointments([]);
        setAppointmentsLoading(false);
        return;
      }
      if (!ticketId) return;
      // In dialog mode, only load when open
      if (!asStandalone && !isOpen) return;

      setAppointmentsLoading(true);
      try {
        const result = await getAppointmentRequestsByTicketId(ticketId);
        if (result.success && result.data) {
          // Map the data to the expected interface
          const mappedAppointments: ITicketAppointmentRequest[] = result.data.map((appt: any) => ({
            appointment_request_id: appt.appointment_request_id,
            service_name: appt.service_name,
            status: appt.status,
            requested_date: appt.requested_date,
            requested_time: appt.requested_time,
            requested_duration: appt.requested_duration,
            preferred_assigned_user_name: appt.preferred_technician_first_name && appt.preferred_technician_last_name
              ? `${appt.preferred_technician_first_name} ${appt.preferred_technician_last_name}`
              : undefined,
            approved_at: appt.approved_at,
            approver_first_name: appt.approver_first_name,
            approver_last_name: appt.approver_last_name,
            declined_reason: appt.declined_reason,
            is_authenticated: appt.is_authenticated
          }));
          setAppointments(mappedAppointments);
        }
      } catch (err) {
        console.error('Failed to fetch appointment requests:', err);
      } finally {
        setAppointmentsLoading(false);
      }
    };

    fetchAppointments();
  }, [ticketId, isOpen, asStandalone, isAlgaDeskPortal]);

  // Fetch current user on mount (for comment authorship)
  useEffect(() => {
    const fetchCurrentUser = async () => {
      // In dialog mode, only load when open
      if (!asStandalone && !isOpen) {
        return;
      }

      try {
        const user = await getCurrentUser();
        if (user) {
          setCurrentUser({
            id: user.user_id,
            name: `${user.first_name} ${user.last_name}`,
            email: user.email,
            avatarUrl: user.avatarUrl
          });
        }
      } catch (err) {
        console.error('Failed to get current user:', err);
      }
    };

    fetchCurrentUser();
  }, [isOpen, asStandalone]);

  const handleNewCommentContentChange = (content: PartialBlock[]) => {
    setNewCommentContent(content);
  };
  const handleAddNewComment = async (
    isInternal: boolean,
    isResolution: boolean,
    _closeStatusId: string | null = null
  ): Promise<boolean> => {
    const contentStr = JSON.stringify(newCommentContent);
    const hasContent = contentStr !== JSON.stringify([{
      type: "paragraph",
      props: {
        textAlignment: "left",
        backgroundColor: "default",
        textColor: "default"
      },
      content: [{
        type: "text",
        text: "",
        styles: {}
      }]
    }]);

    if (!hasContent) {
      console.log("Cannot add empty comment");
      toast.error(t('messages.emptyComment', 'Cannot add empty comment'));
      return false;
    }

    try {
      const commentResult = await addClientTicketComment(
        ticketId,
        JSON.stringify(newCommentContent),
        isInternal,
        // Resolution marking is MSP-only; never forward the caller's value.
        false
      );
      if (isReturnedActionError(commentResult)) {
        handleReturnedActionError(commentResult);
        return false;
      }

      // Reset editor
      setEditorKey(prev => prev + 1);
      setNewCommentContent([{
        type: "paragraph",
        props: {
          textAlignment: "left",
          backgroundColor: "default",
          textColor: "default"
        },
        content: [{
          type: "text",
          text: "",
          styles: {}
        }]
      }]);
      // Refresh ticket details to get new comment
      const details = await getClientTicketDetails(ticketId);
      if (isReturnedActionError(details)) {
        handleReturnedActionError(details);
        return false;
      }
      setTicket(details);
      return true;
    } catch (error) {
      setError(t('messages.commentError', 'Failed to add comment'));
      handleError(error, t('messages.commentError', 'Failed to add comment'));
      return false;
    }
  };

  const handleAddReplyComment = async (content: PartialBlock[], parentCommentId: string): Promise<boolean> => {
    try {
      const result = await addClientTicketComment(ticketId, JSON.stringify(content), false, false, parentCommentId);
      if (isReturnedActionError(result)) {
        handleReturnedActionError(result);
        return false;
      }
      const details = await getClientTicketDetails(ticketId);
      if (isReturnedActionError(details)) {
        handleReturnedActionError(details);
        return false;
      }
      setTicket(details);
      return true;
    } catch (error) {
      handleError(error, t('messages.commentError', 'Failed to add comment'));
      return false;
    }
  };

  const handleEdit = (comment: IComment) => {
    setCurrentComment(comment);
    setIsEditing(true);
  };

  const handleSave = async (updates: Partial<IComment>) => {
    try {
      if (!currentComment?.comment_id) return;
      
      if (updates.note) {
        try {
          const parsedContent = JSON.parse(updates.note);
          const isEmpty = 
            (Array.isArray(parsedContent) && parsedContent.length === 0) ||
            (Array.isArray(parsedContent) && parsedContent.length === 1 && 
             parsedContent[0].type === 'paragraph' && 
             (!parsedContent[0].content || 
              (Array.isArray(parsedContent[0].content) && parsedContent[0].content.length === 0) ||
              (Array.isArray(parsedContent[0].content) && parsedContent[0].content.length === 1 && 
               parsedContent[0].content[0].text === '')));
          
          if (isEmpty) {
            toast.error(t('messages.emptyNote', 'Cannot save empty note'));
            return;
          }
        } catch (e) {
          console.error("Error parsing note JSON:", e);
        }
      }
      
      if (process.env.NODE_ENV !== 'production') console.log('[ClientPortal][handleSave] Attempting save', {
        comment_id: currentComment.comment_id,
        hasNote: !!updates.note,
        noteLen: updates.note ? updates.note.length : 0,
      });
      const updateResult = await updateClientTicketComment(currentComment.comment_id, updates);
      if (isReturnedActionError(updateResult)) {
        handleReturnedActionError(updateResult);
        return;
      }
      if (process.env.NODE_ENV !== 'production') console.log('[ClientPortal][handleSave] Save succeeded');

      // Prepare an optimistic version of the updated comment for immediate UI update and later merge
      const optimisticUpdatedAt = new Date().toISOString();
      const optimisticCommentId = currentComment.comment_id;
      const optimisticNote = updates.note;

      // Optimistically update the local ticket state so the UI reflects changes immediately
      setTicket(prev => {
        const updatedConversations = (prev.conversations || []).map(conv => {
          if (conv.comment_id === optimisticCommentId) {
            if (process.env.NODE_ENV !== 'production') console.log('[ClientPortal][optimistic] Updating local state', {
              comment_id: conv.comment_id,
              prevUpdatedAt: conv.updated_at,
              nextUpdatedAt: optimisticUpdatedAt,
              prevNoteLen: (conv.note || '').length,
              nextNoteLen: (updates.note || conv.note || '').length,
            });
            return {
              ...conv,
              ...updates,
              updated_at: optimisticUpdatedAt,
            } as IComment;
          }
          return conv;
        });
        return { ...prev, conversations: updatedConversations } as ClientTicketDetailResponse;
      });

      // Set override to guarantee immediate child render with latest note
      setCommentOverrides(prev => ({
        ...prev,
        [optimisticCommentId]: { note: optimisticNote, updated_at: optimisticUpdatedAt }
      }));

      // Force remount of the conversation list to avoid any stale subtrees
      setConversationVersion(v => v + 1);
      setIsEditing(false);
      setCurrentComment(null);

      // Refresh ticket details to get the authoritative updated comment
      if (process.env.NODE_ENV !== 'production') console.log('[ClientPortal][handleSave] Refetching ticket details');
      const details = await getClientTicketDetails(ticketId);
      if (isReturnedActionError(details)) {
        handleReturnedActionError(details);
        return;
      }
      const detailsWithExtras = details as ClientTicketDetailResponse;
      const fetchedConv = (detailsWithExtras.conversations || []).find(c => c.comment_id === optimisticCommentId);
      if (process.env.NODE_ENV !== 'production') console.log('[ClientPortal][handleSave] Refetch result for edited comment', {
        comment_id: optimisticCommentId,
        fetchedUpdatedAt: fetchedConv?.updated_at,
        fetchedNoteLen: (fetchedConv?.note || '').length,
      });
      // Merge: prefer our optimistic update if it’s newer than fetched data
      setTicket(() => {
        const merged = { ...detailsWithExtras } as ClientTicketDetailResponse;
        merged.conversations = (detailsWithExtras.conversations || []).map(conv => {
          if (conv.comment_id === optimisticCommentId) {
            const fetchedTime = conv.updated_at ? new Date(conv.updated_at).getTime() : 0;
            const optimisticTime = new Date(optimisticUpdatedAt).getTime();
            if (optimisticTime > fetchedTime) {
              if (process.env.NODE_ENV !== 'production') console.log('[ClientPortal][merge] Keeping optimistic version', {
                optimisticUpdatedAt,
                fetchedUpdatedAt: conv.updated_at,
                fetchedNoteLen: (conv.note || '').length,
                optimisticNoteLen: (optimisticNote || '').length,
              });
              return {
                ...conv,
                note: optimisticNote ?? conv.note,
                updated_at: optimisticUpdatedAt,
              } as IComment;
            } else {
              if (process.env.NODE_ENV !== 'production') console.log('[ClientPortal][merge] Keeping fetched version', {
                optimisticUpdatedAt,
                fetchedUpdatedAt: conv.updated_at,
              });
            }
          }
          return conv;
        });
        return merged;
      });

      // Clear override after refetch resolution
      setCommentOverrides(prev => {
        const next = { ...prev };
        delete next[optimisticCommentId];
        return next;
      });
    } catch (error) {
      setError(t('messages.failedToUpdateComment', 'Failed to update comment'));
      handleError(error, t('messages.failedToUpdateComment', 'Failed to update comment'));
    }
  };

  const handleClose = () => {
    setIsEditing(false);
    setCurrentComment(null);
  };

  const handleDelete = async (comment: IComment) => {
    try {
      if (!comment.comment_id) return;

      // Portal comment projections intentionally omit private identity fields.
      // Use the server-derived capability, while retaining the same interaction
      // restrictions enforced by the conversation controls.
      const projected = comment as IComment & {
        portal_can_edit?: boolean;
        portal_can_delete?: boolean;
        portal_author?: { role?: string } | null;
      };
      if (
        !canInteract ||
        projected.portal_can_delete !== true ||
        projected.portal_author?.role === 'collaborator' ||
        comment.is_system_generated ||
        comment.deleted_at
      ) {
        setError(t('messages.deleteOwnCommentError', 'You can only delete your own comments'));
        toast.error(t('messages.deleteOwnCommentError', 'You can only delete your own comments'));
        return;
      }
      
      const deleteResult = await deleteClientTicketComment(comment.comment_id);
      if (isReturnedActionError(deleteResult)) {
        handleReturnedActionError(deleteResult);
        return;
      }
      // Refresh ticket details to remove deleted comment
      const details = await getClientTicketDetails(ticketId);
      if (isReturnedActionError(details)) {
        handleReturnedActionError(details);
        return;
      }
      setTicket(details);
      toast.success(t('messages.commentDeleteSuccess', 'Comment deleted successfully'));
    } catch (error) {
      setError(t('messages.failedToDeleteComment', 'Failed to delete comment'));
      handleError(error, t('messages.failedToDeleteComment', 'Failed to delete comment'));
    }
  };

  const handleContentChange = (content: PartialBlock[]) => {
    if (currentComment) {
      setCurrentComment({
        ...currentComment,
        note: JSON.stringify(content)
      });
    }
  };

  const handleStatusChangeConfirm = async () => {
    if (!ticketToUpdateStatus || !ticket) return;

    const { ticketId, newStatusId, newStatusName } = ticketToUpdateStatus;

    try {
      const result = await updateTicketStatus(ticketId, newStatusId);
      if (isReturnedActionError(result)) {
        handleReturnedActionError(result);
        return;
      }
      toast.success(t('messages.statusUpdateSuccess', 'Ticket status successfully updated to "{{status}}".', { status: newStatusName }));

      setTicket(prevTicket => ({ ...prevTicket, status_id: newStatusId, status_name: newStatusName }));

    } catch (error) {
      handleError(error, t('messages.statusUpdateError', 'Failed to update ticket status'));
    } finally {
      setTicketToUpdateStatus(null);
    }
  };

  const ticketContent = (
    <>
      {error && (
        <div className="mb-4 p-3 bg-destructive/10 border border-destructive/30 rounded-md">
          <p className="text-destructive text-sm">{error}</p>
        </div>
      )}

      {ticket && (
        <div className="space-y-4">
          {/* Header with number and dates */}
          <div className="flex items-start justify-between mb-2">
            <div className="flex flex-1 items-center gap-3">
              {back}
              <span className="text-xs text-gray-500">#{ticket.ticket_number}</span>
            </div>
            <div className="text-right text-xs text-gray-500 ml-4">
              <div className="whitespace-nowrap">
                {t('fields.created', 'Created')} {format(new Date(ticket.entered_at || ''), 'MMM d, yyyy h:mm a', { locale: dateLocale })} ({formatDistanceToNow(new Date(ticket.entered_at || ''), { addSuffix: true, locale: dateLocale })})
              </div>
              {ticket.updated_at && (
                <div className="whitespace-nowrap">
                  {t('fields.lastUpdated', 'Last updated')} {format(new Date(ticket.updated_at), 'MMM d, yyyy h:mm a', { locale: dateLocale })} ({formatDistanceToNow(new Date(ticket.updated_at), { addSuffix: true, locale: dateLocale })})
                </div>
              )}
            </div>
          </div>

          {!canInteract && (
            <div
              id="portal-ticket-workspace-readonly"
              className="rounded-2xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900"
            >
              {t(
                'messages.sharedWorkspaceReadOnly',
                'You can see this ticket because it is about a device in a workspace you share. Only the person who raised it can add to it.'
              )}
            </div>
          )}

          {/* Ticket Details Section */}
          <div className="bg-white border border-gray-200 rounded-3xl p-6 space-y-5">
            {/* Title */}
            <div>
              <div className="text-2xl font-semibold text-gray-900">
                {ticket.title || t('messages.noTitle', 'No title')}
              </div>
            </div>

            {/* Status */}
            <div>
              <label className="font-bold text-gray-900 block mb-2">
                {t('fields.status', 'Status')}
              </label>
              <div className="flex items-center gap-3">
                <CustomSelect
                  value={ticket.status_id || ''}
                  disabled={!canInteract}
                  options={portalStatusOptions.map((status) => ({
                    value: status.status_id || '',
                    label: status.name || ''
                  }))}
                  onValueChange={(value) => {
                    if (ticket.status_id !== value) {
                      const selectedStatus = portalStatusOptions.find(s => s.status_id === value);
                      if (selectedStatus) {
                        setTicketToUpdateStatus({
                          ticketId: ticket.ticket_id!,
                          newStatusId: selectedStatus.status_id!,
                          currentStatusName: ticket.status_name || '',
                          newStatusName: selectedStatus.name || ''
                        });
                      }
                    }
                  }}
                  className="!w-fit"
                />
                {/* Response State Badge - client-friendly wording (F026-F030) */}
                {responseStateTrackingEnabled && (ticket as any).response_state && (
                  <ResponseStateBadge
                    responseState={(ticket as any).response_state as TicketResponseState}
                    isClientPortal={true}
                    size="md"
                    labels={{
                      awaitingClient: t('responseState.awaitingYourResponse', 'Awaiting your response'),
                      awaitingInternal: t('responseState.awaitingSupportResponse', 'Awaiting support response'),
                      awaitingClientTooltip: t('responseState.awaitingYourResponseTooltip', 'Support is waiting for your response'),
                      awaitingInternalTooltip: t('responseState.awaitingSupportResponseTooltip', 'Your response has been received. Support will respond soon.'),
                    }}
                  />
                )}
                <TicketOriginBadge
                  origin={ticketOrigin}
                  labels={ticketOriginLabels}
                  size="md"
                />
              </div>
            </div>

            {ticket.contact_group_name && (
              <div id="portal-ticket-contact-group">
                <span className="font-bold text-[rgb(var(--color-text-900))] block mb-2">
                  {t('fields.sharedWith', 'Shared with')}
                </span>
                <span className="text-sm text-[rgb(var(--color-text-900))]">{ticket.contact_group_name}</span>
              </div>
            )}

            {/* Assigned To */}
            <div>
              <label className="font-bold text-gray-900 block mb-2">
                {t('fields.assignedTo', 'Assigned to')}
              </label>
              <div className="flex items-center gap-2">
                {ticket.assigned_to_name ? (
                  <>
                    <UserAvatar
                      userId={ticket.assigned_to_name}
                      userName={ticket.assigned_to_name}
                      avatarUrl={ticket.assigned_to_avatar_url || null}
                      size="sm"
                    />
                    <span className="text-sm text-gray-900">{ticket.assigned_to_name}</span>
                  </>
                ) : (
                  <span className="text-sm text-gray-500">-</span>
                )}
                {ticket.assigned_team_id && ticket.assigned_team_name && (
                  <>
                    <TeamAvatar
                      teamId={ticket.assigned_team_id}
                      teamName={ticket.assigned_team_name}
                      avatarUrl={teamAvatarUrl}
                      size="sm"
                    />
                    <span className="text-xs text-gray-500">{ticket.assigned_team_name}</span>
                  </>
                )}
                {(() => {
                  const additionalAgents = ticket.additional_agents || [];
                  if (additionalAgents.length === 0) return null;
                  return (
                    <Tooltip
                      content={
                        <div className="text-xs space-y-1.5">
                          <div className="font-medium text-gray-300 mb-1">{t('info.additionalAgentsTooltip', {
                            defaultValue: 'Additional agents:',
                          })}</div>
                          {additionalAgents.map((agent, i: number) => (
                            <div key={i} className="flex items-center gap-2">
                              <UserAvatar
                                userId={agent.name}
                                userName={agent.name}
                                avatarUrl={agent.avatar_url || null}
                                size="xs"
                              />
                              <span>{agent.name}</span>
                            </div>
                          ))}
                        </div>
                      }
                    >
                      <span
                        className="px-1.5 py-0.5 text-xs font-medium rounded-full cursor-help"
                        style={{
                          color: 'rgb(var(--color-primary-500))',
                          backgroundColor: 'rgb(var(--color-primary-50))'
                        }}
                      >
                        +{additionalAgents.length}
                      </span>
                    </Tooltip>
                  );
                })()}
              </div>
            </div>

            {/* Priority */}
            <div>
              <label className="font-bold text-gray-900 block mb-2">
                {t('fields.priority', 'Priority')}
              </label>
              <div className="inline-flex items-center gap-2">
                <div
                  className={`w-3 h-3 rounded-full border border-gray-300 ${!ticket.priority_color ? 'bg-gray-500' : ''}`}
                  style={ticket.priority_color ? { backgroundColor: ticket.priority_color } : undefined}
                />
                <span className="text-sm text-gray-700">
                  {ticket.priority_name || t('priority.unknown', 'Unknown priority')}
                </span>
              </div>
            </div>

            {/* Linked assets — populated from asset_associations on the server. */}
            {(() => {
              const linkedAssets = (ticket as ClientTicketDetailResponse & {
                linkedAssets?: Array<{ asset_id: string; name: string; asset_tag: string | null; asset_type?: string | null }>;
              }).linkedAssets;
              if (!linkedAssets || linkedAssets.length === 0) return null;

              const openAssetPreview = async (
                assetId: string,
                fallbackName: string,
              ) => {
                const linked = linkedAssets.find((candidate) => candidate.asset_id === assetId);
                const summary = linked
                  ? { name: linked.name, asset_tag: linked.asset_tag ?? null, asset_type: linked.asset_type ?? null }
                  : null;
                setLinkedAssetPreview({ asset: null, loading: true, error: null, fallbackName, summary });
                try {
                  const asset = await getClientAssetById(assetId);
                  if (isReturnedActionError(asset)) {
                    setLinkedAssetPreview({
                      asset: null,
                      loading: false,
                      error: getErrorMessage(asset),
                      fallbackName,
                      summary,
                    });
                    return;
                  }
                  setLinkedAssetPreview({
                    asset,
                    loading: false,
                    // No full record means the device is not one this user may open;
                    // the ticket's own summary of it is shown instead of an error.
                    error: asset || summary ? null : t('messages.assetNotFound', 'Asset not found'),
                    fallbackName,
                    summary,
                  });
                } catch (err) {
                  console.error('Failed to load linked asset', err);
                  setLinkedAssetPreview({
                    asset: null,
                    loading: false,
                    error: t('messages.assetLoadFailed', 'Failed to load asset details'),
                    fallbackName,
                    summary,
                  });
                }
              };

              return (
                <div>
                  <label className="font-bold text-gray-900 block mb-2">
                    {t('fields.linkedAssets', 'Linked assets')}
                  </label>
                  <div className="flex flex-wrap gap-2">
                    {linkedAssets.map((asset) => {
                      const display = asset.name || asset.asset_tag || asset.asset_id.slice(0, 8);
                      return (
                        <button
                          key={asset.asset_id}
                          type="button"
                          onClick={() => openAssetPreview(asset.asset_id, display)}
                          className="inline-flex items-center focus:outline-none focus:ring-2 focus:ring-[rgb(var(--color-primary-300))] rounded-full"
                        >
                          <Badge
                            variant="secondary"
                            className="inline-flex items-center gap-1.5 rounded-full hover:opacity-80"
                            data-testid={`ticket-linked-asset-${asset.asset_id}`}
                          >
                            <Link2 className="h-3 w-3" />
                            {display}
                          </Badge>
                        </button>
                      );
                    })}
                  </div>
                </div>
              );
            })()}

            {/* Due Date */}
            <div>
              <label className="font-bold text-gray-900 block mb-2">
                {t('fields.dueDate', 'Due date')}
              </label>
              {ticket.due_date ? (() => {
                const dueDate = new Date(ticket.due_date);
                const now = new Date();
                const hoursUntilDue = (dueDate.getTime() - now.getTime()) / (1000 * 60 * 60);

                // Check if time is midnight (00:00) - show date only
                const isMidnight = dueDate.getHours() === 0 && dueDate.getMinutes() === 0;
                const displayFormat = isMidnight ? 'MMM d, yyyy' : 'MMM d, yyyy h:mm a';

                // Determine styling based on due date status
                let textColorClass = 'text-gray-700';
                let bgColorClass = '';

                if (hoursUntilDue < 0) {
                  textColorClass = 'text-red-700';
                  bgColorClass = 'bg-destructive/10';
                } else if (hoursUntilDue <= 24) {
                  textColorClass = 'text-orange-700';
                  bgColorClass = 'bg-warning/10';
                }

                return (
                  <span className={`text-sm inline-block ${textColorClass} ${bgColorClass ? `${bgColorClass} px-2 py-0.5 rounded-full` : ''}`}>
                    {format(dueDate, displayFormat, { locale: dateLocale })}
                  </span>
                );
              })() : (
                <span className="text-sm text-gray-500">-</span>
              )}
            </div>

            {/* Description */}
            <div>
              <div className="flex items-center gap-2 mb-2">
                <label className="font-bold text-gray-900">
                  {t('fields.description', 'Description')}
                </label>
                {emailView.switcher}
              </div>
              <div className="prose max-w-none break-words overflow-hidden min-w-0" style={{overflowWrap: 'break-word', wordBreak: 'break-word'}}>
                {(() => {
                  const description = ticket.attributes?.description;
                  if (!description) {
                    return t('messages.noDescription', 'No description found.');
                  }
                  // Same endpoint as the MSP view; portal visibility is enforced there.
                  return emailView.body(
                    <RichTextViewer
                      content={description as string | PartialBlock[]}
                      className="break-words max-w-full min-w-0"
                    />
                  );
                })()}
              </div>
            </div>
          </div>

          <PortalTicketExternalLinks links={ticket.portalExternalLinks ?? []} />

          {/* Comments Section */}
          {ticket.conversations && (
            <div>
              {currentUser ? <TicketConversation
                key={`conv-${conversationVersion}`}
                ticket={ticket}
                conversations={ticket.conversations}
                documents={(ticket.documents || []) as unknown as IDocument[]}
                userMap={{}}
                contactMap={{}}
                currentUser={currentUser}
                activeTab={activeTab === 'internal' ? 'all-comments' : activeTab}
                hideInternalTab={true}
                readOnly={!canInteract}
                isEditing={isEditing}
                currentComment={currentComment}
                editorKey={editorKey}
                onNewCommentContentChange={handleNewCommentContentChange}
                onAddNewComment={handleAddNewComment}
                onAddReplyComment={handleAddReplyComment}
                onTabChange={(tab) => {
                  if (tab !== 'internal') {
                    setActiveTab(tab);
                  }
                }}
                onEdit={handleEdit}
                onSave={handleSave}
                onClose={handleClose}
                onDelete={handleDelete}
                onContentChange={handleContentChange}
                overrides={commentOverrides}
                onClipboardImageUploaded={refreshTicketDocuments}
                defaultNewestFirst
              /> : <LoadingIndicator text={t('info.loading', 'Loading...')} />}
            </div>
          )}

          {/* Documents Section */}
          {ticket.ticket_id && (
            <div>
              <Card>
                <TicketDocumentsSection
                  ticketId={ticket.ticket_id}
                  initialDocuments={documents as unknown as IDocument[]}
                  onDocumentCreated={async () => {
                    // Refresh documents after creation
                    const docs = await getClientTicketDocuments(ticketId);
                    if (isReturnedActionError(docs)) {
                      handleReturnedActionError(docs);
                      return;
                    }
                    setDocuments(docs as unknown as ClientTicketDocument[]);
                  }}
                  getFoldersFn={getClientFolders}
                  forceUploadToRoot={isAlgaDeskPortal}
                  allowDocumentSharing={!isAlgaDeskPortal}
                  allowLinkExistingDocuments={!isAlgaDeskPortal}
                  allowBlockDocuments={!isAlgaDeskPortal}
                />
              </Card>
            </div>
          )}

          {/* Appointment Requests Section */}
          {!isAlgaDeskPortal && ticket.ticket_id && (
            <div>
              <TicketAppointmentRequests
                ticketId={ticket.ticket_id}
                appointments={appointments}
                isLoading={appointmentsLoading}
              />
            </div>
          )}
        </div>
      )}
    </>
  );

  const linkedAssetDialog = (
    <Dialog
      isOpen={!!linkedAssetPreview}
      onClose={() => setLinkedAssetPreview(null)}
      title={
        linkedAssetPreview?.asset?.name ||
        linkedAssetPreview?.fallbackName ||
        t('fields.linkedAssets', 'Linked assets')
      }
    >
      {linkedAssetPreview?.loading && (
        <div className="p-6 text-sm text-gray-600">
          {tCommon('common.loading', 'Loading...')}
        </div>
      )}
      {linkedAssetPreview && !linkedAssetPreview.loading && linkedAssetPreview.error && (
        <div className="p-6 text-sm text-red-700">
          {linkedAssetPreview.error}
        </div>
      )}
      {linkedAssetPreview?.asset && !linkedAssetPreview.loading && (
        <AssetDetails asset={linkedAssetPreview.asset} />
      )}
      {linkedAssetPreview && !linkedAssetPreview.loading && !linkedAssetPreview.asset && !linkedAssetPreview.error && linkedAssetPreview.summary && (
        <dl className="p-6 text-sm space-y-2" data-testid="ticket-linked-asset-summary">
          <div>
            <dt className="font-bold text-gray-900">{t('fields.assetName', 'Name')}</dt>
            <dd className="text-gray-700">{linkedAssetPreview.summary.name}</dd>
          </div>
          {linkedAssetPreview.summary.asset_tag && (
            <div>
              <dt className="font-bold text-gray-900">{t('fields.assetTag', 'Asset tag')}</dt>
              <dd className="text-gray-700">{linkedAssetPreview.summary.asset_tag}</dd>
            </div>
          )}
          {linkedAssetPreview.summary.asset_type && (
            <div>
              <dt className="font-bold text-gray-900">{t('fields.assetType', 'Type')}</dt>
              <dd className="text-gray-700">{linkedAssetTypeLabel(linkedAssetPreview.summary.asset_type, t)}</dd>
            </div>
          )}
        </dl>
      )}
    </Dialog>
  );

  // Render standalone or in dialog based on asStandalone prop
  if (asStandalone) {
    return (
      <>
        <div className="w-full max-w-5xl mx-auto p-2">
          {ticketContent}
        </div>

        {/* Confirmation Dialog for Status Change */}
        <ConfirmationDialog
          isOpen={!!ticketToUpdateStatus}
          onClose={() => setTicketToUpdateStatus(null)}
          onConfirm={handleStatusChangeConfirm}
          title={t('actions.changeStatus', 'Change status')}
          message={t('actions.confirmStatusChange', 'Are you sure you want to change the status of this ticket?')}
          confirmLabel={tCommon('common.update', 'Update')}
          cancelLabel={tCommon('common.cancel', 'Cancel')}
        />

        {linkedAssetDialog}
      </>
    );
  }

  // Default: render in dialog
  return (
    <>
      <Dialog isOpen={isOpen} onClose={onClose}>
        <DialogContent className="max-w-4xl max-h-[90vh] overflow-y-auto">
          {ticketContent}
        </DialogContent>
      </Dialog>

      {/* Confirmation Dialog for Status Change */}
      <ConfirmationDialog
        isOpen={!!ticketToUpdateStatus}
        onClose={() => setTicketToUpdateStatus(null)}
        onConfirm={handleStatusChangeConfirm}
        title={t('actions.changeStatus', 'Change status')}
        message={t('actions.confirmStatusChange', 'Are you sure you want to change the status of this ticket?')}
        confirmLabel={tCommon('common.update', 'Update')}
        cancelLabel={tCommon('common.cancel', 'Cancel')}
      />

      {linkedAssetDialog}
    </>
  );
}
