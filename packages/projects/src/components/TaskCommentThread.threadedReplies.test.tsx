/** @vitest-environment jsdom */

import '@testing-library/jest-dom/vitest';

import React from 'react';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, within, configure, cleanup, waitFor } from '@testing-library/react';

// Components under test attach automation ids via the plain
// `data-automation-id` attribute, so point Testing Library's testId queries
// at that attribute. configure() mutates GLOBAL Testing Library state — the
// whole suite shares one fork, and the server-suite setup resets it after
// every test — so set it per test (and restore on the way out for runs
// without that setup, e.g. this package's own config).
beforeEach(() => {
  configure({ testIdAttribute: 'data-automation-id' });
});
afterAll(() => {
  configure({ testIdAttribute: 'data-testid' });
});
import userEvent from '@testing-library/user-event';
import TaskCommentThread from './TaskCommentThread';
import { ProjectDataSourceProvider } from '../context/ProjectDataSourceContext';
import { nativeProjectDataSource } from '../lib/nativeProjectDataSource';
import type { IProjectTaskCommentWithUser } from '@alga-psa/types';

const NOTE = JSON.stringify([
  {
    type: 'paragraph',
    content: [{ type: 'text', text: 'Task comment', styles: {} }],
  },
]);

const taskStore = vi.hoisted(() => ({
  comments: [] as IProjectTaskCommentWithUser[],
}));

vi.mock('@alga-psa/ui/editor', () => ({
  hasEditorContent: (blocks: any[]) => blocks.some(block => block.type === 'image' || block.content?.some((item: any) => item.type !== 'text' || item.text?.trim())),
  DEFAULT_BLOCK: [
    {
      type: 'paragraph',
      content: [{ type: 'text', text: '', styles: {} }],
    },
  ],
  RichTextViewer: () => <div data-automation-id="rich-text-viewer" />,
  TextEditor: ({ editorRef, uploadFile, id, ...props }: any) => {
    if (editorRef) {
      editorRef.current = {
        document: [
          {
            type: 'paragraph',
            content: [{ type: 'text', text: 'Reply body', styles: {} }],
          },
        ],
        replaceBlocks: vi.fn(),
      };
    }
    return <div data-automation-id={props['data-automation-id'] ?? id ?? 'task-comment-editor'} data-has-upload-file={String(Boolean(uploadFile))} />;
  },
}));

const translate = (key: string, arg2?: unknown): string => {
  if (typeof arg2 === 'string') return arg2;
  if (arg2 && typeof arg2 === 'object') {
    const opts = arg2 as Record<string, unknown>;
    const template = typeof opts.defaultValue === 'string' ? opts.defaultValue : key;
    return template.replace(/{{\s*(\w+)\s*}}/g, (_m, name: string) => String(opts[name] ?? ''));
  }
  return key;
};

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({ t: translate }),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: translate }),
}));

vi.mock('@alga-psa/ui/components/Button', () => ({
  Button: ({ children, ...props }: any) => <button {...props}>{children}</button>,
}));

vi.mock('@alga-psa/ui/components/UserAvatar', () => ({
  default: () => null,
}));

vi.mock('@alga-psa/ui/components/ConfirmationDialog', () => ({
  ConfirmationDialog: () => null,
}));

vi.mock('@alga-psa/ui/components/ReactionDisplay', () => ({
  ReactionDisplay: () => null,
}));

vi.mock('@alga-psa/ui/ui-reflection/withDataAutomationId', () => ({
  withDataAutomationId: ({ id }: { id: string }) => ({ 'data-automation-id': id }),
  withUIReflectionId: ({ id }: { id: string }) => ({ 'data-automation-id': id }),
}));

vi.mock('@alga-psa/user-composition/actions', () => ({
  getCurrentUser: vi.fn().mockResolvedValue({
    user_id: 'user-1',
    first_name: 'A',
    last_name: 'User',
  }),
  getCurrentUserAvatarUrl: vi.fn().mockResolvedValue(null),
  searchUsersForMentions: vi.fn(),
}));

vi.mock('../actions/projectTaskCommentReactionActions', () => ({
  getTaskCommentsReactionsBatch: vi.fn().mockResolvedValue({ reactions: {}, userNames: {} }),
  toggleTaskCommentReaction: vi.fn(),
}));

vi.mock('../actions/projectTaskCommentActions', () => ({
  getTaskComments: vi.fn(async () => taskStore.comments),
  createTaskComment: vi.fn(async (input: { taskId: string; note: string; parent_comment_id?: string | null }) => {
    taskStore.comments = [
      ...taskStore.comments,
      buildTaskComment({
        taskCommentId: 'reply-1',
        threadId: 'thread-1',
        parentCommentId: input.parent_comment_id ?? null,
        note: input.note,
        createdAt: '2026-05-13T09:05:00.000Z',
      }),
    ];
  }),
  updateTaskComment: vi.fn(),
  deleteTaskComment: vi.fn(),
}));

function buildTaskComment(
  overrides: Partial<IProjectTaskCommentWithUser> = {}
): IProjectTaskCommentWithUser {
  return {
    taskCommentId: 'root',
    taskId: 'task-1',
    userId: 'user-1',
    note: NOTE,
    createdAt: '2026-05-13T09:00:00.000Z',
    updatedAt: null,
    editedAt: null,
    firstName: 'A',
    lastName: 'User',
    email: 'a@example.com',
    avatarUrl: null,
    author_type: 'internal',
    threadId: 'thread-1',
    parentCommentId: null,
    deletedAt: null,
    ...overrides,
  } as IProjectTaskCommentWithUser;
}

describe('TaskCommentThread threaded replies', () => {
  beforeEach(() => {
    taskStore.comments = [buildTaskComment()];
    vi.clearAllMocks();
  });

  afterEach(() => {
    cleanup();
  });

  it('T064: opens an inline reply composer and submits an indented child reply', async () => {
    const user = userEvent.setup();

    render(<TaskCommentThread taskId="task-1" projectId="project-1" />);

    expect(await screen.findByTestId('task-comment-root')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Reply to comment' }));

    expect(screen.getByTestId('task-comment-editor')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Reply' }));

    expect(await screen.findByTestId('task-comment-reply-1')).toBeInTheDocument();
    expect(screen.getByText('1 reply')).toBeInTheDocument();
    expect(screen.getByTestId('task-comment-reply-1').closest('.thread-children')).toHaveClass('depth-1');
  });

  it('T065: collapses a task thread and opens the thread drawer', async () => {
    const user = userEvent.setup();
    taskStore.comments = [
      buildTaskComment(),
      buildTaskComment({
        taskCommentId: 'reply-1',
        parentCommentId: 'root',
        createdAt: '2026-05-13T09:05:00.000Z',
      }),
    ];

    render(
      <ProjectDataSourceProvider dataSource={{ ...nativeProjectDataSource, uploadTaskCommentDocument: vi.fn() }}>
        <TaskCommentThread taskId="task-1" projectId="project-1" />
      </ProjectDataSourceProvider>
    );

    expect(await screen.findByTestId('task-comment-reply-1')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Collapse' }));

    expect(screen.queryByTestId('task-comment-reply-1')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Expand' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Show in drawer' })).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Show in drawer' }));

    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByTestId('task-comment-root')).toBeInTheDocument();
    expect(within(dialog).getByTestId('task-comment-reply-1')).toBeInTheDocument();
    expect(within(dialog).getByTestId('task-task-1-comment-thread-drawer-composer-editor')).toHaveAttribute('data-has-upload-file', 'true');

    await user.click(within(dialog).getByRole('button', { name: 'Close' }));

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(screen.getByRole('button', { name: 'Expand' })).toBeInTheDocument();
  });

  it('puts each external link on the comment it belongs to, and links of the task on none', async () => {
    taskStore.comments = [buildTaskComment(), buildTaskComment({ taskCommentId: 'reply-1', parentCommentId: 'root' })];
    const link = (link_id: string, entity_type: string, entity_id: string) => ({
      link_id, entity_type, entity_id, system: 'jira', external_id: link_id, realm: null, title: null, external_status: null,
      display: { label: 'Jira', icon: 'Kanban', href: `https://acme.atlassian.net/browse/${link_id}` },
    }) as any;

    render(<TaskCommentThread taskId="task-1" projectId="project-1" externalLinks={[
      link('OPS-1', 'project_task', 'task-1'),
      link('OPS-2', 'project_task_comment', 'root'),
      link('OPS-3', 'project_task_comment', 'reply-1'),
      link('OPS-4', 'project_task_comment', 'reply-1'),
      // A link outlives its comment.
      link('OPS-5', 'project_task_comment', 'deleted'),
      // The same id on another kind of record is not this comment.
      link('OPS-6', 'project_task', 'root'),
    ]} />);

    await screen.findByTestId('task-comment-reply-1');
    const chips = Array.from(document.querySelectorAll('a[href*="/browse/"]')).map((chip) => chip.id);
    expect(chips).toHaveLength(3);
    expect(chips).toEqual([
      expect.stringMatching(/root-external-link-OPS-2$/),
      expect.stringMatching(/reply-1-external-link-OPS-3$/),
      expect.stringMatching(/reply-1-external-link-OPS-4$/),
    ]);
  });

  it('T066: omits the internal visibility toggle from the task reply composer', async () => {
    const user = userEvent.setup();

    render(<TaskCommentThread taskId="task-1" projectId="project-1" />);

    expect(await screen.findByTestId('task-comment-root')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Reply to comment' }));

    expect(screen.getByTestId('task-comment-editor')).toBeInTheDocument();
    expect(screen.queryByText('Mark as internal')).not.toBeInTheDocument();
  });

  it('T068: legacy flat task comments render without thread bars or indentation', async () => {
    taskStore.comments = [
      buildTaskComment({
        taskCommentId: 'legacy-1',
        threadId: undefined,
        parentCommentId: undefined,
        createdAt: '2026-05-13T09:00:00.000Z',
      }),
      buildTaskComment({
        taskCommentId: 'legacy-2',
        threadId: undefined,
        parentCommentId: undefined,
        createdAt: '2026-05-13T09:05:00.000Z',
      }),
    ];

    const { container } = render(<TaskCommentThread taskId="task-1" projectId="project-1" />);

    expect(await screen.findByTestId('task-comment-legacy-1')).toBeInTheDocument();
    expect(screen.getByTestId('task-comment-legacy-2')).toBeInTheDocument();
    expect(container.querySelector('.comment-thread-bar')).toBeNull();
    expect(container.querySelector('.thread-children')).toBeNull();
  });
});
