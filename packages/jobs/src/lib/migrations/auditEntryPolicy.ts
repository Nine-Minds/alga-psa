/**
 * Which entries of the audit log leave with a tenant's own export, and which of their fields.
 * Data and pure functions only: the exporter filters with it, the Exports screen reads the labels.
 *
 * It is an allow-list. An operation on neither list below is held back and counted, and
 * `auditEntryWriters.test.ts` fails when product code writes one.
 */

/** The fields of one operation that travel, by the name its writer gives them. Anything else stays and is counted. */
interface CarriedFields {
  changes?: readonly string[];
  details?: readonly string[];
}
interface CarriedOperation extends CarriedFields {
  table: string;
  operation: string;
  /** For an operation that covers several actions: what each `details.action` carries. Others are held back. */
  actions?: Readonly<Record<string, CarriedFields>>;
}

const on = (table: string, operations: Readonly<Record<string, CarriedFields>>): CarriedOperation[] =>
  Object.entries(operations).map(([operation, fields]) => ({ table, operation, ...fields }));

const INVOICE_STATE: CarriedFields = {
  changes: ['status', 'finalized_at'],
  details: ['invoiceNumber', 'before', 'after', 'recurring_provenance', 'taxChange'],
};
const MAPPING: CarriedFields = {
  changes: ['integration_type', 'alga_entity_type', 'alga_entity_id', 'external_entity_id', 'external_realm_id', 'sync_status'],
  details: ['actor_type', 'provider', 'entity_type', 'alga_entity_id', 'external_entity_id', 'realm', 'previous_external_entity_id',
    'previous_alga_entity_id', 'relinked', 'tombstoned'],
};
const PRICE_BOOK_ROW = ['service_id', 'currency_code', 'effective_date', 'price_book_id', 'note'];
const BULK_COUNTS = ['action', 'total_requested', 'successful', 'failed'];
const ALGAPAY_INVOICE = ['invoice_id', 'invoice_number'];
// A sole approver approving their own time: written on the sheet, or on each entry of a sheetless approval.
const SELF_APPROVAL: CarriedFields = { changes: ['operation', 'self_approved', 'reason'], details: ['self_approved', 'reason', 'comment'] };

export const CARRIED_AUDIT_OPERATIONS: readonly CarriedOperation[] = [
  ...on('invoices', {
    invoice_finalized: INVOICE_STATE, invoice_auto_finalize_refused: INVOICE_STATE, invoice_unfinalized: INVOICE_STATE, invoice_deleted: INVOICE_STATE, invoice_tax_refreshed_external: INVOICE_STATE,
    bulk_invoice_operation: { changes: ['operation', 'invoice_ids'], details: [...BULK_COUNTS, 'results'] },
  }),
  { table: 'invoices', operation: 'CREATE', actions: {
    'invoice.created': { changes: ['invoice_id', 'invoice_number'] },
  } },
  { table: 'invoices', operation: 'UPDATE', actions: {
    // The API stores the request body. Named columns only: replaced line items stay.
    'invoice.updated': { changes: ['payment_term_id', 'due_date_overridden', 'payment_method', 'billing_profile_id', 'due_date', 'invoice_date', 'tax_source'],
      details: ['recurring_provenance'] },
    'invoice.sent': { changes: ['status', 'sent_at'], details: ['recipients', 'recurring_provenance'] },
    'invoice.voided': { changes: ['status'], details: ['reason', 'previous_status', 'recurring_provenance'] },
    'invoice.payment_recorded': { changes: ['status', 'total_paid'], details: ['payment_amount', 'recurring_provenance'] },
    'invoice.credit_applied': { changes: ['status', 'credit_applied'], details: ['credit_amount', 'recurring_provenance'] },
    'invoice.refund_recorded': { changes: ['status', 'refund_amount'], details: ['reason', 'recurring_provenance'] },
    'invoice.bulk_status_update': { changes: ['status'], details: ['old_status', 'recurring_provenance'] },
  } },
  ...on('transactions', {
    transaction_created: { changes: ['transaction_id', 'client_id', 'invoice_id', 'amount', 'type', 'status', 'parent_transaction_id', 'description',
      'reference_number', 'balance_after', 'expiration_date', 'related_transaction_id', 'created_at'], details: ['action', 'type'] },
    bulk_transaction_operation: { changes: ['transaction_ids', 'operation', 'reason'], details: BULK_COUNTS },
  }),
  ...on('credit_tracking', {
    credit_expiration: { changes: ['is_expired', 'remaining_amount', 'previous_remaining_amount'], details: ['action', 'expiration_date', 'amount', 'transaction_id'] },
    credit_expiration_update: { changes: ['previous_expiration_date', 'new_expiration_date'], details: ['action', 'credit_id', 'client_id'] },
    credit_manual_expiration: { changes: ['previous_remaining_amount', 'new_remaining_amount', 'is_expired'], details: ['action', 'credit_id', 'client_id', 'reason'] },
    credit_transfer: { changes: ['previous_remaining_amount', 'new_remaining_amount', 'amount_transferred', 'target_client_id', 'new_credit_id'],
      details: ['action', 'source_credit_id', 'source_client_id', 'target_client_id', 'amount', 'reason', 'source_invoice_id', 'source_invoice_date_basis',
        'source_invoice_service_period_start', 'source_invoice_service_period_end'] },
    bulk_credit_operation: { changes: ['credit_ids', 'operation', 'parameters'], details: BULK_COUNTS },
  }),
  ...on('client_contracts', {
    contract_auto_renewal_extension: { changes: ['end_date', 'renewal_cycle_start', 'status'],
      details: ['actor', 'job', 'client_contract_id', 'contract_id', 'client_id', 'term_start_date', 'term_months'] },
  }),
  { table: 'clients', operation: 'UPDATE', actions: {
    TAX_EXEMPT_STATUS_CHANGE: { changes: ['is_tax_exempt', 'tax_exemption_certificate'], details: ['client_id', 'previous_status', 'new_status'] },
  } },
  ...on('service_prices', {
    'service_price.price_book_row_detached': { changes: ['rate', 'price_book_id'], details: PRICE_BOOK_ROW },
    'service_price.price_book_row_retired': { changes: ['rate', 'price_book_id', 'is_retired'], details: PRICE_BOOK_ROW },
  }),
  // What a provider answered to a failed request is its own text, so `error` stays.
  ...on('accounting_integrations', {
    accounting_remote_void: { details: ['integration', 'algaEntityType', 'algaEntityId', 'externalEntityType', 'operation', 'outcome', 'source'] },
    accounting_alga_only_void: { details: ['integration', 'algaEntityType', 'algaEntityId', 'operation', 'outcome', 'reason', 'remoteRecordUntouched'] },
    accounting_local_payment_reversal: { details: ['integration', 'algaEntityType', 'algaEntityId', 'invoiceId', 'operation', 'amountCents', 'reason', 'remoteRecordUntouched'] },
    accounting_export_executed: { details: ['integration', 'deliveredLines', 'failedDocuments', 'source'] },
    accounting_sync_cycle_run: { details: ['integration', 'ran', 'status', 'source'] },
    accounting_mapping_created: { details: ['integration', 'alga_entity_type', 'alga_entity_id', 'external_entity_id', 'external_realm_id', 'relinked'] },
    accounting_mapping_updated: { details: ['integration', 'before', 'after'] },
    accounting_mapping_deleted: { details: ['integration', 'alga_entity_type', 'alga_entity_id', 'external_entity_id', 'external_realm_id'] },
    accounting_default_realm_changed: { details: ['integration', 'realmId', 'adapterType'] },
    accounting_environment_changed: { details: ['integration', 'environment'] },
    accounting_numbering_mode_changed: { details: ['integration', 'realmId', 'xeroAssigned', 'previouslyXeroAssigned'] },
    accounting_connected: { details: ['integration', 'realmId', 'connectionIds', 'connectionCount'] },
    accounting_disconnected: { details: ['integration', 'disconnectStatus'] },
  }),
  ...on('tenant_external_entity_mappings', { CREATE: MAPPING, UPDATE: MAPPING, UNLINK: MAPPING }),
  ...on('tenant_settings', {
    LOGIN_POLICY_CHANGED: { changes: ['before', 'after'], details: ['operation', 'changed_by', 'pruned_break_glass_user_ids'] },
    TWO_FACTOR_ENROLLED_BY_POLICY: { details: ['surface'] },
  }),
  ...on('scim_connections', {
    scim_connection_created: { details: ['enabled'] },
    scim_enabled: { details: ['enabled', 'userStatesPreserved'] },
    scim_disabled: { details: ['enabled', 'userStatesPreserved'] },
    scim_user_unlinked: { details: ['linkId', 'userId', 'effectiveUserStateChanged'] },
    scim_identity_manually_linked: { details: ['linkId', 'userId', 'emailMismatchConfirmed'] },
  }),
  { table: 'algapay_invoice_delegations', operation: 'UPDATE', actions: {
    'algapay.delegation_withdraw_requested': { changes: ['state', 'pending_action'], details: [...ALGAPAY_INVOICE, 'before_state', 'before_revision', 'reason'] },
    'algapay.delegation_renew_requested': { changes: ['requested_authority_until'], details: [...ALGAPAY_INVOICE, 'before_state', 'before_revision'] },
    'algapay.delegation_reconciled': { changes: ['reconciliation_required', 'pending_action', 'pending_amount_minor'],
      details: [...ALGAPAY_INVOICE, 'had_reconciliation_required', 'had_unresolved_mismatches', 'follow_up_action', 'resolution_note'] },
  } },
  { table: 'algapay_reconciliation_discrepancies', operation: 'UPDATE', actions: {
    'algapay.discrepancy_resolved': { changes: ['status', 'resolved_at', 'resolved_by'], details: [...ALGAPAY_INVOICE, 'conflict_kind', 'resolution_note'] },
  } },
  { table: 'algapay_command_outbox', operation: 'CREATE', actions: {
    'algapay.refund_requested': { changes: ['operation', 'amount_minor', 'currency', 'payment_id'],
      details: [...ALGAPAY_INVOICE, 'payment_id', 'original_transaction_id', 'amount_minor', 'currency', 'reason'] },
  } },
  // Stored against the workflow run. The client, contract or invoice is named in the changes.
  ...on('time_sheets', { time_self_approval: SELF_APPROVAL }),
  ...on('time_entries', { time_self_approval: SELF_APPROVAL }),
  ...on('workflow_runs', {
    'workflow_action:clients.create': { changes: ['client_id', 'client_name'], details: ['action_id', 'client_id'] },
    'workflow_action:clients.update': { changes: ['client_id', 'changed_fields'], details: ['action_id', 'client_id'] },
    'workflow_action:clients.archive': { changes: ['client_id', 'previous_is_inactive', 'current_is_inactive'], details: ['action_id', 'client_id'] },
    'workflow_action:clients.delete': { changes: ['client_id', 'deleted'], details: ['action_id', 'client_id'] },
    'workflow_action:clients.duplicate': { changes: ['source_client_id', 'duplicate_client_id', 'copied_tags', 'copied_locations'], details: ['action_id', 'client_id'] },
    'workflow_action:crm.convert_quote': { changes: ['quote_id', 'target', 'contract_id', 'invoice_id'], details: ['action_id', 'quote_id'] },
  }),
];

/** Fields any writer may add: the action it names, and the integration or service account a user acted through. */
const COMMON_DETAILS: ReadonlySet<string> = new Set(['action', 'via_principal_user_id']);
/** The owner of the entry. It is the exported workspace itself, so leaving it out loses nothing and is not counted. */
const REDUNDANT_DETAILS: ReadonlySet<string> = new Set(['tenant']);
/** The second defence: a field named like a secret never travels, at any depth, whatever the list above says. */
const SECRET_FIELD = /password|secret|token|api_?key|authorization|private_?key|otp|seed/i;

/** The kinds of entry held back, named the way an admin would. */
export const WITHHELD_AUDIT_GROUPS = {
  credential_vault: { reason: 'secret', label: 'credential vault access and changes' },
  sign_in: { reason: 'secret', label: 'passwords, sign-in and mobile devices' },
  connection_secrets: { reason: 'secret', label: 'keys, mailboxes and connections to other systems' },
  agent_subscriptions: { reason: 'secret', label: 'event subscriptions of AI agents' },
  payment_accounts: { reason: 'secret', label: 'payment methods and payment provider accounts' },
  source_downloads: { reason: 'secret', label: 'downloads of import files' },
  workflow_log: { reason: 'deferred', label: 'workflow setup and run log, except changes to clients and converted quotes' },
  service_requests: { reason: 'deferred', label: 'service request processing' },
  board_notifications: { reason: 'deferred', label: 'board notification rules' },
  portal_invitations: { reason: 'deferred', label: 'clean-up of expired portal invitations' },
  accounting_reads: { reason: 'deferred', label: 'lookups in the accounting system' },
  shared_work: { reason: 'deferred', label: 'work shared with another organization' },
  other: { reason: 'deferred', label: 'other operations' },
} as const satisfies Record<string, { reason: 'secret' | 'deferred'; label: string }>;
export type WithheldAuditGroup = keyof typeof WITHHELD_AUDIT_GROUPS;

/** The first match names the group. */
const WITHHELD: ReadonlyArray<{ group: WithheldAuditGroup; tables?: readonly string[]; operations?: RegExp }> = [
  { group: 'credential_vault', tables: ['credentials'] },
  { group: 'credential_vault', operations: /^(?:credential_|hudu_password_reveal$)/ },
  { group: 'sign_in', tables: ['mobile_auth', 'audit_log'] },
  { group: 'sign_in', operations: /^(?:PASSWORD_RESET|LOGIN_POLICY_REFUSED|auth_\w+)$/ },
  { group: 'connection_secrets', tables: ['imap_email_provider_config', 'email_providers', 'provider_disconnect_records', 'document_fetch_hosts', 'mcp_oauth_grants'] },
  { group: 'connection_secrets', operations: /^(?:scim_token_\w+|accounting_credentials_saved|REMOTE_ACCESS_INITIATED)$/ },
  { group: 'agent_subscriptions', operations: /^mcp_events\./ },
  { group: 'payment_accounts', tables: ['payment_methods', 'stripe_customers'] },
  { group: 'source_downloads', operations: /^amp_migration_source_downloaded$/ },
  { group: 'workflow_log', tables: ['workflow_runs', 'workflow_definitions', 'workflow_runtime_events', 'event_catalog'] },
  { group: 'workflow_log', tables: ['workflow_tasks'], operations: /^accounting_exception_assignment_repair$/ },
  { group: 'service_requests', tables: ['service_request_submissions'] },
  { group: 'board_notifications', tables: ['board_notification_rules', 'board_notification_rule_recipients'] },
  { group: 'portal_invitations', tables: ['portal_invitations'] },
  { group: 'accounting_reads', operations: /^ACCOUNTING_CATALOG_READ$/ },
  { group: 'shared_work', tables: ['tickets', 'project_tasks', 'co_managed_ticket_references', 'co_managed_project_task_references'] },
  { group: 'shared_work', operations: /^co_managed_/ },
  { group: 'other', operations: /^contact_group_(?:default_changed|deleted|removed_on_client_change)$/ },
];

/** What the import of an earlier package wrote. The entry it holds is judged by its own operation. */
export const IMPORTED_AUDIT_OPERATION = 'amp_audit_history_imported';
/** Travels as workflow tasks and workflow history, so it is neither an entry of its own nor held back. */
export const WORKFLOW_HISTORY_OPERATION = 'amp_workflow_history_imported';

const CARRIED = new Map(CARRIED_AUDIT_OPERATIONS.map(entry => [`${entry.table} ${entry.operation}`, entry]));

/** The pairs of record type and operation of which at least some entries travel. */
export const CARRIED_AUDIT_PAIRS: ReadonlyArray<readonly [table: string, operation: string]> =
  CARRIED_AUDIT_OPERATIONS.map(entry => [entry.table, entry.operation]);

/** The group an entry is held back with; `known: false` when no rule names its operation. */
export function withheldAuditGroup(table: string, operation: string): { group: WithheldAuditGroup; known: boolean } {
  const rule = WITHHELD.find(entry => (!entry.tables || entry.tables.includes(table)) && (!entry.operations || entry.operations.test(operation)));
  return rule ? { group: rule.group, known: true } : { group: 'other', known: false };
}

export const isCarriedAuditOperation = (table: string, operation: string): boolean => CARRIED.has(`${table} ${operation}`);

type JsonObject = Record<string, unknown>;
const isObject = (value: unknown): value is JsonObject => value !== null && typeof value === 'object' && !Array.isArray(value);

export type AuditEntryDecision =
  | { carried: true; changes: JsonObject; details: JsonObject; /** Some fields of the entry stay behind. */ partial: boolean }
  | { carried: false; group: WithheldAuditGroup };

/** What of one audit entry travels. */
export function decideAuditEntry(entry: { table: string; operation: string; changes: unknown; details: unknown }): AuditEntryDecision {
  const listed = CARRIED.get(`${entry.table} ${entry.operation}`);
  const action = isObject(entry.details) ? entry.details.action : undefined;
  const fields = listed?.actions ? typeof action === 'string' && Object.hasOwn(listed.actions, action) ? listed.actions[action] : undefined : listed;
  if (!fields) return { carried: false, group: withheldAuditGroup(entry.table, entry.operation).group };
  let partial = false;
  const withoutSecrets = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(withoutSecrets);
    if (!isObject(value)) return value;
    return Object.fromEntries(Object.entries(value).flatMap(([key, item]) => {
      if (SECRET_FIELD.test(key)) { partial = true; return []; }
      return [[key, withoutSecrets(item)]];
    }));
  };
  const keep = (document: unknown, allowed: readonly string[] | undefined, common?: ReadonlySet<string>): JsonObject => {
    if (document == null) return {};
    // A document that is not an object has no field to name, so nothing says what it holds.
    if (!isObject(document)) { partial = true; return {}; }
    return withoutSecrets(Object.fromEntries(Object.entries(document).filter(([key]) => {
      if (allowed?.includes(key) || common?.has(key)) return true;
      if (!common || !REDUNDANT_DETAILS.has(key)) partial = true;
      return false;
    }))) as JsonObject;
  };
  const changes = keep(entry.changes, fields.changes), details = keep(entry.details, fields.details, COMMON_DETAILS);
  return { carried: true, changes, details, partial };
}

/** `group:count` for each group held back for one reason, largest first. A statement carries it as its `fields`. */
export function withheldGroupList(counts: ReadonlyMap<WithheldAuditGroup, number>, reason: 'secret' | 'deferred'): { count: number; groups: Array<[WithheldAuditGroup, number]>; fields: string } {
  const groups = [...counts].filter(([group, count]) => count > 0 && WITHHELD_AUDIT_GROUPS[group].reason === reason)
    .sort(([leftName, left], [rightName, right]) => right - left || leftName.localeCompare(rightName));
  return { count: groups.reduce((total, [, count]) => total + count, 0), groups, fields: groups.map(([group, count]) => `${group}:${count}`).join(',') };
}

/** Reads it back. Only the names this build has a word for. */
export const parseWithheldGroups = (fields: string | undefined): Array<{ group: WithheldAuditGroup; count: number }> =>
  (fields ?? '').split(',').flatMap(item => {
    const [group, count] = item.split(':');
    return Object.hasOwn(WITHHELD_AUDIT_GROUPS, group) && /^\d+$/.test(count ?? '') ? [{ group: group as WithheldAuditGroup, count: Number(count) }] : [];
  });
