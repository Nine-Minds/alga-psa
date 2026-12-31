import { z } from 'zod';
import { uuidSchema } from './common';

const audience = z.enum(['organization_private', 'shared_it']);

export const ticketConversationTicketParams = z.object({ id: uuidSchema.describe('Ticket UUID.') });
export const ticketConversationParams = ticketConversationTicketParams.extend({
  conversationId: uuidSchema.describe('Named conversation UUID on this ticket.'),
});

export const createTicketConversationSchema = z.strictObject({
  name: z.string().min(1).describe('Conversation name, up to 160 characters after trimming.'),
  creationOperationId: uuidSchema.describe('Caller-supplied creation operation ID. Reuse it to retry the same request.'),
  audience: audience.default('organization_private').describe('Shared IT requires a live seat arrangement for the ticket client.'),
  kind: z.literal('internal').default('internal'),
});

export const postTicketConversationMessageSchema = z.strictObject({
  content: z.string().min(1).describe('Plain text or a serialized ticket rich-text document.'),
  operationId: uuidSchema.describe('Caller-supplied publication operation ID. Reuse it to retry the same request.'),
  parentCommentId: uuidSchema.optional().describe('ID of a published message in this conversation to reply to.'),
});

export const ticketConversationSchema = z.object({
  conversationId: uuidSchema,
  tenant: uuidSchema,
  ownerType: z.literal('ticket'),
  ownerId: uuidSchema,
  name: z.string(),
  kind: z.string(),
  audience,
  status: z.enum(['open', 'done']),
  revision: z.number().int(),
  attentionVersion: z.number().int(),
  createdBy: uuidSchema,
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  kindRegistered: z.boolean(),
  canPost: z.boolean(),
});

const ticketConversationMessageSchema = z.object({
  comment_id: uuidSchema,
  thread_id: uuidSchema,
  parent_comment_id: uuidSchema.nullable(),
  user_id: uuidSchema.nullable(),
  note: z.string().nullable(),
  markdown_content: z.string().nullable(),
  created_at: z.iso.datetime(),
});

export const ticketConversationDetailSchema = z.object({
  conversation: ticketConversationSchema,
  messages: z.array(ticketConversationMessageSchema),
});

export const ticketConversationPublicationSchema = z.object({
  commentId: uuidSchema,
  threadId: uuidSchema,
});
