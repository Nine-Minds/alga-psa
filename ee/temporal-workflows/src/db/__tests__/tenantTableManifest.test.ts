import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
  TENANT_TABLE_MANIFEST as SHARED_TENANT_TABLE_MANIFEST,
  computeTenantDeletionOrder,
  tenantDeletionOrder,
} from '@alga-psa/db/tenantTableManifest';
import { TENANT_TABLE_MANIFEST } from '../tenantTableManifest';

describe('Enterprise tenant lifecycle manifest', () => {
  it('includes description upload sessions in the deletion activity order', () => {
    expect(tenantDeletionOrder(TENANT_TABLE_MANIFEST)).toContain('project_task_description_upload_sessions');
    expect(parseActivityLiteral()).toContain('project_task_description_upload_sessions');
  });
  it('deletes enterprise-only tables before shared tables while preserving the shared order', () => {
    const sharedOrder = tenantDeletionOrder(SHARED_TENANT_TABLE_MANIFEST);
    const enterpriseOrder = tenantDeletionOrder(TENANT_TABLE_MANIFEST);
    const enterprisePrefix = [
      'service_principals',
      'marketplace_invoice_evidence_snapshot_segments',
      'marketplace_invoice_evidence_snapshots',
      'marketplace_quantity_applications',
      'marketplace_workflow_occurrences',
      'marketplace_renewal_window_rules',
      'marketplace_reconciliation_issue_history',
      'marketplace_reconciliation_issues',
      'marketplace_contract_item_bindings',
      'marketplace_pricing_review_issues',
      'marketplace_pricing_publications',
      'marketplace_pricing_decisions',
      'marketplace_pricing_policy_assignments',
      'marketplace_pricing_policy_versions',
      'marketplace_pricing_policies',
      'marketplace_pool_allocation_shares',
      'marketplace_pool_funding_links',
      'marketplace_snapshot_cycle_seen',
      'marketplace_scope_coverage',
      'marketplace_ingestion_row_rejections',
      'marketplace_ingestion_staged_pages',
      'marketplace_ingestion_runs',
      'marketplace_stream_checkpoints',
      'marketplace_mapping_reviews',
      'marketplace_subject_mappings',
      'marketplace_account_mappings',
      'marketplace_offer_costs',
      'marketplace_supplier_offers',
      'marketplace_observations',
      'marketplace_external_identities',
      'marketplace_sources',
      'marketplace_connections',
      'algapay_accounting_reconciliations',
      'algapay_accounting_steps',
      'algapay_accounting_evidence',
    ];
    for (const table of enterprisePrefix) {
      expect(sharedOrder).not.toContain(table);
    }
    expect(enterpriseOrder).toEqual([...enterprisePrefix, ...sharedOrder]);
    expect(enterpriseOrder.indexOf('service_principals')).toBeLessThan(enterpriseOrder.indexOf('users'));
    expect(enterpriseOrder.indexOf('marketplace_invoice_evidence_snapshot_segments')).toBeLessThan(enterpriseOrder.indexOf('marketplace_invoice_evidence_snapshots'));
    expect(enterpriseOrder.indexOf('marketplace_invoice_evidence_snapshot_segments')).toBeLessThan(enterpriseOrder.indexOf('invoices'));
    expect(enterpriseOrder.indexOf('marketplace_invoice_evidence_snapshots')).toBeLessThan(enterpriseOrder.indexOf('invoices'));
    expect(enterpriseOrder.indexOf('marketplace_invoice_evidence_snapshots')).toBeLessThan(enterpriseOrder.indexOf('clients'));
    expect(enterpriseOrder.indexOf('marketplace_quantity_applications')).toBeLessThan(enterpriseOrder.indexOf('marketplace_contract_item_bindings'));
    expect(enterpriseOrder.indexOf('marketplace_quantity_applications')).toBeLessThan(enterpriseOrder.indexOf('client_contracts'));
    expect(enterpriseOrder.indexOf('marketplace_quantity_applications')).toBeLessThan(enterpriseOrder.indexOf('contract_lines'));
    expect(enterpriseOrder.indexOf('marketplace_quantity_applications')).toBeLessThan(enterpriseOrder.indexOf('contract_line_service_configuration'));
    expect(enterpriseOrder.indexOf('marketplace_quantity_applications')).toBeLessThan(enterpriseOrder.indexOf('service_catalog'));
    expect(enterpriseOrder.indexOf('marketplace_workflow_occurrences')).toBeLessThan(enterpriseOrder.indexOf('marketplace_renewal_window_rules'));
    expect(enterpriseOrder.indexOf('marketplace_workflow_occurrences')).toBeLessThan(enterpriseOrder.indexOf('marketplace_reconciliation_issue_history'));
    expect(enterpriseOrder.indexOf('marketplace_workflow_occurrences')).toBeLessThan(enterpriseOrder.indexOf('marketplace_reconciliation_issues'));
    expect(enterpriseOrder.indexOf('marketplace_workflow_occurrences')).toBeLessThan(enterpriseOrder.indexOf('marketplace_contract_item_bindings'));
    expect(enterpriseOrder.indexOf('marketplace_workflow_occurrences')).toBeLessThan(enterpriseOrder.indexOf('marketplace_subject_mappings'));
    expect(enterpriseOrder.indexOf('marketplace_workflow_occurrences')).toBeLessThan(enterpriseOrder.indexOf('marketplace_supplier_offers'));
    expect(enterpriseOrder.indexOf('marketplace_workflow_occurrences')).toBeLessThan(enterpriseOrder.indexOf('marketplace_sources'));
    expect(enterpriseOrder.indexOf('marketplace_workflow_occurrences')).toBeLessThan(enterpriseOrder.indexOf('marketplace_connections'));
    expect(enterpriseOrder.indexOf('marketplace_workflow_occurrences')).toBeLessThan(enterpriseOrder.indexOf('clients'));
    expect(enterpriseOrder.indexOf('marketplace_workflow_occurrences')).toBeLessThan(enterpriseOrder.indexOf('client_contracts'));
    expect(enterpriseOrder.indexOf('marketplace_workflow_occurrences')).toBeLessThan(enterpriseOrder.indexOf('contract_lines'));
    expect(enterpriseOrder.indexOf('marketplace_workflow_occurrences')).toBeLessThan(enterpriseOrder.indexOf('service_catalog'));
    expect(enterpriseOrder.indexOf('marketplace_renewal_window_rules')).toBeLessThan(enterpriseOrder.indexOf('marketplace_subject_mappings'));
    expect(enterpriseOrder.indexOf('marketplace_renewal_window_rules')).toBeLessThan(enterpriseOrder.indexOf('marketplace_supplier_offers'));
    expect(enterpriseOrder.indexOf('marketplace_renewal_window_rules')).toBeLessThan(enterpriseOrder.indexOf('marketplace_external_identities'));
    expect(enterpriseOrder.indexOf('marketplace_renewal_window_rules')).toBeLessThan(enterpriseOrder.indexOf('marketplace_connections'));
    expect(enterpriseOrder.indexOf('marketplace_renewal_window_rules')).toBeLessThan(enterpriseOrder.indexOf('service_catalog'));
    expect(enterpriseOrder.indexOf('marketplace_reconciliation_issue_history')).toBeLessThan(enterpriseOrder.indexOf('marketplace_reconciliation_issues'));
    expect(enterpriseOrder.indexOf('marketplace_reconciliation_issues')).toBeLessThan(enterpriseOrder.indexOf('marketplace_contract_item_bindings'));
    expect(enterpriseOrder.indexOf('marketplace_reconciliation_issues')).toBeLessThan(enterpriseOrder.indexOf('marketplace_subject_mappings'));
    expect(enterpriseOrder.indexOf('marketplace_reconciliation_issues')).toBeLessThan(enterpriseOrder.indexOf('marketplace_supplier_offers'));
    expect(enterpriseOrder.indexOf('marketplace_reconciliation_issues')).toBeLessThan(enterpriseOrder.indexOf('marketplace_sources'));
    expect(enterpriseOrder.indexOf('marketplace_reconciliation_issues')).toBeLessThan(enterpriseOrder.indexOf('marketplace_connections'));
    expect(enterpriseOrder.indexOf('marketplace_reconciliation_issues')).toBeLessThan(enterpriseOrder.indexOf('clients'));
    expect(enterpriseOrder.indexOf('marketplace_reconciliation_issues')).toBeLessThan(enterpriseOrder.indexOf('client_contracts'));
    expect(enterpriseOrder.indexOf('marketplace_reconciliation_issues')).toBeLessThan(enterpriseOrder.indexOf('contract_lines'));
    expect(enterpriseOrder.indexOf('marketplace_reconciliation_issues')).toBeLessThan(enterpriseOrder.indexOf('contract_line_service_configuration'));
    expect(enterpriseOrder.indexOf('marketplace_reconciliation_issues')).toBeLessThan(enterpriseOrder.indexOf('service_catalog'));
    expect(enterpriseOrder.indexOf('marketplace_contract_item_bindings')).toBeLessThan(enterpriseOrder.indexOf('marketplace_subject_mappings'));
    expect(enterpriseOrder.indexOf('marketplace_contract_item_bindings')).toBeLessThan(enterpriseOrder.indexOf('marketplace_supplier_offers'));
    expect(enterpriseOrder.indexOf('marketplace_contract_item_bindings')).toBeLessThan(enterpriseOrder.indexOf('client_contracts'));
    expect(enterpriseOrder.indexOf('marketplace_contract_item_bindings')).toBeLessThan(enterpriseOrder.indexOf('contract_lines'));
    expect(enterpriseOrder.indexOf('marketplace_contract_item_bindings')).toBeLessThan(enterpriseOrder.indexOf('contract_line_service_configuration'));
    expect(enterpriseOrder.indexOf('marketplace_contract_item_bindings')).toBeLessThan(enterpriseOrder.indexOf('service_catalog'));
    expect(enterpriseOrder.indexOf('marketplace_pricing_review_issues')).toBeLessThan(enterpriseOrder.indexOf('marketplace_pricing_decisions'));
    expect(enterpriseOrder.indexOf('marketplace_pricing_review_issues')).toBeLessThan(enterpriseOrder.indexOf('marketplace_pricing_policy_assignments'));
    expect(enterpriseOrder.indexOf('marketplace_pricing_review_issues')).toBeLessThan(enterpriseOrder.indexOf('marketplace_pricing_policy_versions'));
    expect(enterpriseOrder.indexOf('marketplace_pricing_review_issues')).toBeLessThan(enterpriseOrder.indexOf('marketplace_pricing_policies'));
    expect(enterpriseOrder.indexOf('marketplace_pricing_review_issues')).toBeLessThan(enterpriseOrder.indexOf('marketplace_offer_costs'));
    expect(enterpriseOrder.indexOf('marketplace_pricing_review_issues')).toBeLessThan(enterpriseOrder.indexOf('marketplace_supplier_offers'));
    expect(enterpriseOrder.indexOf('marketplace_pricing_publications')).toBeLessThan(enterpriseOrder.indexOf('marketplace_pricing_decisions'));
    expect(enterpriseOrder.indexOf('marketplace_pricing_publications')).toBeLessThan(enterpriseOrder.indexOf('marketplace_pricing_policy_assignments'));
    expect(enterpriseOrder.indexOf('marketplace_pricing_publications')).toBeLessThan(enterpriseOrder.indexOf('marketplace_pricing_policy_versions'));
    expect(enterpriseOrder.indexOf('marketplace_pricing_publications')).toBeLessThan(enterpriseOrder.indexOf('marketplace_pricing_policies'));
    expect(enterpriseOrder.indexOf('marketplace_pricing_decisions')).toBeLessThan(enterpriseOrder.indexOf('marketplace_pricing_policy_assignments'));
    expect(enterpriseOrder.indexOf('marketplace_pricing_decisions')).toBeLessThan(enterpriseOrder.indexOf('marketplace_pricing_policy_versions'));
    expect(enterpriseOrder.indexOf('marketplace_pricing_decisions')).toBeLessThan(enterpriseOrder.indexOf('marketplace_pricing_policies'));
    expect(enterpriseOrder.indexOf('marketplace_pricing_decisions')).toBeLessThan(enterpriseOrder.indexOf('marketplace_offer_costs'));
    expect(enterpriseOrder.indexOf('marketplace_pricing_decisions')).toBeLessThan(enterpriseOrder.indexOf('marketplace_supplier_offers'));
    expect(enterpriseOrder.indexOf('marketplace_pricing_policy_assignments')).toBeLessThan(enterpriseOrder.indexOf('marketplace_pricing_policies'));
    expect(enterpriseOrder.indexOf('marketplace_pricing_policy_assignments')).toBeLessThan(enterpriseOrder.indexOf('marketplace_supplier_offers'));
    expect(enterpriseOrder.indexOf('marketplace_pricing_policy_versions')).toBeLessThan(enterpriseOrder.indexOf('marketplace_pricing_policies'));
    expect(enterpriseOrder.indexOf('marketplace_pool_allocation_shares')).toBeLessThan(enterpriseOrder.indexOf('marketplace_subject_mappings'));
    expect(enterpriseOrder.indexOf('marketplace_pool_allocation_shares')).toBeLessThan(enterpriseOrder.indexOf('marketplace_observations'));
    expect(enterpriseOrder.indexOf('marketplace_pool_allocation_shares')).toBeLessThan(enterpriseOrder.indexOf('marketplace_external_identities'));
    expect(enterpriseOrder.indexOf('marketplace_pool_allocation_shares')).toBeLessThan(enterpriseOrder.indexOf('marketplace_connections'));
    expect(enterpriseOrder.indexOf('marketplace_pool_allocation_shares')).toBeLessThan(enterpriseOrder.indexOf('clients'));
    expect(enterpriseOrder.indexOf('marketplace_pool_funding_links')).toBeLessThan(enterpriseOrder.indexOf('marketplace_subject_mappings'));
    expect(enterpriseOrder.indexOf('marketplace_pool_funding_links')).toBeLessThan(enterpriseOrder.indexOf('service_catalog'));
    expect(enterpriseOrder.indexOf('marketplace_snapshot_cycle_seen')).toBeLessThan(enterpriseOrder.indexOf('marketplace_external_identities'));
    expect(enterpriseOrder.indexOf('marketplace_snapshot_cycle_seen')).toBeLessThan(enterpriseOrder.indexOf('marketplace_sources'));
    expect(enterpriseOrder.indexOf('marketplace_scope_coverage')).toBeLessThan(enterpriseOrder.indexOf('marketplace_sources'));
    expect(enterpriseOrder.indexOf('marketplace_ingestion_row_rejections')).toBeLessThan(enterpriseOrder.indexOf('marketplace_ingestion_staged_pages'));
    expect(enterpriseOrder.indexOf('marketplace_ingestion_staged_pages')).toBeLessThan(enterpriseOrder.indexOf('marketplace_ingestion_runs'));
    expect(enterpriseOrder.indexOf('marketplace_ingestion_runs')).toBeLessThan(enterpriseOrder.indexOf('marketplace_sources'));
    expect(enterpriseOrder.indexOf('marketplace_stream_checkpoints')).toBeLessThan(enterpriseOrder.indexOf('marketplace_sources'));
    expect(enterpriseOrder.indexOf('marketplace_mapping_reviews')).toBeLessThan(enterpriseOrder.indexOf('marketplace_subject_mappings'));
    expect(enterpriseOrder.indexOf('marketplace_mapping_reviews')).toBeLessThan(enterpriseOrder.indexOf('marketplace_account_mappings'));
    expect(enterpriseOrder.indexOf('marketplace_mapping_reviews')).toBeLessThan(enterpriseOrder.indexOf('marketplace_supplier_offers'));
    expect(enterpriseOrder.indexOf('marketplace_subject_mappings')).toBeLessThan(enterpriseOrder.indexOf('marketplace_supplier_offers'));
    expect(enterpriseOrder.indexOf('marketplace_subject_mappings')).toBeLessThan(enterpriseOrder.indexOf('marketplace_external_identities'));
    expect(enterpriseOrder.indexOf('marketplace_account_mappings')).toBeLessThan(enterpriseOrder.indexOf('marketplace_connections'));
    expect(enterpriseOrder.indexOf('marketplace_offer_costs')).toBeLessThan(enterpriseOrder.indexOf('marketplace_supplier_offers'));
    expect(enterpriseOrder.indexOf('marketplace_offer_costs')).toBeLessThan(enterpriseOrder.indexOf('marketplace_observations'));
    expect(enterpriseOrder.indexOf('marketplace_supplier_offers')).toBeLessThan(enterpriseOrder.indexOf('marketplace_external_identities'));
    expect(enterpriseOrder.indexOf('marketplace_observations')).toBeLessThan(enterpriseOrder.indexOf('marketplace_external_identities'));
    expect(enterpriseOrder.indexOf('marketplace_observations')).toBeLessThan(enterpriseOrder.indexOf('marketplace_sources'));
    expect(enterpriseOrder.indexOf('marketplace_external_identities')).toBeLessThan(enterpriseOrder.indexOf('marketplace_connections'));
    expect(enterpriseOrder.indexOf('marketplace_sources')).toBeLessThan(enterpriseOrder.indexOf('marketplace_connections'));
    expect(computeTenantDeletionOrder(TENANT_TABLE_MANIFEST).violations).toEqual([]);
    expect(TENANT_TABLE_MANIFEST[0].scope).toEqual({ scope: 'tenant' });
  });
});

const ACTIVITY = path.resolve(__dirname, '../../activities/tenant-deletion-activities.ts');

function parseActivityLiteral(): string[] {
  const content = readFileSync(ACTIVITY, 'utf-8');
  const match = content.match(/const\s+TENANT_TABLES_DELETION_ORDER\s*:\s*string\[\]\s*=\s*\[([\s\S]*?)\n\];/);
  if (!match) throw new Error('TENANT_TABLES_DELETION_ORDER not found');
  return [...match[1].replace(/\/\/.*$/gm, '').matchAll(/'([a-z_0-9]+)'/g)].map(m => m[1]);
}

describe('tenant table manifest golden order', () => {
  it('computed order equals the activity literal element for element, with zero violations', () => {
    const literal = parseActivityLiteral();
    const computed = computeTenantDeletionOrder(TENANT_TABLE_MANIFEST);
    expect(computed.violations).toEqual([]);
    expect(computed.order).toEqual(literal);
    expect(tenantDeletionOrder(TENANT_TABLE_MANIFEST)).toEqual(literal);
  });

  it('declares each S22 accounting table once, immediately before its parent operation', () => {
    const order = tenantDeletionOrder(TENANT_TABLE_MANIFEST);
    const tables = ['algapay_accounting_reconciliations', 'algapay_accounting_steps', 'algapay_accounting_evidence'];
    expect(order.filter(table => tables.includes(table))).toEqual(tables);
    const operation = order.indexOf('accounting_sync_operations');
    expect(order.slice(operation - tables.length, operation)).toEqual(tables);
  });

  it('deletes outbound routes, operations and channels in dependency order', () => {
    const order = tenantDeletionOrder(TENANT_TABLE_MANIFEST);
    const operations = order.indexOf('email_conversation_send_operations');
    const routes = order.indexOf('email_conversation_outbound_routes');
    const followUps = order.indexOf('email_conversation_follow_ups');
    expect(followUps).toBeGreaterThanOrEqual(0);
    expect(followUps).toBeLessThan(order.indexOf('conversations'));
    const receipts = order.indexOf('email_conversation_inbound_receipts');
    expect(receipts).toBeGreaterThanOrEqual(0);
    for (const parent of ['email_conversation_channels', 'email_providers', 'conversation_message_publications']) {
      expect(receipts).toBeLessThan(order.indexOf(parent));
    }
    expect(routes).toBeGreaterThanOrEqual(0);
    expect(routes).toBeLessThan(operations);
    expect(operations).toBeGreaterThanOrEqual(0);
    expect(order.indexOf('email_conversation_channels')).toBeGreaterThan(operations);
  });

  it('has 755 unique ordered names, including AlgaPay adjustment notices, tenant exports, contact group memberships, invoice evidence snapshots & segments, comment time entry links, report schedules, assignment-scoped recurring-unit revisions, multi-segment recurring-unit adjustments, marketplace workflow occurrences, marketplace renewal window rules, marketplace quantity applications, marketplace reconciliation issues & history, marketplace contract bindings, marketplace pricing publication/review issues, pricing policies, pool allocation, coverage/temporal state, ingestion runtime, catalog mapping & evidence core, catalog price books, call ticket claims, pending Zoom Phone media, board notification rule escalations, KB article client restrictions, the acceptance engine tables, asset checkout settings, the AlgaPay persistence tables, the close-delivery ledger, saved source connections, conversation file tables, tenant payment terms, task description image tables, Entra contact link transitions, Entra legacy co-managed seat reviews, Entra transition pending effects, the Salesbuildr connection and its inbound records, invoice copy recipients and named ticket conversations and the tax provider tables, and held conversation replies', () => {
    const order = tenantDeletionOrder(TENANT_TABLE_MANIFEST);
    expect(order).toHaveLength(755);
    expect(new Set(order).size).toBe(755);
    expect(order.indexOf('algapay_adjustment_notice_deliveries')).toBeLessThan(order.indexOf('algapay_adjustment_notices'));
    expect(order.indexOf('algapay_adjustment_notices')).toBeLessThan(order.indexOf('algapay_adjustments'));
    expect(order).toContain('conversation_lineage');
    expect(order.indexOf('conversation_lineage')).toBeLessThan(order.indexOf('tickets'));
    expect(order).toContain('conversation_drafts');
    expect(order.indexOf('conversation_drafts')).toBeLessThan(order.indexOf('conversations'));
    expect(order).toContain('conversation_ai_runs');
    expect(order).toContain('conversation_message_publications');
    expect(order.indexOf('conversation_message_publications')).toBeLessThan(order.indexOf('conversations'));
    expect(order).toContain('conversation_notification_deliveries');
    expect(order.indexOf('conversation_notification_deliveries')).toBeLessThan(order.indexOf('conversation_message_events'));
    for (const table of ['conversation_message_events', 'conversation_participants']) {
      expect(order).toContain(table);
      expect(order.indexOf(table)).toBeLessThan(order.indexOf('conversations'));
    }
    expect(order).toContain('entra_legacy_co_managed_seat_reviews');
    expect(order.indexOf('entra_legacy_co_managed_seat_reviews')).toBeLessThan(order.indexOf('entra_contact_link_transitions'));
    expect(order).toContain('client_invoice_copy_recipients');
    for (const parent of ['client_billing_profiles', 'contacts', 'clients']) {
      expect(order.indexOf('client_invoice_copy_recipients')).toBeLessThan(order.indexOf(parent));
    }
    expect(order).toContain('entra_transition_pending_effects');
    expect(order.indexOf('entra_transition_pending_effects')).toBeLessThan(order.indexOf('entra_contact_link_transitions'));
    expect(order).toContain('entra_contact_link_transitions');
    expect(order.indexOf('entra_contact_link_transitions')).toBeLessThan(order.indexOf('entra_contact_links'));
    expect(order).toContain('marketplace_invoice_evidence_snapshots');
    expect(order).toContain('marketplace_invoice_evidence_snapshot_segments');
    expect(order).toContain('contract_assignment_unit_pricing_revisions');
    expect(order).toContain('contract_recurring_unit_adjustment_segments');
    expect(order).toContain('marketplace_quantity_applications');
    expect(order).toContain('marketplace_workflow_occurrences');
    expect(order).toContain('marketplace_renewal_window_rules');
    expect(order).toContain('marketplace_reconciliation_issues');
    expect(order).toContain('marketplace_reconciliation_issue_history');
    expect(order).toContain('zoom_phone_pending_media');
    expect(order).toContain('project_task_description_upload_sessions');
    expect(order.indexOf('comment_time_entries')).toBeLessThan(order.indexOf('time_entries'));
    expect(order.indexOf('comment_time_entries')).toBeLessThan(order.indexOf('comments'));
    expect(order).toContain('project_template_task_images');
    expect(order).toContain('report_schedule_runs');
    expect(order).toContain('report_schedules');
    expect(order.indexOf('report_schedule_runs')).toBeLessThan(order.indexOf('report_schedules'));
    expect(order).toContain('tenant_payment_terms');
    expect(order).toContain('catalog_price_books');
    expect(order).toContain('telephony_call_ticket_claims');
    expect(order).toContain('catalog_price_book_staged_prices');
    // An export's download audit rows go before the export they belong to.
    expect(order).toContain('tenant_export_jobs');
    expect(order.indexOf('tenant_export_downloads')).toBeLessThan(order.indexOf('tenant_export_jobs'));
    expect(order).toContain('board_notification_rule_escalations');
    expect(order.indexOf('board_notification_rule_escalations')).toBeLessThan(order.indexOf('board_notification_rules'));
  });

  it('deletes every AlgaPay child before the connection, delegation, transaction and invoice rows it references', () => {
    const order = tenantDeletionOrder(TENANT_TABLE_MANIFEST);
    const before = (child: string, parent: string) =>
      expect(order.indexOf(child), `${child} before ${parent}`).toBeLessThan(order.indexOf(parent));
    for (const child of [
      'algapay_merchant_mappings',
      'algapay_invoice_delegations',
      'algapay_command_outbox',
      'algapay_event_inbox',
      'algapay_event_cursors',
      'algapay_delivery_records',
      'algapay_attempt_reservations',
      'algapay_transaction_identities',
      'algapay_allocation_identities',
      'algapay_fee_records',
      'algapay_payouts',
      'algapay_disputes',
      'algapay_reconciliation_discrepancies',
    ]) {
      before(child, 'algapay_connections');
    }
    before('algapay_invoice_delegations', 'algapay_merchant_mappings');
    for (const child of [
      'algapay_command_outbox',
      'algapay_delivery_records',
      'algapay_attempt_reservations',
      'algapay_transaction_identities',
      'algapay_fee_records',
      'algapay_disputes',
      'algapay_reconciliation_discrepancies',
    ]) {
      before(child, 'algapay_invoice_delegations');
    }
    before('algapay_allocation_identities', 'algapay_transaction_identities');
    before('algapay_transaction_identities', 'algapay_event_inbox');
    before('algapay_invoice_delegations', 'invoices');
    before('algapay_allocation_identities', 'invoices');
    before('algapay_fee_records', 'invoices');
    before('algapay_disputes', 'invoices');
    before('algapay_reconciliation_discrepancies', 'invoices');
  });

  it('deletes acceptance requests before their append-only decisions, so decisions leave only through the request cascade', () => {
    const order = tenantDeletionOrder(TENANT_TABLE_MANIFEST);
    for (const table of ['acceptance_requests', 'acceptance_links', 'acceptance_decisions']) expect(order).toContain(table);
    // The acceptance_decisions trigger refuses a direct DELETE while the parent request exists.
    expect(order.indexOf('acceptance_requests')).toBeLessThan(order.indexOf('acceptance_decisions'));
    expect(order.indexOf('acceptance_requests')).toBeLessThan(order.indexOf('acceptance_links'));
  });

  it('keeps deleting the retired portable restore tables until their contract drop, and AMP staged attachments before their jobs', () => {
    const order = tenantDeletionOrder(TENANT_TABLE_MANIFEST);
    // The tables survive this release for N-1 (blue/green) compatibility, so tenant deletion must still clear them.
    for (const retired of ['portable_workspace_activations', 'portable_restore_suspensions', 'portable_workspace_restores', 'portable_workspace_restore_uploads']) {
      expect(order).toContain(retired);
    }
    expect(order.indexOf('portable_workspace_activations')).toBeLessThan(order.indexOf('portable_workspace_restores'));
    expect(order).toContain('migration_staged_attachments');
    expect(order.indexOf('migration_staged_attachments')).toBeLessThan(order.indexOf('migration_jobs'));
  });

  it('deletes stopwatch session entry links before their sessions and time entries', () => {
    const order = tenantDeletionOrder(TENANT_TABLE_MANIFEST);
    expect(order).toContain('time_tracking_session_entries');
    expect(order.indexOf('time_tracking_session_entries')).toBeLessThan(order.indexOf('time_tracking_sessions'));
    expect(order.indexOf('time_tracking_session_entries')).toBeLessThan(order.indexOf('time_entries'));
  });

  it('deletes asset numbering dependents before assets and their immutable claims', () => {
    const order = tenantDeletionOrder(TENANT_TABLE_MANIFEST);
    const tables = ['asset_tag_audit', 'asset_tag_activation', 'asset_number_reservations', 'assets', 'asset_tag_legacy_bindings', 'asset_tag_claims'];
    expect(order.filter(table => tables.includes(table))).toEqual(tables);
    expect(order.indexOf('asset_number_reservations')).toBeLessThan(order.indexOf('clients'));
  });

  it('deletes time sheet notes before their parent time sheets', () => {
    const order = tenantDeletionOrder(TENANT_TABLE_MANIFEST);
    expect(order).toContain('time_sheet_notes');
    expect(order.indexOf('time_sheet_notes')).toBeLessThan(order.indexOf('time_sheets'));
  });

  it('schedules organization SLA history and priority mappings before their parents', () => {
    const order = tenantDeletionOrder(TENANT_TABLE_MANIFEST);
    const history = [
      'sla_organization_notification_events',
      'sla_organization_events',
      'sla_organization_obligations',
    ];
    expect(order.filter(table => history.includes(table))).toEqual(history);

    const mappings = ['co_managed_sla_priority_mappings', 'priorities'];
    expect(order.filter(table => mappings.includes(table))).toEqual(mappings);
  });

  it('declares the eleven breakCircularDependencies FKs as null-before-delete', () => {
    const declared = SHARED_TENANT_TABLE_MANIFEST.flatMap(e => (e.references ?? []).map(r => `${e.table}.${r.column}->${r.table}`)).sort();
    expect(declared).toEqual([
      'assets.stock_unit_id->stock_units',
      'authorization_bundles.published_revision_id->authorization_bundle_revisions',
      'clients.account_manager_id->users',
      'contacts.client_id->clients',
      'credit_tracking.refund_origin_leg_id,billing_profile_id->algapay_refund_credit_origins',
      'inbound_ticket_defaults.client_id->clients',
      'invoices.refund_origin_leg_id,billing_profile_id->algapay_refund_credit_origins',
      'opportunities.suggestion_id->opportunity_suggestions',
      'statuses.board_id->boards',
      'stock_units.allocated_staging_line_id->project_staging_lines',
      'transactions.refund_origin_leg_id,billing_profile_id->algapay_refund_credit_origins',
    ]);
  });

  it('keeps the eleven declarations in step with the breakCircularDependencies source', () => {
    const src = readFileSync(ACTIVITY, 'utf-8');
    const start = src.indexOf('breakCircularDependencies');
    expect(start).toBeGreaterThan(-1);
    const body = src.slice(start);
    for (const [table, column] of [
      ['assets', 'stock_unit_id'], ['authorization_bundles', 'published_revision_id'], ['clients', 'account_manager_id'],
      ['contacts', 'client_id'], ['inbound_ticket_defaults', 'client_id'], ['opportunities', 'suggestion_id'],
      ['statuses', 'board_id'], ['stock_units', 'allocated_staging_line_id'],
      ['invoices', 'refund_origin_leg_id'], ['transactions', 'refund_origin_leg_id'], ['credit_tracking', 'refund_origin_leg_id'],
    ]) {
      expect(body, `${table}.${column}`).toMatch(new RegExp(`${table}[\\s\\S]{0,400}${column}`));
    }
  });
});
