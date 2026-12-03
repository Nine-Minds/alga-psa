'use client';

import React, { useCallback, useState } from 'react';
import Link from 'next/link';
import type { PartialBlock } from '@blocknote/core';
import {
  ExternalLink,
  FileText,
  NotebookPen,
  Pencil,
  Save,
  Ticket,
  UserRound,
} from 'lucide-react';
import type { IContactGroup, IDocument } from '@alga-psa/types';
import { Button } from '@alga-psa/ui/components/Button';
import BackNav from '@alga-psa/ui/components/BackNav';
import { Dialog, DialogContent } from '@alga-psa/ui/components/Dialog';
import { BentoTile, BentoTileAddButton, BentoTileEmpty, BentoTileEmptyAction } from '@alga-psa/ui/components/bento/BentoTile';
import { DEFAULT_BLOCK, TextEditor } from '@alga-psa/ui/editor';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { useDocumentsCrossFeature } from '@alga-psa/core/context/DocumentsCrossFeatureContext';
import { getContactGroupById } from '@alga-psa/clients/actions';
import { useContactGroupNotes } from '../../hooks/useContactGroupNotes';
import { documentBadge, ticketPill } from './bento/contactBentoShared';
import { RelatedWorkTile, TileRow, TileRows } from './bento/ContactBentoTiles';
import { ContactGroupHero } from './groups/ContactGroupQuickView';
import { ContactGroupMembersTable } from './groups/ContactGroupMembersTable';
import { useContactGroupDrawers } from './groups/useContactGroupDrawers';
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
  const { openEdit } = useContactGroupDrawers();

  const [group, setGroup] = useState(initialGroup);
  const [isDocumentsOpen, setIsDocumentsOpen] = useState(false);

  const refreshGroup = useCallback(async () => {
    try {
      const result = await getContactGroupById(group.group_id);
      if (!isReturnedActionError(result)) setGroup(result as IContactGroup);
    } catch (error) {
      console.error('Failed to refresh contact group:', error);
    }
  }, [group.group_id]);

  const openEditDrawer = useCallback(() => {
    void openEdit(group.group_id, {
      onChanged: (updated) => setGroup((prev) => ({ ...prev, ...updated })),
    });
  }, [group.group_id, openEdit]);

  const members = group.members ?? [];
  const memberIds = members.map((member) => member.contact_name_id);

  const hero = (
    <BentoTile id="group-hero" className="col-span-12">
      <ContactGroupHero
        id="group-detail"
        group={group}
        leading={(
          <BackNav href="/msp/contacts/groups">
            {t('contactGroupDetail.backToGroups', { defaultValue: 'Back to Groups' })}
          </BackNav>
        )}
        trailing={(
          <>
            {canManage ? (
              <Button id="group-detail-edit" size="sm" variant="ghost" onClick={openEditDrawer}>
                <Pencil className="mr-1 h-3.5 w-3.5" />
                {t('contactGroupDetail.edit.title', { defaultValue: 'Edit group' })}
              </Button>
            ) : null}
            <span className="text-xs text-[rgb(var(--color-text-500))]">
              {t('contactGroupDetail.created', { defaultValue: 'Created {{date}}', date: formatDate(group.created_at) })}
            </span>
          </>
        )}
      />
    </BentoTile>
  );

  const membersTile = (
    <BentoTile
      id="group-members-tile"
      title={t('contactGroupDetail.members.title', { defaultValue: 'Members' })}
      icon={<UserRound className="h-4 w-4" />}
      action={canManage ? (
        <BentoTileAddButton id="group-members-add" label={t('contactGroupDetail.members.manage', { defaultValue: 'Manage members' })} onClick={openEditDrawer} />
      ) : undefined}
    >
      {members.length ? (
        <ContactGroupMembersTable id="group-members-table" members={members} />
      ) : (
        <div>
          <BentoTileEmpty id="group-members-empty">{t('clientContactGroupsList.empty.members', { defaultValue: 'No members yet.' })}</BentoTileEmpty>
          {canManage ? (
            <BentoTileEmptyAction id="group-members-add-first" onClick={openEditDrawer}>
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
        {membersTile}
        {ticketsTile}
        {showRelatedWork ? (
          <RelatedWorkTile
            id="group"
            relatedWork={relatedWork}
            emptyLabel={t('contactGroupDetail.relatedWork.empty', { defaultValue: 'No projects or quotes for members yet' })}
          />
        ) : null}
      </div>
      <div className="col-span-12 lg:col-span-4 min-w-0 flex flex-col gap-3">
        {documentsTile}
        <GroupNotesTile groupId={group.group_id} canManage={canManage} />
      </div>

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
