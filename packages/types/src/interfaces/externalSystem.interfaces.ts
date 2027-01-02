import type { TicketOriginDisplay } from './ticket.interfaces';

/**
 * External system registry and external-reference links.
 *
 * A ticket, a project, a project task, or a comment on either may hold many
 * structured references to records in external systems — the Discord thread it
 * was raised in, the GitHub issue it mirrors, the vendor case it references. Built-in systems are
 * declared in code; tenants may add their own under the `custom:<slug>`
 * namespace. See docs/plans/2026-09-13-ticket-external-system-link-plan.md.
 */

export const TICKET_LINK_ENTITY_TYPES = ['ticket', 'comment'] as const;
export type TicketLinkEntityType = (typeof TICKET_LINK_ENTITY_TYPES)[number];

export const TASK_LINK_ENTITY_TYPES = ['project_task', 'project_task_comment'] as const;
export type TaskLinkEntityType = (typeof TASK_LINK_ENTITY_TYPES)[number];

export const EXTERNAL_ENTITY_LINK_ENTITY_TYPES = [
  ...TICKET_LINK_ENTITY_TYPES,
  'project',
  ...TASK_LINK_ENTITY_TYPES,
] as const;
export type ExternalEntityLinkEntityType =
  (typeof EXTERNAL_ENTITY_LINK_ENTITY_TYPES)[number];

export type ExternalLinkOwnerColumn = 'ticket_id' | 'project_id' | 'task_id';

/**
 * The owner columns a link of each type carries; every other owner column is null. The CHECK in
 * server/migrations/20261230100000_external_links_project_task_owners.cjs states the same rule;
 * externalLinkOwnerRule.contract.test.ts keeps the two in step.
 */
export const EXTERNAL_LINK_OWNER_COLUMNS = {
  ticket: ['ticket_id'],
  comment: ['ticket_id'],
  project: ['project_id'],
  project_task: ['project_id', 'task_id'],
  project_task_comment: ['project_id', 'task_id'],
} as const satisfies Record<ExternalEntityLinkEntityType, readonly ExternalLinkOwnerColumn[]>;

export const EXTERNAL_LINK_RELATIONSHIPS = ['origin', 'mirror', 'reference'] as const;
export type ExternalLinkRelationship =
  (typeof EXTERNAL_LINK_RELATIONSHIPS)[number];

/**
 * Identity relationships: the Alga entity *is* that external record, so one record maps to at most one
 * entity per level across the tenant. Every other relationship (`reference`) is a citation, unique only
 * per entity. A record is identified by system, site (`realm`), parent and external id together, so the
 * same id on two sites is two records. The partial unique indexes in
 * server/migrations/20261229150000_external_link_identity_includes_realm.cjs express the same rule;
 * externalLinkUniquenessRule.contract.test.ts keeps the two in step.
 */
export const EXTERNAL_LINK_IDENTITY_RELATIONSHIPS = ['origin', 'mirror'] as const satisfies readonly ExternalLinkRelationship[];

/** Built-in keys are lowercase `[a-z0-9_]+`; tenant systems are `custom:<slug>`. */
export const BUILT_IN_EXTERNAL_SYSTEM_KEY_PATTERN = /^[a-z0-9_]+$/;
export const CUSTOM_EXTERNAL_SYSTEM_KEY_PREFIX = 'custom:';
export const CUSTOM_EXTERNAL_SYSTEM_KEY_PATTERN = /^custom:[a-z0-9_]+$/;

/**
 * Built-in system an importer records a migrated record's original identity
 * under: `realm` is the source system (the manifest's `source_system`) and
 * `external_id` is the number the source PSA showed a human. The source system
 * and account namespace in `external_parent_id` scope its unique identity.
 */
export const PSA_IMPORT_EXTERNAL_SYSTEM_KEY = 'psa_import';

export interface ExternalSystemActor {
  id?: string | null;
  handle?: string | null;
  display_name?: string | null;
  url?: string | null;
}

export interface ExternalSystemDefinition {
  /** Registry key: a built-in key or `custom:<slug>`. */
  key: string;
  label: string;
  /** Built-in label in the features/tickets namespace, when localized. */
  labelKey?: string;
  /** lucide icon export name; the UI resolves it to a component. */
  icon: string;
  /** `{realm}` and `{external_id}` placeholders. Absent requires a URL unless allowTextIdentity is set. */
  urlTemplate?: string;
  /**
   * Other addresses of the same records, recognised when reading the site from a URL; never rendered.
   * `{any}` stands for one path segment that does not identify the record (a title slug, a project).
   */
  alternateUrlTemplates?: readonly string[];
  /** Address of a project-level record (board, project). Project links use only this one, never `urlTemplate`. */
  projectUrlTemplate?: string;
  /** How many path segments a realm has, when fixed (`owner/repo` is 2). */
  realmPathSegments?: number;
  /** Retained identities can remain useful after the source system is retired. */
  allowTextIdentity?: boolean;
  /** Human label for the realm field, e.g. 'Repository', 'Server'. */
  realmLabel?: string;
  /** Built-in realm label in the features/tickets namespace. */
  realmLabelKey?: string;
  /** How an origin link for this system maps to the ticket origin badge. */
  originCategory: TicketOriginDisplay;
}

export const BUILT_IN_EXTERNAL_SYSTEMS: readonly ExternalSystemDefinition[] = [
  {
    key: 'discord',
    label: 'Discord',
    icon: 'MessagesSquare',
    urlTemplate: 'https://discord.com/channels/{realm}/{external_id}',
    realmPathSegments: 1,
    realmLabel: 'Server',
    originCategory: 'other',
  },
  {
    key: 'slack',
    label: 'Slack',
    icon: 'Hash',
    urlTemplate: 'https://{realm}.slack.com/archives/{external_id}',
    realmLabel: 'Workspace',
    originCategory: 'other',
  },
  {
    key: 'github',
    label: 'GitHub',
    icon: 'Github',
    urlTemplate: 'https://github.com/{realm}/issues/{external_id}',
    // Issues and pull requests share one number sequence per repository.
    alternateUrlTemplates: ['https://github.com/{realm}/pull/{external_id}'],
    realmPathSegments: 2,
    realmLabel: 'Repository',
    originCategory: 'other',
  },
  {
    key: 'jira',
    label: 'Jira',
    icon: 'SquareKanban',
    urlTemplate: 'https://{realm}/browse/{external_id}',
    realmLabel: 'Site',
    originCategory: 'other',
  },
  {
    // Card and board ids are global, so there is no site.
    key: 'trello',
    label: 'Trello',
    icon: 'SquareKanban',
    urlTemplate: 'https://trello.com/c/{external_id}',
    projectUrlTemplate: 'https://trello.com/b/{external_id}',
    originCategory: 'other',
  },
  {
    key: 'asana',
    label: 'Asana',
    icon: 'SquareKanban',
    urlTemplate: 'https://app.asana.com/1/{realm}/task/{external_id}',
    alternateUrlTemplates: ['https://app.asana.com/1/{realm}/project/{any}/task/{external_id}'],
    projectUrlTemplate: 'https://app.asana.com/1/{realm}/project/{external_id}',
    realmPathSegments: 1,
    realmLabel: 'Workspace',
    realmLabelKey: 'externalLinks.fields.workspace',
    originCategory: 'other',
  },
  {
    // No projectUrlTemplate: Linear documents no project address without its title slug.
    key: 'linear',
    label: 'Linear',
    icon: 'SquareKanban',
    urlTemplate: 'https://linear.app/{realm}/issue/{external_id}',
    alternateUrlTemplates: ['https://linear.app/{realm}/issue/{external_id}/{any}'],
    realmPathSegments: 1,
    realmLabel: 'Workspace',
    realmLabelKey: 'externalLinks.fields.workspace',
    originCategory: 'other',
  },
  {
    // No urlTemplate: Microsoft documents no work item address without the project, so an explicit URL is
    // required. Work item ids are unique per organization, so the project is not part of the site.
    key: 'azure_devops',
    label: 'Azure DevOps',
    icon: 'SquareKanban',
    alternateUrlTemplates: ['https://dev.azure.com/{realm}/{any}/_workitems/edit/{external_id}'],
    projectUrlTemplate: 'https://dev.azure.com/{realm}/{external_id}',
    realmPathSegments: 1,
    realmLabel: 'Organization',
    realmLabelKey: 'externalLinks.fields.organization',
    originCategory: 'other',
  },
  {
    key: 'email',
    label: 'Email',
    icon: 'Mail',
    originCategory: 'inbound_email',
  },
  {
    key: 'client_portal',
    label: 'Client Portal',
    icon: 'Globe',
    originCategory: 'client_portal',
  },
  {
    key: 'api',
    label: 'API',
    icon: 'Plug',
    originCategory: 'api',
  },
  {
    // No urlTemplate: each tenant runs its own Hudu host, so an explicit absolute URL is required.
    key: 'hudu',
    label: 'Hudu',
    icon: 'BookOpen',
    originCategory: 'other',
  },
  {
    // No urlTemplate: a migrated ticket's old number is a label, not a
    // reachable address — the source PSA is usually switched off by then.
    key: PSA_IMPORT_EXTERNAL_SYSTEM_KEY,
    allowTextIdentity: true,
    label: 'Previous PSA',
    labelKey: 'externalLinks.previousPsa',
    icon: 'ArrowLeftRight',
    realmLabel: 'Source system',
    realmLabelKey: 'externalLinks.fields.sourceSystem',
    originCategory: 'import',
  },
  {
    key: 'generic',
    label: 'External Reference',
    icon: 'Link',
    originCategory: 'other',
  },
] as const;

export interface ITenantExternalSystem {
  tenant?: string;
  /** Must match `custom:[a-z0-9_]+` and must not collide with a built-in key. */
  key: string;
  label: string;
  url_template: string | null;
  created_at?: string;
  updated_at?: string;
}

/** Deliberately excludes internal link identifiers, actor data, and metadata. */
export interface PortalTicketExternalLink {
  label: string;
  labelKey?: string;
  /** The record as shown after a translated label; carries the site when two shared links differ only by it. */
  externalId?: string;
  url: string | null;
}

export interface IExternalEntityLink {
  /** Missing legacy values are private. */
  portal_visible?: boolean;
  tenant?: string;
  link_id?: string;
  entity_type: ExternalEntityLinkEntityType;
  /** Id of the ticket, project, task or comment the link describes. */
  entity_id: string;
  /** Owner columns, set per EXTERNAL_LINK_OWNER_COLUMNS and denormalized for comment links. */
  ticket_id: string | null;
  project_id?: string | null;
  task_id?: string | null;
  /** Registry key: built-in or `custom:<slug>`. */
  system: string;
  external_id: string;
  /** For comment links, the external id of the parent record (thread / issue). */
  external_parent_id?: string | null;
  realm?: string | null;
  /** Explicit link-out; overrides the system's urlTemplate when present. */
  url?: string | null;
  /** Human title for a citation (e.g. a knowledge-base article name). */
  title?: string | null;
  relationship: ExternalLinkRelationship;
  actor?: ExternalSystemActor | null;
  external_status?: string | null;
  external_updated_at?: string | null;
  last_synced_at?: string | null;
  metadata?: Record<string, unknown> | null;
  created_by?: string | null;
  created_at?: string;
  updated_at?: string;
}

/** A link owned by a ticket: on the ticket itself or on one of its comments. */
export interface ITicketExternalEntityLink extends IExternalEntityLink {
  entity_type: TicketLinkEntityType;
  ticket_id: string;
}
