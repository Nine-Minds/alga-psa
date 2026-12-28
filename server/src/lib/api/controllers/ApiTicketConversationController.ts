import type { NextRequest, NextResponse } from 'next/server';
import { getConnection } from '@alga-psa/db';
import {
  isConversationError, isTicketConversationsOpen, listConversations, publishConversationMessage,
  type ConversationActor, type ConversationErrorCode, type ConversationOwnerRef,
} from '@alga-psa/conversations/server';
import {
  createInternalTicketConversation, readTicketConversation, ticketConversationOwner,
} from '@alga-psa/tickets/lib/conversations/ticketConversations';
import type { Knex } from 'knex';
import {
  ConflictError, createSuccessResponse, ForbiddenError, NotFoundError, ValidationError,
  withApiKeyAuth, type ApiRequest,
} from '../middleware/apiMiddleware';
import { runWithApiContext } from '../middleware/apiWriteOrigin';
import {
  createTicketConversationSchema, postTicketConversationMessageSchema,
} from '../schemas/ticketConversation';

type TicketParams = { id: string };
type ConversationParams = TicketParams & { conversationId: string };

const conversationErrors = {
  CONVERSATION_UNAVAILABLE: NotFoundError,
  CONVERSATION_NOT_FOUND: NotFoundError,
  CONVERSATION_NOT_SUPPORTED: NotFoundError,
  CONVERSATION_PARENT_NOT_FOUND: NotFoundError,
  CONVERSATION_FORBIDDEN: ForbiddenError,
  CONVERSATION_AUDIENCE_NOT_ALLOWED: ForbiddenError,
  CONVERSATION_OPERATION_CONFLICT: ConflictError,
  CONVERSATION_KIND_UNAVAILABLE: ValidationError,
  CONVERSATION_MENTION_NOT_ALLOWED: ValidationError,
  INVALID_CONVERSATION: ValidationError,
  INVALID_CONVERSATION_MESSAGE: ValidationError,
  INVALID_CONVERSATION_DRAFT: ValidationError,
  CONVERSATION_DRAFT_CONFLICT: ConflictError,
  CONVERSATION_DRAFT_FILES_UNSUPPORTED: ValidationError,
  CONVERSATION_DRAFT_COMMENT_NOT_FOUND: NotFoundError,
} satisfies Record<ConversationErrorCode, typeof NotFoundError | typeof ForbiddenError | typeof ConflictError | typeof ValidationError>;

type ConversationHandler<Params extends TicketParams> = (
  req: ApiRequest, db: Knex, actor: ConversationActor, owner: ConversationOwnerRef, params: Params,
) => Promise<NextResponse>;

export function withTicketConversationCapability<Params extends TicketParams>(
  use: 'start' | 'serve' | 'list',
  schema: { parse(input: unknown): Params },
  handler: ConversationHandler<Params>,
) {
  return (request: NextRequest, context: { params: Promise<Params> }) =>
    withApiKeyAuth()(async (req) => {
      const auth = req.context!;
      try {
        // Listing is also available before the admitted tenant creates its first conversation.
        const open = await isTicketConversationsOpen(auth.tenant, use === 'start' ? 'start' : 'serve')
          || (use === 'list' && await isTicketConversationsOpen(auth.tenant, 'start'));
        if (!open) throw new NotFoundError();
        if (auth.principal?.kind !== 'user' || auth.user?.user_type !== 'internal') throw new ForbiddenError();

        const params = schema.parse(await context.params);
        const actor = { tenant: auth.tenant, userId: auth.userId, apiKeyId: auth.apiKeyId };
        const owner = ticketConversationOwner(auth.tenant, params.id);
        return await runWithApiContext(auth, async () =>
          handler(req, await getConnection(auth.tenant), actor, owner, params));
      } catch (error) {
        if (!isConversationError(error)) throw error;
        const ApiError = conversationErrors[error.code];
        throw ApiError === NotFoundError ? new NotFoundError() : new ApiError(error.message);
      }
    })(request);
}

export const listTicketConversations: ConversationHandler<TicketParams> = async (_req, db, actor, owner) =>
  createSuccessResponse(await listConversations(db, actor, owner));

export const createTicketConversation: ConversationHandler<TicketParams> = async (req, db, actor, owner) => {
  const input = createTicketConversationSchema.parse(await req.json().catch(() => null));
  return createSuccessResponse(await createInternalTicketConversation(db, actor, owner, input), 201);
};

export const getTicketConversation: ConversationHandler<ConversationParams> = async (_req, db, actor, owner, { conversationId }) => {
  const detail = await readTicketConversation(db, actor, owner, conversationId);
  if (!detail) throw new NotFoundError();
  return createSuccessResponse(detail);
};

export const postTicketConversationMessage: ConversationHandler<ConversationParams> = async (req, db, actor, owner, { conversationId }) => {
  const { parentCommentId, ...input } = postTicketConversationMessageSchema.parse(await req.json().catch(() => null));
  const publication = await publishConversationMessage(db, actor, owner, conversationId, input, parentCommentId ?? null);
  return createSuccessResponse(publication, 201);
};
