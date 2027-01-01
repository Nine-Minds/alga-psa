/**
 * What a tenant's own export leaves behind, in the words an admin knows it by.
 * Data only: the exporter reads the tables, the Exports screen the labels.
 *
 * `workspaceTableCoverage.test.ts` fails when a tenant table is neither
 * carried, named here, nor reviewed as holding no business data.
 */
export interface UncarriedArea {
  label: string;
  tables: readonly string[];
}
interface BlockingArea extends UncarriedArea {
  /** Why it is not carried yet. For whoever works on the format; `workspaceTableCoverage.test.ts` pins the list. */
  reason: string;
}

/** Money AMP cannot express. A tenant that uses one of these is refused by the transfer preflight. */
export const BLOCKING_AREAS = {
  // The file they came from, the match somebody reviewed and who may publish them belong to an import that is still open at the source.
  price_list_drafts: { label: 'Prices waiting in unfinished price book imports', reason: 'stays behind; apply or discard the price book at the source, or import its file again here', tables: [
    'catalog_price_book_staged_prices'] },
  // The quantity a provider reported and the adjustment it caused. The adjustment itself, and what was billed, travel.
  marketplace_quantity_updates: { label: 'Log of quantity changes taken from marketplace subscriptions', reason: 'follows a provider subscription, which is connected again at the destination', tables: [
    'marketplace_quantity_applications'] },
} as const satisfies Record<string, BlockingArea>;

/** Business records outside billing. Each is declared, and a transfer goes ahead only once the operator accepts doing without it. */
export const ACCEPTABLE_AREAS = {
  opportunities: { label: 'Opportunities', tables: [
    'opportunities', 'opportunity_commitments', 'opportunity_evidence', 'opportunity_evidence_citations', 'opportunity_meeting_reviews',
    'opportunity_meeting_sessions', 'opportunity_qbr_triggers', 'opportunity_settings', 'opportunity_step_templates',
    'opportunity_steps', 'opportunity_suggestions'] },
  project_templates: { label: 'Project templates and task types', tables: [
    'project_templates', 'project_template_phases', 'project_template_tasks', 'project_template_checklist_items',
    'project_template_dependencies', 'project_template_status_mappings', 'project_template_task_images',
    'project_template_task_resources', 'custom_task_types'] },
  ticket_templates: { label: 'Ticket templates', tables: ['ticket_templates', 'ticket_template_checklist_items', 'ticket_template_links'] },
  recurring_tickets: { label: 'Recurring tickets', tables: [
    'recurring_ticket_definitions', 'recurring_ticket_definition_clients', 'recurring_ticket_client_assets', 'recurring_ticket_occurrences'] },
  ticket_followers: { label: 'Ticket watchers, links and bundles', tables: [
    'ticket_watchers', 'board_default_watchers', 'ticket_entity_links', 'ticket_bundle_settings', 'ticket_bundle_mirrors'] },
  // The comment and its time entries travel, with their amounts; only which was logged with which stays behind.
  comment_time: { label: 'Links between ticket comments and time entries', tables: ['comment_time_entries'] },
  ticket_conversations: { label: 'Named ticket conversations', tables: [
    'conversations', 'email_conversation_channels', 'email_conversation_correspondents', 'email_conversation_send_operations',
    'email_conversation_outbound_routes', 'email_conversation_inbound_receipts', 'email_conversation_follow_ups'] },
  // No table: only a records-only export declares it. With files, a tenant-owner package carries them as protected files.
  ticket_conversation_files: { label: 'Files in named ticket conversations', tables: [] },
  board_rules: { label: 'Ticket closing, notification and escalation rules', tables: [
    'board_auto_close_rules', 'board_close_rules', 'board_notification_rules', 'board_notification_rule_escalations',
    'board_notification_rule_recipients', 'board_notification_rule_statuses', 'escalation_managers', 'status_sla_pause_config'] },
  canned_responses: { label: 'Canned responses', tables: ['canned_responses'] },
  surveys: { label: 'Surveys and responses', tables: [
    'survey_templates', 'survey_form_versions', 'survey_triggers', 'survey_invitations', 'survey_responses'] },
  service_requests: { label: 'Service request forms and submissions', tables: [
    'service_request_definitions', 'service_request_definition_versions', 'service_request_answer_mappings',
    'service_request_answer_mapping_versions', 'service_request_submissions', 'service_request_submission_attachments',
    'service_request_submission_applications', 'service_request_submission_application_results'] },
  client_relationships: { label: 'Contact locations, invoice copy recipients, account portfolios and client aliases', tables: [
    'contact_locations', 'client_invoice_copy_recipients', 'user_client_portfolios', 'client_name_aliases', 'client_inbound_email_domains'] },
  portal_content: { label: 'Client portal contact groups and notices', tables: [
    'client_portal_visibility_groups', 'client_portal_visibility_group_boards', 'client_portal_visibility_group_contacts', 'client_portal_notices', 'client_portal_notice_targets'] },
  asset_tracking: { label: 'Asset assignments, check-outs, groups and audits', tables: [
    'asset_assignments', 'checkouts', 'asset_custody', 'asset_custody_events', 'asset_groups', 'asset_group_members',
    'asset_group_contacts', 'asset_audits', 'asset_audit_items', 'asset_checkout_settings', 'asset_statuses',
    'acceptance_requests', 'acceptance_decisions'] },
  software_licenses: { label: 'Software licenses', tables: ['software_licenses'] },
  marketing: { label: 'Marketing campaigns and social posts', tables: [
    'marketing_campaigns', 'marketing_capture_forms', 'marketing_channels', 'marketing_contact_state', 'marketing_content',
    'marketing_engagements', 'marketing_sequences', 'marketing_sequence_steps', 'marketing_sequence_enrollments',
    'marketing_sequence_sends', 'marketing_suppressions', 'social_posts', 'social_post_targets'] },
  call_records: { label: 'Phone call and chat records', tables: ['telephony_call_records', 'telephony_call_artifacts', 'telephony_chat_records'] },
  assistant_chats: { label: 'AI Assistant conversations', tables: ['chats', 'messages'] },
  saved_views: { label: 'Custom reports and saved views', tables: ['custom_reports', 'list_views'] },
  report_schedules: { label: 'Scheduled reports', tables: ['report_schedules'] },
  report_runs: { label: 'Log of past report runs', tables: ['report_schedule_runs'] },
  email_setup: { label: 'Email templates and inbound email rules', tables: [
    'tenant_email_templates', 'inbound_email_rules', 'inbound_ticket_defaults'] },
  email_senders: { label: 'Email sender addresses and their routing', tables: ['email_sender_addresses', 'email_sender_routes'] },
  notification_settings: { label: 'Notification settings', tables: [
    'notification_settings', 'tenant_notification_category_settings', 'tenant_notification_subtype_settings',
    'tenant_internal_notification_category_settings', 'tenant_internal_notification_subtype_settings'] },
  document_templates: { label: 'Document templates', tables: ['document_templates', 'document_template_assignments'] },
  access_policies: { label: 'Access policies and approval levels', tables: [
    'policies', 'authorization_bundles', 'authorization_bundle_assignments', 'authorization_bundle_revisions',
    'authorization_bundle_rules', 'approval_levels', 'approval_thresholds'] },
  time_sheet_notes: { label: 'Time sheet notes', tables: ['time_sheet_notes'] },
  shared_calendars: { label: 'Calendars and calendar sharing', tables: ['calendars', 'calendar_shares'] },
  technician_capacity: { label: 'Technician skills and capacity', tables: ['resources'] },
  workflow_data: { label: 'Workflow schedules and stored data', tables: ['tenant_workflow_schedule', 'workflow_data_store'] },
  extensions: { label: 'Installed extensions and their data', tables: [
    'tenant_extension_install', 'tenant_extension_schedule', 'extension_storage', 'ext_storage_records', 'storage_records'] },
  monitoring_alerts: { label: 'Monitoring alerts and alert rules', tables: ['rmm_alerts', 'rmm_alert_rules', 'rmm_maintenance_windows'] },
  webhooks: { label: 'Webhooks', tables: ['webhooks', 'inbound_webhooks'] },
  // What an invoice's provider holds of it. The invoice and the provider settings travel.
  tax_provider_records: { label: 'Records of the external tax calculation service', tables: [
    'tax_provider_documents', 'tax_provider_operations', 'tax_provider_line_results'] },
} as const satisfies Record<string, UncarriedArea>;

/** Areas that stay at the source for good, and why. Any other one is not carried yet. */
export const STAY_BEHIND_REASONS = {
  webhooks: 'They hold signing secrets, which never leave a workspace.',
  extensions: 'An extension is installed in each workspace separately, and its data belongs to that installation.',
  monitoring_alerts: 'Alerts and their rules belong to a monitoring connection, which is made again in each workspace. Maintenance windows only silence these alerts.',
  email_senders: 'An address is verified for one workspace, and the routing depends on the verified addresses.',
  report_runs: 'It only records past runs.',
  tax_provider_records: 'They describe documents in the source account with the service, and repeating them elsewhere could commit or void those documents.',
} as const satisfies Partial<Record<keyof typeof ACCEPTABLE_AREAS, string>>;

/** Areas an older export declares and this build carries. Such an export still says what it left out, by area or by table. */
export const RETIRED_AREAS = {
  materials: { label: 'Ticket and project materials', money: true, carriedSince: '2.8', tables: ['ticket_materials', 'project_materials'] },
  sales_orders: { label: 'Sales orders', money: true, carriedSince: '2.8', tables: ['sales_orders', 'sales_order_lines'] },
  billing_layouts: { label: 'Invoice and quote layouts', money: true, carriedSince: '2.8', tables: [
    'invoice_templates', 'invoice_template_assignments', 'template_sections', 'layout_blocks', 'conditional_display_rules',
    'quote_document_templates', 'quote_document_template_assignments'] },
  purchasing: { label: 'Purchase orders and vendor bills', money: true, carriedSince: '2.8', tables: [
    'purchase_orders', 'purchase_order_lines', 'po_landed_costs', 'vendor_bills', 'vendor_bill_lines'] },
  stock: { label: 'Stock, stock movements and returns', money: true, carriedSince: '2.8', tables: [
    'stock_levels', 'stock_movements', 'stock_transfers', 'stock_transfer_lines', 'stock_units', 'count_sessions', 'count_lines',
    'kit_components', 'rma_cases', 'rma_events', 'staging_containers', 'staging_container_members', 'project_staging_lines'] },
  contract_pricing: { label: 'Contract buckets, block schedules and unit pricing', money: true, carriedSince: '2.9', tables: [
    'contract_line_buckets', 'contract_line_bucket_services', 'contract_line_prepaid_blocks', 'contract_line_block_issuances',
    'contract_line_service_defaults', 'contract_line_unit_pricing_revisions', 'contract_line_unit_pricing_revision_history',
    'contract_recurring_unit_adjustments', 'contract_assignment_unit_pricing_revisions', 'contract_recurring_unit_adjustment_segments',
    'service_rate_tiers'] },
  usage_totals: { label: 'Usage totals and bucket usage', money: true, carriedSince: '2.9', tables: ['usage_period_totals', 'usage_measurement_revisions', 'bucket_usage'] },
  discounts: { label: 'Discounts', money: true, carriedSince: '2.9', tables: ['discounts', 'contract_line_discounts', 'contract_discount_assignments'] },
  special_tax_rules: { label: 'Tax holidays, thresholds and composite rates', money: true, carriedSince: '2.9', tables: ['tax_holidays', 'tax_rate_thresholds', 'composite_tax_mappings'] },
  external_tax: { label: 'Imported external tax records', money: true, carriedSince: '2.9', tables: ['external_tax_imports'] },
  billing_access: { label: 'Portal access to billing profiles', money: true, carriedSince: '2.9', tables: ['billing_profile_contacts', 'client_portal_user_billing_profiles'] },
  contract_templates: { label: 'Contract templates and presets', money: true, carriedSince: '2.11', tables: [
    'contract_templates', 'contract_template_lines', 'contract_template_line_terms', 'contract_template_line_services',
    'contract_template_line_service_configuration', 'contract_template_line_service_fixed_config',
    'contract_template_line_service_hourly_config', 'contract_template_line_service_usage_config',
    'contract_template_line_service_bucket_config', 'contract_template_line_fixed_config', 'contract_template_line_buckets',
    'contract_template_line_bucket_services', 'contract_template_line_prepaid_blocks', 'contract_template_line_defaults',
    'contract_template_services', 'contract_template_pricing_schedules', 'contract_template_price_sets',
    'contract_template_prices', 'contract_template_discount_copies',
    'contract_line_presets', 'contract_line_preset_services', 'contract_line_preset_fixed_config', 'contract_line_preset_prepaid_blocks'] },
  marketplace_pricing: { label: 'Marketplace pricing rules and contract quantity links', money: true, carriedSince: '2.12', tables: [
    'marketplace_pricing_policies', 'marketplace_pricing_policy_versions', 'marketplace_pricing_policy_assignments',
    'marketplace_pricing_decisions', 'marketplace_pricing_publications', 'marketplace_pricing_review_issues',
    'marketplace_contract_item_bindings',
    'marketplace_reconciliation_issues', 'marketplace_reconciliation_issue_history',
    'marketplace_invoice_evidence_snapshots', 'marketplace_invoice_evidence_snapshot_segments'] },
  marketplace_renewals: { label: 'Marketplace renewal window rules', money: false, carriedSince: '2.12', tables: ['marketplace_renewal_window_rules'] },
  suppliers: { label: 'Vendors and stock locations', money: false, carriedSince: '2.8', tables: ['vendors', 'stock_locations', 'product_inventory_settings'] },
  tags: { label: 'Tags', money: false, carriedSince: '2.10', tables: ['tag_definitions', 'tag_mappings', 'tag_references', 'tag_display_rules'] },
  custom_fields: { label: 'Custom field definitions', money: false, carriedSince: '2.10', tables: ['custom_fields', 'attribute_definitions'] },
} as const satisfies Record<string, UncarriedArea & { money: boolean; carriedSince: string }>;
const retired = (money: boolean) => Object.entries(RETIRED_AREAS).filter(([, area]) => area.money === money).map(([key]) => key);
/** Every area a package may declare as missing money, and every one it may declare as other records. */
export const MONEY_AREAS: ReadonlySet<string> = new Set([...Object.keys(BLOCKING_AREAS), ...retired(true)]);
export const RECORD_AREAS: ReadonlySet<string> = new Set([...Object.keys(ACCEPTABLE_AREAS), ...retired(false)]);

export type UncarriedAreaKey = keyof typeof BLOCKING_AREAS | keyof typeof ACCEPTABLE_AREAS | keyof typeof RETIRED_AREAS;

export const UNCARRIED_AREAS: Readonly<Record<string, UncarriedArea>> = { ...BLOCKING_AREAS, ...ACCEPTABLE_AREAS, ...RETIRED_AREAS };

/** The area an exclusion names, or the one holding the table an older export row names. */
export function uncarriedArea(name: string): { key: string; label: string } | undefined {
  const key = Object.hasOwn(UNCARRIED_AREAS, name) ? name : Object.keys(UNCARRIED_AREAS).find(area => UNCARRIED_AREAS[area].tables.includes(name));
  return key ? { key, label: UNCARRIED_AREAS[key].label } : undefined;
}

/** Records of a carried type that stay behind whole. A statement names them with their number. */
export const LEFT_OUT_RECORD_LABELS = {
  provider_offer_costs: 'costs entered by hand or from a file for the offers of a connected provider',
  provider_cost_calculations: 'prices calculated from the costs of a connected provider',
  subscription_quantity_links: 'links that take their quantity from a provider subscription, and their issues',
  open_marketplace_issues: 'issues that are still open',
  draft_invoice_evidence: 'details of invoices that are not finalized',
  provider_renewal_rules: 'rules for one connection, subscription or offer of a provider',
} as const;

/** The same for billing records, whose missing details an admin reads among the money. */
const BILLING_DETAIL_LABELS = {
  billing_layout: 'chosen layout',
  contract_template: 'source contract template',
  refund_origin: 'link to the online refund',
  contract_line_repair: 'how a repaired contract line bills',
  tax_provider: 'details of the external tax calculation service',
  prepaid_origin: 'link to the prepaid hours purchase',
  pricing_snapshot: 'stored price calculation',
  adjustment_source: 'link to the adjusted charge',
  sales_order_line: 'link to the sales order',
  custom_field_values: 'custom field values',
  line_images: 'pictures',
  catalog_information: 'manufacturer, vendor, barcode and license information',
  record_links: 'some links to other records',
  unmatched_prices: 'amounts that match nothing in their template',
  signed_content: 'intact signed quote content',
  ...LEFT_OUT_RECORD_LABELS,
} as const;
export type BillingDetail = keyof typeof BILLING_DETAIL_LABELS;

/** Fields a carried record travels without, grouped the way a person would name them. */
export const UNCARRIED_DETAIL_LABELS = {
  ...BILLING_DETAIL_LABELS,
  notes: 'notes',
  account_manager: 'account manager',
  profile: 'profile details',
  automatic_invoicing: 'automatic invoicing',
  routing: 'service policy and inbound ticket defaults',
  due_date: 'due date',
  start_date: 'start date',
  team: 'assigned team',
  classification: 'subcategory, severity, urgency and impact',
  escalation: 'escalation',
  service_timers: 'service level timers',
  bundle: 'bundled and duplicated tickets',
  response_state: 'response state',
  opened_closed_by: 'who opened and closed it',
  resolution: 'resolution mark',
  scheduled_publication: 'scheduled publication (comments not published yet arrive cancelled)',
  purchase: 'purchase cost and order',
  holder: 'ownership, holder and audit dates',
  number: 'project number',
  portal: 'client portal settings',
  settings: 'display settings and defaults',
  conditions: 'conditions',
  opportunity: 'linked opportunity',
  work_link: 'link to the interaction, appointment request or opportunity step they belong to',
  check_out: 'link to the asset check-out or custody record',
  asset_holder: 'who holds them',
  inbound_defaults: 'inbound ticket defaults',
  contact_group_sharing: 'the choice not to share new tickets with the client’s default contact group (these boards arrive with sharing on)',
  calendar: 'calendar they are on',
  document_template: 'document template they were made from',
  shared_audience: 'sharing with the client’s IT (these documents arrive visible to your team only)',
  service_request: 'service request condition',
  invoice_numbering: 'who assigned the invoice number (a number still waiting for Xero arrives as a normal invoice number, with the provisional number it had)',
  additional_fields: 'additional fields',
} as const;
export type UncarriedDetail = keyof typeof UNCARRIED_DETAIL_LABELS;
