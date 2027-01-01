export const TEAMS_INSTALL_STATUSES = ['not_configured', 'install_pending', 'active', 'error'] as const;
export type TeamsInstallStatus = typeof TEAMS_INSTALL_STATUSES[number];

export const TEAMS_CAPABILITIES = [
  'personal_tab',
  'personal_bot',
  'group_chat_bot',
  'channel_bot',
  'message_extension',
  'activity_notifications',
  'guest_ticket_submission',
] as const;
export type TeamsCapability = typeof TEAMS_CAPABILITIES[number];

export const TEAMS_NOTIFICATION_CATEGORIES = [
  'assignment',
  'customer_reply',
  'approval_request',
  'escalation',
  'sla_risk',
  'new_ticket',
] as const;
export type TeamsNotificationCategory = typeof TEAMS_NOTIFICATION_CATEGORIES[number];

export const TEAMS_ALLOWED_ACTIONS = [
  'assign_ticket',
  'add_note',
  'reply_to_contact',
  'log_time',
  'approval_response',
  'change_status',
] as const;
export type TeamsAllowedAction = typeof TEAMS_ALLOWED_ACTIONS[number];

export const TEAMS_NOTIFICATION_CHANNEL_MODES = ['activity_feed', 'bot_dm', 'both'] as const;
export type TeamsNotificationChannelMode = typeof TEAMS_NOTIFICATION_CHANNEL_MODES[number];
