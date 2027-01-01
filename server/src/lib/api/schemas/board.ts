/**
 * Board API Schemas
 * Validation schemas for board-related API endpoints
 */

import { z } from 'zod';
import { paginationQuerySchema, uuidSchema, createUpdateSchema } from './common';

// Create board schema
export const createBoardSchema = z.object({
  board_name: z.string().min(1, 'Board name is required').max(255),
  description: z.string().max(1000).optional(),
  is_default: z.boolean().optional(),
  is_inactive: z.boolean().optional(),
  category_type: z.enum(['custom', 'itil']).optional(),
  priority_type: z.enum(['custom', 'itil']).optional(),
  default_assigned_to: uuidSchema.nullable().optional(),
  // Dropped columns (F134 of ee/plans/2026-11-21-itil-remediation): still accepted so an older
  // API client's payload is not rejected, and dropped before the write.
  display_itil_impact: z.boolean().optional(),
  display_itil_urgency: z.boolean().optional(),
  enable_live_ticket_timer: z.boolean().optional().describe('Show the stopwatch on tickets in this board. When false, the stopwatch cannot be started on this board\'s tickets; a stopwatch already running keeps running. Defaults to true.'),
  inbound_reply_reopen_email_conversations_enabled: z.boolean().optional().describe(
    'Apply the board reopen policy to email conversations when reopening on inbound replies is enabled. Writable in Enterprise for Pro tenants admitted by ticket-conversations. Defaults to false.'
  ),
  client_portal_visible: z.boolean().optional(),
  use_client_default_contact_group: z.boolean().optional().describe('Whether new tickets on this board are shared with their client\'s default contact group. A group named on the ticket always applies. Defaults to true.'),
}).strict(); // unknown keys (tenant, board_id, made-up columns) are rejected, not silently dropped

// Update board schema (all fields optional)
export const updateBoardSchema = createUpdateSchema(createBoardSchema).extend({
  default_assigned_team_id: uuidSchema.nullable().optional(),
});

// Board response schema
export const boardResponseSchema = z.object({
  board_id: uuidSchema,
  board_name: z.string(),
  description: z.string().nullable(),
  display_order: z.number(),
  is_default: z.boolean(),
  is_inactive: z.boolean(),
  category_type: z.enum(['custom', 'itil']).nullable(),
  priority_type: z.enum(['custom', 'itil']).nullable(),
  default_assigned_to: uuidSchema.nullable(),
  default_assigned_team_id: uuidSchema.nullable(),
  inbound_reply_reopen_enabled: z.boolean().optional(),
  inbound_reply_reopen_email_conversations_enabled: z.boolean().optional(),
  inbound_reply_reopen_cutoff_hours: z.number().int().optional(),
  inbound_reply_reopen_status_id: uuidSchema.nullable().optional(),
  inbound_reply_ai_ack_suppression_enabled: z.boolean().optional(),
  enable_live_ticket_timer: z.boolean().nullable().describe('Show the stopwatch on tickets in this board. When false, the stopwatch cannot be started on this board\'s tickets; a stopwatch already running keeps running. Defaults to true.'),
  client_portal_visible: z.boolean().nullable(),
  use_client_default_contact_group: z.boolean().describe('Whether new tickets on this board are shared with their client\'s default contact group. A group named on the ticket always applies. Defaults to true.'),
  tenant: uuidSchema
});

// Board list query schema
export const boardListQuerySchema = paginationQuerySchema.extend({
  sort: z.string().optional().default('display_order'),
  order: z.enum(['asc', 'desc']).optional().default('asc'),
  include_inactive: z.string().transform(val => val === 'true').optional(),
  search: z.string().optional()
});

// Export types
export type CreateBoardData = z.infer<typeof createBoardSchema>;
export type UpdateBoardData = z.infer<typeof updateBoardSchema>;
export type BoardResponse = z.infer<typeof boardResponseSchema>;
export type BoardListQuery = z.infer<typeof boardListQuerySchema>;
