/* @vitest-environment jsdom */

import React from 'react';
import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import CommentItem from './CommentItem';

vi.mock('@alga-psa/ui/editor', () => ({
  RichTextViewer: () => <div data-testid="rich-text-viewer" />,
  TextEditor: () => <div data-testid="text-editor" />,
}));

vi.mock('@alga-psa/ui/components/ReactionDisplay', () => ({
  ReactionDisplay: () => <div data-testid="reactions" />,
}));

vi.mock('@alga-psa/user-composition/actions', () => ({
  searchUsersForMentions: vi.fn(),
}));

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useFormatters: () => ({
    locale: 'en',
    formatDate: (date: Date | string) => String(date),
    formatNumber: (value: number) => String(value),
    formatCurrency: (value: number) => String(value),
    formatRelativeTime: (date: Date | string) => String(date),
  }),
  useTranslation: () => ({ t: (_key: string, defaultValue: string) => defaultValue }),
}));

const link = (link_id: string, realm: string | null, href: string | null) => ({
  link_id, realm, external_id: '42', system: 'github', display: { label: 'GitHub', icon: 'Github', href, realmLabel: null },
});

describe('CommentItem external link chips', () => {
  it('names the site, so the same id on two sites reads as two records', () => {
    render(
      <CommentItem
        {...({
          conversation: { tenant: 'tenant-1', author_type: 'internal', comment_id: 'comment-1', user_id: 'user-1', note: '[]', created_at: new Date().toISOString() },
          currentUserId: 'other', isEditing: false, currentComment: null, ticketId: 't1', contactMap: {},
          userMap: { 'user-1': { user_id: 'user-1', first_name: 'A', last_name: 'User', email: 'a@example.com', user_type: 'internal', avatarUrl: null } },
          onContentChange: () => {}, onSave: () => {}, onClose: () => {}, onEdit: () => {}, onDelete: () => {},
          externalLinks: [
            link('one', 'acme/one', 'https://github.com/acme/one/issues/42'),
            link('two', 'acme/two', null),
            link('bare', null, 'https://example.com/42'),
          ],
        } as unknown as React.ComponentProps<typeof CommentItem>)}
      />,
    );

    expect(screen.getByRole('link', { name: 'GitHub · acme/one/42' }).getAttribute('href')).toBe('https://github.com/acme/one/issues/42');
    expect(screen.getByText('GitHub · acme/two/42')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'GitHub · 42' })).toBeTruthy();
  });
});
