import {
  ASSET_RECORD_SOURCE,
  PROJECT_RESOURCE_ALIASES,
  PROJECT_IDENTITY_ALIASES,
  TICKET_IDENTITY_ALIASES,
  QUOTE_IDENTITY_ALIASES,
  PHASE_NAME_ALIASES,
  PROJECT_NAME_ALIASES,
  TASK_NAME_ALIASES,
  TASK_RESOURCE_ALIASES,
  createRecordProjectionPolicy,
  recordFieldAliases,
  type RedactableRecordSource,
  type RecordFieldReference,
} from './recordProjection';

/** Co-managed aliases are declared here as projection vocabulary so authorization stays below domain packages. */
const CO_MANAGED_ASSIGNEE_NAME_ALIASES = ['assignee_name', 'values.assignee_name', 'assignee', 'users', 'teams'] as const;
interface CoManagedFieldSource {
  readonly resource: readonly string[];
  readonly title: readonly string[];
  readonly description: readonly string[];
  readonly identifier: readonly string[];
}
const CO_MANAGED_PROJECT_FIELD_SOURCE: CoManagedFieldSource = {
  resource: PROJECT_RESOURCE_ALIASES,
  title: PROJECT_NAME_ALIASES,
  description: ['description', 'values.description', 'projects.description'],
  identifier: PROJECT_IDENTITY_ALIASES,
};
const CO_MANAGED_PHASE_FIELD_SOURCE: CoManagedFieldSource = {
  resource: ['project_phases'],
  title: PHASE_NAME_ALIASES,
  description: ['description', 'values.description', 'project_phases.description'],
  identifier: ['phase_id', 'project_phases.phase_id', 'project', 'projectId', 'project_id', 'projects.project_id'],
};
const CO_MANAGED_TASK_FIELD_SOURCE: CoManagedFieldSource = {
  resource: TASK_RESOURCE_ALIASES,
  title: TASK_NAME_ALIASES,
  description: ['description', 'values.description', 'project_tasks.description', 'tasks.description'],
  identifier: ['task_id', 'taskId', 'project_tasks.task_id', 'tasks.task_id', 'project', 'projectId', 'project_id', 'projects.project_id'],
};
const ids = (...names: string[]) => names;
const quoteItemSources = (...fields: string[]) => fields.flatMap(field => [field, `quote_items.${field}`]);


export function recordSourceFromCoManaged(
  source: CoManagedFieldSource,
  columns: { title?: string; description?: string },
  rest: Pick<RedactableRecordSource, 'derived'> & Partial<Pick<RedactableRecordSource, 'fields' | 'children'>>,
): RedactableRecordSource {
  // Resource and identifier aliases (`projects`, `project_id`, ...) hide the WHOLE row here (suppression). Left in a
  // field's list they would also match every sibling path (`projects.description` => `projects`), so a field-level
  // redaction would wrongly take the title with it.
  const wholeRow = new Set([...source.resource, ...source.identifier]);
  const fieldOnly = (aliases: readonly string[]) => aliases.filter(alias => !wholeRow.has(alias));
  return {
    resource: source.resource,
    identifier: source.identifier,
    fields: {
      ...(columns.title ? { [columns.title]: fieldOnly(source.title) } : {}),
      ...(columns.description ? { [columns.description]: fieldOnly(source.description) } : {}),
      ...rest.fields,
    },
    derived: rest.derived,
    children: rest.children,
  };
}

export const PROJECT_TASK_CHECKLIST_ITEM_SOURCE: RedactableRecordSource = {
  resource: ['task_checklist_items'],
  identifier: ids('checklist_item_id', 'task_checklist_items.checklist_item_id'),
  fields: {},
  derived: {},
};

/** The task comment index body comes from Markdown or falls back to the legacy note. */
export const PROJECT_TASK_COMMENT_SEARCH_SOURCE: RedactableRecordSource = {
  resource: ['project_task_comments'],
  identifier: ids('task_comment_id', 'project_task_comments.task_comment_id'),
  fields: {},
  derived: { body: ids('note', 'markdown_content') },
};

/** Project phases use the shared canonical source aliases for description and parent/project identifiers. */
export const PROJECT_PHASE_RECORD_SOURCE: RedactableRecordSource = recordSourceFromCoManaged(
  CO_MANAGED_PHASE_FIELD_SOURCE, { title: 'phase_name', description: 'description' }, {
    derived: { project_name: ['project_id', 'projects', 'projects.project_name'] },
  },
);

export const PROJECT_STATUS_MAPPING_SOURCE: RedactableRecordSource = {
  resource: ['project_status_mappings'],
  identifier: ids('mapping_id', 'project_status_mapping_id', 'project_status_mappings.project_status_mapping_id'),
  fields: {},
  derived: {
    status_name: ids('custom_name', 'status_id', 'statuses', 'statuses.name', 'status', 'status.name', 'standard_status_id', 'standard_statuses', 'standard_statuses.name', 'standard_status', 'standard_status.name'),
    name: ids('status_name', 'custom_name', 'status_id', 'statuses', 'statuses.name', 'status', 'status.name', 'standard_status_id', 'standard_statuses', 'standard_statuses.name', 'standard_status', 'standard_status.name'),
    is_closed: ids('status_id', 'statuses', 'statuses.is_closed', 'status', 'status.is_closed', 'standard_status_id', 'standard_statuses', 'standard_statuses.is_closed', 'standard_status', 'standard_status.is_closed'),
  },
};

const PROJECT_TASK_SERVICE_DEPENDENCIES: readonly (string | RecordFieldReference)[] = [
  'service_id', 'phase_id', 'project_id', 'projects.service_id',
  { source: PROJECT_PHASE_RECORD_SOURCE, field: 'service_id' },
];

/** Project task responses retain task column and relationship aliases across project-scoped endpoints. */
export const PROJECT_TASK_RECORD_SOURCE: RedactableRecordSource = recordSourceFromCoManaged(
  CO_MANAGED_TASK_FIELD_SOURCE, { title: 'task_name', description: 'description' }, {
    derived: {
      assigned_user_name: ids('assigned_to', 'users', 'users.first_name', 'users.last_name'),
      status_name: ['project_status_mapping_id', { source: PROJECT_STATUS_MAPPING_SOURCE, field: 'status_name' }],
      is_closed: ['project_status_mapping_id', { source: PROJECT_STATUS_MAPPING_SOURCE, field: 'is_closed' }],
      phase_name: ['phase_id', { source: PROJECT_PHASE_RECORD_SOURCE, field: 'phase_name' }],
      project_name: ids('project_id', 'projects', 'projects.project_name'),
      client_id: ids('project_id', 'projects.client_id'),
      effective_service_id: PROJECT_TASK_SERVICE_DEPENDENCIES,
      service_source: PROJECT_TASK_SERVICE_DEPENDENCIES,
      service_name: [...PROJECT_TASK_SERVICE_DEPENDENCIES, 'service_catalog', 'service_catalog.service_name'],
    },
    children: { checklist_items: PROJECT_TASK_CHECKLIST_ITEM_SOURCE },
  });

/** A link row is the same record whatever it is on: a ticket, a project or a project task. */
const EXTERNAL_LINK_SOURCE: RedactableRecordSource = {
  resource: ['external_entity_links'],
  identifier: ids('link_id', 'external_entity_links.link_id', 'values.external_entity_links.link_id'),
  fields: {},
  derived: {
    // These values are rendered from the external system definition and link identifiers, not independent fields.
    url: ids('system', 'external_id', 'external_parent_id', 'realm', 'tenant_external_systems'),
    display: ids('system', 'external_id', 'external_parent_id', 'realm', 'tenant_external_systems'),
    actor: ids('actor_id', 'users'),
  },
};

export const PROJECT_EXTERNAL_LINK_SOURCE: RedactableRecordSource = EXTERNAL_LINK_SOURCE;

export const PROJECT_RECORD_SOURCE: RedactableRecordSource = recordSourceFromCoManaged(
  CO_MANAGED_PROJECT_FIELD_SOURCE, { title: 'project_name', description: 'description' }, {
    derived: {
      status_name: ids('status', 'statuses'),
      is_closed: ids('status', 'statuses', 'statuses.is_closed'),
      completion_timestamps: ids('is_closed'),
      client_name: ids('client_id', 'clients', 'clients.client_id', 'clients.client_name'),
      contact_name: ids('contact_name_id', 'contacts', 'contacts.full_name'),
      assigned_user_name: [...CO_MANAGED_ASSIGNEE_NAME_ALIASES, 'assigned_to'],
    },
    children: {
      tasks: PROJECT_TASK_RECORD_SOURCE,
      phases: PROJECT_PHASE_RECORD_SOURCE,
      status_mappings: PROJECT_STATUS_MAPPING_SOURCE,
      external_links: PROJECT_EXTERNAL_LINK_SOURCE,
    },
  });

/** An external-link lookup is another project or task representation with one detached link. */
export const PROJECT_EXTERNAL_LINK_LOOKUP_SOURCE: RedactableRecordSource = {
  ...PROJECT_RECORD_SOURCE,
  policySource: PROJECT_RECORD_SOURCE,
  children: { link: PROJECT_EXTERNAL_LINK_SOURCE },
};
export const PROJECT_TASK_EXTERNAL_LINK_LOOKUP_SOURCE: RedactableRecordSource = {
  ...PROJECT_TASK_RECORD_SOURCE,
  policySource: PROJECT_TASK_RECORD_SOURCE,
  children: { link: PROJECT_EXTERNAL_LINK_SOURCE },
};

/** Whether a reader of a project may see, or search by, the external links of the project and its tasks. */
export function areProjectExternalLinksReadable(redactions: readonly string[]): boolean {
  return createRecordProjectionPolicy(redactions, PROJECT_RECORD_SOURCE).readable('external_links.external_id', PROJECT_RECORD_SOURCE);
}

/**
 * The ticket-side link endpoint returns a flattened row assembled from project,
 * phase, task and task-status records. Keep those copied values attached to
 * their owning descriptors so the retained project policy can redact or
 * suppress each source independently.
 */
export const TICKET_PROJECT_LINK_SOURCE: RedactableRecordSource = {
  policySource: PROJECT_RECORD_SOURCE,
  resource: ['project_ticket_links'],
  identifier: ids('link_id', 'project_ticket_links.link_id'),
  fields: {},
  derived: {
    project_id: [{ source: PROJECT_RECORD_SOURCE, field: 'project_id' }],
    project_name: ['project_id', { source: PROJECT_RECORD_SOURCE, field: 'project_name' }],
    project_number: ['project_id', { source: PROJECT_RECORD_SOURCE, field: 'project_number' }],
    phase_id: [{ source: PROJECT_PHASE_RECORD_SOURCE, field: 'phase_id' }],
    phase_name: ['phase_id', { source: PROJECT_PHASE_RECORD_SOURCE, field: 'phase_name' }],
    task_id: [{ source: PROJECT_TASK_RECORD_SOURCE, field: 'task_id' }],
    task_name: ['task_id', { source: PROJECT_TASK_RECORD_SOURCE, field: 'task_name' }],
    project_status_mapping_id: [
      'task_id',
      { source: PROJECT_TASK_RECORD_SOURCE, field: 'project_status_mapping_id' },
      { source: PROJECT_STATUS_MAPPING_SOURCE, field: 'project_status_mapping_id' },
    ],
    status_name: [
      'task_id',
      { source: PROJECT_TASK_RECORD_SOURCE, field: 'project_status_mapping_id' },
      { source: PROJECT_STATUS_MAPPING_SOURCE, field: 'status_name' },
    ],
    is_closed: [
      'task_id',
      { source: PROJECT_TASK_RECORD_SOURCE, field: 'project_status_mapping_id' },
      { source: PROJECT_STATUS_MAPPING_SOURCE, field: 'is_closed' },
    ],
    task_updated_at: ['task_id', { source: PROJECT_TASK_RECORD_SOURCE, field: 'updated_at' }],
  },
};

export const TICKET_DOCUMENT_SOURCE: RedactableRecordSource = {
  resource: ['documents', 'document_associations'],
  identifier: ids(
    'document_id', 'documents.document_id',
    'document_associations.document_id', 'association_id', 'document_associations.association_id',
  ),
  fields: {},
  derived: {
    created_by_full_name: ids('created_by', 'users', 'users.first_name', 'users.last_name'),
    association_created_at: ids('document_associations.created_at'),
    type_name: ids(
      'type_id', 'documents.type_id', 'document_types', 'document_types.type_id', 'document_types.type_name',
      'shared_type_id', 'documents.shared_type_id', 'shared_document_types', 'shared_document_types.type_id',
      'shared_document_types.type_name',
    ),
    type_icon: ids(
      'type_id', 'documents.type_id', 'document_types', 'document_types.type_id', 'document_types.icon',
      'shared_type_id', 'documents.shared_type_id', 'shared_document_types', 'shared_document_types.type_id',
      'shared_document_types.icon',
    ),
  },
};

/** Storage metadata is another representation of the document, including the storage fallback fields. */
export const TICKET_DOCUMENT_DOWNLOAD_SOURCE: RedactableRecordSource = {
  policySource: TICKET_DOCUMENT_SOURCE,
  resource: [...TICKET_DOCUMENT_SOURCE.resource, 'external_files'],
  identifier: TICKET_DOCUMENT_SOURCE.identifier,
  fields: {
    fileName: ids('document_name', 'file_id', 'external_files.file_id', 'external_files.original_name'),
    mimeType: ids('mime_type', 'file_id', 'external_files.file_id', 'external_files.mime_type'),
  },
  derived: {},
};

function ticketDocumentVariantSource(fileIdField: string): RedactableRecordSource {
  return {
    ...TICKET_DOCUMENT_DOWNLOAD_SOURCE,
    fields: {
      fileId: ids(fileIdField, 'file_id', 'external_files.file_id'),
      mimeType: ids('mime_type', 'fileId', 'external_files.mime_type'),
    },
  };
}

export const TICKET_DOCUMENT_VARIANT_SOURCES = {
  thumbnail: ticketDocumentVariantSource('thumbnail_file_id'),
  preview: ticketDocumentVariantSource('preview_file_id'),
} as const;

/** Detached ticket comments retain the comment row's source, including rendered text derived from `note`. */
export const TICKET_COMMENT_SOURCE: RedactableRecordSource = {
  resource: ['comments'],
  identifier: ids('comment_id', 'comments.comment_id'),
  fields: {
    user_id: ids('created_by'),
    contact_id: ids('author_contact_id'),
  },
  derived: {
    comment_text: ids('note', 'comments.note'),
    comment_html: ids('note', 'comments.note'),
    markdown_content: ids('note', 'comments.note'),
    created_by: ids('user_id', 'users.user_id'),
    created_by_name: ids('user_id', 'users', 'users.first_name', 'users.last_name', 'users.email', 'contact_id', 'contacts', 'metadata', 'actor_display_name', 'comments.actor_display_name', 'actor_organization_name', 'comments.actor_organization_name'),
    created_by_avatar_url: ids('user_id', 'users'),
    author_contact_id: ids('contact_id', 'contacts.contact_name_id'),
    author_contact_name: ids('author_contact_id', 'contacts', 'contacts.full_name'),
    author_contact_email: ids('author_contact_id', 'contacts', 'contacts.email'),
    reactions: ids('comment_id', 'comment_reactions'),
    reaction_user_names: ids('comment_id', 'comment_reactions', 'users'),
    email_recipients: ids('metadata'),
  },
};

/** Detached material rows keep their table aliases and the joined service name dependency. */
export const TICKET_MATERIAL_SOURCE: RedactableRecordSource = {
  resource: ['ticket_materials'],
  identifier: ids('ticket_material_id', 'ticket_materials.ticket_material_id', 'values.ticket_materials.ticket_material_id'),
  fields: {},
  derived: {
    service_name: ids('service_id', 'service_catalog', 'service_catalog.service_name'),
    sku: ids('service_id', 'service_catalog', 'service_catalog.sku'),
    contract_name: ids('contract_id', 'contracts', 'contracts.contract_name'),
  },
};

/** Project material rows mirror the ticket material descriptor: aliases plus the joined service name and SKU. */
export const PROJECT_MATERIAL_SOURCE: RedactableRecordSource = {
  resource: ['project_materials'],
  identifier: ids('project_material_id', 'project_materials.project_material_id', 'values.project_materials.project_material_id'),
  fields: {},
  derived: {
    service_name: ids('service_id', 'service_catalog', 'service_catalog.service_name'),
    sku: ids('service_id', 'service_catalog', 'service_catalog.sku'),
  },
};

export const TICKET_CHECKLIST_ITEM_SOURCE: RedactableRecordSource = {
  resource: ['ticket_checklist_items'],
  identifier: ids('checklist_item_id', 'ticket_checklist_items.checklist_item_id', 'values.ticket_checklist_items.checklist_item_id'),
  fields: {},
  derived: {
    completed_by_name: ids('completed_by', 'users', 'users.first_name', 'users.last_name', 'users.username'),
  },
};

export const TICKET_EXTERNAL_LINK_SOURCE: RedactableRecordSource = EXTERNAL_LINK_SOURCE;

export const TICKET_WATCHER_SOURCE: RedactableRecordSource = {
  resource: ['ticket_watchers'],
  identifier: ids('entity_id', 'ticket_watchers.entity_id'),
  fields: {},
  derived: {
    name: ids('entity_type', 'entity_id', 'users', 'users.first_name', 'users.last_name', 'contacts', 'contacts.full_name'),
  },
};

export const TICKET_TIME_ENTRY_SOURCE: RedactableRecordSource = {
  resource: ['time_entries'],
  identifier: ids('entry_id', 'time_entries.entry_id'),
  fields: {},
  derived: {
    is_own: ids('user_id'),
    user_name: ids('user_id', 'users', 'users.first_name', 'users.last_name'),
    service_name: ids('service_id', 'service_catalog', 'service_catalog.service_name'),
  },
};

/** The stored watch list is a mirror of the same watcher records returned by the detached endpoint. */
const TICKET_ATTRIBUTES_SOURCE: RedactableRecordSource = {
  resource: ['tickets.attributes'],
  identifier: [],
  fields: {},
  derived: {},
  children: { watch_list: TICKET_WATCHER_SOURCE },
};

const TICKET_PRIMARY_AGENT_SOURCE: RedactableRecordSource = {
  resource: ['users'],
  // The primary agent object exists only because tickets.assigned_to exists. Hiding that source suppresses the
  // representation as a whole, including its copied user_id.
  identifier: ids('user_id', 'assigned_to', 'tickets.assigned_to', 'values.assigned_to', 'fields.tickets.assigned_to'),
  fields: {},
  derived: {
    first_name: ids('tickets.assigned_to', 'users.first_name'),
    last_name: ids('tickets.assigned_to', 'users.last_name'),
    email: ids('tickets.assigned_to', 'users.email'),
  },
};

const TICKET_ADDITIONAL_AGENT_SOURCE: RedactableRecordSource = {
  resource: ['ticket_resources'],
  identifier: ids('assignment_id', 'ticket_resources.assignment_id', 'additional_user_id', 'ticket_resources.additional_user_id', 'user_id', 'users.user_id'),
  fields: {},
  derived: {
    first_name: ids('additional_user_id', 'users.first_name'),
    last_name: ids('additional_user_id', 'users.last_name'),
    email: ids('additional_user_id', 'users.email'),
  },
};

/** Agent service response is an alternate ticket representation, projected under the ticket's original decision. */
export const TICKET_AGENT_RESPONSE_SOURCE: RedactableRecordSource = {
  resource: ['tickets'],
  identifier: ids('ticket_id', 'tickets.ticket_id'),
  fields: {},
  derived: {},
  children: {
    primary_agent: TICKET_PRIMARY_AGENT_SOURCE,
    additional_agents: TICKET_ADDITIONAL_AGENT_SOURCE,
  },
};

export const TICKET_RECORD_SOURCE: RedactableRecordSource = {
  resource: ['tickets'],
  identifier: TICKET_IDENTITY_ALIASES,
  fields: {},
  derived: {
    source_ticket_number: ids('ticket_number', 'external_links', 'external_links.external_id', 'external_entity_links', 'external_entity_links.external_id'),
    client_name: ids('client_id', 'clients', 'clients.client_name'),
    client_email: ids('client_id', 'location_id', 'client_locations'),
    client_phone: ids('client_id', 'location_id', 'client_locations'),
    location_name: ids('location_id', 'client_locations'),
    location_address: ids('location_id', 'client_locations'),
    contact_name: ids('contact_name_id', 'contacts', 'contacts.full_name'),
    contact_email: ids('contact_name_id', 'contacts'),
    contact_phone: ids('contact_name_id', 'contacts'),
    contact_group_name: ids('contact_group_id', 'client_portal_visibility_groups'),
    status_name: ids('status_id', 'statuses'),
    status_is_closed: ids('status_id', 'statuses'),
    priority_name: ids('priority_id', 'priorities'),
    category_name: ids('category_id', 'subcategory_id', 'categories'),
    subcategory_name: ids('subcategory_id'),
    board_name: ids('board_id'),
    entered_by_name: ids('entered_by'),
    description_html: ids('attributes'),
    assigned_to_name: [...CO_MANAGED_ASSIGNEE_NAME_ALIASES, 'assigned_to', 'users.first_name', 'users.last_name'],
    bundle_master_ticket_number: ids('master_ticket_id'),
    contact_avatar_url: ids('contact_name_id'),
    client_logo_url: ids('client_id'),
  },
  children: {
    attributes: TICKET_ATTRIBUTES_SOURCE,
    documents: TICKET_DOCUMENT_SOURCE,
    comments: TICKET_COMMENT_SOURCE,
    materials: TICKET_MATERIAL_SOURCE,
    checklist: TICKET_CHECKLIST_ITEM_SOURCE,
    external_links: TICKET_EXTERNAL_LINK_SOURCE,
    watchers: TICKET_WATCHER_SOURCE,
    time_entries: TICKET_TIME_ENTRY_SOURCE,
    // The service names its response keys `additional_agents` / `primary_agent`; these nested sources are also
    // used by the detached agents endpoint below.
    primary_agent: TICKET_PRIMARY_AGENT_SOURCE,
    additional_agents: TICKET_ADDITIONAL_AGENT_SOURCE,
  },
};

/** ProjectService.getProjectTickets returns ticket fields joined with assignee and link metadata. */
export const PROJECT_TICKET_RESPONSE_SOURCE: RedactableRecordSource = {
  ...TICKET_RECORD_SOURCE,
  policySource: TICKET_RECORD_SOURCE,
  resource: [...TICKET_RECORD_SOURCE.resource, 'project_ticket_links'],
  identifier: [...TICKET_RECORD_SOURCE.identifier, 'link_id', 'project_ticket_links.link_id'],
  derived: {
    ...TICKET_RECORD_SOURCE.derived,
    assigned_user_name: [{ source: TICKET_RECORD_SOURCE, field: 'assigned_to_name' }],
    link_created_at: ids('project_ticket_links.created_at'),
  },
};

const TICKET_TIME_ENTRY_COUNT_DEPENDENCIES = ids(
  'entries.entry_id', 'entries.user_id',
);
const TICKET_TIME_ENTRY_MINUTE_DEPENDENCIES = ids(
  ...TICKET_TIME_ENTRY_COUNT_DEPENDENCIES,
  'entries.start_time', 'entries.end_time', 'entries.billable_duration',
);

/** Ticket time-entry summaries are calculated from their visible entry set. */
export const TICKET_TIME_ENTRIES_RESPONSE_SOURCE: RedactableRecordSource = {
  policySource: TICKET_RECORD_SOURCE,
  resource: [],
  identifier: [],
  fields: {},
  derived: {
    ownTotalMinutes: TICKET_TIME_ENTRY_MINUTE_DEPENDENCIES,
    ownEntryCount: TICKET_TIME_ENTRY_COUNT_DEPENDENCIES,
    othersTotalMinutes: TICKET_TIME_ENTRY_MINUTE_DEPENDENCIES,
    othersEntryCount: TICKET_TIME_ENTRY_COUNT_DEPENDENCIES,
    othersVisibleMinutes: TICKET_TIME_ENTRY_MINUTE_DEPENDENCIES,
    othersVisibleCount: TICKET_TIME_ENTRY_COUNT_DEPENDENCIES,
    othersHiddenMinutes: TICKET_TIME_ENTRY_MINUTE_DEPENDENCIES,
    othersHiddenCount: TICKET_TIME_ENTRY_COUNT_DEPENDENCIES,
    totalMinutes: TICKET_TIME_ENTRY_MINUTE_DEPENDENCIES,
  },
  children: { entries: TICKET_TIME_ENTRY_SOURCE },
};

/** An external-link lookup is another ticket representation with one detached link. */
export const TICKET_EXTERNAL_LINK_LOOKUP_SOURCE: RedactableRecordSource = {
  ...TICKET_RECORD_SOURCE,
  policySource: TICKET_RECORD_SOURCE,
  children: { link: TICKET_EXTERNAL_LINK_SOURCE },
};

const quoteSensitiveFields = {
  cost: ids('internal_cost', 'billing.internal_cost', 'quotes.internal_cost', 'quote_items.internal_cost', 'margin'),
  cost_currency: ids('internal_cost', 'billing.internal_cost', 'quotes.internal_cost', 'quote_items.internal_cost', 'margin'),
  unit_price: ids('margin', 'billing.margin', 'quotes.margin', 'quote_items.margin'),
  net_amount: ids('margin', 'billing.margin', 'quotes.margin', 'quote_items.margin'),
  internal_cost: ids('cost', 'quote_items.cost', 'margin'),
  margin: ids('margin_amount', 'margin_percent', 'margin_percentage', 'gross_margin', 'internal_cost'),
  margin_amount: ids('margin', 'internal_cost'),
  margin_percent: ids('margin', 'internal_cost'),
  margin_percentage: ids('margin', 'internal_cost'),
  gross_margin: ids('margin', 'internal_cost'),
};

export const QUOTE_LINE_RECORD_SOURCE: RedactableRecordSource = {
  resource: ['quote_items'],
  identifier: ids('quote_item_id', 'quote_items.quote_item_id'),
  fields: quoteSensitiveFields,
  derived: {
    // Line endpoints repeat the parent quote's client label; keep its source policy after detaching the row.
    client_name: ids('quotes.client_name'),
    // Discount rows resolve against selected bases and their item/service targets before totals are persisted.
    total_price: ids('unit_price', 'quantity', 'discount_type', 'discount_percentage',
      'applies_to_item_id', 'applies_to_service_id', 'service_id', 'is_optional', 'is_selected', 'is_discount'),
    net_amount: ids('total_price', 'is_optional', 'is_selected', 'is_discount'),
    tax_amount: ids('total_price', 'tax_rate', 'is_taxable', 'tax_region', 'location_id', 'is_optional', 'is_selected', 'is_discount'),
  },
};

/**
 * Quote-conversion preview lines preserve the quote-item source and its calculated price dependencies.
 * `policySource` carries redaction scopes only, so the preview sources repeat the sensitive field graph:
 * without it a price here would not follow `unit_price` to margin and internal cost.
 */
export const QUOTE_CONVERSION_PREVIEW_ITEM_SOURCE: RedactableRecordSource = {
  policySource: QUOTE_LINE_RECORD_SOURCE,
  resource: ['quote_items'],
  identifier: ids('quote_item_id', 'quote_items.quote_item_id'),
  fields: {
    ...quoteSensitiveFields,
    // Discount preview rows can rebuild unit_price from allocated quote discount amounts.
    unit_price: [...quoteSensitiveFields.unit_price, ...quoteItemSources(
      'unit_price', 'quantity', 'is_optional', 'is_selected', 'is_recurring', 'is_discount',
      'discount_type', 'discount_percentage', 'applies_to_item_id', 'applies_to_service_id', 'service_id',
    )],
  },
  derived: {
    client_name: ids('quotes.client_name'),
    // Preview prices can be copied, discounted, or rebuilt from allocated quote discounts.
    total_price: quoteItemSources(
      'unit_price', 'quantity', 'is_optional', 'is_selected', 'is_recurring', 'is_discount',
      'discount_type', 'discount_percentage', 'applies_to_item_id', 'applies_to_service_id', 'service_id',
    ),
    location_name: ids('location_id', 'client_locations'),
    target: quoteItemSources('is_optional', 'is_selected', 'is_recurring', 'is_discount', 'service_id'),
    reason: quoteItemSources('description', 'service_name', 'service_id', 'is_optional', 'is_selected', 'is_recurring', 'is_discount'),
  },
};

/** A carried recurring discount is still derived from the quote item that funds it. */
export const QUOTE_CONVERSION_PREVIEW_DISCOUNT_SOURCE: RedactableRecordSource = {
  policySource: QUOTE_LINE_RECORD_SOURCE,
  resource: ['quote_items'],
  identifier: ids('quote_item_id', 'line_quote_item_id', 'quote_items.quote_item_id'),
  fields: quoteSensitiveFields,
  derived: {
    description: quoteItemSources('description', 'service_name'),
    line_description: quoteItemSources('description', 'service_name'),
    discount_type: quoteItemSources(
      'discount_type', 'discount_percentage', 'unit_price', 'quantity', 'is_optional', 'is_selected',
      'is_recurring', 'is_discount', 'applies_to_item_id', 'applies_to_service_id', 'service_id',
    ),
    amount: quoteItemSources(
      'unit_price', 'quantity', 'discount_type', 'discount_percentage', 'is_optional', 'is_selected',
      'is_recurring', 'is_discount', 'applies_to_item_id', 'applies_to_service_id', 'service_id',
    ),
    percentage: quoteItemSources('discount_percentage', 'discount_type'),
    billing_frequency: quoteItemSources('billing_frequency'),
  },
};

/** A line named in a client-change report; it stays under the quote line's own policy. */
const QUOTE_TAX_AREA_LINE_SOURCE: RedactableRecordSource = {
  policySource: QUOTE_LINE_RECORD_SOURCE,
  resource: ['quote_items'],
  identifier: ids('quote_item_id', 'quote_items.quote_item_id'),
  fields: {},
  derived: {
    from: ids('quote_items.tax_region'),
    to: ids('quote_items.tax_region', 'quote_items.location_id'),
    tax_region: ids('quote_items.tax_region'),
    location_id: ids('quote_items.location_id'),
  },
};

const QUOTE_TAX_AREA_CHANGES_SOURCE: RedactableRecordSource = {
  resource: [],
  identifier: [],
  fields: {},
  derived: {},
  children: { changed: QUOTE_TAX_AREA_LINE_SOURCE, kept: QUOTE_TAX_AREA_LINE_SOURCE },
};

const quoteRecipientValueAliases = (alias: string) => [alias, `values.${alias}`];
const quoteRecipientFieldAliases = (field: string) =>
  [field, `quotes.${field}`, `billing.${field}`].flatMap(quoteRecipientValueAliases);

// Staff and workflow deliveries can combine explicit addresses with the quote
// contact, billing contact, billing email and billing/default location email.
// The stored outcome has no field-level provenance for individual addresses.
const QUOTE_RECIPIENT_SOURCES = [
  ...ids(
    'client_id', 'contact_id', 'billing_contact_id', 'billing_address', 'billing_location_id',
    'location_id', 'location_email', 'email', 'recipient_email', 'contact_email', 'billing_email',
  ).flatMap(quoteRecipientFieldAliases),
  ...ids(
    'clients', 'clients.client_id', 'clients.billing_contact_id', 'clients.billing_address', 'clients.billing_email',
    'contacts', 'contacts.contact_name_id', 'contacts.email',
    'client_locations', 'client_locations.location_id', 'client_locations.email',
    'client_locations.is_billing_address', 'client_locations.is_default',
  ).flatMap(quoteRecipientValueAliases),
];

// Resolve recipient aliases against their own columns. Activity metadata can
// contain several of these names at once, so resolving against the metadata
// itself would repeatedly traverse the same copied fields.
const QUOTE_RECIPIENT_SOURCE: RedactableRecordSource = {
  resource: ['quotes', 'billing'],
  identifier: [],
  fields: { recipients: QUOTE_RECIPIENT_SOURCES },
  derived: {},
};
const quoteRecipients: readonly RecordFieldReference[] = [
  { source: QUOTE_RECIPIENT_SOURCE, field: 'recipients' },
];

const QUOTE_STATUS_SOURCES = ids('status', 'quotes.status', 'billing.status', 'values.status');
const QUOTE_ACTIVITY_RECIPIENT_FIELDS = ids(
  'email', 'recipient', 'recipient_email', 'error', 'recipients', 'failed_recipients',
  'deliveries', 'email_sent', 'message_id',
);
const QUOTE_ACTIVITY_METADATA_COLUMNS: RedactableRecordSource = {
  resource: [],
  identifier: [],
  fields: {},
  derived: {},
};
const QUOTE_ACTIVITY_METADATA_SOURCE: RedactableRecordSource = {
  ...QUOTE_ACTIVITY_METADATA_COLUMNS,
  fields: {
    ...Object.fromEntries(QUOTE_ACTIVITY_RECIPIENT_FIELDS.map(field => [field, quoteRecipients])),
    status: QUOTE_STATUS_SOURCES,
    previous_status: QUOTE_STATUS_SOURCES,
    next_status: QUOTE_STATUS_SOURCES,
    new_status: QUOTE_STATUS_SOURCES,
    status_reverted: QUOTE_STATUS_SOURCES,
  },
  derived: {},
  children: {
    tax_area_changes: QUOTE_TAX_AREA_CHANGES_SOURCE,
    cleared_locations: QUOTE_TAX_AREA_LINE_SOURCE,
  },
};

const QUOTE_ACTIVITY_COLUMNS: RedactableRecordSource = {
  resource: ['quote_activities'],
  identifier: ids('activity_id', 'quote_activities.activity_id'),
  fields: {},
  derived: {},
  children: { metadata: QUOTE_ACTIVITY_METADATA_COLUMNS },
};

/** Audit descriptions copy approval comments, recipients and transition states into free text. */
export const QUOTE_ACTIVITY_SOURCE: RedactableRecordSource = {
  ...QUOTE_ACTIVITY_COLUMNS,
  fields: {
    activity_type: QUOTE_STATUS_SOURCES,
  },
  derived: {
    // Preserve an explicit description restriction without carrying its copied
    // values back into every sibling of the metadata field.
    metadata: [{ source: QUOTE_ACTIVITY_COLUMNS, field: 'description' }],
    description: [
      'metadata', 'metadata.comment', 'quote_activities.metadata.comment',
      ...quoteRecipients,
      // Explicit metadata redactions still hide copied descriptions. Check the raw column
      // aliases here so each copy does not expand the common recipient policy again.
      ...QUOTE_ACTIVITY_RECIPIENT_FIELDS.map(field => ({ source: QUOTE_ACTIVITY_COLUMNS, field: `metadata.${field}` })),
      'metadata.previous_status', 'metadata.next_status', 'metadata.new_status', 'metadata.status',
    ],
  },
  children: { metadata: QUOTE_ACTIVITY_METADATA_SOURCE },
};

/** Quotes are read under the kernel's `billing` resource, so a whole-`billing` redaction hides the quote too. */
export const QUOTE_RECORD_SOURCE: RedactableRecordSource = {
  resource: ['quotes', 'billing'],
  identifier: QUOTE_IDENTITY_ALIASES,
  fields: {
    ...quoteSensitiveFields,
    recipients: quoteRecipients,
    email_delivery: [...quoteRecipients, 'email_sent'],
  },
  derived: {
    client_name: ids('client_id', 'clients', 'clients.client_name'),
    contact_name: ids('contact_id', 'contacts'),
    // Stored header amounts are aggregates of quote lines; resolve their declared line dependencies even on lists
    // that do not load the items. This also carries line-price redactions through total_amount -> subtotal -> lines.
    subtotal: ids('quote_items.total_price'),
    discount_total: ids('quote_items.total_price'),
    tax: ids('quote_items.tax_amount'),
    total_amount: ids('subtotal', 'discount_total', 'tax'),
    optional_subtotal: ids('quote_items.total_price'),
    optional_tax: ids('quote_items.tax_amount'),
    optional_total: ids('optional_subtotal', 'optional_tax'),
    accepted_by_name: ids('accepted_by'),
    display_quote_number: ids('quote_number', 'version'),
  },
  children: {
    items: QUOTE_LINE_RECORD_SOURCE,
    quote_items: QUOTE_LINE_RECORD_SOURCE,
    activities: QUOTE_ACTIVITY_SOURCE,
    quote_activities: QUOTE_ACTIVITY_SOURCE,
    tax_area_changes: QUOTE_TAX_AREA_CHANGES_SOURCE,
  },
};

/** Nested quote-conversion response shape, projected under the quote's original authorization decision. */
export const QUOTE_CONVERSION_PREVIEW_SOURCE: RedactableRecordSource = {
  ...QUOTE_RECORD_SOURCE,
  policySource: QUOTE_RECORD_SOURCE,
  derived: {
    ...QUOTE_RECORD_SOURCE.derived,
    available_actions: ids(
      ...quoteItemSources(
        'is_optional', 'is_selected', 'is_recurring', 'is_discount', 'service_id',
        'quantity', 'unit_price', 'discount_percentage', 'discount_type',
      ),
      'sales_orders',
    ),
    invoice_error: ids(
      ...quoteItemSources(
        'service_id', 'quantity', 'unit_price', 'discount_percentage', 'discount_type',
        'is_optional', 'is_selected', 'is_recurring', 'is_discount', 'applies_to_item_id', 'applies_to_service_id',
      ),
      'sales_orders.so_id', 'sales_orders.so_number',
    ),
    contract_blocked_reason: quoteItemSources(
      'description', 'service_id', 'is_optional', 'is_selected', 'is_recurring', 'is_discount',
    ),
    contract_blocked_item_description: ids('description', 'quote_items.description'),
    contract_monthly_before_discounts: quoteItemSources(
      'unit_price', 'quantity', 'billing_frequency', 'is_optional', 'is_selected', 'is_recurring', 'is_discount',
    ),
    contract_monthly_total: quoteItemSources(
      'unit_price', 'quantity', 'billing_frequency', 'is_optional', 'is_selected', 'is_recurring', 'is_discount',
      'discount_type', 'discount_percentage', 'applies_to_item_id', 'applies_to_service_id', 'service_id',
    ),
  },
  children: {
    ...QUOTE_RECORD_SOURCE.children,
    contract_items: QUOTE_CONVERSION_PREVIEW_ITEM_SOURCE,
    invoice_items: QUOTE_CONVERSION_PREVIEW_ITEM_SOURCE,
    sales_order_items: QUOTE_CONVERSION_PREVIEW_ITEM_SOURCE,
    excluded_items: QUOTE_CONVERSION_PREVIEW_ITEM_SOURCE,
    contract_discounts: QUOTE_CONVERSION_PREVIEW_DISCOUNT_SOURCE,
    existing_sales_order: {
      resource: ['sales_orders'],
      identifier: ids('so_id', 'sales_orders.so_id'),
      fields: {},
      derived: {},
    },
  },
};

/** The shared asset-ticket edge owns the copied association metadata and both foreign identifiers. */
export const ASSET_TICKET_ASSOCIATION_SOURCE: RedactableRecordSource = {
  resource: ['asset_associations'],
  identifier: ids(
    'association_id', 'asset_associations.association_id',
    'asset_id', 'assets.asset_id', 'asset_associations.asset_id',
    'entity_id', 'tickets.ticket_id', 'asset_associations.entity_id',
    'entity_type', 'asset_associations.entity_type',
  ),
  fields: {
    relationship_type: ids('relationship_type', 'asset_associations.relationship_type'),
    association_notes: ids('notes', 'asset_associations.notes'),
    linked_at: ids('created_at', 'asset_associations.created_at'),
  },
  derived: {},
};

/** Asset-to-ticket rows retain the canonical ticket descriptor and add association-owned aliases. */
export const ASSET_TICKETS_RESPONSE_SOURCE: RedactableRecordSource = {
  ...TICKET_RECORD_SOURCE,
  policySource: TICKET_RECORD_SOURCE,
  resource: [...TICKET_RECORD_SOURCE.resource, ...ASSET_TICKET_ASSOCIATION_SOURCE.resource],
  identifier: [...TICKET_RECORD_SOURCE.identifier, ...ASSET_TICKET_ASSOCIATION_SOURCE.identifier],
  fields: { ...TICKET_RECORD_SOURCE.fields, ...ASSET_TICKET_ASSOCIATION_SOURCE.fields },
  derived: { ...TICKET_RECORD_SOURCE.derived, ...ASSET_TICKET_ASSOCIATION_SOURCE.derived },
};

/**
 * Asset document rows (document_associations + asset_document_associations + the joined document metadata) are
 * governed by the owning asset's policy; the document's own visibility is decided per document before this
 * projection runs.
 */
export const ASSET_DOCUMENTS_RESPONSE_SOURCE: RedactableRecordSource = {
  policySource: ASSET_RECORD_SOURCE,
  resource: ['document_associations', 'asset_document_associations', 'documents', 'external_files'],
  identifier: ids(
    'asset_id', 'entity_id', 'asset_document_associations.asset_id', 'document_associations.entity_id',
    'association_id', 'document_associations.association_id', 'asset_document_associations.association_id',
    'document_id', 'documents.document_id', 'document_associations.document_id',
  ),
  fields: {},
  derived: {},
};

const ASSET_SUMMARY_TICKET_STATUS_SOURCE: RedactableRecordSource = {
  resource: ['statuses'],
  identifier: ['status_id', 'statuses.status_id'],
  fields: {},
  derived: {},
};

/** The open-ticket aggregate uses the joined status, independently of other status labels. */
export const ASSET_SUMMARY_TICKET_SOURCE: RedactableRecordSource = {
  ...ASSET_TICKETS_RESPONSE_SOURCE,
  derived: {
    ...ASSET_TICKETS_RESPONSE_SOURCE.derived,
    status_is_closed: ['status_id', { source: ASSET_SUMMARY_TICKET_STATUS_SOURCE, field: 'is_closed' }],
  },
};

/** Ticket-to-asset rows retain the canonical asset descriptor and add association-owned aliases. */
export const TICKET_ASSETS_RESPONSE_SOURCE: RedactableRecordSource = {
  ...ASSET_RECORD_SOURCE,
  policySource: ASSET_RECORD_SOURCE,
  resource: [...ASSET_RECORD_SOURCE.resource, ...ASSET_TICKET_ASSOCIATION_SOURCE.resource],
  identifier: [...ASSET_RECORD_SOURCE.identifier, ...ASSET_TICKET_ASSOCIATION_SOURCE.identifier],
  fields: { ...ASSET_RECORD_SOURCE.fields, ...ASSET_TICKET_ASSOCIATION_SOURCE.fields },
  derived: { ...ASSET_RECORD_SOURCE.derived, ...ASSET_TICKET_ASSOCIATION_SOURCE.derived },
};

/** Installed software rows retain the canonical asset policy and the joined catalog source. */
export const ASSET_SOFTWARE_SOURCE: RedactableRecordSource = {
  policySource: ASSET_RECORD_SOURCE,
  resource: ['asset_software', 'software_catalog'],
  identifier: ids(
    'software_id', 'asset_software.software_id', 'software_catalog.software_id',
    'asset_id', 'asset_software.asset_id',
  ),
  fields: {
    name: ids('software_name', 'software_catalog.name'),
    publisher: ids('publisher', 'software_catalog.publisher'),
    category: ids('category', 'software_catalog.category'),
    software_type: ids('software_type', 'software_catalog.software_type'),
    version: ids('version', 'asset_software.version'),
    install_date: ids('install_date', 'asset_software.install_date'),
    size_bytes: ids('size_bytes', 'asset_software.size_bytes'),
    first_seen_at: ids('first_seen_at', 'asset_software.first_seen_at'),
    is_current: ids('is_current', 'asset_software.is_current'),
    is_managed: ids('software_catalog.is_managed'),
    is_security_relevant: ids('software_catalog.is_security_relevant'),
  },
  derived: {},
};

/** Summary values are calculated from authorized software rows before this response projection. */
export const ASSET_SOFTWARE_SUMMARY_SOURCE: RedactableRecordSource = {
  policySource: ASSET_RECORD_SOURCE,
  resource: [],
  identifier: [],
  fields: {},
  derived: {},
};

/**
 * Predicate-side counterpart of `projectRecordByRedactions`: true when `field` (a response key such as `description`
 * or the derived `client_name`) may take part in a search or filter for a reader with `redactions`. It resolves
 * through the very same aliases the projector uses (`recordFieldAliases`), so canonical aliases and derived fields
 * that depend on a hidden source are excluded exactly when the projector would omit or null them.
 *
 * Fails closed: a suppressed record kind, or any redaction entry that cannot be interpreted, makes the field
 * unreadable. Without this, `?search=` over a hidden column returns the row and confirms the substring exists.
 */
export function isRecordFieldReadable(
  redactions: readonly string[], source: RedactableRecordSource, field: string): boolean {
  return createRecordProjectionPolicy(redactions, source).readable(field, source);
}

export * from './recordProjection';

const QUOTE_RENDER_GROUP_SOURCE: RedactableRecordSource = {
  resource: ['quote_items'],
  identifier: [],
  fields: {},
  derived: {
    subtotal: ids('total_price'),
    tax: ids('tax_amount'),
    total: ids('total_price', 'tax_amount'),
    optional_subtotal: ids('total_price'),
    optional_tax: ids('tax_amount'),
    optional_total: ids('total_price', 'tax_amount'),
  },
  children: { items: QUOTE_LINE_RECORD_SOURCE, optional_items: QUOTE_LINE_RECORD_SOURCE },
};

export type QuoteClientEmailSource = 'billing' | 'location';

const QUOTE_RENDER_BILLING_EMAIL_SOURCES = ids(
  ...quoteRecipientFieldAliases('billing_email'), 'clients', 'clients.billing_email', 'values.clients.billing_email', 'clients.client_id',
);
const QUOTE_RENDER_LOCATION_EMAIL_SOURCES = ids(
  ...quoteRecipientFieldAliases('location_email'), 'client_locations', 'client_locations.email',
  'values.client_locations.email', 'client_locations.location_id',
);

function quoteRenderClientSource(emailSources: readonly string[]): RedactableRecordSource {
  return {
    resource: ['clients'],
    identifier: [],
    fields: { email: emailSources },
    derived: {},
  };
}

const QUOTE_RENDER_CONTACT_SOURCE: RedactableRecordSource = {
  resource: ['contacts'],
  identifier: [],
  fields: { email: ids(...quoteRecipientFieldAliases('contact_email'), 'values.contacts.email', 'contacts.contact_name_id') },
  derived: {},
};

const QUOTE_RENDER_ACCEPTANCE_SOURCE: RedactableRecordSource = {
  resource: ['quote_decisions'],
  identifier: [],
  fields: { signer_email: quoteRecipients },
  derived: {},
};

/** Alternate item collections and groups in the document model share the source policy. */
export const QUOTE_RENDER_RECORD_SOURCE: RedactableRecordSource = {
  ...QUOTE_RECORD_SOURCE,
  policySource: QUOTE_RECORD_SOURCE,
  derived: {
    ...QUOTE_RECORD_SOURCE.derived,
    ...Object.fromEntries(['recurring', 'onetime', 'service', 'product'].flatMap((kind) => [
      [`${kind}_subtotal`, ids('quote_items.total_price')],
      [`${kind}_tax`, ids('quote_items.tax_amount')],
      [`${kind}_total`, ids('quote_items.total_price', 'quote_items.tax_amount')],
    ])),
    scope_of_work: ids('description'),
    terms_and_conditions_rich: ids('terms_and_conditions', 'terms_and_conditions_block'),
  },
  children: {
    ...QUOTE_RECORD_SOURCE.children,
    // Older decision snapshots have no provenance. Honor either source restriction.
    client: quoteRenderClientSource([...QUOTE_RENDER_BILLING_EMAIL_SOURCES, ...QUOTE_RENDER_LOCATION_EMAIL_SOURCES]),
    contact: QUOTE_RENDER_CONTACT_SOURCE,
    acceptance: QUOTE_RENDER_ACCEPTANCE_SOURCE,
    line_items: QUOTE_LINE_RECORD_SOURCE,
    recurring_items: QUOTE_LINE_RECORD_SOURCE,
    onetime_items: QUOTE_LINE_RECORD_SOURCE,
    service_items: QUOTE_LINE_RECORD_SOURCE,
    product_items: QUOTE_LINE_RECORD_SOURCE,
    phases: QUOTE_RENDER_GROUP_SOURCE,
    groups_by_location: QUOTE_RENDER_GROUP_SOURCE,
    groups_by_cadence: QUOTE_RENDER_GROUP_SOURCE,
    groups_by_cadence_with_optionals: QUOTE_RENDER_GROUP_SOURCE,
  },
};

const QUOTE_RENDER_BY_CLIENT_EMAIL_SOURCE = {
  billing: {
    ...QUOTE_RENDER_RECORD_SOURCE,
    children: { ...QUOTE_RENDER_RECORD_SOURCE.children, client: quoteRenderClientSource(QUOTE_RENDER_BILLING_EMAIL_SOURCES) },
  },
  location: {
    ...QUOTE_RENDER_RECORD_SOURCE,
    children: { ...QUOTE_RENDER_RECORD_SOURCE.children, client: quoteRenderClientSource(QUOTE_RENDER_LOCATION_EMAIL_SOURCES) },
  },
} satisfies Record<QuoteClientEmailSource, RedactableRecordSource>;

export function quoteRenderRecordSource(emailSource?: QuoteClientEmailSource): RedactableRecordSource {
  if (emailSource === 'billing' || emailSource === 'location') return QUOTE_RENDER_BY_CLIENT_EMAIL_SOURCE[emailSource];
  return QUOTE_RENDER_RECORD_SOURCE;
}
