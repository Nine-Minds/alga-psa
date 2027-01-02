import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
  TENANT_TABLE_MANIFEST,
  TenantManifestCycleError,
  computeTenantDeletionOrder,
  deletionEdges,
  placeTenantTable,
  tenantDeletionOrder,
  type TenantTableEntry,
} from './tenantTableManifest';
import { TENANT_TABLE_FOREIGN_KEYS, type TenantTableForeignKey } from './tenantTableForeignKeys';

const ACTIVITY = path.resolve(__dirname, '../../../../ee/temporal-workflows/src/activities/tenant-deletion-activities.ts');

function parseActivityLiteral(): string[] {
  const content = readFileSync(ACTIVITY, 'utf-8');
  const match = content.match(/const\s+TENANT_TABLES_DELETION_ORDER\s*:\s*string\[\]\s*=\s*\[([\s\S]*?)\n\];/);
  if (!match) throw new Error('TENANT_TABLES_DELETION_ORDER not found');
  return [...match[1].replace(/\/\/.*$/gm, '').matchAll(/'([a-z_0-9]+)'/g)].map(m => m[1]);
}

describe('tenant table manifest golden order', () => {
  it('includes description upload sessions in tenant erasure', () => {
    expect(TENANT_TABLE_MANIFEST.find(entry => entry.table === 'project_task_description_upload_sessions')).toMatchObject({ deletion: 'ordered' });
    expect(tenantDeletionOrder()).toContain('project_task_description_upload_sessions');
  });
  it('shared manifest order matches shared entries in the activity literal', () => {
    const literal = parseActivityLiteral();
    const computed = computeTenantDeletionOrder();
    const sharedTables = new Set(TENANT_TABLE_MANIFEST.map(entry => entry.table));
    expect(computed.violations).toEqual([]);
    expect(computed.order).toEqual(literal.filter(table => sharedTables.has(table)));
    expect(computeTenantDeletionOrder(TENANT_TABLE_MANIFEST)).toEqual(computed);
    expect(tenantDeletionOrder()).toEqual(computed.order);
  });

  it('orders Stripe customer mappings before the bindings their ownership FK restricts', () => {
    const ownerFk = deletionEdges().filter(fk => fk.name === 'stripe_customers_binding_owner_fk');
    expect(ownerFk).toEqual([expect.objectContaining({ child: 'stripe_customers', parent: 'stripe_customer_bindings' })]);
    const order = tenantDeletionOrder();
    expect(order.indexOf('stripe_customers')).toBeGreaterThanOrEqual(0);
    expect(order.indexOf('stripe_customers')).toBeLessThan(order.indexOf('stripe_customer_bindings'));
  });

  it('deletes email send operations and correspondents before channels, then removes their mailbox and conversation parents', () => {
    const order = tenantDeletionOrder();
    const channels = order.indexOf('email_conversation_channels');
    const correspondents = order.indexOf('email_conversation_correspondents');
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
    expect(operations).toBeLessThan(channels);
    expect(correspondents).toBeGreaterThanOrEqual(0);
    expect(correspondents).toBeLessThan(channels);
    for (const parent of ['email_sender_addresses', 'conversations']) {
      expect(channels).toBeLessThan(order.indexOf(parent));
    }
  });

  it('orders adjustment effects and refund provenance around the existing billing records', () => {
    const order = tenantDeletionOrder();
    expect(order.indexOf('algapay_adjustment_effects')).toBeLessThan(order.indexOf('algapay_adjustment_attempts'));
    expect(order.indexOf('algapay_adjustments')).toBeLessThan(order.indexOf('invoices'));
    expect(order.indexOf('algapay_refund_credit_origins')).toBeLessThan(order.indexOf('algapay_adjustment_legs'));
    expect(deletionEdges()).not.toContainEqual(expect.objectContaining({
      child: 'invoices', parent: 'algapay_refund_credit_origins',
    }));
  });

  it('has 719 unique ordered names, including catalog rate revisions, tenant exports, contact group memberships, report schedules, assignment-scoped recurring-unit revisions, multi-segment recurring-unit adjustments, catalog price books, call ticket claims, pending Zoom Phone media, comment attachment drafts, comment time entry links, board notification rule escalations, knowledge base article client restrictions, asset checkout settings, the AlgaPay persistence tables, the close-delivery ledger, saved source connections, conversation file tables, tenant payment terms, task description upload sessions, template task images, Entra contact link transitions, Entra legacy co-managed seat reviews, Entra transition pending effects, the Salesbuildr connection and its inbound records, invoice copy recipients, named ticket conversations and the tax provider tables, and held conversation replies', () => {
    const order = tenantDeletionOrder();
    expect(order).toHaveLength(719);
    expect(new Set(order).size).toBe(719);
    expect(order).toContain('catalog_rate_revisions');
    expect(order).toContain('email_conversation_held_sources');
    expect(order).toContain('conversation_lineage');
    expect(order.indexOf('conversation_lineage')).toBeLessThan(order.indexOf('tickets'));
    expect(order.indexOf('tax_provider_line_results')).toBeLessThan(order.indexOf('tax_provider_documents'));
    expect(order.indexOf('tax_provider_documents')).toBeLessThan(order.indexOf('invoice_charges'));
    expect(order.indexOf('tax_provider_documents')).toBeLessThan(order.indexOf('invoices'));
    expect(order).toContain('tax_provider_operations');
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
    for (const parent of ['contacts', 'client_portal_visibility_groups']) {
      expect(order.indexOf('client_portal_visibility_group_contacts')).toBeLessThan(order.indexOf(parent));
    }
    expect(order).toContain('entra_legacy_co_managed_seat_reviews');
    expect(order.indexOf('entra_legacy_co_managed_seat_reviews')).toBeLessThan(order.indexOf('entra_contact_link_transitions'));
    expect(order).toContain('client_invoice_copy_recipients');
    expect(order.indexOf('client_invoice_copy_recipients')).toBeLessThan(order.indexOf('client_billing_profiles'));
    expect(order).toContain('entra_transition_pending_effects');
    expect(order.indexOf('entra_transition_pending_effects')).toBeLessThan(order.indexOf('entra_contact_link_transitions'));
    expect(order).toContain('entra_contact_link_transitions');
    expect(order.indexOf('entra_contact_link_transitions')).toBeLessThan(order.indexOf('entra_contact_links'));
    expect(order).toContain('contract_assignment_unit_pricing_revisions');
    expect(order).toContain('contract_recurring_unit_adjustment_segments');
    expect(order).toContain('comment_time_entries');
    expect(order).toContain('algapay_fee_records');
    expect(order).toContain('algapay_payouts');
    expect(order).toContain('algapay_disputes');
    expect(order).toContain('algapay_reconciliation_discrepancies');
    expect(order).toContain('algapay_billing_profile_authorizations');
    expect(order).toContain('algapay_invoice_cap_approvals');
    expect(order).toContain('project_task_description_upload_sessions');
    expect(order).toContain('project_template_task_images');
    expect(order).toContain('report_schedule_runs');
    expect(order).toContain('report_schedules');
    expect(order.indexOf('report_schedule_runs')).toBeLessThan(order.indexOf('report_schedules'));
    expect(order).toContain('tenant_payment_terms');
    expect(order).toContain('catalog_price_books');
    expect(order).toContain('telephony_call_ticket_claims');
    expect(order).toContain('zoom_phone_pending_media');
    expect(order).toContain('catalog_price_book_staged_prices');
    // An export's download audit rows go before the export they belong to.
    expect(order).toContain('tenant_export_jobs');
    expect(order.indexOf('tenant_export_downloads')).toBeLessThan(order.indexOf('tenant_export_jobs'));
    expect(order).toContain('comment_attachment_drafts');
    expect(order).toContain('board_notification_rule_escalations');
    expect(order.indexOf('board_notification_rule_escalations')).toBeLessThan(order.indexOf('board_notification_rules'));
    // A restricted article's client rows go before the article they belong to.
    expect(order).toContain('kb_article_clients');
    expect(order.indexOf('kb_article_clients')).toBeLessThan(order.indexOf('kb_articles'));
  });

  it('deletes client-keyed fixed-fee entries before their ordered foreign-key parents', () => {
    const table = 'ticket_fixed_fee_services';
    const entry = TENANT_TABLE_MANIFEST.find(entry => entry.table === table);
    expect(entry).toMatchObject({ deletion: 'ordered', clientKeyed: { by: 'column', column: 'client_id' } });
    const order = tenantDeletionOrder();
    const foreignKeys = TENANT_TABLE_FOREIGN_KEYS.filter(fk => fk.child === table);
    expect(foreignKeys.map(fk => fk.parent).sort()).toEqual(['clients', 'service_catalog', 'tenants', 'tickets']);
    expect(order.indexOf(table)).toBeGreaterThan(-1);
    for (const fk of foreignKeys.filter(fk => fk.parent !== 'tenants')) {
      expect(order.indexOf(table), fk.name).toBeLessThan(order.indexOf(fk.parent));
    }
  });

  it('declares the breakCircularDependencies FKs as null-before-delete', () => {
    const declared = TENANT_TABLE_MANIFEST.flatMap(e => (e.references ?? []).map(r => `${e.table}.${r.column}->${r.table}`)).sort();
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

  it('keeps the declarations in step with the breakCircularDependencies source', () => {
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

describe('ordering engine', () => {
  const fk = (child: string, parent: string, column = 'x_id'): TenantTableForeignKey =>
    ({ child, parent, column, deleteRule: 'NO ACTION', name: `${child}_${parent}` });
  const ordered = (...tables: string[]): TenantTableEntry[] => tables.map(table => ({ table, deletion: 'ordered' }));

  it('returns a valid declared order unchanged', () => {
    const r = computeTenantDeletionOrder(ordered('c', 'b', 'a'), [fk('c', 'b'), fk('b', 'a')]);
    expect(r.order).toEqual(['c', 'b', 'a']);
    expect(r.violations).toEqual([]);
  });

  it('reports violations and computes a legal order', () => {
    const r = computeTenantDeletionOrder(ordered('a', 'b'), [fk('b', 'a')]);
    expect(r.order).toEqual(['b', 'a']);
    expect(r.violations).toHaveLength(1);
    expect(r.insertions.map(i => i.table).sort()).toEqual(['a', 'b']);
  });

  it('raises TenantManifestCycleError for an undeclared cycle', () => {
    expect(() => computeTenantDeletionOrder(ordered('a', 'b'), [fk('a', 'b'), fk('b', 'a')])).toThrow(TenantManifestCycleError);
  });

  it('accepts a cycle broken by a null-before-delete declaration', () => {
    const manifest: TenantTableEntry[] = [
      { table: 'a', deletion: 'ordered', references: [{ table: 'b', column: 'b_id', onDelete: 'NO ACTION', resolution: 'null-before-delete' }] },
      { table: 'b', deletion: 'ordered' },
    ];
    const r = computeTenantDeletionOrder(manifest, [fk('a', 'b', 'b_id'), fk('b', 'a', 'a_id')]);
    expect(r.order).toEqual(['b', 'a']);
  });

  it('placeTenantTable gives the legal window for a new table', () => {
    const w = placeTenantTable('n', ['c', 'b', 'a'], [fk('c', 'n'), fk('n', 'a')], ordered('c', 'b', 'a'));
    expect(w.mustFollow).toEqual(['c']);
    expect(w.mustPrecede).toEqual(['a']);
    expect(w.insertAfter).toBe('c');
    expect(w.earliestIndex).toBeLessThanOrEqual(w.latestIndex);
  });

  it('does not run on the runtime path: tenantDeletionOrder never throws on a cyclic custom manifest', () => {
    expect(tenantDeletionOrder(ordered('a', 'b'))).toEqual(['a', 'b']);
  });
});
