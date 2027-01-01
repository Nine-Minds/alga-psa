import { z } from 'zod';
import { canConfigureEmailConversationReopen } from '@enterprise/lib/conversations/boardReopenAvailability';

/**
 * Write-side input contract for createBoard / updateBoard.
 *
 * Both schemas are strict: an unknown key (tenant, board_id, a made-up column,
 * or one of the dead display_* columns) or a wrongly typed value is rejected
 * before a board is read or written, and the parsed result is the explicit
 * projection of writable columns the actions persist. Nothing the caller sent
 * outside this list can reach the database.
 *
 * The list is derived from IBoard and from what BoardsSettings and the
 * onboarding TicketingConfigStep actually send. `board_id` and `tenant` are
 * never writable. `list_view_settings` is only checked for presence here; its
 * content is validated strictly by parseTicketViewSettings on write.
 *
 * Lives outside boardActions.ts because that module is "use server" and may not
 * export non-async values.
 */

const nullableString = z.string().nullable().optional();

const boardTicketStatusInputSchema = z
  .object({
    status_id: z.string().optional(),
    name: z.string(),
    is_closed: z.boolean(),
    is_default: z.boolean().optional(),
    order_number: z.number().optional(),
    color: nullableString,
    icon: nullableString,
    portal_selectable: z.boolean().optional(),
  })
  .strict();

const emailConversationReopenField = 'inbound_reply_reopen_email_conversations_enabled';

/** Ignore this one input before strict validation when the tenant cannot configure it. */
export async function omitUnavailableEmailConversationReopen(input: unknown, tenant: string): Promise<unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      !(emailConversationReopenField in input) ||
      await canConfigureEmailConversationReopen(tenant)) {
    return input;
  }

  const { [emailConversationReopenField]: _ignored, ...board } = input as Record<string, unknown>;
  return board;
}

const writableBoardColumns = {
  board_name: z.string().min(1),
  description: nullableString,
  display_order: z.number().int().optional(),
  is_inactive: z.boolean().optional(),
  is_default: z.boolean().optional(),
  category_type: z.enum(['custom', 'itil']).optional(),
  priority_type: z.enum(['custom', 'itil']).optional(),
  // Dropped columns (F134). Still accepted so an older client's payload saves, and stripped from
  // the projection below so they reach nothing.
  display_itil_impact: z.boolean().optional(),
  display_itil_urgency: z.boolean().optional(),
  default_assigned_to: nullableString,
  default_assigned_team_id: nullableString,
  default_priority_id: nullableString,
  manager_user_id: nullableString,
  sla_policy_id: nullableString,
  inbound_reply_reopen_enabled: z.boolean().optional(),
  inbound_reply_reopen_cutoff_hours: z.number().optional(),
  inbound_reply_reopen_status_id: nullableString,
  inbound_reply_ai_ack_suppression_enabled: z.boolean().optional(),
  enable_live_ticket_timer: z.boolean().nullable().optional(),
  client_portal_visible: z.boolean().nullable().optional(),
  use_client_default_contact_group: z.boolean().optional(),
  is_pinned: z.boolean().optional(),
  ticket_statuses: z.array(boardTicketStatusInputSchema).optional(),
};

/** The two dropped ITIL display columns: accepted for compatibility, never persisted (F134). */
const DROPPED_BOARD_COLUMNS = ['display_itil_impact', 'display_itil_urgency'] as const;

function withoutDroppedColumns<T extends Record<string, unknown>>(value: T): T {
  const next = { ...value };
  for (const key of DROPPED_BOARD_COLUMNS) delete next[key];
  return next;
}

export const createBoardInputSchema = z
  .object({
    ...writableBoardColumns,
    [emailConversationReopenField]: z.boolean().optional(),
    copy_ticket_statuses_from_board_id: nullableString,
  })
  .strict()
  .transform(withoutDroppedColumns);

export const updateBoardInputSchema = z
  .object({
    ...writableBoardColumns,
    [emailConversationReopenField]: z.boolean().optional(),
    board_name: writableBoardColumns.board_name.optional(),
    list_view_settings: z.unknown().optional(),
  })
  .strict()
  .transform(withoutDroppedColumns);

/**
 * The keys a create accepts. A caller that assembled a row elsewhere (the reference-data import,
 * which maps a standard board onto a tenant row) narrows it to these before parsing, so the strict
 * schema judges the board's own columns and not the bookkeeping around them.
 * Tenant-specific email conversation policy is only set through the authorized write surfaces.
 */
export const CREATE_BOARD_INPUT_KEYS = Object.freeze([
  ...Object.keys(writableBoardColumns),
  'copy_ticket_statuses_from_board_id',
] as const);

export type ParsedCreateBoardInput = z.infer<typeof createBoardInputSchema>;
export type ParsedUpdateBoardInput = z.infer<typeof updateBoardInputSchema>;
