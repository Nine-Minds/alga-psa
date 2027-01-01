import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';

/**
 * Marketplace pricing of one product with a price list of its own and one fed by a provider, with
 * the quantities, calculations, issues and invoice evidence that hang on them. At least one row of
 * every table AMP 2.12 brought; with `stays`, also one of every kind it leaves behind.
 */
export type MarketplacePricingIds = Record<string, string>;

/** Every native table the fixture has to fill; the suite compares each of them. */
export const MARKETPLACE_PRICING_TABLES = ['marketplace_supplier_offers', 'marketplace_offer_costs', 'marketplace_pricing_policies', 'marketplace_pricing_policy_versions',
  'marketplace_pricing_policy_assignments', 'marketplace_pricing_decisions', 'marketplace_pricing_publications', 'marketplace_contract_item_bindings', 'marketplace_pricing_review_issues',
  'marketplace_reconciliation_issues', 'marketplace_reconciliation_issue_history', 'marketplace_invoice_evidence_snapshots', 'marketplace_invoice_evidence_snapshot_segments',
  'marketplace_renewal_window_rules'] as const;

/** What may never be in a package. */
export const CONNECTION_SECRET = 'vault://marketplace/client-secret-7f3a', CONNECTION_SETTING = 'partner-tenant-setting-51c2';

export async function seedMarketplacePricing(db: Knex, { tenant, user }: { tenant: string; user: string }, { stays }: { stays: boolean }): Promise<MarketplacePricingIds> {
  const id = new Proxy({} as MarketplacePricingIds, { get: (known, key: string) => known[key] ??= randomUUID() });
  const put = (table: string, row: Record<string, unknown>) => db(table).insert({ ...row, tenant });
  const start = '2026-09-01T00:00:00Z', month = { period_start: start, period_end: '2026-10-01T00:00:00Z' };

  await put('clients', { client_id: id.client, client_name: 'Harbor Dental', default_currency_code: 'USD' });
  await put('vendors', { vendor_id: id.vendor, vendor_name: 'Wholesale Cloud' });
  await put('service_types', { id: id.type, name: `Marketplace ${id.type.slice(0, 8)}`, is_active: true });
  for (const [service_id, service_name] of [[id.seat, 'Business seat'], [id.backup, 'Cloud backup']]) {
    await put('service_catalog', { service_id, service_name, custom_service_type_id: id.type, billing_method: 'fixed', item_kind: 'product' });
  }
  await put('service_prices', { price_id: id.price, service_id: id.seat, currency_code: 'USD', rate: 1500 });
  await put('contracts', { contract_id: id.contract, contract_name: 'Harbor seats', currency_code: 'USD', owner_client_id: id.client });
  await put('client_contracts', { client_contract_id: id.assignment, contract_id: id.contract, client_id: id.client, start_date: '2026-01-01', is_active: true });
  await put('contract_lines', { contract_line_id: id.line, contract_id: id.contract, contract_line_name: 'Seats', contract_line_type: 'Fixed', billing_timing: 'arrears', cadence_owner: 'contract' });
  for (const [config_id, service_id] of [[id.seatConfig, id.seat], [id.backupConfig, id.backup]]) {
    await put('contract_line_services', { contract_line_id: id.line, service_id, quantity: 10 });
    await put('contract_line_service_configuration', { config_id, contract_line_id: id.line, service_id, configuration_type: 'Fixed', quantity: 10 });
  }
  const revision = { contract_line_id: id.line, service_id: id.seat, config_id: id.seatConfig };
  await put('contract_line_unit_pricing_revisions', { ...revision, revision_id: id.revision, quantity: 12, unit_rate_cents: 1375, effective_period_start: '2026-09-01', mid_period_effective_date: '2026-08-16', created_by: user });
  await put('invoices', { invoice_id: id.invoice, invoice_number: `MP-${id.invoice.slice(0, 8)}`, client_id: id.client, client_contract_id: id.assignment, invoice_date: '2026-10-01', due_date: '2026-11-01', subtotal: 17200, tax: 0, total_amount: 17200, status: 'sent', currency_code: 'USD', finalized_at: '2026-10-01T09:00:00Z' });
  await put('invoices', { invoice_id: id.draftInvoice, invoice_number: `MP-${id.draftInvoice.slice(0, 8)}`, client_id: id.client, client_contract_id: id.assignment, invoice_date: '2026-11-01', due_date: '2026-12-01', subtotal: 0, tax: 0, total_amount: 0, status: 'draft', currency_code: 'USD' });
  await put('invoice_charges', { item_id: id.charge, invoice_id: id.invoice, service_id: id.seat, description: 'Business seat', quantity: 12, unit_price: 1375, net_amount: 16500, tax_amount: 0, total_price: 16500 });
  await put('invoice_charge_details', { item_detail_id: id.detail, item_id: id.charge, service_id: id.seat, config_id: id.seatConfig, quantity: 12, rate: 1375 });
  await put('contract_recurring_unit_adjustments', { ...revision, adjustment_id: id.adjustment, revision_id: id.revision, revision_version: 1, contract_id: id.contract, client_contract_id: id.assignment, client_id: id.client, currency_code: 'USD', previous_quantity: 11, new_quantity: 12, quantity_delta: 1,
    unit_rate_cents: 1375, covered_days: 16, full_period_days: 31, amount_cents: 700, reason: 'One new starter', adjustment_period_start: '2026-08-01', adjustment_period_end: '2026-09-01', mid_period_effective_date: '2026-08-16', status: 'settled', settled_invoice_id: id.invoice, settled_charge_id: id.charge, settled_at: '2026-10-01T09:00:00Z' });

  // A connected provider: an offer and two subscriptions it reported.
  await put('marketplace_connections', { connection_id: id.connection, provider_key: 'example_provider', contract_version: '1', display_name: 'Our partner account', status: 'active', credential_secret_refs: { client_secret: CONNECTION_SECRET }, config: { partner: CONNECTION_SETTING } });
  await put('marketplace_sources', { connection_id: id.connection, source_id: id.source, account_scope: 'partner-1', provider_namespace: 'example', reader_kind: 'procurement', stream_key: 'subscriptions', feed_mode: 'snapshot' });
  const identity = (identity_id: string, entity_family: string, external_id: string, display_name: string | null) =>
    put('marketplace_external_identities', { connection_id: id.connection, identity_id, account_scope: 'partner-1', provider_namespace: 'example', entity_family, external_id, display_name });
  await identity(id.offerIdentity, 'offer', 'OFFER-9', 'Backup, yearly');
  await identity(id.subscriptionIdentity, 'subscription_term', 'SUB-4711', 'Harbor Dental seats');
  await put('marketplace_supplier_offers', { supplier_offer_id: id.providerOffer, offer_key: `provider:${id.connection}:partner-1:example:OFFER-9`, offer_name: 'Backup, yearly', vendor_sku: 'BKP-Y', connection_id: id.connection, external_identity_id: id.offerIdentity, account_scope: 'partner-1', provider_namespace: 'example', mapping_status: 'mapped', service_id: id.backup, currency_code: 'USD', unit_of_measure: 'seat' });
  await put('marketplace_subject_mappings', { subject_mapping_id: id.subscription, connection_id: id.connection, external_identity_id: id.subscriptionIdentity, subject_family: 'subscription_term', service_id: id.seat, mapping_status: 'mapped' });

  // Price lists nobody connected: typed in, and from a file.
  await put('marketplace_supplier_offers', { supplier_offer_id: id.offer, offer_key: 'wholesale:seat', offer_name: 'Seat, monthly', vendor_id: id.vendor, service_id: id.seat, account_scope: 'list-2026', provider_namespace: 'csv', vendor_sku: 'SEAT-M', billing_term: 'monthly', commitment_term: 'annual', unit_of_measure: 'seat', currency_code: 'USD',
    mapping_status: 'mapped', cost_authority_policy: 'manual', resolved_by: user, resolved_at: start, resolution_note: 'Same SKU', last_replayed_at: '2026-09-02T00:00:00Z', metadata: { sourceRow: 4 } });
  await put('marketplace_supplier_offers', { supplier_offer_id: id.unmapped, offer_key: `manual:${id.vendor}:mail-archive:standard`, vendor_id: id.vendor, offer_name: 'Mail archive', mapping_status: 'unmapped', resolved_by: 'spreadsheet-import' });
  // The product makes these texts of ids, and finds a cost by them when it is entered again.
  const evidence = `manual:${user}:2026-09-01T00:00:00.000Z`, content = (entry: string, offer = id.offer) => `manual:${offer}:USD:seat:${entry.slice(0, 8)}:${evidence}`;
  const cost = (cost_entry_id: string, supplier_offer_id: string, row: Record<string, unknown>) => put('marketplace_offer_costs', { cost_entry_id, supplier_offer_id, source_kind: 'manual', finality: 'final', unit: 'seat', currency_code: 'USD', effective_start: start,
    effective_date_basis: 'source_effective', observed_at: '2026-08-30T10:00:00Z', source_evidence_ref: evidence, content_fingerprint: content(cost_entry_id, supplier_offer_id), attributed_by: user, attribution_note: 'From the price letter', ...row });
  await cost(id.cost, id.offer, { unit_cost: '9.123456', source_revision: '2', metadata: { letter: 'August' } });
  await cost(id.oldCost, id.offer, { unit_cost: '8.5', effective_start: '2026-01-01T00:00:00Z', effective_end: start, status: 'superseded', superseded_by_cost_entry_id: id.cost, attributed_by: 'Former employee' });
  await cost(id.statementCost, id.offer, { source_kind: 'statement', finality: 'estimated', entry_kind: 'statement_charge', quantity: '12.5', total_amount: '114.04', statement_period_start: start, statement_period_end: '2026-10-01T00:00:00Z', obligation_key: 'september', effective_date_basis: 'first_observed', attributed_by: null, attribution_note: null });

  await put('marketplace_pricing_policies', { policy_id: id.policy, policy_key: 'standard-margin', policy_name: 'Standard margin', description: 'For everything resold', created_by: user, metadata: { reviewed: '2026-08' } });
  await put('marketplace_pricing_policies', { policy_id: id.archivedPolicy, policy_key: 'launch', policy_name: 'Launch prices', status: 'archived', created_by: 'system' });
  const version = (policy_version_id: string, policy_id: string, version_number: number, pricing_mode: string, row: Record<string, unknown> = {}) =>
    put('marketplace_pricing_policy_versions', { policy_version_id, policy_id, version_number, pricing_mode, effective_start: start, ...row });
  await version(id.markup, id.policy, 1, 'markup', { rate_decimal: '0.5', effective_start: '2026-01-01T00:00:00Z', effective_end: start, created_by: user });
  await version(id.margin, id.policy, 2, 'target_margin', { rate_decimal: '0.335', currency_code: 'USD', unit_of_measure: 'seat', cost_authority_policy: 'manual', repricing_timing: 'renewal_only', auto_apply: true, created_by: user, metadata: { note: 'Raised' } });
  await version(id.fixedPrice, id.archivedPolicy, 1, 'fixed_rate', { fixed_unit_price: '12.995', fixed_unit_rate_minor_units: 1300, currency_code: 'USD' });
  await version(id.catalogPrice, id.archivedPolicy, 2, 'catalog_price');

  const item = { client_contract_id: id.assignment, contract_line_id: id.line }, seatItem = { ...item, service_id: id.seat, config_id: id.seatConfig }, backupItem = { ...item, service_id: id.backup, config_id: id.backupConfig };
  const rule = (assignment_id: string, row: Record<string, unknown>) => put('marketplace_pricing_policy_assignments', { assignment_id, effective_start: start, ...row });
  await rule(id.productRule, { scope_kind: 'product', service_id: id.seat, policy_id: id.policy, supplier_offer_id: id.offer, cost_authority_policy: 'manual', assigned_by: user, assignment_note: 'Whole catalog', metadata: { reason: 'default' } });
  await rule(id.itemRule, { scope_kind: 'contract_item', ...seatItem, pricing_override_mode: 'fixed_rate', fixed_unit_price: '13.75', fixed_unit_rate_minor_units: 1375, fixed_currency_code: 'USD', fixed_unit_of_measure: 'seat', repricing_timing_override: 'renewal_only', effective_end: '2027-01-01T00:00:00Z', assigned_by: 'system' });
  await rule(id.providerRule, { scope_kind: 'product', service_id: id.backup, policy_id: id.policy, supplier_offer_id: id.providerOffer, metadata: { reason: 'provider list' } });
  await rule(id.endedProviderRule, { scope_kind: 'contract_item', ...backupItem, policy_id: id.policy, supplier_offer_id: id.providerOffer, status: 'archived' });

  const decision = (decision_id: string, row: Record<string, unknown>) => put('marketplace_pricing_decisions', { decision_id, decision_fingerprint: `decision-${decision_id}`, repricing_timing: 'next_service_period_boundary', resolved_effective_date: '2026-09-01', evaluation_as_of: '2026-08-31T12:00:00.123Z', currency_code: 'USD', currency_fraction_digits: 2, unit_of_measure: 'seat', ...row });
  const costed = (cost_entry_id: string, unit_cost: string, source: string) => ({ cost_entry_id, unit_cost, cost_source_kind: source, cost_finality: 'final', cost_evidence_ref: evidence, cost_content_fingerprint: content(cost_entry_id), cost_effective_start: start, cost_observed_at: '2026-08-30T10:00:00Z' });
  await decision(id.marginDecision, { scope_kind: 'product', service_id: id.seat, assignment_id: id.productRule, policy_id: id.policy, policy_version_id: id.margin, policy_version_number: 2, precedence_source: 'product_policy', pricing_mode: 'target_margin', rate_decimal: '0.335', supplier_offer_id: id.offer, ...costed(id.cost, '9.123456', 'manual'),
    computed_unit_price: '13.719483', sell_unit_rate_minor_units: 1372, decision_payload: { serviceId: id.seat, supplierOfferId: id.offer, costEntryId: id.cost, policyVersionId: id.margin, assignmentId: id.productRule, evidenceRef: 'letter August' } });
  await decision(id.fixedDecision, { scope_kind: 'contract_item', ...seatItem, assignment_id: id.itemRule, precedence_source: 'contract_item_fixed', pricing_mode: 'fixed_rate', computed_unit_price: '13.75', sell_unit_rate_minor_units: 1375, decision_payload: { clientContractId: id.assignment, contractLineId: id.line, configId: id.seatConfig } });

  const publication = (publication_id: string, decision_id: string, row: Record<string, unknown>) => put('marketplace_pricing_publications', { publication_id, publication_fingerprint: `publication-${publication_id}`, decision_id, decision_fingerprint: `decision-${decision_id}`, authorization_mode: 'manual_authorized', authorized_by: user, resolved_effective_date: '2026-09-01', currency_code: 'USD', status: 'applied', published_at: '2026-09-01T08:00:00Z', ...row });
  await publication(id.catalogPublication, id.marginDecision, { scope_kind: 'product', target_kind: 'catalog_price', service_id: id.seat, assignment_id: id.productRule, policy_id: id.policy, policy_version_id: id.margin, policy_version_number: 2, preview_token: 'preview-1', sell_unit_rate_minor_units: 1372, price_policy: 'catalog', service_price_id: id.price, default_rate_updated: true,
    impact_summary: { serviceId: id.seat, activeClientContractIds: [id.assignment], priorDecisionId: id.fixedDecision }, metadata: { requestedBy: 'review' } });
  await publication(id.itemPublication, id.fixedDecision, { scope_kind: 'contract_item', target_kind: 'contract_item_revision', ...seatItem, assignment_id: id.itemRule, authorization_mode: 'auto_apply', authorized_by: 'system', sell_unit_rate_minor_units: 1375, preserved_quantity: 12, price_policy: 'override', revision_id: id.revision, revision_version: 1 });

  const link = (binding_id: string, quantity_authority: string, row: Record<string, unknown>) => put('marketplace_contract_item_bindings', { binding_id, quantity_authority, measure: 'seats', unit_of_measure: 'seat', effective_start: start, ...row });
  await link(id.contracted, 'contracted', { ...seatItem, supplier_offer_id: id.offer, cost_authority_policy: 'manual', stale_after_ms: 86400000, effective_end: '2027-01-01T00:00:00Z', bound_by: user, binding_note: 'Quantity of the contract', metadata: { origin: 'wizard' } });
  await link(id.costOnly, 'cost_only', { ...backupItem, supplier_offer_id: id.providerOffer, bound_by: 'system' });
  await link(id.watched, 'contracted', { ...seatItem, measure: 'assigned seats', subject_mapping_id: id.subscription, status: 'inactive' });

  const review = (issue_id: string, issue_code: string, row: Record<string, unknown>) => put('marketplace_pricing_review_issues', { issue_id, issue_fingerprint: `review-${issue_id}`, issue_code, scope_kind: 'product', service_id: id.seat, summary: 'Something to look at', remediation_guidance: 'Look at it', ...row });
  await review(id.resolvedReview, 'concurrent_policy_edit', { status: 'resolved', assignment_id: id.productRule, policy_id: id.policy, policy_version_id: id.margin, decision_id: id.marginDecision, supplier_offer_id: id.offer, cost_entry_id: id.cost, effective_date: '2026-09-01', currency_code: 'USD', conflicting_entity_type: 'pricing_policy_version', conflicting_entity_id: id.markup,
    details: { expectedPolicyVersionId: id.markup, actualPolicyVersionId: id.margin }, occurrence_count: 3, first_detected_at: start, last_detected_at: '2026-09-03T00:00:00Z', resolved_at: '2026-09-04T00:00:00Z', resolved_by: user, resolution_note: 'Took the newer one' });
  await review(id.dismissedReview, 'missing_cost', { status: 'dismissed', scope_kind: 'contract_item', ...backupItem, supplier_offer_id: id.providerOffer, conflicting_entity_type: 'supplier_offer', conflicting_entity_id: id.providerOffer, resolved_at: '2026-09-04T00:00:00Z', resolved_by: 'system' });

  const issue = (issue_id: string, binding_id: string, issue_code: string, row: Record<string, unknown>) => put('marketplace_reconciliation_issues', { issue_id, issue_fingerprint: `issue-${issue_id}`, binding_id, client_id: id.client, ...seatItem, ...month, measure: 'seats', unit_of_measure: 'seat', issue_code, severity: 'blocking', scope: 'contract_item', summary: 'Quantities differ',
    blocks_billing: true, first_occurred_at: start, opened_at: start, last_occurred_at: '2026-09-05T00:00:00Z', ...row });
  const settled = { status: 'resolved', resolved_at: '2026-09-06T00:00:00Z', resolution_kind: 'operator_resolved', resolution_reason: 'Counted again', resolved_by: user };
  await issue(id.resolvedIssue, id.contracted, 'billed_quantity_variance', { ...settled, severity: 'warning', supplier_offer_id: id.offer, provider_key: 'example_provider', connection_id: id.connection, source_id: id.source, subject_mapping_id: id.subscription, occurrence_count: 4, reopen_count: 1, affects_quantity_mutation: true, affects_derived_charge: true,
    details: { bindingId: id.contracted, invoiceIds: [id.invoice], observationIds: [randomUUID()] }, evidence_refs: JSON.stringify(['statement 9']), provenance: { clientId: id.client, connectionId: id.connection }, last_good_evidence: { invoiceId: id.invoice, contractedRevisionId: id.revision } });
  const event = (history_id: string, issue_id: string, sequence_number: number, event_type: string, from_status: string | null, to_status: string, row: Record<string, unknown> = {}) =>
    put('marketplace_reconciliation_issue_history', { history_id, issue_id, sequence_number, event_type, from_status, to_status, transitioned_into_open: to_status === 'open', reason: 'Found by the nightly run', occurred_at: `2026-09-0${sequence_number}T00:00:00Z`, ...row });
  await event(id.opened, id.resolvedIssue, 1, 'opened', null, 'open', { actor: 'system', details: { bindingId: id.contracted }, evidence_refs: JSON.stringify(['statement 9']) });
  await event(id.resolved, id.resolvedIssue, 2, 'resolved', 'open', 'resolved', { actor: user, reason: 'Counted again', resolution_kind: 'operator_resolved' });

  const versions = { source_version: 's1', policy_version: 'p1', draft_state_version: 'd1', contract_revision_version: 'r1', version_token: 'token-1' };
  await put('marketplace_invoice_evidence_snapshots', { snapshot_id: id.evidence, invoice_id: id.invoice, client_id: id.client, invoice_number: 'MP-1', invoice_status: 'sent', snapshot_status: 'finalized', currency_code: 'USD', currency_fraction_digits: 2, billing_period_start: '2026-09-01', billing_period_end: '2026-10-01', subtotal_minor_units: 17200, tax_minor_units: 0, total_amount_minor_units: 17200,
    ...versions, binding_ids: JSON.stringify([id.contracted, id.costOnly]), segment_count: 2, captured_at: '2026-10-01T08:59:00Z', captured_by: user, finalized_at: '2026-10-01T09:00:00Z', finalized_by: 'system' });
  const segment = (segment_id: string, segment_ordinal: number, row: Record<string, unknown>) => put('marketplace_invoice_evidence_snapshot_segments', { segment_id, snapshot_id: id.evidence, invoice_id: id.invoice, segment_ordinal, segment_kind: 'recurring', segment_start: '2026-09-01', segment_end: '2026-09-30', quantity: 12, product_name: 'Business seat', unit_of_measure: 'seat', line_description: 'Business seat',
    client_id: id.client, ...seatItem, binding_id: id.contracted, quantity_authority: 'contracted', measure: 'seats', sell_currency_code: 'USD', sell_unit_rate_minor_units: 1375, sell_unit_rate_decimal: '13.75', sell_net_amount_minor_units: 16500, pricing_mode: 'fixed_rate', precedence_source: 'contract_item_fixed', margin_status: 'computed', ...row });
  await segment(id.recurring, 0, { product_sku: 'SEAT-M', invoice_charge_item_id: id.charge, invoice_charge_detail_id: id.detail, sell_tax_amount_minor_units: 0, policy_id: id.policy, policy_version_id: id.margin, policy_version_number: 2, rate_decimal: '0.335', repricing_timing: 'renewal_only', pricing_decision_id: id.fixedDecision, pricing_publication_id: id.itemPublication, revision_id: id.revision, revision_version: 1,
    supplier_offer_id: id.offer, cost_entry_id: id.cost, cost_source_kind: 'manual', cost_finality: 'final', cost_currency_code: 'USD', cost_unit_rate: '9.123456', cost_total_amount: '109.481472', cost_effective_start: start, cost_observed_at: '2026-08-30T10:00:00Z', margin_amount_minor_units: 5552, margin_rate_decimal: '0.336485', evidence_refs: JSON.stringify(['letter August']), segment_key: 'september',
    subject_mapping_id: id.subscription, observation_ids: JSON.stringify([randomUUID()]), share_ids: JSON.stringify([randomUUID()]) });
  await segment(id.change, 1, { segment_kind: 'contract_change', segment_start: '2026-08-16', segment_end: '2026-08-31', quantity: 1, prior_quantity: 11, quantity_delta: 1, settled_adjustment_id: id.adjustment, sell_net_amount_minor_units: 700, is_prorated: true, covered_days: 16, period_days: 31, proration_factor: '0.516129', proration_basis: 'calendar_days', margin_status: 'missing_cost' });

  const renewal = (rule_id: string, scope_kind: string, row: Record<string, unknown> = {}) => put('marketplace_renewal_window_rules', { rule_id, scope_kind, lead_days: 30, ...row });
  await renewal(id.tenantWindow, 'tenant', { business_timezone: 'America/New_York', local_trigger_time: '08:30', name: 'A month before', description: 'For everything', metadata: { owner: 'sales' } });
  await renewal(id.serviceWindow, 'service', { service_id: id.seat, lead_days: 60, status: 'archived' });
  await renewal(id.offerWindow, 'supplier_offer', { supplier_offer_id: id.offer, lead_days: 45 });
  if (!stays) return id;

  // What the provider reported, what is nothing without it, and what is still open.
  await cost(id.providerCost, id.providerOffer, { source_kind: 'provider_api', connection_id: id.connection, unit_cost: '3', attributed_by: null, attribution_note: null });
  await cost(id.costForProvider, id.providerOffer, { unit_cost: '3.1' });
  await decision(id.providerDecision, { scope_kind: 'product', service_id: id.backup, assignment_id: id.providerRule, policy_id: id.policy, policy_version_id: id.margin, policy_version_number: 2, precedence_source: 'product_policy', pricing_mode: 'target_margin', supplier_offer_id: id.providerOffer, ...costed(id.providerCost, '3', 'provider_api'), computed_unit_price: '4.5', sell_unit_rate_minor_units: 450 });
  await publication(id.providerPublication, id.providerDecision, { scope_kind: 'product', target_kind: 'catalog_price', service_id: id.backup, sell_unit_rate_minor_units: 450, status: 'noop_unchanged' });
  await link(id.procured, 'procured', { ...seatItem, measure: 'procured seats', subject_mapping_id: id.subscription });
  await put('marketplace_quantity_applications', { application_id: id.application, application_fingerprint: `application-${id.application}`, binding_id: id.procured, ...seatItem, quantity_authority: 'procured', proration_mode: 'boundary_only', period_start: '2026-09-01', period_end: '2026-10-01', effective_period_start: '2026-09-01', baseline_quantity: 10, standing_quantity: 12, preserved_price_policy: 'override' });
  await review(id.openReview, 'competing_price_book', { status: 'open' });
  await issue(id.openIssue, id.contracted, 'stale_evidence', {});
  await issue(id.providerIssue, id.procured, 'missing_evidence', settled);
  await event(id.openOpened, id.openIssue, 1, 'opened', null, 'open');
  await put('marketplace_invoice_evidence_snapshots', { snapshot_id: id.draftEvidence, invoice_id: id.draftInvoice, client_id: id.client, invoice_status: 'draft', currency_code: 'USD', ...versions });
  await segment(id.procuredSegment, 2, { binding_id: id.procured, quantity_authority: 'procured', supplier_offer_id: id.providerOffer, cost_entry_id: id.providerCost, sell_net_amount_minor_units: 0 });
  await db('marketplace_invoice_evidence_snapshots').where({ tenant, snapshot_id: id.evidence }).update({ segment_count: 3 });
  await renewal(id.connectionWindow, 'connection', { connection_id: id.connection });
  await renewal(id.providerOfferWindow, 'supplier_offer', { supplier_offer_id: id.providerOffer });
  return id;
}
