import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

function readTicketServiceSource(): string {
  const filePath = path.resolve(__dirname, '../../../lib/api/services/TicketService.ts');
  return fs.readFileSync(filePath, 'utf8');
}

function addCommentBody(source: string): string {
  const start = source.indexOf('async addComment(');
  expect(start).toBeGreaterThan(-1);
  // updateComment is the next method; bound the slice to addComment only.
  const end = source.indexOf('async updateComment(', start);
  expect(end).toBeGreaterThan(start);
  return source.slice(start, end);
}

describe('TicketService.addComment threading contract', () => {
  it('T005: forwards parent_comment_id from validated input into the comment insert', () => {
    const body = addCommentBody(readTicketServiceSource());

    expect(body).toContain('data.parent_comment_id');
    expect(body).toContain('const apiParentCommentId = data.parent_comment_id || null;');
    expect(body).toContain('const apiIsReply = Boolean(apiParentCommentId);');
    // parent_comment_id is persisted on the inserted comment row.
    expect(body).toContain('parent_comment_id: apiParentCommentId,');
  });

  it('T006: a reply inherits the thread root visibility and does NOT force is_internal=false', () => {
    const body = addCommentBody(readTicketServiceSource());

    const replyBranch = body.slice(body.indexOf('if (apiIsReply) {'));

    // Resolves the parent + its thread visibility.
    expect(replyBranch).toContain("'thread.is_internal as thread_is_internal'");
    expect(replyBranch).toContain("'parent.comment_id', apiParentCommentId");
    // Reply visibility is inherited from the thread root, not from data.is_internal.
    expect(replyBranch).toContain('apiIsInternal = Boolean(parent.thread_is_internal);');

    // The reply branch must not derive is_internal from the (schema-defaulted)
    // request body.
    const replyOnly = body.slice(
      body.indexOf('if (apiIsReply) {'),
      body.indexOf('} else {')
    );
    expect(replyOnly).not.toContain('data.is_internal');

    // Reply attaches to the parent's existing thread (no new thread row) and
    // bumps the thread counters.
    expect(replyBranch).toContain('apiThreadId = parent.thread_id;');
    expect(replyBranch).toContain("reply_count: trx.raw('reply_count + 1')");
    expect(replyBranch).toContain('Cannot reply to a deleted comment');
  });

  it('T007: top-level comment (no parent) keeps creating a new thread and uses data.is_internal', () => {
    const body = addCommentBody(readTicketServiceSource());
    const threadInsert = fs.readFileSync(
      path.resolve(__dirname, '../../../../../shared/lib/commentThreadInsert.ts'),
      'utf8',
    );
    const elseStart = body.indexOf('} else {', body.indexOf('apiThreadId = parent.thread_id;'));
    const rootBranch = body.slice(elseStart, body.indexOf('const scheduledPublication', elseStart));

    // A root creates its own thread through the tenant-scoped insert seam.
    expect(rootBranch).toContain('apiCommentId = apiGeneratedIds.comment_id;');
    expect(rootBranch).toContain('apiThreadId = apiGeneratedIds.thread_id;');
    expect(rootBranch).toContain('await insertCommentThread(trx, context.tenant, {');
    expect(rootBranch).toContain('threadId: apiThreadId,');
    expect(rootBranch).toContain('rootCommentId: apiCommentId,');
    expect(threadInsert).toContain("await tenantDb(trx, tenant).table('comment_threads').insert(row);");
    expect(threadInsert).toContain('thread_id: input.threadId,');
    expect(threadInsert).toContain('root_comment_id: input.rootCommentId,');
    expect(threadInsert).toContain('reply_count: 0,');

    expect(rootBranch).toContain('apiIsInternal = data.is_internal ?? isBareServicePrincipal(context);');
    expect(rootBranch).toContain('isInternal: apiIsInternal,');
    expect(threadInsert).toContain('is_internal: input.isInternal,');
    expect(body.slice(elseStart, body.indexOf('const commentData', elseStart))).not.toContain('reply_count + 1');
  });

  it('publishes REST comment suppression flags on TICKET_COMMENT_ADDED', () => {
    const body = addCommentBody(readTicketServiceSource());

    expect(body).toContain('resolveTicketNotificationSuppression(data)');
    expect(body).toContain('...notificationSuppression,');
    // Publication is persisted inside the comment transaction and dispatched
    // after commit, so the suppression flags ride the durable payload.
    expect(body).toContain("await persistCommentPublication(trx, { eventType: 'TICKET_COMMENT_ADDED', payload: eventPayload }, publishStoredWorkflowEvent);");
    expect(body).not.toContain("safePublishEvent('TICKET_COMMENT_ADDED'");
  });

  it('carries REST/MCP comment suppression into the bundle master reopen', () => {
    const body = addCommentBody(readTicketServiceSource());

    expect(body).toContain('const notificationSuppression = resolveTicketNotificationSuppression(data);');
    expect(body).toContain('maybeReopenBundleMasterFromChildReply(trx, context.tenant, ticketId, context.userId, notificationSuppression)');
  });
});
