/** @vitest-environment jsdom */
import React from 'react';
import '@testing-library/jest-dom';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import type { PartialBlock } from '@blocknote/core';
import type { ServiceRequestLinkedTicketPublicView } from '../../../../../lib/service-requests/clientLinkedTicket.server';
import { ServiceRequestConversation } from './ServiceRequestConversation';

const mocks = vi.hoisted(() => ({ add: vi.fn(), load: vi.fn(), refresh: vi.fn(), error: vi.fn(), draft: [] as PartialBlock[] }));
const reply: PartialBlock[] = [{ type: 'file', props: { name: 'report.pdf', url: '/api/documents/download/file' } }];

vi.mock('../actions', () => ({
  addMyServiceRequestCommentAction: mocks.add,
  getMyServiceRequestLinkedTicketAction: mocks.load,
}));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: mocks.refresh }) }));
vi.mock('react-hot-toast', () => ({ toast: { error: mocks.error } }));
vi.mock('@alga-psa/user-composition/actions', () => ({
  getCurrentUser: async () => ({ user_id: 'viewer', first_name: 'Casey' }),
}));
vi.mock('@alga-psa/tickets/lib/nativeTicketDataSource', () => ({ nativeTicketDataSource: {} }));
vi.mock('@alga-psa/tickets/components/ticket/TicketDataSourceContext', () => ({
  TicketDataSourceProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock('@alga-psa/tickets/components', () => ({
  TicketConversation: ({ readOnly, conversations, onAddReplyComment }: {
    readOnly: boolean;
    conversations: ServiceRequestLinkedTicketPublicView['conversations'];
    onAddReplyComment: (draft: PartialBlock[], parent: string) => Promise<boolean>;
  }) => (
    <>
      {conversations.map(comment => <p key={comment.comment_id}>{comment.note}</p>)}
      <button id="test-reply" disabled={readOnly} onClick={() => void onAddReplyComment(mocks.draft, 'parent')}>Reply</button>
    </>
  ),
}));

it('posts by submission id and reloads served comments and attachments', async () => {
  const view: ServiceRequestLinkedTicketPublicView = {
    ticket: {
      ticket_id: 'ticket', ticket_number: '3688', ticket_status_id: 'open', ticket_status_name: 'Open',
      ticket_status_is_closed: false, ticket_updated_at: null,
    },
    conversations: [{ comment_id: 'parent', note: 'Public update' } as ServiceRequestLinkedTicketPublicView['conversations'][number]],
    documents: [],
    can_view_ticket_link: false,
    can_reply: true,
  };
  mocks.add.mockResolvedValueOnce({ actionError: 'Unavailable' }).mockResolvedValueOnce(true);
  mocks.load.mockResolvedValue({
    ...view,
    conversations: [...view.conversations, { comment_id: 'reply', note: 'Saved reply' }],
    documents: [{ document_id: 'attachment', document_name: 'report.pdf', file_id: 'file' }],
  });
  render(<ServiceRequestConversation submissionId="submission" initialView={view} labels={{
    heading: 'Conversation', empty: 'No updates yet.', unavailable: 'Unavailable', replyFailed: 'Could not post',
    refreshFailed: 'Could not refresh', replyEmpty: 'Enter a reply.', attachments: 'Attachments',
  }} />);

  const button = screen.getByRole('button', { name: 'Reply' });
  await waitFor(() => expect(button).toBeEnabled());
  for (const draft of [[], [{ type: 'paragraph', content: [{ type: 'text', text: '  ', styles: {} }] }]] as PartialBlock[][]) {
    mocks.draft = draft;
    fireEvent.click(button);
    expect(mocks.error).toHaveBeenLastCalledWith('Enter a reply.');
    expect(mocks.add).not.toHaveBeenCalled();
  }
  mocks.draft = reply;
  fireEvent.click(button);
  await waitFor(() => expect(mocks.error).toHaveBeenCalledWith('Unavailable'));
  expect(mocks.load).not.toHaveBeenCalled();
  fireEvent.click(button);
  expect(await screen.findByText('Saved reply')).toBeInTheDocument();
  expect(mocks.add).toHaveBeenLastCalledWith('submission', JSON.stringify(reply), 'parent');
  expect(mocks.load).toHaveBeenCalledWith('submission');
  expect(mocks.refresh).toHaveBeenCalledOnce();
  expect(screen.getByRole('link', { name: 'report.pdf' })).toHaveAttribute('href', '/api/documents/download/file');
});
