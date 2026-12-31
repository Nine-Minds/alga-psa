import type { ExternalLinkErrorCode } from './externalLinkPersistence';

/** User-facing text for every link error, shared by the ticket and project action layers. */
export const EXTERNAL_LINK_ERROR_MESSAGES: Record<ExternalLinkErrorCode, { message: string; key: string }> = {
  invalid_visibility: {
    message: 'Only ticket links can be shared, using a boolean visibility value',
    key: 'features/tickets:externalLinks.errors.invalidVisibility',
  },
  ticket_not_found: {
    message: 'Ticket not found',
    key: 'features/tickets:externalLinks.errors.ticketNotFound',
  },
  project_not_found: {
    message: 'Project not found',
    key: 'features/tickets:externalLinks.errors.projectNotFound',
  },
  task_not_found: {
    message: 'Task not found',
    key: 'features/tickets:externalLinks.errors.taskNotFound',
  },
  comment_not_found: {
    message: 'Comment not found on this ticket',
    key: 'features/tickets:externalLinks.errors.commentNotFound',
  },
  link_not_found: {
    message: 'External link not found',
    key: 'features/tickets:externalLinks.errors.linkNotFound',
  },
  system_not_found: {
    message: 'Unknown external system',
    key: 'features/tickets:externalLinks.errors.systemNotFound',
  },
  external_id_required: {
    message: 'External ID is required',
    key: 'features/tickets:externalLinks.errors.externalIdRequired',
  },
  invalid_url: {
    message: 'URL must be a valid http(s) URL',
    key: 'features/tickets:externalLinks.errors.invalidUrl',
  },
  url_required: {
    message: 'A clickable URL is required: provide an explicit URL or the fields the external system template needs',
    key: 'features/tickets:externalLinks.errors.urlRequired',
  },
  invalid_relationship: {
    message: 'Invalid relationship',
    key: 'features/tickets:externalLinks.errors.invalidRelationship',
  },
  invalid_entity_type: {
    message: 'Invalid entity type',
    key: 'features/tickets:externalLinks.errors.invalidEntityType',
  },
  origin_exists: {
    message: 'This entity already has an origin link',
    key: 'features/tickets:externalLinks.errors.originExists',
  },
  duplicate_external_link: {
    message: 'That external record is already linked',
    key: 'features/tickets:externalLinks.errors.duplicateExternalLink',
  },
  ambiguous_external_link: {
    message: 'That external record exists on more than one site; specify the realm',
    key: 'features/tickets:externalLinks.errors.ambiguousExternalLink',
  },
  system_in_use: {
    message: 'This external system is used by existing links',
    key: 'features/tickets:externalLinks.errors.systemInUse',
  },
  invalid_system_key: {
    message: 'Custom system keys must match custom:<slug> with lowercase letters, digits, or underscores',
    key: 'features/tickets:externalLinks.errors.invalidSystemKey',
  },
  system_label_required: {
    message: 'System label is required',
    key: 'features/tickets:externalLinks.errors.systemLabelRequired',
  },
};
