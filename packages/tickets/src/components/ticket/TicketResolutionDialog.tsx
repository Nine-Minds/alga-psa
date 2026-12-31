"use client";

import React, { Suspense, useCallback, useEffect, useState } from "react";
import dynamic from "next/dynamic";
import type { PartialBlock } from "@blocknote/core";
import { Alert, AlertDescription } from "@alga-psa/ui/components/Alert";
import CustomSelect from "@alga-psa/ui/components/CustomSelect";
import { ConfirmationDialog } from "@alga-psa/ui/components/ConfirmationDialog";
import { Dialog } from "@alga-psa/ui/components/Dialog";
import { Switch } from "@alga-psa/ui/components/Switch";
import RichTextEditorSkeleton from "@alga-psa/ui/components/skeletons/RichTextEditorSkeleton";
import { Form } from '@alga-psa/ui/components/Form';
import { FormField } from '@alga-psa/ui/components/FormField';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import { FormRow } from '@alga-psa/ui/components/FormSection';
import { hasEditorContent } from "@alga-psa/ui/editor/hasEditorContent";
import { useTranslation } from "@alga-psa/ui/lib/i18n/client";
import { useTicketDataSource } from "./TicketDataSourceContext";
import {
  CommentAudienceSelect,
  audienceIsInternal,
  defaultAudienceAmong,
  nativeComposerAudiences,
  useComposerAudiences,
  usePreferredComposerAudience,
  type NativeComposerAudience,
} from "./CommentAudienceControl";
import { createTicketRichTextParagraph } from "../../lib/ticketRichText";
import { useDefaultNotificationSuppression } from "../../lib/notificationSuppressionDefaults";
import TicketNotificationSuppressionControl, {
  type TicketNotificationSuppressionValue,
} from "./TicketNotificationSuppressionControl";
import {
  CommentEmailRecipientsControl,
  useCommentEmailRecipientSuggestions,
  useCommentEmailRecipientsDraft,
  type CommentEmailRecipientsPayload,
} from "./CommentEmailRecipientsControl";
import { useTicketRichTextUploadSession } from "./useTicketRichTextUploadSession";

const TextEditor = dynamic(
  () => import("@alga-psa/ui/editor").then((mod) => mod.TextEditor),
  {
    loading: () => <RichTextEditorSkeleton height="200px" />,
    ssr: false,
  },
);

const DEFAULT_RESOLUTION_BLOCK = createTicketRichTextParagraph("");

interface TicketResolutionDialogProps {
  id: string;
  isOpen: boolean;
  ticketId: string;
  currentUserId?: string | null;
  statusOptions: { value: string; label: string }[];
  isSubmitting?: boolean;
  warning?: string | null;
  /** Ticket client, used to suggest its contacts in Cc/Bcc. */
  clientId?: string | null;
  /**
   * Opt-in per-comment Cc/Bcc on the resolution. Off by default so a host that
   * must not email one-off recipients (the client portal) stays unaffected.
   */
  allowEmailRecipients?: boolean;
  onClose: () => void;
  onConfirm: (
    statusId: string,
    contentBlocks: PartialBlock[],
    suppression: TicketNotificationSuppressionValue,
    isInternal: boolean,
    emailRecipients?: CommentEmailRecipientsPayload,
    /** Set only when the data source offers audiences; the Internal switch is replaced by this choice. */
    audienceId?: NativeComposerAudience | null,
  ) => Promise<boolean>;
  onClipboardImageUploaded?: () => Promise<void> | void;
  uploadTicketAttachmentAction?: (
    formData: FormData,
    params: { userId: string; ticketId: string },
  ) => Promise<unknown>;
  deleteDraftTicketAttachmentImagesAction?: (input: {
    ticketId: string;
    documentIds: string[];
  }) => Promise<{
    deletedDocumentIds: string[];
    failures: Array<{ documentId: string; reason: string }>;
  }>;
  resolveTicketAttachmentViewUrl?: (document: {
    document_id?: string;
    file_id?: string;
  }) => string;
}

export default function TicketResolutionDialog({
  id,
  isOpen,
  ticketId,
  currentUserId,
  statusOptions,
  isSubmitting = false,
  warning,
  clientId,
  allowEmailRecipients = false,
  onClose,
  onConfirm,
  onClipboardImageUploaded,
  uploadTicketAttachmentAction,
  deleteDraftTicketAttachmentImagesAction,
  resolveTicketAttachmentViewUrl,
}: TicketResolutionDialogProps) {
  const { t } = useTranslation("features/tickets");
  const { searchUsersForMentions } = useTicketDataSource().viewer;
  const [statusId, setStatusId] = useState<string | null>(null);
  const [content, setContent] = useState<PartialBlock[]>(
    DEFAULT_RESOLUTION_BLOCK,
  );
  const [editorKey, setEditorKey] = useState(0);
  const [isInternalToggle, setIsInternal] = useState(false);
  // A resolution is written through the native path, so `shared_it` is never offered. With an audience
  // config the Internal switch is not shown; the audience starts on the data source's default when it is
  // offered here, else the narrowest one offered.
  const configuredAudiences = useComposerAudiences();
  const audiences = configuredAudiences ? nativeComposerAudiences(configuredAudiences) : [];
  const useAudiences = audiences.length > 0;
  const defaultAudience = defaultAudienceAmong(audiences, usePreferredComposerAudience());
  const [chosen, setAudience] = useState<NativeComposerAudience | null>(null);
  const audience = chosen != null && audiences.includes(chosen) ? chosen : defaultAudience;
  const isInternal = useAudiences ? audienceIsInternal(audience) : isInternalToggle;
  const defaultNotificationSuppression = useDefaultNotificationSuppression();
  const [notificationSuppression, setNotificationSuppression] =
    useState<TicketNotificationSuppressionValue>(
      defaultNotificationSuppression,
    );
  // One-off Cc/Bcc for this resolution. The close email carries them, so the
  // agent can copy someone on the message that closes the ticket.
  const emailRecipients = useCommentEmailRecipientsDraft();
  const resetEmailRecipients = emailRecipients.reset;
  const searchEmailRecipients = useCommentEmailRecipientSuggestions(clientId);
  const showEmailRecipients = allowEmailRecipients;
  const emailRecipientsBlockSubmit =
    showEmailRecipients && !isInternal && emailRecipients.hasErrors;
  const [recipientsRefused, setRecipientsRefused] = useState(false);
    const formId = `${id}-form`;

  const discardEditor = useCallback(() => {
    onClose();
  }, [onClose]);

  const uploadSession = useTicketRichTextUploadSession({
    commentAttachments: true,
    componentLabel: "TicketResolutionDialog",
    ticketId,
    userId: currentUserId,
    trackDraftUploads: true,
    onDocumentsChanged: onClipboardImageUploaded,
    onDiscard: discardEditor,
    uploadDocumentAction: uploadTicketAttachmentAction,
    deleteDraftClipboardImagesAction: deleteDraftTicketAttachmentImagesAction,
    resolveDocumentViewUrl: resolveTicketAttachmentViewUrl,
  });
  const resetDraftTracking = uploadSession.resetDraftTracking;

  useEffect(() => {
    if (isOpen) {
      setStatusId(statusOptions.length === 1 ? statusOptions[0].value : null);
      setContent(DEFAULT_RESOLUTION_BLOCK);
      setEditorKey((currentKey) => currentKey + 1);
      setIsInternal(false);
            setAudience(null);
            setRecipientsRefused(false);
      setNotificationSuppression(defaultNotificationSuppression());
      resetEmailRecipients();
      resetDraftTracking();
    }
  }, [isOpen, resetDraftTracking, resetEmailRecipients, statusOptions, defaultNotificationSuppression]);

  // A resolution is optional: an empty editor closes the ticket with no comment.
  const hasContent = hasEditorContent(content);
  // Never sent with an internal resolution, even though the draft is kept.
  const outgoingEmailRecipients =
    showEmailRecipients && !isInternal ? emailRecipients.payload : undefined;
  // Cc/Bcc ride into the close email on the resolution comment's metadata, so
  // with no comment to carry them they would be silently dropped.
  const emailRecipientsNeedContent = Boolean(outgoingEmailRecipients) && !hasContent;
  const handleSubmit = async () => {
    if (!statusId || isSubmitting || uploadSession.isUploading) return;
    if (useAudiences && !audience) return;
    if (emailRecipientsBlockSubmit) {
          emailRecipients.setExpanded(true);
          setRecipientsRefused(true);
          return;
        }
        if (emailRecipientsNeedContent) return;
    const resolutionSaved = await onConfirm(
      statusId,
      content,
      notificationSuppression,
      isInternal,
      outgoingEmailRecipients,
      ...(useAudiences ? [audience] as const : []),
    );
    if (resolutionSaved) {
      emailRecipients.reset();
      uploadSession.resetDraftTracking();
    }
  };

  return (
    <>
      <Dialog
        id={id}
        isOpen={isOpen}
        onClose={uploadSession.requestDiscard}
        title={t("info.closeTicketTitle", "Close ticket")}
        footer={
          <FormActions
            id="ticket-resolution"
            cancelId={`${id}-cancel`}
            saveId={`${id}-confirm`}
            mode="create"
            saveLabel={t("info.resolveAndClose", "Resolve and close")}
            isSaving={isSubmitting}
            onCancel={uploadSession.requestDiscard}
            form={formId}
          />
        }
      >
        {warning && (
          <Alert id={`${id}-open-email-warning`} variant="warning">
            <AlertDescription>{warning}</AlertDescription>
          </Alert>
        )}
        <Form
                id={formId}
                onSubmit={() => void handleSubmit()}
                error={recipientsRefused && emailRecipientsBlockSubmit
                  ? t("conversation.ccBccInvalid", "Fix the highlighted addresses before sending.")
                  : null}
              >
                {warning && (
                  <Alert id={`${id}-open-email-warning`} variant="warning">
                    <AlertDescription>{warning}</AlertDescription>
                  </Alert>
                )}
          <p className="text-sm text-[rgb(var(--color-text-600))]">
            {t(
              "info.closeTicketResolutionPrompt",
              "Choose a close status. Add a resolution, or leave it blank to close without one.",
            )}
          </p>
          <FormRow>
            <FormField
              label={t("conversation.closeStatus", "Close status")}
              required
              error={!statusId
                ? t('common:form.missing.selectCloseStatus', { defaultValue: 'Select a close status.' })
                : null}
            >
              <CustomSelect
                id={`${id}-status`}
                value={statusId}
                options={statusOptions}
                onValueChange={setStatusId}
                placeholder={t("info.selectCloseStatus", "Select a close status")}
                disabled={isSubmitting}
              />
            </FormField>
            {useAudiences ? (
              <FormField
                label={t("conversation.audience.placeholder", "Who can see this?")}
                required
                error={!audience ? t('common:form.missing.selectAudience', { defaultValue: 'Choose who can see it.' }) : null}
              >
                <CommentAudienceSelect
                  id={`${id}-audience-select`}
                  audiences={audiences}
                  value={audience}
                  onChange={(next) => setAudience(next as NativeComposerAudience)}
                  disabled={isSubmitting}
                />
              </FormField>
            ) : (
              <FormField
                layout="inline"
                label={t("info.markResolutionInternal", "Mark as internal")}
                help={t(
                  "info.markResolutionInternalHelper",
                  "An internal resolution stays out of the client portal and is left out of the close email.",
                )}
              >
                <Switch
                  id={`${id}-internal-toggle`}
                  checked={isInternal}
                  onCheckedChange={setIsInternal}
                  disabled={isSubmitting}
                />
              </FormField>
            )}
          </FormRow>
          {showEmailRecipients && (
            <CommentEmailRecipientsControl
              idPrefix={id}
              variant="rows"
              value={emailRecipients.draft}
              onChange={emailRecipients.setDraft}
              isInternal={isInternal}
              disabled={isSubmitting}
              expanded={emailRecipients.expanded}
              onExpandedChange={emailRecipients.setExpanded}
              searchSuggestions={searchEmailRecipients}
            />
          )}
          <FormField
            label={t("fields.resolution", "Resolution")}
            error={emailRecipientsNeedContent
              ? t('common:form.missing.enterResolutionForRecipients', { defaultValue: 'Write the resolution that the Cc and Bcc recipients get.' })
              : null}
          >
            <div>
              <Suspense
                fallback={
                  <RichTextEditorSkeleton
                    height="200px"
                    title={t("conversation.commentEditor", "Comment editor")}
                  />
                }
              >
                <TextEditor
                  allowFileAttachments
                  id={`${id}-resolution`}
                  key={editorKey}
                  initialContent={DEFAULT_RESOLUTION_BLOCK}
                  onContentChange={setContent}
                  searchMentions={searchUsersForMentions}
                  uploadFile={uploadSession.uploadFile}
                  footerActions={showEmailRecipients ? (
                    <CommentEmailRecipientsControl
                      idPrefix={id}
                      variant="toggle"
                      value={emailRecipients.draft}
                      onChange={emailRecipients.setDraft}
                      isInternal={isInternal}
                      disabled={isSubmitting}
                      expanded={emailRecipients.expanded}
                      onExpandedChange={emailRecipients.setExpanded}
                    />
                  ) : undefined}
                  autoFocus
                />
              </Suspense>
            </div>
          </FormField>
          <TicketNotificationSuppressionControl
            idPrefix={`${id}-notification-suppression`}
            value={notificationSuppression}
            onChange={setNotificationSuppression}
            disabled={isSubmitting}
          />
        </Form>
      </Dialog>
      <ConfirmationDialog
        id={`${id}-clipboard-draft-cancel-dialog`}
        isOpen={uploadSession.showDraftCancelDialog}
        onClose={() => uploadSession.setShowDraftCancelDialog(false)}
        onConfirm={uploadSession.deleteTrackedDraftClipboardImages}
        onCancel={uploadSession.keepDraftClipboardImages}
        title={t(
          "conversation.clipboardDraftCancelTitle",
          "Pasted images detected",
        )}
        message={t(
          "conversation.clipboardDraftCancelMessage",
          "This draft includes pasted images that were already uploaded as ticket documents. Keep them, or delete them permanently?",
        )}
        confirmLabel={t("conversation.deleteUploadedImages", "Delete images")}
        thirdButtonLabel={t("conversation.keepUploadedImages", "Keep images")}
        cancelLabel={t("common.continueEditing", "Continue editing")}
        isConfirming={uploadSession.isDeletingDraftImages}
      />
    </>
  );
}
