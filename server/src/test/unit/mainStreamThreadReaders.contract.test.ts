/**
 * T004 (ticket conversations): no reader of ticket comments may see a named conversation.
 *
 * A thread with `comment_threads.conversation_id` set belongs to a named conversation. This scan
 * finds every read of `comments` and `comment_threads` in the source and requires each one to use
 * the main-stream helper (`shared/lib/commentAudience.ts`) or to be listed below with a reason.
 * Direct readers of `comments` count: most of them never mention the thread table, and would leak
 * just the same.
 *
 * Reads are counted per enclosing function. A function passes on its own when it applies the helper
 * exactly once per table it names. Anything else needs an entry giving BOTH numbers, so a second
 * query added to a listed function, or a removed predicate, fails; so does an entry that no longer
 * matches anything. Statements that only insert, update or delete are not reads.
 */
import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import {
  mainStreamCommentCondition as sharedCommentCondition,
} from '@alga-psa/shared/lib/commentAudience';
import { mainStreamCommentCondition as stubCommentCondition } from '../../../../packages/ee/src/services/documentAssistContextService';

const REPO = path.resolve(__dirname, '../../../..');
const ROOTS = ['packages', 'shared', 'server', 'ee', 'services'];
/** Skipped wherever they are: installed, built or test-only by convention. */
const SKIP_DIRECTORY = /^(node_modules|dist|__tests__|\.next.*|\.ee-combined-migrations-.*)$/;
/**
 * Skipped by path only. A name such as `migrations` or `test` also names production code (the
 * migration jobs, the `/test` API routes), so nothing is skipped by those names.
 */
const SKIP_PATHS = new Set([
  // Schema migrations and seeds.
  'server/migrations', 'server/seeds', 'ee/server/migrations', 'ee/server/seeds', 'services/ai-gateway/migrations',
  // Test harnesses, fixtures and helpers.
  'server/src/test', 'ee/test-data',
]);
const SOURCE_FILE = /\.(tsx?|[cm]?js)$/;
const SKIP_FILE = /\.(test|spec)\.|\.d\.ts$|\.generated\./;

const TABLE_NAME = /^(public\.)?(comments|comment_threads)(\s+as\s+\w+)?$/i;
const SQL_READ = /\b(from|join)\s+(public\.)?(comments|comment_threads)\b/gi;
const GUARDS = new Set([
  'mainStreamThreadSql', 'mainStreamThreadCondition', 'mainStreamCommentSql', 'mainStreamCommentCondition',
  'mainStreamCommentRefSql', 'mainStreamCommentRefCondition',
]);
const WRITES = new Set(['insert', 'update', 'del', 'delete', 'increment', 'decrement']);
/** Calls that take the word "comments" as a field or key, never as a table. */
const NOT_TABLE_CALLS = new Set(['has', 'includes', 'indexOf', 'group', 'hidden', 't', 'missing', 'namespaceRoot']);

interface Scope { file: string; scope: string; reads: number; guards: number }
interface Allowance extends Scope { reason: string }

function calleeName(call: ts.CallExpression): string {
  const callee = call.expression;
  if (ts.isIdentifier(callee)) return callee.text;
  return ts.isPropertyAccessExpression(callee) ? callee.name.text : '';
}

const isFunctionLike = (node: ts.Node | undefined): boolean =>
  !!node && (ts.isArrowFunction(node) || ts.isFunctionExpression(node)
    || (ts.isCallExpression(node) && node.arguments.some(isFunctionLike)));

/** The nearest named function around a node: what an allowance names. */
function scopeName(node: ts.Node): string {
  for (let at: ts.Node = node; at.parent; at = at.parent) {
    if ((ts.isFunctionDeclaration(at) || ts.isMethodDeclaration(at)) && at.name) return at.name.getText();
    if ((ts.isVariableDeclaration(at) || ts.isPropertyAssignment(at)) && isFunctionLike(at.initializer)) return at.name.getText();
    if (ts.isCallExpression(at) && ts.isExpressionStatement(at.parent) && ts.isSourceFile(at.parent.parent)) {
      const first = at.arguments[0];
      return `${calleeName(at)}(${first && ts.isStringLiteralLike(first) ? first.text : ''})`;
    }
    if (ts.isVariableDeclaration(at) && ts.isSourceFile(at.parent.parent.parent)) return at.name.getText();
  }
  return '<module>';
}

/** The variable an object literal initializes, through `as const` and `satisfies`. */
function holderName(literal: ts.Node): string {
  let at = literal.parent;
  while (ts.isAsExpression(at) || ts.isSatisfiesExpression(at)) at = at.parent;
  return ts.isVariableDeclaration(at) ? at.name.getText() : '';
}

function isTablePosition(literal: ts.Node): boolean {
  const parent = literal.parent;
  if (ts.isCallExpression(parent)) return !NOT_TABLE_CALLS.has(calleeName(parent)) && !GUARDS.has(calleeName(parent));
  if (ts.isConditionalExpression(parent) || ts.isVariableDeclaration(parent)) return true;
  if (ts.isPropertyAssignment(parent)) return parent.name.getText() === 'table' || /TABLES/.test(holderName(parent.parent));
  if (ts.isArrayLiteralExpression(parent)) {
    // A list of tables, or a `[table, column]` reference check.
    const second = parent.elements[1];
    if (parent.elements[0] === literal && second && ts.isStringLiteralLike(second) && /_id$/.test(second.text)) return true;
    return ts.isVariableDeclaration(parent.parent) && /TABLES/.test(parent.parent.name.getText());
  }
  return false;
}

/** True when the query started by this table reference inserts, updates or deletes. */
function isWrite(literal: ts.Node): boolean {
  let call: ts.Node = literal.parent;
  if (!ts.isCallExpression(call)) return false;
  while (ts.isPropertyAccessExpression(call.parent) && ts.isCallExpression(call.parent.parent)) {
    if (WRITES.has(call.parent.name.text)) return true;
    call = call.parent.parent;
  }
  return false;
}

function detectReaders(file: string, source: string): Scope[] {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const scopes = new Map<string, Scope>();
  const at = (node: ts.Node): Scope => {
    const scope = scopeName(node);
    let entry = scopes.get(scope);
    if (!entry) scopes.set(scope, entry = { file, scope, reads: 0, guards: 0 });
    return entry;
  };
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && GUARDS.has(calleeName(node))) at(node).guards += 1;
    const text = ts.isStringLiteralLike(node) ? node.text
      : ts.isTemplateExpression(node) ? node.head.text + node.templateSpans.map((span) => ` ? ${span.literal.text}`).join('')
        : undefined;
    if (text !== undefined) {
      if (TABLE_NAME.test(text)) {
        if (isTablePosition(node) && !isWrite(node)) at(node).reads += 1;
      } else {
        const reads = text.match(SQL_READ)?.length ?? 0;
        if (reads) at(node).reads += reads;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return [...scopes.values()].filter((scope) => scope.reads > 0);
}

function sourceFiles(directory: string, out: string[] = []): string[] {
  for (const entry of readdirSync(path.join(REPO, directory), { withFileTypes: true })) {
    const relative = `${directory}/${entry.name}`;
    if (entry.isDirectory()) {
      if (!SKIP_DIRECTORY.test(entry.name) && !SKIP_PATHS.has(relative)) sourceFiles(relative, out);
    } else if (SOURCE_FILE.test(entry.name) && !SKIP_FILE.test(entry.name)) {
      out.push(relative);
    }
  }
  return out;
}

const describeScope = (s: Scope) => `${s.file} :: ${s.scope} (reads ${s.reads}, guards ${s.guards})`;
const key = (s: Scope) => `${s.file} :: ${s.scope}`;

/** What is wrong with `found` given the allowances; empty when the source is compliant. */
function violations(found: Scope[], allowances: Allowance[]): string[] {
  const listed = new Map(allowances.map((entry) => [key(entry), entry]));
  const problems: string[] = [];
  for (const scope of found) {
    const entry = listed.get(key(scope));
    listed.delete(key(scope));
    if (scope.reads === scope.guards) {
      if (entry) problems.push(`stale entry, the function now passes on its own: ${describeScope(scope)}`);
    } else if (!entry) {
      problems.push(`reads ticket comments without the main-stream helper: ${describeScope(scope)}`);
    } else if (entry.reads !== scope.reads || entry.guards !== scope.guards) {
      problems.push(`differs from its entry (reads ${entry.reads}, guards ${entry.guards}): ${describeScope(scope)}`);
    }
  }
  for (const entry of listed.values()) problems.push(`stale entry, no such reader: ${describeScope(entry)}`);
  return problems.sort();
}

/**
 * Readers that intentionally include named conversations and enforce conversation-specific
 * boundaries before exposing content.
 */
const CONVERSATION_AWARE_READERS: Allowance[] = [
  {
    file: 'packages/tickets/src/lib/conversations/ticketConversationActivity.ts',
    scope: 'readTicketConversationActivity',
    reads: 3,
    guards: 2,
    reason: 'Resolves ticket access before reading. Tenant and ticket joins pin the thread and root; named rows require an authorized conversation audience and matching thread audience, and every message uses the shared comment visibility predicate.',
  },
  {
    file: 'packages/conversations/src/shareMessageAccess.ts',
    scope: 'readShareMessage',
    reads: 3,
    guards: 0,
    reason: 'Pins a published message to its ticket and thread and enforces present ticket, thread audience and named conversation access.',
  },
  {
    file: 'packages/conversations/src/attention.ts',
    scope: 'recordConversationMessageAttention',
    reads: 2,
    guards: 0,
    reason: 'Writer side: checks that a message just written is published and in the named conversation. Returns no content.',
  },
  {
    file: 'server/src/lib/notifications/conversationNotificationDelivery.ts',
    scope: 'loadPublishedMessage',
    reads: 2,
    guards: 0,
    reason: 'Loads only committed named attention candidates. The dispatcher checks canonical conversation access before each channel.',
  },
  {
    file: 'packages/conversations/src/viewerAttention.ts',
    scope: 'unreadCounts',
    reads: 1,
    guards: 0,
    reason: 'Counts messages only for conversations the viewer was already resolved to read. Returns no content.',
  },
  {
    file: 'ee/packages/email-conversations/src/sends.ts',
    scope: 'retryEmailConversationSend',
    reads: 1,
    guards: 0,
    reason: 'Checks that the named conversation message behind a locked send operation is not deleted, after the sender was authorized for that conversation. Returns no content.',
  },
  {
    file: 'packages/tickets/src/lib/conversations/conversationView.ts',
    scope: 'viewTicketConversation',
    reads: 1,
    guards: 0,
    reason: 'Reads the sender address of messages in an already authorized conversation detail, by their ids.',
  },
  {
    file: 'ee/server/src/lib/conversationAi/context.ts',
    scope: 'readConversationAiSources',
    reads: 3,
    guards: 0,
    reason: 'Reads published ticket-local candidates and admits text through asker and destination audience checks.',
  },
  {
    file: 'ee/server/src/lib/conversationAi/context.ts',
    scope: 'loadConversationAiContext',
    reads: 2,
    guards: 0,
    reason: 'Enumerates published membership by tenant, ticket, and selected conversation. Whole-conversation synthesis requires every member to pass source admission.',
  },
  {
    file: 'ee/server/src/lib/conversationAi/context.ts',
    scope: 'lockWholeConversationSnapshot',
    reads: 2,
    guards: 0,
    reason: 'Locks only thread and comment IDs scoped to the tenant, ticket, and selected source during completion revalidation. The locks fence membership changes without exposing message content.',
  },
  {
    file: 'packages/conversations/src/drafts.ts',
    scope: 'consumePreparedConversationDraft',
    reads: 2,
    guards: 1,
    reason: 'One tenant-qualified comment and thread join, guarded by the main-stream predicate on the thread.',
  },
  {
    file: 'packages/tickets/src/lib/conversations/namedCommentMutationTarget.ts',
    scope: 'resolveNamedCommentMutationTarget',
    reads: 2,
    guards: 0,
    reason: 'Resolves the stored thread and returns a named mutation target only after the engine authorizes conversation read access.',
  },
  {
    file: 'packages/conversations/src/files/inboundMessageFile.ts',
    scope: 'holdInboundMessage',
    reads: 1,
    guards: 0,
    reason: 'Writer side: checks that the inbound message named by its own publication receipt still exists before attaching a file. Returns no content.',
  },
  {
    file: 'packages/conversations/src/files/inboundMessageFile.ts',
    scope: 'editInboundFileLists',
    reads: 1,
    guards: 0,
    reason: 'Writer side: rewrites the missing and refused file lists of the inbound message named by its own publication receipt. Returns only attachment ids.',
  },
  {
    file: 'packages/tickets/src/lib/conversations/conversationView.ts',
    scope: 'viewTicketConversation',
    reads: 1,
    guards: 0,
    reason: 'Reads metadata of the messages a conversation read already authorized for this actor, to name files that could not be saved or were refused.',
  },
  {
    file: 'packages/conversations/src/messages.ts',
    scope: 'resolveReplyThread',
    reads: 2,
    guards: 0,
    reason: 'Validates a published parent against the authorized named conversation, ticket and thread audience.',
  },
  {
    file: 'packages/tickets/src/lib/conversations/ticketConversations.ts',
    scope: 'readTicketConversation',
    reads: 3,
    guards: 0,
    reason: 'Loads messages and their parents only after conversation access is resolved, under the authorized ticket and thread.',
  },
];

// Why a read may see a named thread.
const ONE_QUERY = 'One main-stream predicate covers the single query; the other names are its thread and root joins.';
const HIDES_ONLY = 'Only hides or restricts rows another read returned; excluding named threads here could reveal them.';
const LIFECYCLE = 'Deletion, export, reference checks and table metadata must handle every thread.';
const WRITE_PATH = 'Read as part of a write (parent, existing row, lock or recheck). Named-thread refusal belongs to S4.';
const INBOUND = 'Inbound email matching and dedupe, part of a write. A native match on a named thread is quarantined before any write.';
const PROJECT_TASK = 'Project-task threads only: comment_threads_conversation_ticket_check keeps them out of conversations.';
const FEEDS_GUARDED = 'Selects ids or bookkeeping only; what is shown or sent is read by a guarded function.';

const IMPORT = 'Import path: reads back only the records this job itself creates from the package, which carries no named conversation.';
const MIGRATIONS = 'packages/jobs/src/lib/migrations';

const allow = (file: string, scope: string, reads: number, guards: number, reason: string): Allowance =>
  ({ file, scope, reads, guards, reason });

const EXEMPT_READERS: Allowance[] = [
  allow('shared/models/contactMoveReferences.ts', 'CONTACT_MOVE_PARENT_REFERENCES', 1, 0,
    'Reference check: a contact move is blocked by their comments on any stream, named or not.'),
  allow('ee/server/src/lib/service-principals/service.ts', 'NON_FK_REFERENCES', 1, 0,
    LIFECYCLE),
  allow('ee/temporal-workflows/src/activities/tenant-deletion-activities.ts', 'TENANT_TABLES_DELETION_ORDER', 2, 0,
    LIFECYCLE),
  allow('ee/temporal-workflows/src/activities/tenant-export-activities.ts', 'TENANT_TABLES_EXPORT_ORDER', 1, 0,
    LIFECYCLE),
  allow('packages/core/src/config/deletion/index.ts', 'DELETION_CONFIGS', 1, 0,
    LIFECYCLE),
  allow('packages/db/src/lib/tenantTableManifest.ts', 'TENANT_TABLE_MANIFEST', 3, 0,
    LIFECYCLE),
  allow('packages/documents/src/actions/taskDescriptionUploadActions.ts', 'discardTaskDescriptionImages', 1, 0,
    LIFECYCLE),
  allow('packages/tickets/src/actions/comment-actions/clipboardImageDraftActions.ts', 'deleteDraftClipboardImages', 1, 0,
    LIFECYCLE),
  allow('packages/tickets/src/lib/deleteTicketChildRecords.ts', 'deleteTicketChildRecords', 1, 0,
    LIFECYCLE),
  allow('packages/users/src/actions/user-actions/userActions.ts', 'deleteUser', 1, 0,
    LIFECYCLE),
  allow('shared/workflow/runtime/actions/businessOperations/contacts.ts', 'cleanupContactDeleteArtifacts', 1, 0,
    LIFECYCLE),
  allow('server/src/lib/eventBus/subscribers/searchIndexSubscriber.ts', 'reindexTicketComments', 1, 0,
    'Lists every comment id so the guarded indexer can add or remove its row.'),
  allow('packages/client-portal/src/actions/client-portal-actions/client-tickets.ts', 'getClientTicketDetails', 3, 1,
    'The involved-user query uses the main stream. The thread and root are joins.'),
  allow('packages/client-portal/src/lib/clientTicketConversation.server.ts', 'portalPublicTicketComments', 3, 1,
    ONE_QUERY),
  allow('packages/client-portal/src/actions/client-portal-actions/dashboard.ts', 'getRecentActivity', 2, 1,
    ONE_QUERY),
  allow('packages/co-managed/src/conversationAttachments.ts', 'run', 3, 1,
    ONE_QUERY),
  allow('packages/co-managed/src/conversationParticipationEvidence.ts', 'captureSharedConversation', 4, 1,
    ONE_QUERY),
  allow('packages/co-managed/src/ticketConversation.ts', 'readConversation', 4, 1,
    ONE_QUERY),
  allow('packages/search/src/acl.ts', 'commentVisibleToReader', 3, 1,
    ONE_QUERY),
  allow('packages/search/src/acl.ts', 'ticketCommentAdmissionSql', 3, 1,
    ONE_QUERY),
  allow('packages/search/src/indexers/ticket_comment.ts', 'baseTicketCommentQuery', 3, 1,
    ONE_QUERY),
  allow('packages/tickets/src/models/comment.ts', 'getAllbyTicketId', 2, 1,
    'One query; the second name is the bundle-mirror source join.'),
  allow('server/src/app/api/tickets/[id]/email-html/route.ts', 'readCommentEmailIdentity', 2, 1,
    ONE_QUERY),
  allow('server/src/lib/api/services/TicketService.ts', 'getTicketComments', 2, 1,
    ONE_QUERY),
  allow('server/src/lib/co-managed/portalAttachments.ts', 'withPortalComment', 3, 1,
    ONE_QUERY),
  allow('server/src/lib/eventBus/subscribers/ticketEmailSubscriber.ts', 'fetchTicketCommentAuthorForEmail', 2, 1,
    ONE_QUERY),
  allow('shared/lib/commentAudience.ts', 'mainStreamCommentRefCondition', 2, 1,
    ONE_QUERY),
  allow('shared/lib/notificationAudience.ts', 'readTicketCommentAudience', 3, 1,
    ONE_QUERY),
  allow('shared/lib/ticketCommentAttachments.ts', 'applyPublicCommentAttachmentFilter', 2, 1,
    ONE_QUERY),
  allow('shared/lib/ticketActivity/readTicketActivity.ts', 'mainStreamActivitySql', 2, 1,
    ONE_QUERY),
  allow('shared/lib/ticketCommentAttachments.ts', 'canReadCommentAttachment', 5, 2,
    'Both ticket comment reads use a main-stream guard. The standalone thread read is for a project task.'),
  allow('shared/lib/ticketCommentAttachments.ts', 'isPublicAttachmentComment', 2, 1,
    'A named thread is not found, so its comment is not public.'),
  allow('packages/co-managed/src/seatNotifications.ts', 'resolveCoManagedSeatSharedNoteRecipients', 4, 2,
    'Two queries (the note, its authors), each with one predicate.'),
  allow('packages/co-managed/src/deliveryProvider.ts', 'threadForComment', 2, 1,
    'The thread is looked up only for a comment the guarded read returned.'),
  allow('packages/email/src/BaseEmailService.ts', 'addCommentThreadReplyHeaders', 2, 1,
    'The thread is looked up only for a comment the guarded read returned.'),
  allow('packages/tickets/src/lib/commentReactionAccess.ts', 'resolveReactionTargets', 2, 1,
    'Thread rows are looked up only for comments the guarded read returned.'),
  allow('packages/co-managed/src/archiveFinalization.ts', 'finalizeCoManagedArchive', 4, 1,
    'The content recheck is guarded. The other read names tickets a collaborator took part in; what is retained is captured by guarded readers.'),
  allow('packages/co-managed/src/conversationParticipationEvidence.ts', 'retainCoManagedSharedConversationBeforeReduction', 1, 0,
    FEEDS_GUARDED),
  allow('server/src/lib/jobs/handlers/publishScheduledCommentHandler.ts', 'publishScheduledCommentHandler', 1, 0,
    FEEDS_GUARDED),
  allow('server/src/lib/jobs/handlers/publishScheduledCommentHandler.ts', 'reconcileScheduledCommentPublications', 3, 0,
    FEEDS_GUARDED),
  allow('packages/email/src/BaseEmailService.ts', 'filterReferencesForExternalAudience', 2, 0,
    HIDES_ONLY),
  allow('packages/tickets/src/actions/comment-actions/commentActions.ts', 'loadThreadVisibility', 1, 0,
    HIDES_ONLY),
  allow('packages/tickets/src/actions/comment-actions/commentAudienceRead.ts', 'attachThreadAudiences', 1, 0,
    HIDES_ONLY),
  allow('shared/lib/commentAudience.ts', 'commentVisible', 3, 0,
    HIDES_ONLY),
  allow('shared/lib/commentAudience.ts', 'documentVisible', 1, 0,
    HIDES_ONLY),
  allow('packages/client-portal/src/lib/clientTicketCommentWriter.server.ts', 'findOrdinaryReplyParent', 2, 0,
    `${WRITE_PATH} Here the reads locate and lock the reply parent; requesterVisibleCommentQuery then refuses a named thread.`),
  allow('packages/client-portal/src/lib/clientTicketCommentWriter.server.ts', 'writeClientTicketComment', 2, 0,
    WRITE_PATH),
  allow('packages/tickets/src/lib/portalCommentMutationGate.ts', 'lockThreadThenRows', 1, 0,
    `${WRITE_PATH} Locks the thread row; returns no content.`),
  allow('packages/tickets/src/lib/portalCommentMutationGate.ts', 'lockPortalCommentForMutation', 4, 0,
    `${WRITE_PATH} Locates and locks rows; what it returns comes from requesterVisibleCommentQuery.`),
  allow('packages/tickets/src/lib/portalCommentMutationGate.ts', 'requesterVisibleCommentQuery', 3, 1,
    'One predicate on the thread; the other names are the comment and its thread root.'),
  allow('packages/co-managed/src/conversationDrafts.ts', 'destination', 4, 0,
    WRITE_PATH),
  allow('packages/co-managed/src/conversationDrafts.ts', 'rejectExistingMessage', 1, 0,
    WRITE_PATH),
  allow('packages/co-managed/src/sharedTicketCommentWriter.ts', 'createSharedTicketComment', 1, 0,
    WRITE_PATH),
  allow('packages/co-managed/src/threadDisclosure.ts', 'lockedThread', 2, 1,
    'Loads comments under the locked main-stream thread.'),
  allow('packages/co-managed/src/ticketCommentCreation.ts', 'createCoManagedTicketComment', 4, 0,
    WRITE_PATH),
  allow('packages/co-managed/src/ticketCommentMutation.ts', 'mutateCoManagedTicketComment', 4, 1,
    'Locks and authorizes the mutation on a main-stream thread before resolving the target comment.'),
  allow('packages/co-managed/src/ticketSla.ts', 'recordCoManagedTicketFirstResponse', 3, 0,
    WRITE_PATH),
  allow('packages/tickets/src/actions/comment-actions/commentActions.ts', 'assertCanCreateComment', 2, 0,
    WRITE_PATH),
  allow('packages/tickets/src/actions/comment-actions/commentActions.ts', 'createComment', 4, 0,
    WRITE_PATH),
  allow('packages/tickets/src/actions/comment-actions/commentActions.ts', 'updateComment', 1, 0,
    WRITE_PATH),
  allow('packages/tickets/src/models/comment.ts', 'deleteRecord', 1, 0,
    WRITE_PATH),
  allow('packages/tickets/src/models/comment.ts', 'insertRecord', 2, 0,
    WRITE_PATH),
  allow('server/src/lib/api/services/TicketService.ts', 'addComment', 2, 0,
    WRITE_PATH),
  allow('server/src/lib/api/services/TicketService.ts', 'cancelScheduledComment', 1, 0,
    WRITE_PATH),
  allow('server/src/lib/api/services/TicketService.ts', 'update', 1, 0,
    'Write validation: entered_at may not be after the earliest comment. Returns no comment.'),
  allow('server/src/lib/co-managed/mutateTicketComment.ts', 'mutateSharedTicketComment', 4, 0,
    WRITE_PATH),
  allow('shared/lib/commentAudience.ts', 'changeThreadAudience', 2, 1,
    'Locks a main-stream thread before updating its comments.'),
  allow('shared/lib/commentAudience.ts', 'lockLabelledThreadAudience', 1, 0,
    WRITE_PATH),
  allow('shared/lib/ticketCommentAttachments.ts', 'persistCommentPublication', 1, 0,
    WRITE_PATH),
  allow('shared/lib/ticketCommentAttachments.ts', 'reconcileCommentAttachments', 1, 0,
    WRITE_PATH),
  allow('shared/models/ticketModel.ts', 'createComment', 2, 0,
    WRITE_PATH),
  allow('shared/services/externalLinks/externalLinkPersistence.ts', 'resolveLinkOwner', 1, 0,
    WRITE_PATH),
  allow('shared/lib/notificationAudience.ts', 'resolveInboundReplyAudience', 2, 0,
    INBOUND),
  allow('packages/co-managed/src/deliveryProvider.ts', 'admitReplyToken', 2, 0,
    INBOUND),
  allow('shared/services/email/inboundEmailArtifactWorker.ts', 'isInternalComment', 1, 0,
    INBOUND),
  allow('shared/services/email/inboundEmailCoreProcessor.ts', 'reconcileDeduped', 1, 0,
    INBOUND),
  allow('shared/services/email/inboundEmailRecovery.ts', 'reconcileLegacyEntities', 1, 0,
    INBOUND),
  allow('shared/services/email/inboundEmbeddedImageUrlRewrite.ts', 'read', 1, 0,
    INBOUND),
  allow('shared/services/email/processInboundEmailArtifacts.ts', 'postInboundAttachmentTrailComment', 1, 0,
    INBOUND),
  allow('shared/services/email/processInboundEmailInApp.ts', 'cmTokenIsRequesterThread', 1, 0,
    INBOUND),
  allow('shared/services/email/processInboundEmailInApp.ts', 'findExistingCommentByMessageId', 1, 0,
    INBOUND),
  allow('shared/services/email/processInboundEmailInApp.ts', 'findExistingEmailComment', 1, 0,
    INBOUND),
  allow('shared/services/email/processInboundEmailInApp.ts', 'isClientVisibleComment', 1, 0,
    INBOUND),
  allow('shared/services/email/processInboundEmailInApp.ts', 'isInternalCommentThread', 1, 0,
    INBOUND),
  allow('shared/services/email/processInboundEmailInApp.ts', 'resolveReplyTargetFromComment', 3, 0,
    `${INBOUND} Here reads conversation_id so a named match is quarantined.`),
  allow('shared/services/email/processInboundEmailInApp.ts', 'resolveReplyTargetFromCommentThread', 2, 0,
    INBOUND),
  allow('shared/services/email/processInboundEmailInApp.ts', 'resolveReplyTargetFromProviderThreadId', 1, 0,
    INBOUND),
  allow('shared/services/email/processInboundEmailInApp.ts', 'retargetAwayFromInternalThread', 3, 0,
    INBOUND),
  allow('packages/co-managed/src/deliveryProvider.ts', 'planTaskComment', 1, 0,
    PROJECT_TASK),
  allow('packages/co-managed/src/projectTaskConversation.ts', 'getCoManagedProjectTaskConversation', 1, 0,
    PROJECT_TASK),
  allow('packages/co-managed/src/projectTaskConversation.ts', 'mutateCoManagedProjectTaskComment', 1, 0,
    PROJECT_TASK),
  allow('packages/co-managed/src/requesterTaskConversation.ts', 'requesterComments', 1, 0,
    PROJECT_TASK),
  allow('packages/projects/src/lib/taskComments/taskCommentCollaboration.ts', 'assertNativeTaskNote', 1, 0,
    PROJECT_TASK),
  allow('packages/projects/src/lib/taskComments/taskCommentService.ts', 'createTaskCommentWithDb', 1, 0,
    PROJECT_TASK),
  allow('packages/projects/src/lib/taskComments/taskCommentService.ts', 'deleteTaskCommentWithDb', 1, 0,
    PROJECT_TASK),
  allow('packages/projects/src/lib/taskComments/taskCommentService.ts', 'listTaskCommentsWithDb', 2, 0,
    PROJECT_TASK),
  allow('server/src/lib/eventBus/subscribers/webhook/webhookProjectPayload.ts', 'fetchDeliverableComment', 1, 0,
    PROJECT_TASK),
  allow('server/src/lib/eventBus/subscribers/webhook/webhookProjectPayload.ts', 'mayCommentLinkLeave', 1, 0,
    PROJECT_TASK),
  allow('packages/ee/src/services/documentAssistContextService.ts', 'mainStreamCommentCondition', 1, 0,
    'The Community stub copy of the helper itself.'),
  // Workspace transfer (AMP). The export statements themselves carry the helper.
  allow(`${MIGRATIONS}/apply/workspaceMapping.ts`, 'WORKSPACE_MAPPING', 1, 0,
    'Names the conversation_threads table. exportWorkspaceRecords adds mainStreamThreadSql when it reads that entity.'),
  allow(`${MIGRATIONS}/apply/workspaceMapping.ts`, 'CORE_DETAIL_MAPPING', 1, 0,
    'Names the comments table for the added core fields. AmpExportService selects them in its guarded comment query; the other users are import-side.'),
  allow(`${MIGRATIONS}/exportMemory.ts`, 'CORE_ENTITY_TABLES', 1, 0,
    'Sizes the export in memory from a row count and byte sum. Counting named comments only over-estimates; nothing is returned.'),
  allow(`${MIGRATIONS}/workspaceTableCoverage.ts`, 'UNCARRIED_DETAILS', 1, 0,
    'Names the comments table for counting uncarried details. heldColumns adds mainStreamCommentSql to that count.'),
  allow(`${MIGRATIONS}/MigrationReportService.ts`, 'retainedHistoryBatch', 1, 0,
    'Joins the comments this job imported, by outcome target id, for dates and author names in the report. No text is read.'),
  allow(`${MIGRATIONS}/apply/MigrationDomainApplier.ts`, 'bindAttachmentOwners', 1, 0, IMPORT),
  allow(`${MIGRATIONS}/apply/quietCoreApplier.ts`, 'applyQuietCore', 1, 0, IMPORT),
  allow(`${MIGRATIONS}/apply/reconcileTransfer.ts`, 'core', 1, 0, IMPORT),
  allow(`${MIGRATIONS}/tenantImportFreshness.ts`, 'DEPENDENT_TABLES', 2, 0,
    'A list of tables left out of the import baseline; none of them is read through it.'),
  allow('server/test-utils/recordDetailsFixture.ts', 'seedRecordDetails', 3, 0,
    'A test fixture that seeds a tenant for the transfer tests. No product code imports it.'),
];

const scanned = sourceFiles('packages');
for (const root of ROOTS.slice(1)) sourceFiles(root, scanned);
const found = scanned.flatMap((file) => {
  const source = readFileSync(path.join(REPO, file), 'utf8');
  return /comment(s|_threads)/.test(source) ? detectReaders(file, source) : [];
});

describe('readers of ticket comments keep the main stream only', () => {
  it('every reader uses the helper or is listed with a reason', () => {
    expect(violations(found, [...CONVERSATION_AWARE_READERS, ...EXEMPT_READERS])).toEqual([]);
  });

  it('scans the whole source tree', () => {
    for (const file of [
      'packages/tickets/src/models/comment.ts',
      'packages/search/src/acl.ts',
      'server/src/app/api/tickets/[id]/email-html/route.ts',
      'shared/lib/ticketActivity/readTicketActivity.ts',
      'ee/server/src/lib/mcp/events/access.ts',
      'packages/jobs/src/lib/migrations/AmpExportService.ts',
      'packages/jobs/src/lib/migrations/apply/workspaceMapping.ts',
      'packages/jobs/src/lib/migrations/exportMemory.ts',
    ]) expect(found.some((scope) => scope.file === file), file).toBe(true);
  });

  const sample = (body: string) => detectReaders('sample.ts', body);

  it.each([
    ['a comments read that never names the thread table',
      `export async function latest(db) { return db.table('comments').where({ ticket_id: 1 }).first(); }`],
    ['a thread read', `export const threads = async (trx) => trx.table('comment_threads as t').select('*');`],
    ['a join from another table', `function f(db, q) { db.tenantJoin(q, 'comments as c', 't.ticket_id', 'c.ticket_id'); }`],
    ['raw SQL', 'function f(trx) { return trx.raw(`SELECT max(created_at) FROM comments WHERE tenant = ?`); }'],
    ['a local table wrapper', `function f(root) { return root('comments').where({ publish_state: 'scheduled' }); }`],
  ])('catches an unlisted reader: %s', (_label, body) => {
    expect(violations(sample(body), [])).toEqual([expect.stringContaining('without the main-stream helper')]);
  });

  it('accepts a guarded reader and ignores writes and look-alike strings', () => {
    expect(violations(sample(`function f(db) {
      db.table('comments').whereRaw('?', [mainStreamCommentSql(db, 'comments')]);
    }`), [])).toEqual([]);
    expect(sample(`function w(db) {
      db.table('comments').insert({});
      db.table('comment_threads').where({ thread_id: 1 }).update({});
      publish({ updatedFields: ['comments'] });
      return hidden('comments') || fields.includes('comments');
    }`)).toEqual([]);
  });

  it('fails a new unguarded query in a listed function, a removed predicate and a stale entry', () => {
    const listed = [allow('sample.ts', 'f', 2, 1, 'sample')];
    const guarded = `const a = db.table('comments as c').whereRaw(mainStreamCommentCondition('c'));
      db.tenantJoin(a, 'comment_threads as t', 'c.thread_id', 't.thread_id');`;
    expect(violations(sample(`function f(db) { ${guarded} }`), listed)).toEqual([]);
    expect(violations(sample(`function f(db) { ${guarded} db.table('comments').first(); }`), listed))
      .toEqual([expect.stringContaining('differs from its entry')]);
    expect(violations(sample(`function f(db) { db.table('comments as c'); db.table('comment_threads'); }`), listed))
      .toEqual([expect.stringContaining('differs from its entry')]);
    expect(violations([], listed)).toEqual([expect.stringContaining('stale entry')]);
  });

  it('holds the Community stub copy of the predicate equal to the shared one', () => {
    expect(stubCommentCondition('c')).toBe(sharedCommentCondition('c'));
  });
});
