import type { ApiClient } from "./client";
import type { ApiResult } from "./types";

export type Pagination = {
  page: number;
  limit: number;
  total: number;
  totalPages: number;
  hasNext: boolean;
  hasPrev: boolean;
};

export type PaginatedResponse<T> = {
  data: T[];
  pagination: Pagination;
  meta?: unknown;
};

export type SuccessResponse<T> = {
  data: T;
  meta?: unknown;
};

export type TicketListTag = {
  tag_id: string;
  tag_text: string;
  background_color?: string | null;
  text_color?: string | null;
};

export type TicketListItem = {
  ticket_id: string;
  ticket_number: string;
  title: string;
  status_id?: string | null;
  status_name?: string | null;
  status_is_closed?: boolean | null;
  priority_name?: string | null;
  assigned_to_name?: string | null;
  client_name?: string | null;
  contact_name?: string | null;
  updated_at?: string | null;
  entered_at?: string | null;
  closed_at?: string | null;
  tags?: TicketListTag[] | null;
  /** Chip tags for the requester / client, already filtered by the tenant's tag display rules. */
  contact_tags?: TicketListTag[] | null;
  client_tags?: TicketListTag[] | null;
  /** Set on bundle children; the master's number rides along for the badge. */
  master_ticket_id?: string | null;
  bundle_master_ticket_number?: string | null;
  /** Number of children bundled under this ticket (0 unless it is a master). */
  bundle_child_count?: number | null;
};

export type TicketBundleMode = "link_only" | "sync_updates";

export type TicketBundleMember = {
  ticket_id: string;
  ticket_number: string;
  title: string;
  status_id?: string | null;
  client_id?: string | null;
};

export type TicketBundleView = {
  role: "standalone" | "master" | "child";
  master_ticket_id: string;
  master: TicketBundleMember | null;
  children: TicketBundleMember[];
  settings: { mode: TicketBundleMode; reopen_on_child_reply: boolean } | null;
};

export type TicketRichAttributes = {
  description?: string | object | null;
  due_date?: string | null;
  watcher_user_ids?: string[] | null;
  [key: string]: unknown;
};

export type TicketDetail = TicketListItem & {
  attributes?: TicketRichAttributes | null;
  tags?: string[] | null;
  description_html?: string | null;
  priority_id?: string | null;
  assigned_to?: string | null;
  board_id?: string | null;
  category_id?: string | null;
  subcategory_id?: string | null;
  category_name?: string | null;
  subcategory_name?: string | null;
  due_date?: string | null;
  contact_email?: string | null;
  contact_phone?: string | null;
  client_email?: string | null;
  client_phone?: string | null;
  location_name?: string | null;
  location_address?: string | null;
  location_id?: string | null;
} & Record<string, unknown>;

export type TicketStats = {
  total_tickets: number;
  open_tickets: number;
  closed_tickets: number;
  overdue_tickets: number;
  unassigned_tickets: number;
};

export type TicketComment = {
  comment_id?: string;
  comment_text: string;
  comment_html?: string | null;
  is_internal?: boolean;
  is_resolution?: boolean;
  created_by?: string | null;
  created_by_name?: string | null;
  created_by_avatar_url?: string | null;
  created_at?: string | null;
  kind?: "comment" | "event";
  event_type?: string | null;
  event_text?: string | null;
  optimistic?: boolean;
  reactions?: AggregatedReaction[];
  reaction_user_names?: Record<string, string>;
  // Threading (web feature parity; surfaced via v1 contract). Absent on legacy
  // rows and system events — the grouping util falls back to comment_id.
  thread_id?: string | null;
  parent_comment_id?: string | null;
  deleted_at?: string | null;
  // Scheduled publication (web parity): 'scheduled' rows are withheld from
  // clients until the publish job runs; 'canceled' rows are soft-deleted.
  publish_state?: "published" | "scheduled" | "canceled" | null;
  scheduled_publish_at?: string | null;
  scheduled_publish_tz?: string | null;
  published_at?: string | null;
  /**
   * Comment metadata as returned by the v1 comments API (full format). Carries the
   * `opensTicket` marker and `attachmentCount` for the comment that opened a ticket by email.
   */
  metadata?: Record<string, unknown> | string | null;
  /** One-off Cc/Bcc the agent added to this single comment. */
  email_recipients?: {
    cc?: Array<{ email: string; name?: string }>;
    bcc?: Array<{ email: string; name?: string }>;
  } | null;
};

export function isScheduledComment(comment: Pick<TicketComment, "publish_state">): boolean {
  return comment.publish_state === "scheduled";
}

export type TicketStatus = {
  status_id: string;
  board_id: string;
  name: string;
  is_closed: boolean;
};

export type TicketPriority = {
  priority_id: string;
  priority_name: string;
  /** Absent on older servers. */
  is_from_itil_standard?: boolean;
};

/** Parents have parent_category null; subcategories point at their parent. */
export type TicketCategory = {
  category_id: string;
  category_name: string;
  parent_category?: string | null;
  board_id?: string | null;
  display_order?: number | null;
};

export type ListTicketsParams = {
  apiKey: string;
  page: number;
  limit: number;
  sort?: string;
  order?: "asc" | "desc";
  search?: string;
  signal?: AbortSignal;
  filters?: {
    is_open?: boolean;
    is_closed?: boolean;
    client_id?: string;
    assigned_to?: string;
    has_assignment?: boolean;
    priority_name?: string;
    status_ids?: string;
    updated_from?: string;
    bundle_view?: "bundled" | "individual";
  };
};

export function listTickets(
  client: ApiClient,
  params: ListTicketsParams,
): Promise<ApiResult<PaginatedResponse<TicketListItem>>> {
  return client.request<PaginatedResponse<TicketListItem>>({
    method: "GET",
    path: "/api/v1/tickets",
    signal: params.signal,
    query: {
      page: params.page,
      limit: params.limit,
      fields: "mobile_list",
      sort: params.sort ?? "updated_at",
      order: params.order ?? "desc",
      search: params.search,
      ...(params.filters ?? {}),
    },
    headers: {
      "x-api-key": params.apiKey,
    },
  });
}

export function getTicketById(
  client: ApiClient,
  params: { apiKey: string; ticketId: string },
): Promise<ApiResult<SuccessResponse<TicketDetail>>> {
  return client.request<SuccessResponse<TicketDetail>>({
    method: "GET",
    path: `/api/v1/tickets/${params.ticketId}`,
    headers: {
      "x-api-key": params.apiKey,
    },
  });
}

export function getTicketBundle(
  client: ApiClient,
  params: { apiKey: string; ticketId: string; signal?: AbortSignal },
): Promise<ApiResult<SuccessResponse<TicketBundleView>>> {
  return client.request<SuccessResponse<TicketBundleView>>({
    method: "GET",
    path: `/api/v1/tickets/${params.ticketId}/bundle`,
    signal: params.signal,
    headers: {
      "x-api-key": params.apiKey,
    },
  });
}

export function getTicketStats(
  client: ApiClient,
  params: { apiKey: string },
): Promise<ApiResult<SuccessResponse<TicketStats>>> {
  return client.request<SuccessResponse<TicketStats>>({
    method: "GET",
    path: "/api/v1/tickets/stats",
    headers: {
      "x-api-key": params.apiKey,
    },
  });
}

export function getTicketComments(
  client: ApiClient,
  params: { apiKey: string; ticketId: string },
): Promise<ApiResult<SuccessResponse<TicketComment[]>>> {
  return client.request<SuccessResponse<TicketComment[]>>({
    method: "GET",
    path: `/api/v1/tickets/${params.ticketId}/comments`,
    headers: {
      "x-api-key": params.apiKey,
    },
  });
}

export function addTicketComment(
  client: ApiClient,
  params: {
    apiKey: string;
    ticketId: string;
    comment_text: string;
    is_internal: boolean;
    is_resolution?: boolean;
    parent_comment_id?: string;
    scheduled_publish_at?: string;
    scheduled_publish_tz?: string;
    /** One-off Cc/Bcc for this comment's email; rejected on internal notes. */
    cc?: string[];
    bcc?: string[];
    /** Who a new thread is for, on a ticket whose client has a co-managed seat arrangement. */
    collaboration_audience?: "requester" | "shared_it";
    auditHeaders?: Record<string, string | undefined>;
  },
): Promise<ApiResult<SuccessResponse<TicketComment>>> {
  return client.request<SuccessResponse<TicketComment>>({
    method: "POST",
    path: `/api/v1/tickets/${params.ticketId}/comments`,
    headers: {
      "x-api-key": params.apiKey,
      ...params.auditHeaders,
    },
    body: {
      comment_text: params.comment_text,
      is_internal: params.is_internal,
      ...(params.is_resolution ? { is_resolution: true } : {}),
      ...(params.parent_comment_id ? { parent_comment_id: params.parent_comment_id } : {}),
      ...(params.scheduled_publish_at
        ? { scheduled_publish_at: params.scheduled_publish_at, scheduled_publish_tz: params.scheduled_publish_tz }
        : {}),
      // Older servers reject unknown keys, so send these only when used.
      ...(params.cc?.length ? { cc: params.cc } : {}),
      ...(params.bcc?.length ? { bcc: params.bcc } : {}),
      ...(params.collaboration_audience ? { collaboration_audience: params.collaboration_audience } : {}),
    },
  });
}

export function cancelScheduledTicketComment(
  client: ApiClient,
  params: { apiKey: string; ticketId: string; commentId: string; auditHeaders?: Record<string, string | undefined> },
): Promise<ApiResult<SuccessResponse<{ comment_id: string; publish_state: "canceled" }>>> {
  return client.request<SuccessResponse<{ comment_id: string; publish_state: "canceled" }>>({
    method: "DELETE",
    path: `/api/v1/tickets/${params.ticketId}/comments/${params.commentId}/schedule`,
    headers: {
      "x-api-key": params.apiKey,
      ...params.auditHeaders,
    },
  });
}

export function getTicketStatuses(
  client: ApiClient,
  params: { apiKey: string; board_id?: string },
): Promise<ApiResult<SuccessResponse<TicketStatus[]>>> {
  return client.request<SuccessResponse<TicketStatus[]>>({
    method: "GET",
    path: "/api/v1/tickets/statuses",
    query: params.board_id ? { board_id: params.board_id } : undefined,
    headers: {
      "x-api-key": params.apiKey,
    },
  });
}

export function getTicketPriorities(
  client: ApiClient,
  params: { apiKey: string; boardId?: string | null },
): Promise<ApiResult<SuccessResponse<TicketPriority[]>>> {
  // `board_id` asks the server which priorities that board uses (ITIL or the tenant's own), so the
  // picker offers exactly what an update would accept.
  const query = params.boardId ? `?board_id=${encodeURIComponent(params.boardId)}` : "";
  return client.request<SuccessResponse<TicketPriority[]>>({
    method: "GET",
    path: `/api/v1/tickets/priorities${query}`,
    headers: {
      "x-api-key": params.apiKey,
    },
  });
}

/**
 * Board-scoped categories behind ticket:read. The /categories/ticket CRUD
 * surface needs ticket_settings:read, which agents do not always hold.
 */
export function getTicketCategories(
  client: ApiClient,
  params: { apiKey: string; board_id?: string | null },
): Promise<ApiResult<SuccessResponse<TicketCategory[]>>> {
  return client.request<SuccessResponse<TicketCategory[]>>({
    method: "GET",
    path: "/api/v1/tickets/categories",
    query: params.board_id ? { board_id: params.board_id } : undefined,
    headers: {
      "x-api-key": params.apiKey,
    },
  });
}

export type TicketNotificationSuppressionOptions = {
  suppressContactNotifications: boolean;
  suppressInternalNotifications: boolean;
};

export function updateTicketStatus(
  client: ApiClient,
  params: {
    apiKey: string;
    ticketId: string;
    status_id: string;
    /**
     * Sync-mode bundle masters only: true closes/reopens the affected child
     * tickets, false changes the master only. Omit to receive a 409 with the
     * affected children when the change crosses the open/closed boundary.
     */
    propagateToChildren?: boolean;
    notificationSuppression?: TicketNotificationSuppressionOptions;
    auditHeaders?: Record<string, string | undefined>;
  },
): Promise<ApiResult<SuccessResponse<TicketDetail>>> {
  return client.request<SuccessResponse<TicketDetail>>({
    method: "PUT",
    path: `/api/v1/tickets/${params.ticketId}/status`,
    headers: {
      "x-api-key": params.apiKey,
      ...params.auditHeaders,
    },
    body: {
      status_id: params.status_id,
      ...(params.propagateToChildren === undefined
        ? {}
        : { propagateToChildren: params.propagateToChildren }),
      ...params.notificationSuppression,
    },
  });
}

export function updateTicketAssignment(
  client: ApiClient,
  params: {
    apiKey: string;
    ticketId: string;
    assigned_to: string | null;
    notificationSuppression?: TicketNotificationSuppressionOptions;
    auditHeaders?: Record<string, string | undefined>;
  },
): Promise<ApiResult<SuccessResponse<TicketDetail>>> {
  return client.request<SuccessResponse<TicketDetail>>({
    method: "PUT",
    path: `/api/v1/tickets/${params.ticketId}/assignment`,
    headers: {
      "x-api-key": params.apiKey,
      ...params.auditHeaders,
    },
    body: {
      assigned_to: params.assigned_to,
      ...params.notificationSuppression,
    },
  });
}

export function updateTicketPriority(
  client: ApiClient,
  params: {
    apiKey: string;
    ticketId: string;
    priority_id: string;
    notificationSuppression?: TicketNotificationSuppressionOptions;
    auditHeaders?: Record<string, string | undefined>;
  },
): Promise<ApiResult<SuccessResponse<TicketDetail>>> {
  return client.request<SuccessResponse<TicketDetail>>({
    method: "PUT",
    path: `/api/v1/tickets/${params.ticketId}`,
    headers: {
      "x-api-key": params.apiKey,
      ...params.auditHeaders,
    },
    body: {
      priority_id: params.priority_id,
      ...params.notificationSuppression,
    },
  });
}

/**
 * Category and subcategory travel together: a category with no subcategory
 * selected clears the old parent's child, which the v1 route accepts as null.
 */
export function updateTicketCategory(
  client: ApiClient,
  params: {
    apiKey: string;
    ticketId: string;
    category_id: string | null;
    subcategory_id: string | null;
    notificationSuppression?: TicketNotificationSuppressionOptions;
    auditHeaders?: Record<string, string | undefined>;
  },
): Promise<ApiResult<SuccessResponse<TicketDetail>>> {
  return client.request<SuccessResponse<TicketDetail>>({
    method: "PUT",
    path: `/api/v1/tickets/${params.ticketId}`,
    headers: {
      "x-api-key": params.apiKey,
      ...params.auditHeaders,
    },
    body: {
      category_id: params.category_id,
      subcategory_id: params.subcategory_id,
      ...params.notificationSuppression,
    },
  });
}

export function updateTicketComment(
  client: ApiClient,
  params: {
    apiKey: string;
    ticketId: string;
    commentId: string;
    comment_text: string;
    auditHeaders?: Record<string, string | undefined>;
  },
): Promise<ApiResult<SuccessResponse<TicketComment>>> {
  return client.request<SuccessResponse<TicketComment>>({
    method: "PUT",
    path: `/api/v1/tickets/${params.ticketId}/comments/${params.commentId}`,
    headers: {
      "x-api-key": params.apiKey,
      ...params.auditHeaders,
    },
    body: {
      comment_text: params.comment_text,
    },
  });
}

export function updateTicketTitle(
  client: ApiClient,
  params: {
    apiKey: string;
    ticketId: string;
    title: string;
    notificationSuppression?: TicketNotificationSuppressionOptions;
    auditHeaders?: Record<string, string | undefined>;
  },
): Promise<ApiResult<SuccessResponse<TicketDetail>>> {
  return client.request<SuccessResponse<TicketDetail>>({
    method: "PUT",
    path: `/api/v1/tickets/${params.ticketId}`,
    headers: {
      "x-api-key": params.apiKey,
      ...params.auditHeaders,
    },
    body: {
      title: params.title,
      ...params.notificationSuppression,
    },
  });
}

export function updateTicketAttributes(
  client: ApiClient,
  params: {
    apiKey: string;
    ticketId: string;
    attributes: Record<string, unknown> | null;
    notificationSuppression?: TicketNotificationSuppressionOptions;
    auditHeaders?: Record<string, string | undefined>;
  },
): Promise<ApiResult<SuccessResponse<TicketDetail>>> {
  return client.request<SuccessResponse<TicketDetail>>({
    method: "PUT",
    path: `/api/v1/tickets/${params.ticketId}`,
    headers: {
      "x-api-key": params.apiKey,
      ...params.auditHeaders,
    },
    body: {
      attributes: params.attributes,
      ...params.notificationSuppression,
    },
  });
}

export function updateTicketContact(
  client: ApiClient,
  params: {
    apiKey: string;
    ticketId: string;
    contact_name_id: string | null;
    notificationSuppression?: TicketNotificationSuppressionOptions;
    auditHeaders?: Record<string, string | undefined>;
  },
): Promise<ApiResult<SuccessResponse<TicketDetail>>> {
  return client.request<SuccessResponse<TicketDetail>>({
    method: "PUT",
    path: `/api/v1/tickets/${params.ticketId}`,
    headers: {
      "x-api-key": params.apiKey,
      ...params.auditHeaders,
    },
    body: {
      contact_name_id: params.contact_name_id,
      ...params.notificationSuppression,
    },
  });
}

// --- Create Ticket ---

export type CreateTicketParams = {
  apiKey: string;
  title: string;
  board_id: string;
  client_id: string;
  status_id: string;
  priority_id: string;
  location_id?: string;
  contact_name_id?: string;
  category_id?: string;
  assigned_to?: string;
  /** Devices the ticket is raised against; linked in the ticket's own transaction. */
  asset_ids?: string[];
  attributes?: Record<string, unknown>;
  auditHeaders?: Record<string, string | undefined>;
};

export function createTicket(
  client: ApiClient,
  params: CreateTicketParams,
): Promise<ApiResult<SuccessResponse<TicketDetail>>> {
  const { apiKey, auditHeaders, ...body } = params;
  return client.request<SuccessResponse<TicketDetail>>({
    method: "POST",
    path: "/api/v1/tickets",
    headers: {
      "x-api-key": apiKey,
      ...auditHeaders,
    },
    body,
  });
}

// --- Emoji Reactions ---

export type AggregatedReaction = {
  emoji: string;
  count: number;
  userIds: string[];
  currentUserReacted: boolean;
};

export function toggleCommentReaction(
  client: ApiClient,
  params: { apiKey: string; ticketId: string; commentId: string; emoji: string },
): Promise<ApiResult<SuccessResponse<{ added: boolean }>>> {
  return client.request<SuccessResponse<{ added: boolean }>>({
    method: "POST",
    path: `/api/v1/tickets/${params.ticketId}/comments/${params.commentId}/reactions`,
    headers: { "x-api-key": params.apiKey },
    body: { emoji: params.emoji },
  });
}

// --- Linked assets ---

export type TicketAsset = {
  asset_id: string;
  asset_tag?: string | null;
  name: string;
  status?: string | null;
  asset_type?: string | null;
  serial_number?: string | null;
  client_name?: string | null;
  relationship_type?: string | null;
};

/** Assets linked to this ticket (asset_associations, written from either side). */
export function getTicketAssets(
  client: ApiClient,
  params: { apiKey: string; ticketId: string; signal?: AbortSignal },
): Promise<ApiResult<SuccessResponse<TicketAsset[]>>> {
  return client.request<SuccessResponse<TicketAsset[]>>({
    method: "GET",
    path: `/api/v1/tickets/${params.ticketId}/assets`,
    signal: params.signal,
    headers: { "x-api-key": params.apiKey },
  });
}
