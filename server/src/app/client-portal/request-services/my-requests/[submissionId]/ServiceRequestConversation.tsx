'use client';

import React, { useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import type { PartialBlock } from '@blocknote/core';
import { toast } from 'react-hot-toast';
import { TicketConversation } from '@alga-psa/tickets/components';
import { TicketDataSourceProvider } from '@alga-psa/tickets/components/ticket/TicketDataSourceContext';
import { nativeTicketDataSource } from '@alga-psa/tickets/lib/nativeTicketDataSource';
import { NO_TICKET_CAPABILITIES } from '@alga-psa/tickets/lib/ticketDataSource';
import type { IDocument } from '@alga-psa/types';
import { hasEditorContent } from '@alga-psa/ui/editor/hasEditorContent';
import { getErrorMessage } from '@alga-psa/ui/lib/errorHandling';
import { getCurrentUser } from '@alga-psa/user-composition/actions';
import type { ServiceRequestLinkedTicketPublicView } from '../../../../../lib/service-requests/clientLinkedTicket.server';
import { addMyServiceRequestCommentAction, getMyServiceRequestLinkedTicketAction } from '../actions';

const dataSource = {
  ...nativeTicketDataSource,
  capabilities: NO_TICKET_CAPABILITIES,
  viewer: { ...nativeTicketDataSource.viewer, searchUsersForMentions: async () => [] },
};
const ignore = () => {};

interface ServiceRequestConversationProps {
  submissionId: string;
  initialView: ServiceRequestLinkedTicketPublicView;
  labels: {
    heading: string;
    empty: string;
    unavailable: string;
    replyFailed: string;
    replyEmpty: string;
    refreshFailed: string;
    attachments: string;
  };
}

export function ServiceRequestConversation({ submissionId, initialView, labels }: ServiceRequestConversationProps) {
  const router = useRouter();
  const [view, setView] = useState<ServiceRequestLinkedTicketPublicView | null>(initialView);
  const [viewer, setViewer] = useState<{ id: string; name: string; avatarUrl?: string | null } | null>(null);
  const [editorKey, setEditorKey] = useState(0);
  const [activeTab, setActiveTab] = useState('all-comments');
  const draft = useRef<PartialBlock[]>([]);

  useEffect(() => setView(initialView), [initialView]);
  useEffect(() => {
    let mounted = true;
    void getCurrentUser().then(user => {
      if (mounted && user) {
        setViewer({
          id: user.user_id,
          name: [user.first_name, user.last_name].filter(Boolean).join(' '),
          avatarUrl: user.avatarUrl,
        });
      }
    }).catch(error => console.error('Failed to load Service Request conversation viewer', error));
    return () => { mounted = false; };
  }, []);

  const reload = async () => {
    try {
      setView(await getMyServiceRequestLinkedTicketAction(submissionId));
    } catch {
      toast.error(labels.refreshFailed);
    }
  };

  const post = async (content: PartialBlock[], parentId?: string) => {
    if (!hasEditorContent(content)) {
      toast.error(labels.replyEmpty);
      return false;
    }
    try {
      const result = await addMyServiceRequestCommentAction(submissionId, JSON.stringify(content), parentId);
      if (result !== true) {
        toast.error(getErrorMessage(result));
        return false;
      }
    } catch {
      toast.error(labels.replyFailed);
      return false;
    }
    await reload();
    router.refresh();
    return true;
  };

  return (
    <section className="rounded-lg border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] p-card">
      <h2 className="mb-head text-base font-semibold">{labels.heading}</h2>
      {view ? (
        <>
          {view.conversations.length === 0 && <p className="text-sm">{labels.empty}</p>}
          <TicketDataSourceProvider dataSource={dataSource}>
            <TicketConversation
              id="service-request-conversation"
              ticket={{ ...view.ticket, client_id: null }}
              conversations={view.conversations}
              documents={view.documents as unknown as IDocument[]}
              userMap={{}}
              contactMap={{}}
              currentUser={viewer}
              activeTab={activeTab}
              isEditing={false}
              currentComment={null}
              editorKey={editorKey}
              onNewCommentContentChange={content => { draft.current = content; }}
              onAddNewComment={async () => {
                if (!await post(draft.current)) return false;
                draft.current = [];
                setEditorKey(key => key + 1);
                return true;
              }}
              onAddReplyComment={post}
              onTabChange={setActiveTab}
              onEdit={ignore}
              onDelete={ignore}
              onSave={ignore}
              onClose={ignore}
              onContentChange={ignore}
              onClipboardImageUploaded={reload}
              defaultNewestFirst
              hideInternalTab
              readOnly={!viewer || !view.can_reply}
            />
          </TicketDataSourceProvider>
          {view.documents.some(document => document.file_id) && (
            <div className="mt-block">
              <h3 className="text-sm font-medium">{labels.attachments}</h3>
              <ul className="space-y-fact">
                {view.documents.filter(document => document.file_id).map(document => (
                  <li key={document.document_id}>
                    <a className="text-sm text-[rgb(var(--color-primary-600))] hover:underline"
                      href={`/api/documents/download/${document.file_id}`}>
                      {document.document_name}
                    </a>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </>
      ) : <p className="text-sm">{labels.unavailable}</p>}
    </section>
  );
}
