import { describe, expect, it } from 'vitest';
import type { IComment } from '@alga-psa/types';
import { buildCommentThreadGroups } from '@alga-psa/ui/components';
import { buildTicketThreadTabState } from './ticketConversationThreadTabs';

function comment(overrides: Partial<IComment> & Pick<IComment, 'comment_id'>): IComment {
  return {
    tenant: 'tenant-1',
    author_type: 'internal',
    user_id: 'user-1',
    note: '[]',
    created_at: '2026-05-13T09:00:00.000Z',
    ...overrides,
  };
}

function buildGroups(comments: IComment[]) {
  return buildCommentThreadGroups<IComment>({
    comments,
    getCommentId: (item) => item.comment_id,
    getThreadId: (item) => item.thread_id || item.comment_id,
    getParentCommentId: (item) => item.parent_comment_id,
    getCreatedAt: (item) => item.created_at,
  });
}

describe('ticket conversation thread tabs', () => {
  it('T055: computes tab counts and filtered comments at thread granularity', () => {
    const groups = buildGroups([
      comment({ comment_id: 'client-root', thread_id: 'client-thread', is_internal: false }),
      comment({
        comment_id: 'client-reply-resolution',
        thread_id: 'client-thread',
        parent_comment_id: 'client-root',
        is_internal: false,
        is_resolution: true,
        created_at: '2026-05-13T09:01:00.000Z',
      }),
      comment({ comment_id: 'internal-root', thread_id: 'internal-thread', is_internal: true }),
      comment({
        comment_id: 'internal-reply-resolution',
        thread_id: 'internal-thread',
        parent_comment_id: 'internal-root',
        is_internal: true,
        is_resolution: true,
        created_at: '2026-05-13T09:02:00.000Z',
      }),
      comment({ comment_id: 'client-root-2', thread_id: 'client-thread-2', is_internal: false }),
    ]);

    const state = buildTicketThreadTabState(groups, false);

    expect(state.counts).toEqual({
      all: 3,
      client: 2,
      internal: 1,
      resolution: 2,
    });
    expect(state.clientTabComments.map((item) => item.comment_id)).toEqual([
      'client-root-2',
      'client-root',
      'client-reply-resolution',
    ]);
    expect(state.internalTabComments.map((item) => item.comment_id)).toEqual([
      'internal-root',
      'internal-reply-resolution',
    ]);
    expect(state.resolutionTabComments.map((item) => item.comment_id)).toEqual([
      'client-root',
      'client-reply-resolution',
      'internal-root',
      'internal-reply-resolution',
    ]);

    const clientPortalState = buildTicketThreadTabState(groups, true);
    expect(clientPortalState.counts).toEqual({
      all: 2,
      client: 2,
      internal: 1,
      resolution: 1,
    });
    expect(clientPortalState.allTabComments.map((item) => item.comment_id)).toEqual([
      'client-root-2',
      'client-root',
      'client-reply-resolution',
    ]);
    expect(clientPortalState.resolutionTabComments.map((item) => item.comment_id)).toEqual([
      'client-root',
      'client-reply-resolution',
    ]);
  });

  describe('opening email', () => {
    const opener = (overrides: Partial<IComment> = {}) =>
      comment({
        comment_id: 'opener',
        author_type: 'client',
        is_internal: false,
        metadata: { opensTicket: true },
        ...overrides,
      });
    const followUps = () => [
      comment({ comment_id: 'f1', is_internal: false, created_at: '2026-05-13T10:00:00.000Z' }),
      comment({ comment_id: 'f2', is_internal: true, created_at: '2026-05-13T11:00:00.000Z' }),
      comment({ comment_id: 'f3', is_internal: false, created_at: '2026-05-13T12:00:00.000Z' }),
    ];

    it('does not count an opener-only ticket but still returns it for rendering', () => {
      const state = buildTicketThreadTabState(buildGroups([opener()]), false);
      expect(state.counts).toEqual({ all: 0, client: 0, internal: 0, resolution: 0 });
      expect(state.allTabComments.map((c) => c.comment_id)).toEqual(['opener']);
      expect(state.clientTabComments.map((c) => c.comment_id)).toEqual(['opener']);
    });

    it('counts 0 for a portal ticket with no comments', () => {
      expect(buildTicketThreadTabState([], false).counts).toEqual({ all: 0, client: 0, internal: 0, resolution: 0 });
    });

    it('matches the equivalent portal ticket when follow-up threads exist', () => {
      const email = buildTicketThreadTabState(buildGroups([opener(), ...followUps()]), false);
      const portal = buildTicketThreadTabState(buildGroups(followUps()), false);
      expect(email.counts).toEqual(portal.counts);
      expect(email.counts).toEqual({ all: 3, client: 2, internal: 1, resolution: 0 });
    });

    it('counts an opener with a threaded reply as one thread', () => {
      const state = buildTicketThreadTabState(
        buildGroups([
          opener({ thread_id: 'opener' }),
          comment({
            comment_id: 'r1',
            thread_id: 'opener',
            parent_comment_id: 'opener',
            is_internal: false,
            created_at: '2026-05-13T09:30:00.000Z',
          }),
        ]),
        false
      );
      expect(state.counts).toMatchObject({ all: 1, client: 1, internal: 0 });
    });

    it('applies when internal tab is hidden (client portal)', () => {
      const state = buildTicketThreadTabState(buildGroups([opener(), ...followUps()]), true);
      expect(state.counts).toMatchObject({ all: 2, client: 2 });
      expect(buildTicketThreadTabState(buildGroups([opener()]), true).counts.all).toBe(0);
    });
  });
});
