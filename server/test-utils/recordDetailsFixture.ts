import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';

/**
 * A client, its people, tickets, projects, assets and the settings around them with a value in every field
 * AMP 2.10 brought, and a row in every table it brought. The suite compares each of them with what arrives.
 */
export type RecordDetailIds = Record<string, string>;

const OPENED = '2026-11-02T09:00:00.000Z';
/** The day the open ticket is due, for the scan that starts workflows from it. */
export const DUE = '2027-03-10T12:00:00.000Z';

/** `file` stores bytes under a storage path; a logo is a document with a file. */
export async function seedRecordDetails(db: Knex, { tenant, user, file }: {
  tenant: string; user: string; file: (path: string, bytes: Buffer) => Promise<unknown>;
}): Promise<RecordDetailIds> {
  const id = new Proxy({} as RecordDetailIds, { get: (known, key: string) => known[key] ??= randomUUID() });
  const put = (table: string, row: Record<string, unknown>) => db(table).insert({ ...row, tenant });
  const change = (table: string, where: Record<string, unknown>, row: Record<string, unknown>) => db(table).where({ ...where, tenant }).update(row);
  const document = (document_id: string, document_name: string, more: Record<string, unknown> = {}) => put('documents', { document_id, document_name, user_id: user, created_by: user, ...more });

  // People: each works for the other, so neither can be written before both are there.
  const person = (user_id: string, first_name: string, more: Record<string, unknown>) => put('users', { user_id, username: user_id, email: `${user_id}@example.test`,
    hashed_password: 'not-a-login', user_type: 'internal', is_inactive: false, first_name, last_name: 'Details', ...more });
  await person(id.lead, 'Lee', { phone: '555-0110', phone_extension: '41', date_of_birth: '1988-04-05T00:00:00.000Z', rate: 95 });
  await person(id.agent, 'Ash', { reports_to: id.lead });
  await change('users', { user_id: id.lead }, { reports_to: id.agent });
  await put('teams', { team_id: id.team, team_name: 'Field crew', description: 'Goes on site', manager_id: id.lead });
  await put('team_members', { team_id: id.team, user_id: id.agent });

  // Service levels, and a board that uses all of its settings.
  await put('sla_policies', { sla_policy_id: id.policy, policy_name: 'Care gold', is_itil_standard: true });
  await put('sla_policies', { sla_policy_id: id.plainPolicy, policy_name: 'Care basic' });
  await put('priorities', { priority_id: id.priority, priority_name: 'P2 today', order_number: 72, color: '#AA3300', item_type: 'ticket', itil_priority_level: 2, is_from_itil_standard: true, created_by: user });
  await put('sla_policy_targets', { target_id: id.target, sla_policy_id: id.policy, priority_id: id.priority, response_time_minutes: 30, resolution_time_minutes: 480,
    escalation_1_percent: 40, escalation_2_percent: 65, escalation_3_percent: 95 });
  const shown = Object.fromEntries(['contact_name_id', 'priority', 'severity', 'urgency', 'impact', 'category', 'subcategory', 'assigned_to', 'status', 'due_date']
    .map(column => [`display_${column}`, false]));
  await change('boards', { is_default: true }, { is_default: false });
  await put('boards', { board_id: id.board, board_name: 'Care desk', is_default: true, display_order: 6, default_assigned_to: id.agent, default_assigned_team_id: id.team,
    default_priority_id: id.priority, manager_user_id: id.lead, sla_policy_id: id.policy, priority_type: 'itil', category_type: 'itil', client_portal_visible: false, is_pinned: true,
    enable_live_ticket_timer: false, inbound_reply_reopen_enabled: true, inbound_reply_reopen_cutoff_hours: 24, inbound_reply_ai_ack_suppression_enabled: true,
    ...shown, display_itil_impact: true, display_itil_urgency: true });
  await put('boards', { board_id: id.oldBoard, board_name: 'Closed desk', is_inactive: true });
  const status = (status_id: string, name: string, order_number: number, more: Record<string, unknown> = {}) =>
    put('statuses', { status_id, name, status_type: 'ticket', item_type: 'ticket', order_number, board_id: id.board, ...more });
  await status(id.open, 'Working', 1, { is_default: true, icon: 'play', color: '#0088CC', portal_selectable: true });
  await status(id.done, 'Solved', 2, { is_closed: true });
  await status(id.met, 'Held', 91, { status_type: 'interaction', item_type: 'interaction', board_id: null });
  await change('boards', { board_id: id.board }, { inbound_reply_reopen_status_id: id.open, list_view_settings: JSON.stringify({ statusOrder: [id.done, id.open], columnVisibility: { due_date: true } }) });
  const standard = await db('standard_categories').where({ is_itil_standard: true }).orderBy('category_name').first();
  await put('categories', { category_id: id.category, category_name: standard.category_name, board_id: id.board, created_by: user, is_from_itil_standard: true, standard_category_id: standard.id });
  await put('categories', { category_id: id.subcategory, category_name: 'Screens', board_id: id.board, parent_category: id.category, created_by: user });
  for (const [table, key, column] of [['severities', 'severity', 'severity_name'], ['urgencies', 'urgency', 'urgency_name'], ['impacts', 'impact', 'impact_name']]) {
    await put(table, { [`${key}_id`]: id[key], [column]: `Care ${key}`, created_by: user });
  }

  // A client that knows its account manager, and contacts of whom one manages the other.
  await document(id.clientNotes, 'Client notes');
  await document(id.contactNotes, 'Contact notes');
  await put('clients', { client_id: id.client, client_name: 'Orchard Clinic', default_currency_code: 'USD', notes: 'Prefers calls before noon', notes_document_id: id.clientNotes,
    account_manager_id: id.lead, client_type: 'individual', lifecycle_status: 'prospect', client_since: '2019-03-20', timezone: 'Europe/Oslo', asset_prefix: 'orch', asset_prefix_normalized: 'ORCH',
    sla_policy_id: id.policy, properties: JSON.stringify({ phone: '555-0120', Region: 'North', seats: 12, contacts_on_file: { night: ['555-0121'] } }) });
  await put('clients', { client_id: id.merged, client_name: 'Orchard Annex', is_inactive: true, merged_into_client_id: id.client, merged_at: '2026-06-01T08:00:00.000Z' });
  await put('client_locations', { location_id: id.office, client_id: id.client, location_name: 'Main', address_line1: '4 Apple Way', address_line3: 'Rear entrance', city: 'Oslo', country_code: 'NO',
    country_name: 'Norway', notes: 'Ring twice', phone: '555-0122', phone_extension: '7', fax: '555-0123', fax_extension: '8', is_shipping_address: true });
  await put('contact_email_type_definitions', { contact_email_type_id: id.emailLabel, label: 'Ward', normalized_label: 'ward' });
  await put('contacts', { contact_name_id: id.owner, client_id: id.client, full_name: 'Orla Owner', primary_email_canonical_type: 'work', email: `${id.owner}@example.invalid`, is_client_admin: true });
  await put('contacts', { contact_name_id: id.nurse, client_id: id.client, full_name: 'Nils Nurse', email: `${id.nurse}@example.invalid`, notes: 'Night shift', notes_document_id: id.contactNotes, primary_email_custom_type_id: id.emailLabel,
    manager_contact_id: id.owner, approver: true, work_arrangement: 'hybrid', contact_kind: 'shared_mailbox' });
  await change('contacts', { contact_name_id: id.owner }, { manager_contact_id: id.nurse });
  await put('client_billing_profiles', { billing_profile_id: id.profile, client_id: id.client, name: 'Clinic', is_default: true, no_invoice_copies: true });

  // Tickets: one closed with its record, one whose clock runs and is late, one that was paused already.
  const ticket = (ticket_id: string, ticket_number: string, title: string, more: Record<string, unknown>) => put('tickets', { ticket_id, ticket_number, title, client_id: id.client,
    contact_name_id: id.nurse, board_id: id.board, status_id: id.open, priority_id: id.priority, category_id: id.category, entered_by: id.agent, entered_at: OPENED, ...more });
  await ticket(id.closed, 'TIC0501', 'Screen replaced', { status_id: id.done, is_closed: true, closed_at: '2026-11-03T10:00:00.000Z', closed_by: id.lead, subcategory_id: id.subcategory,
    severity_id: id.severity, urgency_id: id.urgency, impact_id: id.impact, itil_impact: 2, itil_urgency: 3, itil_priority_level: 2, escalated: true, escalated_at: '2026-11-02T12:00:00.000Z',
    escalated_by: id.agent, escalation_level: 2, url: 'https://portal.example.test/t/501', source: 'phone', ticket_origin: 'internal', status_changed_at: '2026-11-03T10:00:00.000Z',
    sla_policy_id: id.policy, sla_started_at: OPENED, sla_response_due_at: '2026-11-02T09:30:00.000Z', sla_response_at: '2026-11-02T09:20:00.000Z', sla_response_met: true,
    sla_resolution_due_at: '2026-11-02T17:00:00.000Z', sla_resolution_at: '2026-11-03T10:00:00.000Z', sla_resolution_met: false, sla_total_pause_minutes: 25,
    attributes: JSON.stringify({ description: 'Cracked', Rack: 'B12', sla_last_resolution_threshold_notified: 100, visits: { count: 2 } }) });
  await ticket(id.late, 'TIC0502', 'Printer jams', { due_date: DUE, assigned_team_id: id.team, response_state: 'awaiting_internal', sla_policy_id: id.policy, sla_started_at: OPENED,
    sla_response_due_at: '2026-11-02T09:30:00.000Z', sla_resolution_due_at: '2026-11-02T17:00:00.000Z', attributes: JSON.stringify({ description: 'Tray 2', 'PO number': 77 }) });
  await ticket(id.waiting, 'TIC0503', 'Needs a part', { sla_policy_id: id.plainPolicy, sla_started_at: OPENED, sla_paused_at: '2026-11-05T08:00:00.000Z', sla_total_pause_minutes: 10 });
  await put('comment_threads', { thread_id: id.thread, root_comment_id: id.comment, ticket_id: id.closed, is_internal: false, collaboration_audience: 'requester', created_by: id.agent });
  await put('comments', { comment_id: id.comment, ticket_id: id.closed, thread_id: id.thread, user_id: id.agent, note: 'Swapped the panel', is_internal: false, is_resolution: true });
  await put('comments', { comment_id: id.notice, ticket_id: id.closed, thread_id: id.thread, parent_comment_id: id.comment, note: 'Merged from another ticket', is_internal: true, is_resolution: false, is_system_generated: true });
  await put('checklist_templates', { template_id: id.checklist, name: 'Screen swap', client_id: id.client });
  await put('checklist_template_apply_rules', { apply_rule_id: id.rule, template_id: id.checklist, board_id: id.board, category_id: id.category, subcategory_id: id.subcategory, client_ids: [id.client],
    ticket_origins: ['internal'], from_service_request: true, keywords: ['screen', 'panel'], keyword_mode: 'all', keyword_target: 'title',
    where: JSON.stringify({ join: 'or', clauses: [{ field: 'priority_id', op: 'eq', value: id.priority }] }), where_version: 2 });
  await put('ticket_checklist_items', { checklist_item_id: id.checked, ticket_id: id.closed, item_name: 'Old panel recycled', order_number: 1, completed: true, completed_at: '2026-11-03T09:00:00.000Z',
    completed_by: id.agent, is_required: true, template_id: id.checklist, source: 'template', created_by: user });

  // A project with a number of its own, a task that starts later, and time somebody approved.
  await put('statuses', { status_id: id.projectStatus, name: 'Rolling out', status_type: 'project', item_type: 'project', order_number: 92 });
  await put('projects', { project_id: id.project, project_name: 'New screens', client_id: id.client, status: id.projectStatus, project_number: 'PRJ-0042', wbs_code: '42', contact_name_id: id.owner,
    is_inactive: true, client_portal_config: JSON.stringify({ show_phases: true, show_tasks: false }) });
  await put('project_phases', { phase_id: id.phase, project_id: id.project, phase_name: 'Rooms', status: 'done', order_number: 1, wbs_code: '42.1', completed_at: '2026-11-20T15:00:00.000Z' });
  await put('project_tasks', { task_id: id.task, phase_id: id.phase, task_name: 'Hang the screens', wbs_code: '42.1.1', start_date: '2026-11-18T08:00:00.000Z', assigned_team_id: id.team,
    task_type_key: 'task', description_rich_text: JSON.stringify([{ type: 'paragraph', content: [{ type: 'text', text: 'Two per room' }] }]) });
  await db('service_types').insert({ tenant, id: id.type, name: 'Care visits', is_active: true, order_number: 93 });
  await put('service_catalog', { service_id: id.service, service_name: 'Visit', custom_service_type_id: id.type, billing_method: 'hourly' });
  await put('time_periods', { period_id: id.period, start_date: '2026-11-02', end_date: '2026-11-09' });
  await put('time_sheets', { id: id.sheet, user_id: id.agent, period_id: id.period, approval_status: 'APPROVED', approved_by: id.lead, approved_at: '2026-11-10T09:00:00.000Z' });
  await put('time_entries', { entry_id: id.entry, user_id: id.agent, start_time: OPENED, end_time: '2026-11-02T10:00:00.000Z', work_date: '2026-11-02', work_timezone: 'UTC', billable_duration: 60,
    work_item_id: id.closed, work_item_type: 'ticket', approval_status: 'APPROVED', time_sheet_id: id.sheet, service_id: id.service });
  await put('time_entry_change_requests', { change_request_id: id.request, time_sheet_id: id.sheet, time_entry_id: id.entry, created_by: id.lead, comment: 'Which room?', handled_by: id.agent, handled_at: '2026-11-09T09:00:00.000Z' });
  await put('time_period_settings', { time_period_settings_id: id.year, start_day: 1, frequency: 1, frequency_unit: 'year', is_active: true, effective_from: '2026-01-01', start_month: 1, start_day_of_month: 1, end_month: 12, end_day_of_month: 31 });
  await put('schedule_entries', { entry_id: id.day, title: 'Installation day', scheduled_start: '2026-11-18T00:00:00.000Z', scheduled_end: '2026-11-19T00:00:00.000Z', status: 'completed', work_item_type: 'project_task', work_item_id: id.task, is_all_day: true });
  await put('interaction_types', { type_id: id.kind, type_name: 'Walkthrough', color: '#118844', display_order: 94, is_request: true, created_by: user });
  await put('interactions', { interaction_id: id.walk, type_id: id.kind, title: 'Room by room', user_id: id.agent, client_id: id.client, duration: 45, status_id: id.met, tags: ['screens', 'onsite'] });
  await put('appointment_requests', { appointment_request_id: id.appointment, client_id: id.client, contact_id: id.nurse, service_id: id.service, requested_date: '2026-11-18', requested_time: '10:00', requested_duration: 60,
    status: 'declined', approved_by_user_id: id.lead, approved_at: '2026-11-12T09:00:00.000Z', declined_reason: 'Fully booked', requester_phone: '555-0124', company_name: 'Orchard Clinic', preferred_assigned_user_id: id.agent });
  await put('availability_settings', { availability_setting_id: id.visits, setting_type: 'service_rules', service_id: id.service, allow_without_contract: true, max_appointments_per_day: 3, advance_booking_days: 21,
    minimum_notice_hours: 48, config_json: JSON.stringify({ default_approver_id: id.lead }) });

  // Knowledge, a logo, workflows and assets.
  await document(id.guide, 'Cleaning a screen', { rendered_locale: 'sv' });
  await put('kb_articles', { article_id: id.article, document_id: id.guide, slug: 'clean-screen', category_id: id.category, last_reviewed_by: id.lead, last_reviewed_at: '2026-10-01T00:00:00.000Z',
    published_by: id.agent, published_at: '2026-09-01T00:00:00.000Z', helpful_count: 5, not_helpful_count: 2, view_count: 40, created_by: user });
  await put('kb_article_reviewers', { reviewer_id: id.reviewer, article_id: id.article, user_id: id.agent, assigned_by: id.lead });
  const picture = Buffer.from('dark logo'), path = `${tenant}/uploads/${id.logoFile}`;
  await file(path, picture);
  await put('external_files', { file_id: id.logoFile, file_name: id.logoFile, original_name: 'logo.png', mime_type: 'image/png', file_size: picture.length, storage_path: path, uploaded_by_id: user });
  await document(id.logo, 'logo.png', { file_id: id.logoFile });
  await put('document_associations', { association_id: id.logoLink, document_id: id.logo, entity_id: id.client, entity_type: 'client', is_entity_logo: true, entity_logo_variant: 'dark' });
  await put('workflow_definitions', { workflow_id: id.workflow, name: 'Due today', status: 'published', payload_schema_ref: 'payload.TicketDueDate.v1', draft_definition: JSON.stringify({}), draft_version: 1, is_paused: false,
    concurrency_limit: 4, auto_pause_on_failure: true, failure_rate_threshold: 0.25, failure_rate_min_runs: 6, retention_policy_override: JSON.stringify({ days: 14 }), created_by: user });
  const trigger = { type: 'date', source: 'ticket.due_date', offsetDays: 0, localTime: '00:00' };
  await put('workflow_definition_versions', { version_id: id.version, workflow_id: id.workflow, version: 1, published_by: user, published_at: OPENED,
    definition_json: JSON.stringify({ id: id.workflow, version: 1, name: 'Due today', payloadSchemaRef: 'payload.TicketDueDate.v1', trigger, steps: [] }) });
  await put('workflow_task_definitions', { task_definition_id: id.taskType, name: 'Call back', task_type: `call_back_${id.taskType.slice(0, 8)}`, form_id: null, default_priority: 'high', default_sla_days: 2, created_by: user });
  const asset = (asset_id: string, asset_type: string, more: Record<string, unknown> = {}) => put('assets', { asset_id, asset_tag: `OC-${asset_id.slice(0, 8)}`, name: `Clinic ${asset_type}`, status: 'active', client_id: id.client, asset_type, ...more });
  await asset(id.switch, 'network_device', { purchase_cost: 125050, purchase_cost_currency: 'NOK', order_number: 'PO-77', ownership: 'msp', last_audited_at: '2026-10-05T00:00:00.000Z', last_audit_result: 'found', requestable: true, location: 'Rack room' });
  await put('network_device_assets', { asset_id: id.switch, device_type: 'switch', power_draw_watts: 37.5 });
  await asset(id.printer, 'printer');
  await put('printer_assets', { asset_id: id.printer, supported_paper_types: JSON.stringify(['a4', 'labels']), monthly_duty_cycle: 5000 });
  await put('asset_maintenance_schedules', { schedule_id: id.cleaning, asset_id: id.printer, schedule_name: 'Clean the rollers', maintenance_type: 'preventive', frequency: 'monthly', frequency_interval: 1,
    schedule_config: JSON.stringify({}), next_maintenance: '2027-01-07T10:00:00.000Z', created_by: user, is_active: true, archived_at: '2026-12-01T00:00:00.000Z' });
  await put('asset_maintenance_occurrences', { occurrence_id: id.cleaned, schedule_id: id.cleaning, asset_id: id.printer, due_date: '2026-11-07T10:00:00.000Z', status: 'completed', closed_at: '2026-11-07T11:00:00.000Z', closed_by: id.agent });

  // Tags on every kind of record that travels, what is kept because of them, and the names of custom fields.
  const tag = (tag_id: string, tag_text: string, tagged_type: string, more: Record<string, unknown> = {}) => put('tag_definitions', { tag_id, tag_text, tagged_type, ...more });
  const tagged: Array<[string, string]> = [['client', id.client], ['contact', id.nurse], ['ticket', id.late], ['project', id.project], ['project_task', id.task], ['document', id.guide], ['knowledge_base_article', id.article]];
  for (const [type, record] of tagged) {
    await tag(id[`tag ${type}`], 'Clinic', type, type === 'ticket' ? { board_id: id.board, background_color: '#112233', text_color: '#FFEEDD' } : {});
    await put('tag_mappings', { mapping_id: id[`${type} tagged`], tag_id: id[`tag ${type}`], tagged_id: record, tagged_type: type, created_by: id.agent });
  }
  await tag(id.unused, 'Nobody uses this', 'ticket');
  await put('tag_display_rules', { rule_id: id.display, tagged_type: 'ticket', audience: 'client', tag_id: id['tag ticket'], position: 3, created_by: id.lead });
  await put('tag_references', { tag_id: id['tag ticket'], referrer_type: 'tag_display_rule', referrer_id: id.display });
  await put('tag_references', { tag_id: id['tag client'], referrer_type: 'checklist_template_apply_rule', referrer_id: id.rule });
  await put('custom_fields', { field_id: id.field, name: 'Cost centre', type: 'text', default_value: JSON.stringify('NONE') });
  await put('attribute_definitions', { attribute_name: 'clinic_wing', description: 'Which wing', type: 'text' });

  const settings = (await db('tenant_settings').where({ tenant }).first('settings'))?.settings ?? {};
  const tenantSettings = { settings: JSON.stringify({ ...settings, timezone: 'Europe/Oslo', supportPhone: '555-0100' }), ticket_display_settings: JSON.stringify({ dateTimeFormat: 'yyyy-MM-dd', responseStateTrackingEnabled: true }) };
  await db('tenant_settings').insert({ tenant, ...tenantSettings }).onConflict('tenant').merge(tenantSettings);
  return { ...id };
}
