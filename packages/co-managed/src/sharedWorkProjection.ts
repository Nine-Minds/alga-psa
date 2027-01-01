import { PROJECT_TASK_STATUS_ALIASES, projectFamilyCollectionNames, projectFamilyFieldNames } from '@alga-psa/types';
import {
  PHASE_NAME_ALIASES,
  PROJECT_CLIENT_IDENTITY_FIELDS,
  TASK_RESOURCE_ALIASES,
  isResourceHidden,
} from '@alga-psa/authorization/recordProjection';
import { isCoManagedReadFieldHidden, withCoManagedRedactionError } from './sharedWorkRedaction';
import { CoManagedSharedWorkError } from './sharedWorkIdentity';
import { coManagedConversationAuthorSources, coManagedConversationBodySources } from './conversationPolicy';

/** Alias lists a reader's redactions are matched against, one per display name. Single source for the project list, task list and assigned-task queue. */
/** The whole customer task resource; a reader who has either hidden may not read or write the task at all. */
export const CO_MANAGED_TASK_RESOURCE_ALIASES = TASK_RESOURCE_ALIASES;
/** Whole-resource entries only (`*`, `fields`, exactly `tasks`/`project_tasks`, optionally `fields.`-prefixed); a nested path such as `project_tasks.task_name` is a per-field redaction and must not match. */
export const isCoManagedTaskResourceHidden = (redactedFields: readonly string[]): boolean => redactedFields.some(field => {
  if (typeof field !== 'string') throw new CoManagedSharedWorkError();
  return field === '*' || field === 'fields' || (CO_MANAGED_TASK_RESOURCE_ALIASES as readonly string[]).includes(field.startsWith('fields.') ? field.slice(7) : field);
});
// One shared alias table names the task fields; the camel-case display names are the only local additions.
export const CO_MANAGED_TASK_NAME_ALIASES: readonly string[] = [...new Set([
  'taskName', 'values.taskName', 'values.task_name', ...projectFamilyFieldNames('project_tasks', 'task_name'),
])];
export const CO_MANAGED_PROJECT_NAME_ALIASES = ['project_name', 'projectName', 'values.project_name', 'values.projectName', 'projects.project_name', 'project', 'project_id'] as const;
export const CO_MANAGED_ORGANIZATION_NAME_ALIASES = expandCoManagedPolicyAliases([
  'client_name', 'customerName', 'clientName', 'tenants.client_name', 'clients.client_name', 'organization_name',
  'organizationName', 'tenants', 'organizations.organization_name', 'project_tasks.organization_name',
  'co_managed_project_task_references.organization_name',
], ['values']);
/** The assignee display name; same aliases the ticket assignment surface uses for the assignee (users/teams are its sources). */
export const CO_MANAGED_ASSIGNEE_NAME_ALIASES = ['assignee_name', 'assigneeName', 'values.assignee_name', 'values.assigneeName', 'assignee', 'users', 'users.first_name', 'users.last_name', 'users.email', 'teams', 'teams.team_name'] as const;
/** Presence, identity and names derived from a co-managed assignment share one disclosure dependency. */
export const CO_MANAGED_ASSIGNMENT_ALIASES = [...CO_MANAGED_ASSIGNEE_NAME_ALIASES, 'assigned_to', 'assigned_team_id', 'msp_assignment', 'mspAssignment', 'work', 'co_management_ticket_work', 'co_managed_ticket_references'] as const;
/** Match canonical field aliases consistently for bundle payloads and resource-qualified ticket reads. */
export function expandCoManagedPolicyAliases(aliases: readonly string[], namespaces: readonly string[] = ['values', 'tickets']): string[] {
  return [...new Set(aliases.flatMap(alias => [alias, ...namespaces.filter(namespace => !alias.startsWith(`${namespace}.`)).map(namespace => `${namespace}.${alias}`)]))];
}
/** Names attached to history entries are derived from the acting staff user, not from the changed task field. */
export const CO_MANAGED_ACTOR_NAME_ALIASES = ['actor_display_name', 'values.actor_display_name', 'actorDisplayName', 'values.actorDisplayName', 'author_name', 'authorName', 'user_name', 'users'] as const;
/** History organization labels are cached from the acting staff member's organization. */
export const CO_MANAGED_ACTOR_ORGANIZATION_NAME_ALIASES = ['actor_organization_name', 'values.actor_organization_name', 'actorOrganizationName', 'values.actorOrganizationName', 'actor_organization', 'actorOrganization', ...CO_MANAGED_ORGANIZATION_NAME_ALIASES] as const;

/** One dependency registry for task snapshots, live values, assignment metadata and history. */
const CO_MANAGED_TASK_FIELD_SOURCES: Record<string, readonly string[]> = {
  // Whole-resource aliases must not make a nested redaction hide sibling fields.
  task_name: [...CO_MANAGED_TASK_NAME_ALIASES.filter(alias => !(CO_MANAGED_TASK_RESOURCE_ALIASES as readonly string[]).includes(alias)), 'tasks.task_name'],
  project_name: CO_MANAGED_PROJECT_NAME_ALIASES,
  organization_name: CO_MANAGED_ORGANIZATION_NAME_ALIASES,
  assignee_name: CO_MANAGED_ASSIGNEE_NAME_ALIASES,
  actor_display_name: CO_MANAGED_ACTOR_NAME_ALIASES,
  actor_organization_name: CO_MANAGED_ACTOR_ORGANIZATION_NAME_ALIASES,
  project_status_mapping_id: ['status', 'selectedStatus', 'status_id', 'status_name', 'project_status_mappings', 'statuses', 'standard_statuses', 'custom_name', 'standard_status_id'],
};

/** Expand fields emitted as part of a task through its storage and response namespaces.
 * Do not use this for project admission: a whole-task redaction matches these paths too. */
export function coManagedTaskFieldAliases(field: string): readonly string[] {
  return expandCoManagedPolicyAliases([
    ...projectFamilyFieldNames('project_tasks', field),
    ...coManagedEditFieldPaths(field),
    ...(Object.hasOwn(CO_MANAGED_TASK_FIELD_SOURCES, field) ? CO_MANAGED_TASK_FIELD_SOURCES[field] : []),
    ...(Object.hasOwn(CO_MANAGED_AUDIT_DERIVED_ALIASES, field) ? CO_MANAGED_AUDIT_DERIVED_ALIASES[field] : []),
  ], ['values', 'project_tasks', 'co_managed_project_task_references']);
}
/** Project labels remain visible when only the task resource is hidden. Explicit qualified
 * organization-name policies still apply, including the historical reference-snapshot aliases. */
export function isCoManagedProjectOrganizationNameHidden(redactedFields: readonly string[]): boolean {
  const projectRedactions = redactedFields.filter(field => ![
    'tasks', 'project_tasks', 'tasks.*', 'project_tasks.*',
    'fields.tasks', 'fields.project_tasks', 'fields.tasks.*', 'fields.project_tasks.*',
  ].includes(field));
  return isCoManagedReadFieldHidden(projectRedactions, [
    ...coManagedTaskFieldAliases('organization_name'),
    ...expandCoManagedPolicyAliases(PROJECT_CLIENT_IDENTITY_FIELDS, ['values', 'projects', 'project']),
  ]);
}

/** Canonical sources for task fields, shared by read projection and write admission.
 * Status is derived from a mapping and either a custom or standard status. */
const TASK_FIELD_DERIVED_SOURCES: Readonly<Record<string, readonly string[]>> = {
  project_status_mapping_id: PROJECT_TASK_STATUS_ALIASES,
};
export function coManagedEditFieldPaths(field: string): string[] {
  return [field, `values.${field}`, `tasks.${field}`, `project_tasks.${field}`,
    ...(Object.hasOwn(TASK_FIELD_DERIVED_SOURCES, field) ? TASK_FIELD_DERIVED_SOURCES[field] : [])];
}
/** Reader aliases for stored values whose source is represented by a derived display field. */
export const CO_MANAGED_STORED_FIELD_ALIASES: Record<string, readonly string[]> = {
  msp_assignee: CO_MANAGED_ASSIGNEE_NAME_ALIASES,
  project_status_mapping_id: PROJECT_TASK_STATUS_ALIASES,
};

export const CO_MANAGED_ORGANIZATION_NAME_FIELD_NAMES = CO_MANAGED_ORGANIZATION_NAME_ALIASES;

export const CO_MANAGED_PHASE_NAME_ALIASES = PHASE_NAME_ALIASES;

const CO_MANAGED_NOTIFICATION_CONVERSATION_ALIASES = [...coManagedConversationBodySources, 'comments', 'comment', 'comment_content', 'comments.content', 'comment_threads', 'ticket_conversation'] as const;
const CO_MANAGED_NOTIFICATION_AUTHOR_ALIASES = [...coManagedConversationAuthorSources, 'actor_organization_name', 'organization_name', 'author_name', 'comments.author'] as const;
/** Source aliases belong to the value, so every composite inherits the same redactions. */
export const CO_MANAGED_TICKET_SUBCATEGORY_ALIASES = ['subcategory', 'subcategory_id', 'subcategory_name', 'tickets.subcategory_id', 'subcategories'] as const;

const CO_MANAGED_NOTIFICATION_SOURCES = {
  ticketTitle: ['title', 'ticket_title', 'tickets.title', 'ticket.title', 'tickets'],
  ticketNumber: ['ticket_number', 'tickets.ticket_number', 'tickets'],
  requesterName: ['requester', 'requester_name', 'contact_name', 'contacts', 'tickets.contact_name_id'],
  requesterEmail: ['requester', 'requester_email', 'contact_email', 'contacts', 'tickets.contact_name_id'],
  requesterPhone: ['requester', 'requester_phone', 'contact_phone', 'contacts', 'tickets.contact_name_id'],
  assignedToName: ['assigned_to', 'assigned_to_name', 'tickets.assigned_to', 'tickets.assigned_team_id', ...CO_MANAGED_ASSIGNEE_NAME_ALIASES],
  assignedToEmail: ['assigned_to_email', 'assignee_email', 'assignee', 'assigned_to', 'users', 'teams', 'tickets.assigned_to', 'tickets.assigned_team_id'],
  clientName: CO_MANAGED_ORGANIZATION_NAME_ALIASES,
  locationSummary: ['location', 'location_name', 'locations', 'address_line1', 'address_line2', 'city', 'state_province', 'postal_code', 'country_code', ...CO_MANAGED_ORGANIZATION_NAME_ALIASES],
  // Interactive conversation reads hide the whole author reference when any author source is hidden.
  actorName: [...CO_MANAGED_NOTIFICATION_AUTHOR_ALIASES, 'assigned_to', 'assigned_to_name', ...CO_MANAGED_ASSIGNEE_NAME_ALIASES],
  authorName: CO_MANAGED_NOTIFICATION_AUTHOR_ALIASES,
  actorOrganization: [...CO_MANAGED_NOTIFICATION_AUTHOR_ALIASES, ...CO_MANAGED_ACTOR_ORGANIZATION_NAME_ALIASES],
  priority: ['priority', 'priority_id', 'priority_name', 'tickets.priority_id', 'priorities'],
  status: ['status', 'status_id', 'status_name', 'tickets.status_id', 'statuses'],
  board: ['board', 'board_id', 'board_name', 'tickets.board_id', 'boards'],
  category: ['category', 'categories', 'category_id', 'category_name', 'tickets.category_id'],
  subcategory: CO_MANAGED_TICKET_SUBCATEGORY_ALIASES,
  ticketUrl: ['tickets', 'ticket_id', 'tickets.ticket_id'],
  description: ['description', 'tickets.description', 'ticket_description', 'attributes.description', 'tickets.attributes.description'],
} as const;
const CO_MANAGED_NOTIFICATION_SNAPSHOT_SPEC = {
  ...CO_MANAGED_NOTIFICATION_SOURCES,
  requesterContact: [...CO_MANAGED_NOTIFICATION_SOURCES.requesterEmail, ...CO_MANAGED_NOTIFICATION_SOURCES.requesterPhone],
  requesterDetails: [...CO_MANAGED_NOTIFICATION_SOURCES.requesterName, ...CO_MANAGED_NOTIFICATION_SOURCES.requesterEmail, ...CO_MANAGED_NOTIFICATION_SOURCES.requesterPhone],
  assignedDetails: [...CO_MANAGED_NOTIFICATION_SOURCES.assignedToName, ...CO_MANAGED_NOTIFICATION_SOURCES.assignedToEmail],
  categoryDetails: [...CO_MANAGED_NOTIFICATION_SOURCES.category, ...CO_MANAGED_NOTIFICATION_SOURCES.subcategory],
  metaLine: [...CO_MANAGED_NOTIFICATION_SOURCES.ticketNumber, ...CO_MANAGED_NOTIFICATION_SOURCES.priority, ...CO_MANAGED_NOTIFICATION_SOURCES.status],
  priorityColor: CO_MANAGED_NOTIFICATION_SOURCES.priority,
  commentContent: CO_MANAGED_NOTIFICATION_CONVERSATION_ALIASES,
  commentPreview: CO_MANAGED_NOTIFICATION_CONVERSATION_ALIASES,
  commentHtml: CO_MANAGED_NOTIFICATION_CONVERSATION_ALIASES,
  commentRawContent: CO_MANAGED_NOTIFICATION_CONVERSATION_ALIASES,
} as const;

/** Canonical notification projection shared by routing and comment delivery adapters. */
export function projectCoManagedNotificationSnapshot<Row extends object>(redactedFields: readonly string[], row: Row) {
  const snapshot = maskCoManagedSnapshot(redactedFields, row, CO_MANAGED_NOTIFICATION_SNAPSHOT_SPEC);
  return { ...snapshot, conversationSuppressed: isCoManagedReadFieldHidden(redactedFields, CO_MANAGED_NOTIFICATION_CONVERSATION_ALIASES) };
}

/**
 * Where one searchable kind's fields come from: the aliases that hide the whole resource, its title, its description and the
 * identifiers that locate it. Project search masks from these, so search, queues and editors hide the same canonical value.
 */
export interface CoManagedFieldSource {
  readonly resource: readonly string[]; readonly title: readonly string[];
  readonly description: readonly string[]; readonly identifier: readonly string[];
}
/** How every searchable kind refers to its project; hiding the reference hides the row. */
const PROJECT_REFERENCE_ALIASES = ['project', 'projectId', 'project_id', 'projects.project_id'] as const;
export const CO_MANAGED_PROJECT_FIELD_SOURCE: CoManagedFieldSource = {
  resource: ['projects'], title: CO_MANAGED_PROJECT_NAME_ALIASES, description: ['description', 'values.description', 'projects.description'],
  identifier: ['project_id', 'projects.project_id', ...PROJECT_REFERENCE_ALIASES],
};
export const CO_MANAGED_PHASE_FIELD_SOURCE: CoManagedFieldSource = {
  resource: ['project_phases'], title: CO_MANAGED_PHASE_NAME_ALIASES, description: ['description', 'values.description', 'project_phases.description'],
  identifier: ['phase_id', 'phaseId', 'project_phases.phase_id', ...PROJECT_REFERENCE_ALIASES],
};
export const CO_MANAGED_TASK_FIELD_SOURCE: CoManagedFieldSource = {
  resource: projectFamilyCollectionNames('project_tasks'), title: CO_MANAGED_TASK_NAME_ALIASES, description: projectFamilyFieldNames('project_tasks', 'description'),
  identifier: ['taskId', ...projectFamilyFieldNames('project_tasks', 'task_id'), ...PROJECT_REFERENCE_ALIASES],
};

/**
 * True when a redaction names the whole resource itself (or everything). Unlike `isCoManagedReadFieldHidden` this does not
 * treat `tasks.description` as hiding `tasks`: a field-level redaction must not drop the resource.
 */
export function isCoManagedResourceHidden(redactions: readonly string[], resource: readonly string[]): boolean {
  return withCoManagedRedactionError(() => isResourceHidden(redactions, resource));
}

/**
 * Audit fields that carry a DERIVED display value: hiding the derived value's source hides the field too. A future audit
 * field that embeds a display name gets an entry here, not a special case in the reader.
 */
export const CO_MANAGED_AUDIT_DERIVED_ALIASES = CO_MANAGED_STORED_FIELD_ALIASES;

/** Every alias a reader's redactions are matched against for one audit `changed_data` field. */
export function coManagedAuditFieldAliases(field: string): readonly string[] {
  return coManagedTaskFieldAliases(field);
}

/**
 * Applies the reader's redactions to an audit `changed_data` record. A hidden change is OMITTED, never nulled: a null in a
 * change record reads as "set to nothing", which would be a lie.
 */
export function projectCoManagedChanges(redactedFields: readonly string[], changedData: Record<string, unknown> | null | undefined,
  aliasesFor = coManagedAuditFieldAliases): Record<string, unknown> {
  return Object.fromEntries(Object.entries(changedData ?? {}).filter(([field]) => !isCoManagedReadFieldHidden(redactedFields, aliasesFor(field))));
}

/** Hide cached audit author labels under the reader's CURRENT policy, retaining the history header shape. */
export function projectCoManagedActorAttribution(redactedFields: readonly string[], details: Record<string, unknown> | null | undefined): {
  authorName: string;
  organizationName: string;
} {
  const projected = maskCoManagedSnapshot(redactedFields, {
    authorName: typeof details?.actor_display_name === 'string' ? details.actor_display_name : '',
    organizationName: typeof details?.actor_organization_name === 'string' ? details.actor_organization_name : '',
  }, {
    authorName: coManagedTaskFieldAliases('actor_display_name'),
    organizationName: coManagedTaskFieldAliases('actor_organization_name'),
  });
  return { authorName: projected.authorName ?? '', organizationName: projected.organizationName ?? '' };
}

/** Conversation attribution can disclose an author without disclosing their organization. */
export function projectCoManagedConversationAuthor<Author extends { organizationName: string | null }>(
  redactedFields: readonly string[], author: Author,
) {
  return maskCoManagedSnapshot(redactedFields, author, { organizationName: CO_MANAGED_ACTOR_ORGANIZATION_NAME_ALIASES });
}

export type CoManagedSnapshotSpec<Row> = { [Field in keyof Row]?: readonly string[] };
export type CoManagedMaskedSnapshot<Row, Spec> = { [Field in keyof Row]: Field extends keyof Spec ? Row[Field] | null : Row[Field] };

export interface CoManagedFieldDescriptor {
  readonly field: string;
  readonly sources: readonly string[];
  readonly dependsOn?: readonly CoManagedFieldDescriptor[];
  readonly required?: boolean;
}

export function coManagedFieldAliases(descriptor: CoManagedFieldDescriptor): readonly string[] {
  return [descriptor.field, `values.${descriptor.field}`, ...descriptor.sources,
    ...(descriptor.dependsOn ?? []).flatMap(coManagedFieldAliases)];
}

type RowFields<Row> = Partial<Record<keyof Row, CoManagedFieldDescriptor>>;

/** Required identifiers and resource redactions suppress the row. Other hidden values are null. */
export function projectCoManagedRow<Row extends object, Fields extends RowFields<Row>>(
  redactedFields: readonly string[], fields: Fields, row: Row, resources: readonly string[] = [],
): CoManagedMaskedSnapshot<Row, Fields> | null {
  if (resources.length && isCoManagedResourceHidden(redactedFields, resources)) return null;
  const masked: Record<string, unknown> = { ...(row as Record<string, unknown>) };
  for (const [output, descriptor] of Object.entries(fields as Record<string, CoManagedFieldDescriptor | undefined>)) {
    if (!descriptor || !Object.hasOwn(row, output)) continue;
    if (!isCoManagedReadFieldHidden(redactedFields, [output, `values.${output}`, ...coManagedFieldAliases(descriptor)])) continue;
    if (descriptor.required) return null;
    masked[output] = null;
  }
  return masked as CoManagedMaskedSnapshot<Row, Fields>;
}

/** Stored snapshots retain their shape under the reader's current policy. */
export function maskCoManagedSnapshot<Row extends object, Spec extends CoManagedSnapshotSpec<Row>>(
  redactedFields: readonly string[], row: Row, spec: Spec): CoManagedMaskedSnapshot<Row, Spec> {
  const fields = Object.fromEntries(Object.entries(spec).filter(([, sources]) => sources !== undefined).map(([field, sources]) => [field, { field, sources }])) as RowFields<Row>;
  // Empty resource set: even blanket redactions null the fields instead of dropping the snapshot.
  return projectCoManagedRow(redactedFields, fields, row) as CoManagedMaskedSnapshot<Row, Spec>;
}
