/* @vitest-environment node */

import { describe, expect, it } from 'vitest';
import { buildCommentThreadGroups } from './CommentThreadList';

interface TestComment {
  id: string;
  threadId: string;
  parentId: string | null;
  createdAt: string | Date | null;
  threadLastActivityAt?: string;
}

function group(comments: TestComment[], newestFirst = false) {
  return buildCommentThreadGroups<TestComment>({
    comments,
    newestFirst,
    getCommentId: (comment) => comment.id,
    getThreadId: (comment) => comment.threadId,
    getParentCommentId: (comment) => comment.parentId,
    getCreatedAt: (comment) => comment.createdAt,
    getThreadLastActivityAt: (threadComments) => threadComments[0]?.threadLastActivityAt,
  });
}

describe('CommentThreadList grouping', () => {
  it('T045: groups comments into threads and sorts by last activity with newestFirst support', () => {
    const comments: TestComment[] = [
      {
        id: 'root-a',
        threadId: 'thread-a',
        parentId: null,
        createdAt: '2026-05-13T09:00:00.000Z',
        threadLastActivityAt: '2026-05-13T12:00:00.000Z',
      },
      {
        id: 'reply-a',
        threadId: 'thread-a',
        parentId: 'root-a',
        createdAt: '2026-05-13T09:15:00.000Z',
      },
      {
        id: 'root-b',
        threadId: 'thread-b',
        parentId: null,
        createdAt: '2026-05-13T10:00:00.000Z',
        threadLastActivityAt: '2026-05-13T11:00:00.000Z',
      },
      {
        id: 'reply-b',
        threadId: 'thread-b',
        parentId: 'root-b',
        createdAt: '2026-05-13T10:15:00.000Z',
      },
    ];

    const oldestFirstGroups = group(comments);
    expect(oldestFirstGroups.map((thread) => thread.threadId)).toEqual(['thread-b', 'thread-a']);
    expect(oldestFirstGroups[1].root.id).toBe('root-a');
    expect(oldestFirstGroups[1].replyCount).toBe(1);
    expect(oldestFirstGroups[1].childrenByParentId.get('root-a')?.map((comment) => comment.id)).toEqual([
      'reply-a',
    ]);

    const newestFirstGroups = group(comments, true);
    expect(newestFirstGroups.map((thread) => thread.threadId)).toEqual(['thread-a', 'thread-b']);
    expect(newestFirstGroups[0].comments.map((comment) => comment.id)).toEqual(['root-a', 'reply-a']);
  });
});


describe('preserved historical timestamp precision', () => {
  const comment = (id: string, createdAt: TestComment['createdAt'], extra: Partial<TestComment> = {}): TestComment =>
    ({ id, threadId: id, parentId: null, createdAt, ...extra });

  it('sorts separate threads in both directions within one millisecond', () => {
    const comments = [comment('earlier', '2020-01-01T00:00:00.123100Z'), comment('later', '2020-01-01T00:00:00.123900Z')];
    expect(group(comments, true).map(g => g.threadId)).toEqual(['later', 'earlier']);
    expect(group([...comments].reverse()).map(g => g.threadId)).toEqual(['earlier', 'later']);
    expect(group(comments)[0].lastActivityAt).toBe(Date.parse('2020-01-01T00:00:00.123Z'));
  });

  it('orders replies by full precision before IDs and compares activity across time zones', () => {
    const comments = [
      comment('root', '2020-01-01T00:00:00.12Z'),
      comment('a-late', '2019-12-31T19:00:00.123900-05:00', { threadId: 'root', parentId: 'root' }),
      comment('z-early', '2020-01-01T00:00:00.1231Z', { threadId: 'root', parentId: 'root' }),
      comment('other', '2020-01-01T00:00:00.1235Z'),
    ];
    const groups = group(comments, true);
    expect(groups.map(g => g.threadId)).toEqual(['root', 'other']);
    expect(groups[0].comments.map(c => c.id)).toEqual(['root', 'z-early', 'a-late']);
    expect(groups[0].childrenByParentId.get('root')?.map(c => c.id)).toEqual(['z-early', 'a-late']);
  });

  it('uses precise thread activity overrides and preserves equivalent-instant ties', () => {
    const comments = [
      comment('first', new Date('2020-01-01T00:00:00Z'), { threadLastActivityAt: '2020-01-01T00:00:00.123100Z' }),
      comment('second', '2020-01-01T00:00:00.1239Z'),
      comment('equal', '2019-12-31T19:00:00.123900-05:00'),
    ];
    expect(group(comments, true).map(g => g.threadId)).toEqual(['second', 'equal', 'first']);
  });

  it('keeps missing and invalid timestamps deterministic', () => {
    expect(group([
      comment('missing', null), comment('invalid', 'not-a-date'), comment('valid', new Date('2020-01-01')),
    ], true).map(g => g.threadId)).toEqual(['valid', 'missing', 'invalid']);
  });
});
