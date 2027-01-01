/* @vitest-environment jsdom */

import React from 'react';
import { fireEvent, render } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { IComment } from '@alga-psa/types';
import CommentItem from './CommentItem';

vi.mock('@alga-psa/ui/editor', () => ({
  RichTextViewer: () => <div data-testid="rich-text-viewer" />,
  TextEditor: () => <div data-testid="text-editor" />,
}));
vi.mock('@alga-psa/ui/components/ReactionDisplay', () => ({ ReactionDisplay: () => <div data-testid="reactions" /> }));
vi.mock('@alga-psa/user-composition/actions', () => ({ searchUsersForMentions: vi.fn() }));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useFormatters: () => ({ locale: 'en', formatDate: () => 'today', formatNumber: String, formatCurrency: String, formatRelativeTime: String }),
  useTranslation: () => ({ t: (key: string, fallback?: string) => (typeof fallback === 'string' ? fallback : key) }),
}));

const comment = {
  tenant: 'tenant-1',
  author_type: 'client',
  comment_id: 'comment-1',
  user_id: 'user-1',
  note: '[]',
  created_at: new Date().toISOString(),
  is_system_generated: false,
  is_internal: false,
  is_resolution: true,
} as IComment;

function renderEditing(hideInternalTab: boolean, onSave = vi.fn()) {
  const utils = render(
    <CommentItem
      conversation={comment}
      currentUserId="user-1"
      isEditing
      currentComment={comment}
      ticketId="ticket-1"
      userMap={{}}
      contactMap={{}}
      hideInternalTab={hideInternalTab}
      onContentChange={() => {}}
      onSave={onSave}
      onClose={() => {}}
      onEdit={() => {}}
      onDelete={() => {}}
    />
  );
  return { ...utils, onSave };
}

describe('CommentItem edit mode resolution toggle', () => {
  it('portal: no resolution or internal switch, and save sends only the note', () => {
    const { container, onSave } = renderEditing(true);
    expect(container.querySelector('#comment-1-edit-resolution-toggle')).toBeNull();
    expect(container.querySelector('#comment-1-edit-internal-toggle')).toBeNull();
    fireEvent.click(container.querySelector('#comment-1-save-btn')!);
    expect(onSave).toHaveBeenCalledTimes(1);
    const payload = onSave.mock.calls[0][0];
    expect(payload).toHaveProperty('note');
    expect(payload).not.toHaveProperty('is_resolution');
    expect(payload).not.toHaveProperty('is_internal');
  });

  it('MSP: resolution switch is present and save sends the flags', () => {
    const { container, onSave } = renderEditing(false);
    expect(container.querySelector('#comment-1-edit-resolution-toggle')).not.toBeNull();
    fireEvent.click(container.querySelector('#comment-1-save-btn')!);
    expect(onSave.mock.calls[0][0]).toMatchObject({ is_resolution: true, is_internal: false });
  });
});
