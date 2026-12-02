'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import type { PartialBlock } from '@blocknote/core';
import {
  ExternalLink,
  FileText,
  NotebookPen,
  Pencil,
  Save,
  Ticket,
  Users,
  UserRound,
} from 'lucide-react';
import type { IContactGroup, IDocument } from '@alga-psa/types';
import { Button } from '@alga-psa/ui/components/Button';
import BackNav from '@alga-psa/ui/components/BackNav';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@alga-psa/ui/components/Dialog';
import { Input } from '@alga-psa/ui/components/Input';
import { TextArea } from '@alga-psa/ui/components/TextArea';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import MultiContactPicker from '@alga-psa/ui/components/MultiContactPicker';
import { PhoneText } from '@alga-psa/ui/components/PhoneText';
import { BentoTile, BentoTileAddButton, BentoTileEmpty, BentoTileEmptyAction } from '@alga-psa/ui/components/bento/BentoTile';
import { DEFAULT_BLOCK, TextEditor } from '@alga-psa/ui/editor';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { useDocumentsCrossFeature } from '@alga-psa/core/context/DocumentsCrossFeatureContext';
import {
  getContactGroupById,
  updateContactGroup,
} from '@alga-psa/clients/actions';
import { useContactGroupNotes } from '../../hooks/useContactGroupNotes';
import { ContactGroupMembersDialog } from './ContactGroupMembersDialog';
import { documentBadge, statusChipClass, ticketPill } from './bento/contactBentoShared';
import { RelatedWorkTile, TileRow, TileRows } from './bento/ContactBentoTiles';
import { useOptionalClientCrossFeature } from '../../context/ClientCrossFeatureContext';
import {
  getErrorMessage,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import type { ContactGroupTicketsSummary } from '../../actions/contact-actions/contactGroupBentoActions';
import type { ContactRelatedWorkSummary } from '../../actions/contact-actions/contactBentoActions';

const isReturnedActionError = (value: unknown) =>
  isActionMessageError(value) || isActionPermissionError(value);

interface ContactGroupDetailProps {
  group: IContactGroup;
  documents?: IDocument[];
  /** AlgaDesk composes detail pages without the PSA documents surface. */
  showDocuments?: boolean;
  ticketsSummary?: ContactGroupTicketsSummary | null;
  /** AlgaDesk has no projects or quotes to relate. */
  showRelatedWork?: boolean;
  /** Projects and quotes of the group's members. */
  relatedWork?: ContactRelatedWorkSummary | null;
  /** False for read-only seats (e.g. co-managed techs with contact:read only). */
  canManage?: boolean;
}

/**
 * Contact-group detail page body: hero, members, group and member tickets,
 * members' related work, documents and BlockNote notes. Same tile grammar as the contact bento; the group
 * surface has no tags (TaggedEntityType has no contact_group), credentials,
 * interactions, or portal state of its own.
 */
export function ContactGroupDetail({
  group: initialGroup,
  documents = [],
  showDocuments = true,
  ticketsSummary,
  showRelatedWork = true,
  relatedWork,
  canManage = false,
}: ContactGroupDetailProps) {
  const { t } = useTranslation('msp/contacts');
  const { formatDate: formatAppDate } = useFormatters();
  function formatDate(value?: string | Date | null): string {
    if (!value) return '—';
    const date = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(date.getTime())) return '—';
    return formatAppDate(value);
  }

  const { renderDocuments } = useDocumentsCrossFeature();
  const openTicketDetails = useOptionalClientCrossFeature()?.openTicketDetails ?? null;

  const [group, setGroup] = useState(initialGroup);
  const [isEditOpen, setIsEditOpen] = useState(false);
  const [isMembersOpen, setIsMembersOpen] = useState(false);
  const [isDocumentsOpen, setIsDocumentsOpen] = useState(false);

  const refreshGroup = useCallback(async () => {
    try {
      const result = await getContactGroupById(group.group_id);
      if (!isReturnedActionError(result)) setGroup(result as IContactGroup);
    } catch (error) {
      console.error('Failed to refresh contact group:', error);
    }
  }, [group.group_id]);

  const members = group.members ?? [];
  const memberIds = members.map((member) => member.contact_name_id);

  const hero = (
    <BentoTile id="group-hero" className="col-span-12">
      <div className="flex flex-col gap-3 lg:flex-row lg:items-start">
        <div className="flex min-w-0 flex-1 gap-3">
          <div className="flex-shrink-0 self-start">
            <BackNav href="/msp/contacts/groups">
              {t('contactGroupDetail.backToGroups', { defaultValue: 'Back to Groups' })}
            </BackNav>
          </div>
          <span className="mt-0.5 flex h-12 w-12 shrink-0 items-center justify-center rounded-full border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-border-50))] text-[rgb(var(--color-primary-700))]" aria-hidden="true">
            <Users className="h-6 w-6" />
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="truncate text-lg font-bold text-[rgb(var(--color-text-900))]">{group.name}</h1>
              <span className={`rounded-full border px-2 py-0.5 text-xs font-medium ${statusChipClass(!group.is_inactive)}`}>
                {group.is_inactive
                  ? t('contactBento.status.inactive', { defaultValue: 'Inactive' })
                  : t('contactBento.status.active', { defaultValue: 'Active' })}
              </span>
            </div>
            <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-[rgb(var(--color-text-600))]">
              <span>
                {t('contactBento.atClient', { defaultValue: 'at' })}{' '}
                <Link
                  id="group-detail-client-link"
                  href={`/msp/clients/${group.client_id}`}
                  className="font-medium text-[rgb(var(--color-primary-600))] hover:underline"
                >
                  {group.client_name || t('contactGroupDetail.clientFallback', { defaultValue: 'Client' })}
                </Link>
              </span>
              <span>
                {t('contactGroupDetail.memberCount', { defaultValue: '{{count}} member', count: group.member_count ?? members.length })}
              </span>
            </div>
            {group.description ? (
              <p className="mt-2 whitespace-pre-wrap text-sm text-[rgb(var(--color-text-700))]">{group.description}</p>
            ) : null}
          </div>
        </div>
        <div className="flex shrink-0 flex-col items-end gap-1">
          {canManage ? (
            <Button id="group-detail-edit" size="sm" variant="ghost" onClick={() => setIsEditOpen(true)}>
              <Pencil className="mr-1 h-3.5 w-3.5" />
              {t('contactGroupDetail.edit.title', { defaultValue: 'Edit group' })}
            </Button>
          ) : null}
          <span className="text-xs text-[rgb(var(--color-text-500))]">
            {t('contactGroupDetail.created', { defaultValue: 'Created {{date}}', date: formatDate(group.created_at) })}
          </span>
        </div>
      </div>
    </BentoTile>
  );

  const membersTile = (
    <BentoTile
      id="group-members-tile"
      title={t('contactGroupDetail.members.title', { defaultValue: 'Members' })}
      icon={<UserRound className="h-4 w-4" />}
      action={canManage ? (
        <BentoTileAddButton id="group-members-add" label={t('contactGroupDetail.members.manage', { defaultValue: 'Manage members' })} onClick={() => setIsMembersOpen(true)} />
      ) : undefined}
    >
      {members.length ? (
        <TileRows>
          {members.map((member) => (
            <TileRow
              key={member.contact_name_id}
              href={`/msp/contacts/${member.contact_name_id}`}
              primary={
                <>
                  {member.full_name}
                  {member.is_inactive ? (
                    <span className="ml-2 rounded-full border border-[rgb(var(--color-border-200))] px-1.5 py-px text-[10px] font-medium text-[rgb(var(--color-text-500))]">
                      {t('common.states.inactive', { defaultValue: 'Inactive' })}
                    </span>
                  ) : null}
                </>
              }
              meta={
                <span className="flex items-center gap-2">
                  {member.email ? <span className="truncate">{member.email}</span> : null}
                  <PhoneText value={member.default_phone_number ?? null} fallback={t('common.states.na', { defaultValue: 'N/A' })} />
                </span>
              }
            />
          ))}
        </TileRows>
      ) : (
        <div>
          <BentoTileEmpty id="group-members-empty">{t('clientContactGroupsList.empty.members', { defaultValue: 'No members yet.' })}</BentoTileEmpty>
          {canManage ? (
            <BentoTileEmptyAction id="group-members-add-first" onClick={() => setIsMembersOpen(true)}>
              {t('contactGroupDetail.members.addFirst', { defaultValue: 'Add members' })}
            </BentoTileEmptyAction>
          ) : null}
        </div>
      )}
    </BentoTile>
  );

  const ticketsHref = memberIds.length > 0
    ? `/msp/tickets?where=v1:contact.id:in=${memberIds.join(',')}`
    : `/msp/tickets?clientId=${group.client_id}`;

  const ticketsTile = (
    <BentoTile
      id="group-tickets-tile"
      title={t('contactGroupDetail.tickets.title', { defaultValue: 'Tickets' })}
      icon={<Ticket className="h-4 w-4" />}
      action={
        <Button id="group-tickets-view-all" size="sm" variant="ghost" asChild>
          <Link href={ticketsHref}>{t('contactBento.viewAllCount', { defaultValue: 'View all {{count}}', count: ticketsSummary?.totalCount ?? 0 })}</Link>
        </Button>
      }
    >
      {ticketsSummary?.rows.length ? (
        <TileRows>
          {ticketsSummary.rows.map((ticket) => {
            const pill = ticketPill(ticket, t);
            return (
              <TileRow
                key={ticket.ticket_id}
                {...(openTicketDetails
                  ? { onClick: () => void openTicketDetails(ticket.ticket_id) }
                  : { href: `/msp/tickets/${ticket.ticket_id}` })}
                leading={<span className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-semibold ${pill.className}`}>{pill.label}</span>}
                primary={ticket.title || t('contactBento.tickets.fallbackTitle', { defaultValue: 'Ticket {{number}}', number: ticket.ticket_number ?? '' })}
                meta={[
                  ticket.requester_name,
                  `#${ticket.ticket_number ?? '—'}`,
                  formatDate(ticket.entered_at),
                ].filter(Boolean).join(' · ')}
              />
            );
          })}
        </TileRows>
      ) : (
        <BentoTileEmpty id="group-tickets-empty">
          {t('contactGroupDetail.tickets.empty', { defaultValue: 'No tickets for this group or its members yet' })}
        </BentoTileEmpty>
      )}
    </BentoTile>
  );

  const documentsTile = showDocuments ? (
    <BentoTile
      id="group-documents-tile"
      title={t('contactGroupDetail.documents.title', { defaultValue: 'Documents' })}
      icon={<FileText className="h-4 w-4" />}
      action={
        <Button id="group-documents-view-all" size="sm" variant="ghost" onClick={() => setIsDocumentsOpen(true)}>
          {t('contactBento.viewAllCount', { defaultValue: 'View all {{count}}', count: documents.length })}
        </Button>
      }
    >
      {documents.length ? (
        <TileRows>
          {documents.slice(0, 4).map((document) => (
            <TileRow
              key={document.document_id}
              onClick={() => setIsDocumentsOpen(true)}
              leading={
                <span className="shrink-0 rounded border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-border-50))] px-1 py-px text-[9px] font-semibold tracking-wide text-[rgb(var(--color-text-500))]">
                  {documentBadge(document)}
                </span>
              }
              primary={document.document_name || (document as any).file_name || t('contactBento.documents.fallbackTitle', { defaultValue: 'Document' })}
              meta={formatDate((document as any).updated_at || (document as any).created_at)}
              emphasize={false}
            />
          ))}
        </TileRows>
      ) : (
        <div>
          <BentoTileEmpty id="group-documents-empty">{t('contactBento.documents.empty', { defaultValue: 'No documents yet' })}</BentoTileEmpty>
          <BentoTileEmptyAction id="group-documents-add-first" onClick={() => setIsDocumentsOpen(true)}>
            {t('contactBento.documents.addFirst', { defaultValue: 'Add a document' })}
          </BentoTileEmptyAction>
        </div>
      )}
    </BentoTile>
  ) : null;

  return (
    <div id="contact-group-detail" className="grid grid-cols-12 gap-3 items-start">
      {hero}
      {/* Independent rails so tile heights don't row-align across columns. */}
      <div className="col-span-12 lg:col-span-8 min-w-0 flex flex-col gap-3">
        {ticketsTile}
        {showRelatedWork ? (
          <RelatedWorkTile
            id="group"
            relatedWork={relatedWork}
            emptyLabel={t('contactGroupDetail.relatedWork.empty', { defaultValue: 'No projects or quotes for members yet' })}
          />
        ) : null}
        <GroupNotesTile groupId={group.group_id} canManage={canManage} />
      </div>
      <div className="col-span-12 lg:col-span-4 min-w-0 flex flex-col gap-3">
        {membersTile}
        {documentsTile}
      </div>

      <EditGroupDialog
        group={group}
        isOpen={isEditOpen}
        onClose={() => setIsEditOpen(false)}
        onSaved={async () => {
          setIsEditOpen(false);
          await refreshGroup();
        }}
      />
      <ContactGroupMembersDialog
        idPrefix="group-detail"
        group={group}
        isOpen={isMembersOpen}
        onClose={() => setIsMembersOpen(false)}
        onChanged={setGroup}
      />
      <Dialog
        isOpen={isDocumentsOpen}
        onClose={() => setIsDocumentsOpen(false)}
        title={t('contactGroupDetail.documents.dialogTitle', { defaultValue: 'Group documents' })}
        className="max-w-4xl"
      >
        <DialogContent>
          {renderDocuments({
            entityId: group.group_id,
            entityType: 'contact_group',
            documents,
            onDocumentCreated: refreshGroup,
          } as any)}
        </DialogContent>
      </Dialog>
    </div>
  );
}

/** Inline name/description/inactive editor for the hero's Edit button. */
function EditGroupDialog({
  group,
  isOpen,
  onClose,
  onSaved,
}: {
  group: IContactGroup;
  isOpen: boolean;
  onClose: () => void;
  onSaved: () => Promise<void> | void;
}) {
  const { t } = useTranslation('msp/contacts');
  const [name, setName] = useState(group.name);
  const [description, setDescription] = useState(group.description ?? '');
  const [isInactive, setIsInactive] = useState(group.is_inactive);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const formRef = useRef<HTMLFormElement>(null);

  useEffect(() => {
    if (isOpen) {
      setName(group.name);
      setDescription(group.description ?? '');
      setIsInactive(group.is_inactive);
      setError(null);
    }
  }, [isOpen, group]);

  const handleSave = async () => {
    if (!name.trim()) {
      setError(t('clientContactGroupsList.create.nameRequired', { defaultValue: 'Group name is required.' }));
      return;
    }
    setBusy(true);
    try {
      const result = await updateContactGroup(group.group_id, {
        name: name.trim(),
        description: description.trim(),
        is_inactive: isInactive,
      });
      if (isReturnedActionError(result)) {
        setError(getErrorMessage(result));
        return;
      }
      await onSaved();
    } catch (err) {
      console.error('Error updating contact group:', err);
      setError(t('contactGroupDetail.edit.failed', { defaultValue: 'Failed to update group.' }));
    } finally {
      setBusy(false);
    }
  };

  const footer = (
    <div className="flex justify-end gap-2">
      <Button id="group-edit-cancel" variant="secondary" onClick={onClose}>
        {t('common.actions.cancel', { defaultValue: 'Cancel' })}
      </Button>
      <Button
        id="group-edit-save"
        type="button"
        disabled={busy}
        onClick={() => formRef.current?.requestSubmit()}
      >
        <Save className="mr-1 h-3.5 w-3.5" />
        {t('common.actions.save', { defaultValue: 'Save' })}
      </Button>
    </div>
  );

  return (
    <Dialog isOpen={isOpen} onClose={onClose} footer={footer}>
      <DialogContent className="max-w-xl">
        <DialogHeader>
          <DialogTitle>{t('contactGroupDetail.edit.title', { defaultValue: 'Edit group' })}</DialogTitle>
        </DialogHeader>
        {error && (
          <Alert variant="destructive" className="mb-2">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}
        <form
          ref={formRef}
          id="group-edit-form"
          onSubmit={(event) => {
            event.preventDefault();
            void handleSave();
          }}
        >
        <div className="space-y-3">
          <div>
            <label htmlFor="group-edit-name" className="block text-sm font-medium mb-1">
              {t('clientContactGroupsList.create.nameLabel', { defaultValue: 'Group name' })}
            </label>
            <Input id="group-edit-name" value={name} onChange={(e) => setName(e.target.value)} maxLength={255} />
          </div>
          <div>
            <label htmlFor="group-edit-description" className="block text-sm font-medium mb-1">
              {t('clientContactGroupsList.create.descriptionLabel', { defaultValue: 'Description' })}
            </label>
            <TextArea id="group-edit-description" value={description} onChange={(e) => setDescription(e.target.value)} rows={3} />
          </div>
          <label className="flex items-center gap-2 text-sm">
            <input
              id="group-edit-inactive"
              type="checkbox"
              checked={isInactive}
              onChange={(e) => setIsInactive(e.target.checked)}
              className="rounded border-[rgb(var(--color-border-300))]"
            />
            {t('contactGroupDetail.edit.inactiveLabel', { defaultValue: 'Mark group inactive' })}
          </label>
        </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/**
 * BlockNote notes tile. Loads and saves through useContactGroupNotes; the
 * first save creates the backing document with a contact_group association.
 */
function GroupNotesTile({ groupId, canManage }: { groupId: string; canManage: boolean }) {
  const { t } = useTranslation('msp/contacts');
  const { formatDate } = useFormatters();
  const {
    noteContent,
    noteDocument,
    lastUpdated,
    isLoading,
    error,
    saveNote,
    refresh,
    isSaving,
  } = useContactGroupNotes(groupId);
  const [editorContent, setEditorContent] = useState<PartialBlock[] | null>(null);

  const handleSave = async () => {
    await saveNote(editorContent ?? noteContent ?? DEFAULT_BLOCK);
  };

  return (
    <BentoTile
      id="group-notes-tile"
      title={t('contactGroupDetail.notes.title', { defaultValue: 'Notes' })}
      icon={<NotebookPen className="h-4 w-4" />}
      action={canManage ? (
        <Button
          id="group-notes-save"
          size="sm"
          variant="ghost"
          disabled={isSaving || isLoading || !!error}
          onClick={() => void handleSave()}
        >
          <Save className="mr-1 h-3.5 w-3.5" />
          {t('common.actions.save', { defaultValue: 'Save' })}
        </Button>
      ) : undefined}
    >
      {error ? (
        <div>
          <BentoTileEmpty id="group-notes-error">{getErrorMessage(error)}</BentoTileEmpty>
          <BentoTileEmptyAction id="group-notes-retry" onClick={() => void refresh()}>
            {t('common.actions.retry', { defaultValue: 'Retry' })}
          </BentoTileEmptyAction>
        </div>
      ) : !noteDocument && !noteContent && !canManage ? (
        <BentoTileEmpty id="group-notes-empty">{t('contactGroupDetail.notes.empty', { defaultValue: 'No notes yet' })}</BentoTileEmpty>
      ) : (
        <div className="min-h-[160px]">
          <TextEditor
            id={`group-${groupId}-notes-editor`}
            // Remount when the backing document changes (or first loads) so saved notes show up on open.
            key={`${groupId}-${noteDocument?.document_id ?? 'new'}-${noteContent ? 'loaded' : 'empty'}`}
            initialContent={
              noteContent && Array.isArray(noteContent) && noteContent.length > 0
                ? (noteContent as PartialBlock[])
                : typeof noteContent === 'string'
                ? noteContent
                : DEFAULT_BLOCK
            }
            onContentChange={setEditorContent}
            editable={canManage && !isLoading}
          />
          {lastUpdated ? (
            <div className="flex justify-end mt-2">
              <span className="text-xs text-[rgb(var(--color-text-500))]">
                {t('contactGroupDetail.notes.lastUpdated', {
                  defaultValue: 'Last updated: {{date}}',
                  date: formatDate(lastUpdated, { year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }),
                })}
              </span>
            </div>
          ) : null}
        </div>
      )}
      {noteDocument ? (
        <Link
          id="group-notes-open-document"
          className="mt-1 inline-flex items-center gap-1 text-xs font-medium text-[rgb(var(--color-primary-600))] hover:underline"
          href={`/msp/documents/${noteDocument.document_id}`}
        >
          {t('contactBento.notes.openDocument', { defaultValue: 'Open note document' })} <ExternalLink className="h-3 w-3" />
        </Link>
      ) : null}
    </BentoTile>
  );
}

export default ContactGroupDetail;
