import { isDeepStrictEqual } from 'node:util';
import { assetOrigin, assetOriginFields, recurringSchedule, contactInactive, locationTaxRegion, locationBillingDetails, clientBillingDefaults,
  clientBillingContact, billingProfileReference, restoredReversalReference, tenantBillingDefaultReferences, workspaceBillingPolicy } from '../workspaceBillingSupport';
import { composedTexts, jsonReferenceDocuments, nativeJsonDocument, nativeText } from '../workspaceJsonReferences';
import { nativeCreditProvenance } from '../workspaceCredit';
import { calendarDateFromSqlDate } from '@alga-psa/billing/lib/billing/dateOnly';
import { createHash } from 'node:crypto';
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { AMP_210_COLUMNS, AMP_210_TABLES, AMP_217_COLUMNS, AMP_220_COLUMNS, AMP_BILLING_TABLES, AMP_ENTITY_TABLES, AMP_CONTENT_COLUMNS, AMP_ENTITY_REFERENCES, AMP_OPTIONAL_DOMAIN_TABLES, workspaceFields, type AmpCoreDetailEntity, type AmpEntityType, type AmpWorkspaceEntity } from '@alga-psa/migration-spec';
import { StorageProviderFactory } from '@alga-psa/storage/StorageProviderFactory';
import { readPricing } from '../workspacePricing';
import { LAYOUT_CHOICES, builtInLayoutId, clientInvoiceLayout } from '../layoutChoices';
import { PSA_IMPORT_EXTERNAL_SYSTEM_KEY } from '@alga-psa/types';
import { TICKET_RENUMBERED, carriedSourceNumber, carriedTicketDates } from './carriedHistory';
import { assertAuditHistory } from './auditHistory';
import { assertFolderPlace } from './documentFolders';
import { nativeContent } from './contentReferences';
import { reconcileCommerce } from './reconcileCommerce';
import { reconcileContractUsage } from './reconcileContractUsage';
import { reconcileContractTemplates } from './reconcileContractTemplates';
import { reconcileMarketplacePricing } from './reconcileMarketplacePricing';
import { arrivingRule } from './marketplaceRules';
import { NAMES_ITSELF, restoredSlotKey, unnamedPurchase } from './workspaceAppliers';
import { nativeQuoteSnapshot } from '../quoteSnapshot';
import { workspaceId } from '../workspaceExport';
import { ownRows } from '../ownRows';
import { CORE_DETAIL_MAPPING, WORKSPACE_MAPPING } from './workspaceMapping';
import { TAG_REFERRER_TYPES, TAG_TARGET_TYPES, nativeTagOwner } from './documentTargetTypes';
import { clockUnfinished } from './quietCoreApplier';
import { assertTenantSettings } from '../workspaceSettings';
import { stagedRecordBatches } from './stagedRecordBatches';
import { IMPORT_NOTE, MAY_BE_SET_ASIDE, SETTLED_COLUMNS, SET_ASIDE, isAligned } from './seededRowMatching';
import { keptFromBefore, loadBaseline, madeDuringImport } from '../tenantImportFreshness';
import { tenantImportScope, type TenantImportReport, type TenantImportScope } from '../types';
import type { ApplierContext } from './context';

const core: Record<string, { table: string; key: string; columns: Record<string, string> }> = {
  organizations: { table: 'clients', key: 'client_id', columns: {} },
  locations: { table: 'client_locations', key: 'location_id', columns: { organization_package_record_id: 'client_id' } },
  contacts: { table: 'contacts', key: 'contact_name_id', columns: { organization_package_record_id: 'client_id' } },
  tickets: { table: 'tickets', key: 'ticket_id', columns: {
    board_package_record_id: 'board_id', status_package_record_id: 'status_id', priority_package_record_id: 'priority_id',
    organization_package_record_id: 'client_id', requester_package_record_id: 'contact_name_id', category_package_record_id: 'category_id',
    location_package_record_id: 'location_id', assignee_package_record_id: 'assigned_to',
  } },
  ticket_comments: { table: 'comments', key: 'comment_id', columns: {
    ticket_package_record_id: 'ticket_id', thread_package_record_id: 'thread_id', parent_package_record_id: 'parent_comment_id',
    author_package_record_id: 'contact_id', author_person_package_record_id: 'user_id', author_historical_package_record_id: 'actor_reference_id',
  } },
  assets: { table: 'assets', key: 'asset_id', columns: {
    organization_package_record_id: 'client_id', assignee_package_record_id: 'contact_name_id',
    location_package_record_id: 'location_id', notes_document_package_record_id: 'notes_document_id',
  } },
};

function comparable(value: unknown, kind: string) {
  if (value == null) return null;
  if (kind === 'flag') return value === true || value === 1;
  if (kind === 'timestamp') return (value instanceof Date ? value : new Date(String(value))).getTime();
  if (kind === 'date') return calendarDateFromSqlDate(value);
  if (kind === 'number') return Number(value);
  if (kind === 'money' || kind === 'integer') {
    if (!Number.isSafeInteger(Number(value))) throw new Error('Inexact financial amount');
    return BigInt(String(value).replace(/\.0+$/, '')).toString();
  }
  return String(value);
}

/** The packaged record being compared, so a caller can name the one that differs. */
export interface ComparedRecord { entity?: string; payload?: Record<string, unknown> }

/** Compare native rows with the immutable package projection, including on
 * resume. A skip is only acceptable when this job already owns the identity. */
export async function reconcileTransfer(trx: Knex.Transaction, context: ApplierContext, compared: ComparedRecord = {})
  : Promise<Pick<TenantImportReport, 'sha256' | 'packageId' | 'counts' | 'currencies' | 'commerce' | 'contractUsage' | 'contractTemplates' | 'marketplacePricing' | 'adjustments'> & { notCarried?: string[] }> {
  const transfer = context.targetPolicies?.transfer;
  if (!transfer) throw new Error('Transfer admission required');
  const tenantImport = tenantImportScope(context.targetPolicies);
  const own = tenantDb(trx, context.tenant);
  const job = { migration_job_id: context.migrationJobId };
  const counts: Record<string, number> = {};
  const balances = new Map<string, { total: bigint; tax: bigint; credit: bigint; paid: bigint }>();
  const staged = (entity: string) => own.table('migration_staged_records').where({ ...job, entity_type: entity });
  const mapped = (entity: string) => own.table('migration_identity_mappings').where({ ...job, entity_type: entity });
  for (const entity of [...AMP_ENTITY_TABLES, 'attachment_links'] as const) {
    Object.assign(compared, { entity, payload: undefined });
    const expected = transfer.counts[entity] ?? 0;
    const count = Number((await mapped(entity).count('* as count').first())?.count);
    if (count !== expected || Number((await staged(entity).count('* as count').first())?.count) !== expected) {
      throw new Error(`Transfer row count mismatch for ${entity}: expected ${expected}, mapped ${count}`);
    }
    const financial = (AMP_BILLING_TABLES as readonly string[]).includes(entity);
    // A tenant that was already in use by its admin has billing rows of its own; what the
    // package brought is compared row by row below, and anything made meanwhile is listed.
    const provisioned = !(AMP_OPTIONAL_DOMAIN_TABLES as readonly string[]).includes(entity) || await trx.schema.hasTable(WORKSPACE_MAPPING[entity as AmpWorkspaceEntity].table);
    if (financial && provisioned && !tenantImport && Number((await ownRows(own, WORKSPACE_MAPPING[entity as AmpWorkspaceEntity].table).count('* as count').first())?.count) !== expected) {
      throw new Error(`Unexpected native billing count for ${entity}`);
    }
    if (!count) continue;
    if (!MAY_BE_SET_ASIDE.has(entity) && await mapped(entity).where({ target_entity_type: SET_ASIDE }).first('target_entity_id')) {
      throw new Error(`${entity} may not be left out of an import`);
    }
    counts[entity] = count;
    for await (const batch of stagedRecordBatches(staged(entity))) {
      for (const record of batch) {
        const payload = record.payload;
        compared.payload = payload;
        if (MAY_BE_SET_ASIDE.has(entity)) {
          const mapping = await mapped(entity).where({ namespace: record.namespace, source_record_id: record.source_record_id }).first('target_entity_type');
          if (mapping?.target_entity_type === SET_ASIDE) continue;
        }
        const id = await context.resolveReference(trx, entity as AmpEntityType, record.package_record_id);
        if (!id) throw new Error(`Missing transfer identity for ${entity}`);
        if (entity === 'attachment_links') {
          const file = await context.resolveReference(trx, 'files', payload.file_package_record_id);
          const owner = await context.resolveReference(trx, payload.attachmentOwner.entityType, payload.attachmentOwner.packageRecordId);
          if (!file || !owner || !await own.table('documents').where({ document_id: id, file_id: file }).first()
            || (owner !== id && !await own.table('document_associations').where({ document_id: id, entity_id: owner }).first())) {
            throw new Error('Missing attachment association');
          }
          continue;
        }
        if (entity === 'workflow_history' || entity === 'workflow_tasks') {
          const evidence = await own.table('audit_logs').where({ audit_id: id }).first('details');
          if (!evidence) throw new Error('Missing workflow evidence');
          for (const edge of AMP_ENTITY_REFERENCES[entity]) {
            const expectedId = payload[edge.column] == null ? null
              : await context.resolveReference(trx, edge.targetTable, payload[edge.column]);
            if ((payload[edge.column] != null && !expectedId) || (evidence.details?.amp_references?.[edge.column]?.id ?? null) !== expectedId) {
              throw new Error(`Workflow evidence reference mismatch for ${entity}.${edge.column}`);
            }
          }
          continue;
        }
        if (entity === 'audit_entries') { await assertAuditHistory(trx, context, id, payload); continue; }
        const projection = core[entity] ?? WORKSPACE_MAPPING[entity as AmpWorkspaceEntity];
        const key: Record<string, string> = { [projection.key]: id };
        // A record matched to a row that was already here: the row keeps its own values, unless they were replaced.
        if (tenantImport && !('identity' in projection) && !isAligned(entity, payload) && await context.wasThereBefore(trx, projection.table, id)) {
          if (!await ownRows(own, projection.table).where(key).first(projection.key)) throw new Error(`Matched ${entity} record is gone`);
          continue;
        }
        if (entity === 'handoff_activity') {
          if (!await own.table('ticket_audit_logs').where({ audit_id: id }).first()) throw new Error('Missing handoff history');
          continue;
        }
        if (entity === 'document_folders') { await assertFolderPlace(trx, context, id, payload); continue; }
        const edges = AMP_ENTITY_REFERENCES[entity];
        for (const edge of edges) {
          if (payload[edge.column] == null) continue;
          const value = await context.resolveReference(trx, edge.targetTable, payload[edge.column]);
          if (!value) throw new Error(`Unresolved transfer reference ${entity}.${edge.column}`);
          const column = projection.columns[edge.column];
          // An edge stored inside a metadata document is verified on its own below.
          if (column && column !== 'metadata') key[column] = value;
        }
        // One of its columns alone does not find the row of a composite key.
        if (financial && 'identity' in projection) {
          for (const [column, target] of Object.entries(projection.columns)) {
            if ((projection.identity as readonly string[]).includes(target)) key[target] ??= payload[column];
          }
        }
        if (entity === 'tag_links' || entity === 'tag_references') {
          const link = entity === 'tag_links' ? { types: TAG_TARGET_TYPES, type: 'tagged_type', id: 'tagged_id' } : { types: TAG_REFERRER_TYPES, type: 'referrer_type', id: 'referrer_id' };
          key[link.type] = nativeTagOwner(link.types, payload.target_type) ?? '';
          key[link.id] = await context.resolveReference(trx, payload.target_type, payload.target_id) ?? id;
        }
        const native = await ownRows(own, projection.table).where(key).first();
        if (!native) throw new Error(`Transfer relationship mismatch for ${entity} ${record.package_record_id}`);
        if (entity === 'recurring_periods' && native.schedule_key !== recurringSchedule(context.tenant, native)) {
          throw new Error('Recurring billing schedule mismatch');
        }
        if (entity === 'contract_template_prices' && native.slot_key !== restoredSlotKey(native)) throw new Error('Template price key mismatch');
        // Every edge resolved above, so the shared line is here; the product knows the two by having one id.
        if (entity === 'contract_template_lines' && payload.shared_line_package_record_id != null
          && id !== await context.resolveReference(trx, 'contract_lines', payload.shared_line_package_record_id)) throw new Error('Template line lost its contract line');
        if (entity === 'people' && (!native.is_inactive || native.user_type !== payload.principal_type ||
          (!payload.contact_package_record_id && native.contact_id))) throw new Error('Principal classification or login hold mismatch');
        if (entity === 'contacts' && !payload.organization_package_record_id && native.client_id) throw new Error('Contact without a client was assigned one');
        if (entity === 'contacts' && native.is_inactive !== contactInactive(payload.extension_json)) throw new Error('Contact activity mismatch');
        if (entity === 'locations') {
          if (native.region_code !== locationTaxRegion(payload.extension_json)) throw new Error('Location tax region mismatch');
          const details = locationBillingDetails(payload.extension_json);
          if (Object.entries(details).some(([column, value]) => (native[column] ?? null) !== value)) {
            throw new Error('Location billing details mismatch');
          }
        }
        if (entity === 'organizations') {
          const defaults = clientBillingDefaults(payload.extension_json);
          const contact = clientBillingContact(payload.extension_json);
          if (native.auto_invoice || Object.entries(defaults).some(([key, value]) => (key === 'credit_limit' && native[key] != null ? Number(native[key]) : native[key]) !== value) ||
            (native.billing_contact_id ?? null) !== (contact ? await context.resolveReference(trx, 'contacts', contact) : null)) {
            throw new Error('Client billing settings mismatch');
          }
          const { layout, standardCode } = clientInvoiceLayout(payload.extension_json);
          if ((native.invoice_template_id ?? null) !== (layout ? await context.resolveReference(trx, 'invoice_layouts', layout)
            : standardCode ? await builtInLayoutId(own, 'invoice_layouts', standardCode) : null)) throw new Error('Client invoice layout mismatch');
        }
        if (entity === 'assets') {
          for (const [column, { target }] of Object.entries(assetOriginFields)) {
            const origin = assetOrigin(payload.extension_json, column as keyof typeof assetOriginFields);
            if ((native[column] ?? null) !== (origin ? await context.resolveReference(trx, target, origin) : null)) throw new Error(`Asset origin mismatch for ${column}`);
          }
        }
        if (entity === 'locations' || entity === 'tickets' || entity === 'assets') {
          const profile = billingProfileReference(payload.extension_json);
          const restored = native[entity === 'locations' ? 'default_billing_profile_id' : 'billing_profile_id'] ?? null;
          if (restored !== (profile ? await context.resolveReference(trx, 'billing_profiles', profile) : null)) throw new Error(`Billing profile mismatch for ${entity}`);
        }
        if (entity === 'workspaces') {
          await assertTenantSettings(trx, context, payload);
          const policy = workspaceBillingPolicy(payload.extension_json);
          const settings = await own.table('default_billing_settings').first();
          // A source that never saved billing settings leaves the destination's as they are.
          const settled = !tenantImport || policy.defaults !== null;
          if ((!tenantImport || policy.currency !== null) && (settings?.default_currency_code ?? null) !== policy.currency) throw new Error('Tenant currency mismatch');
          for (const [field, value] of Object.entries(policy.defaults ?? {})) {
            if (!isDeepStrictEqual(settings?.[field] ?? null, value)) throw new Error(`Tenant billing default mismatch for ${field}`);
          }
          for (const [column, target] of Object.entries(tenantBillingDefaultReferences)) {
            const reference = policy.defaultReferences[column as keyof typeof tenantBillingDefaultReferences];
            if (settled && (settings?.[column] ?? null) !== (reference ? await context.resolveReference(trx, target, reference) : null)) {
              throw new Error(`Tenant billing default mismatch for ${column}`);
            }
          }
          const creditTypes = policy.creditServiceTypes && await Promise.all(policy.creditServiceTypes.map(type => context.resolveReference(trx, 'service_types', type)));
          if (settled && !isDeepStrictEqual(settings?.credit_eligible_service_type_ids ?? null, creditTypes)) throw new Error('Credit eligibility mismatch');
          const tax = await own.table('tenant_settings').first('default_tax_source', 'default_tax_rate_id');
          if (settled && (tax?.default_tax_rate_id ?? null) !== (policy.defaultTaxRate ? await context.resolveReference(trx, 'tax_rates', policy.defaultTaxRate) : null)) {
            throw new Error('Default tax rate mismatch');
          }
          if (policy.taxSource && (tax?.default_tax_source ?? null) !== policy.taxSource) {
            throw new Error('Inherited tax policy mismatch');
          }
          // An allocator still standing at its default would reissue a number
          // that a restored invoice already carries.
          for (const sequence of policy.numbering) {
            const restored = await own.table('next_number').where({ entity_type: sequence.entity_kind })
              .first('last_number', 'initial_value', 'prefix', 'padding_length');
            // Somebody may have been given the next number since, but never one that was already used.
            // Neither is one given to a restored ticket whose own number was in use.
            const advanced = (tenantImport || sequence.entity_kind === 'TICKET') && Number(restored?.last_number) > sequence.last_number;
            if (!restored || (Number(restored.last_number) !== sequence.last_number && !advanced) ||
              Number(restored.initial_value) !== sequence.initial_value || (restored.prefix ?? null) !== sequence.prefix) {
              throw new Error(`Numbering sequence mismatch for ${sequence.entity_kind}`);
            }
          }
        }
        if (entity === 'invoice_payments') {
          // A reversal that lost its link would be offered for reversal again.
          const reversed = payload.reversed_payment_package_record_id
            ? await context.resolveReference(trx, 'invoice_payments', payload.reversed_payment_package_record_id) : null;
          const metadata = (native.metadata ?? {}) as { reversed_payment_id?: string };
          if ((metadata.reversed_payment_id ?? null) !== reversed) throw new Error('Payment reversal link mismatch');
          if (reversed && native.reference_number !== restoredReversalReference(payload.reference_number, reversed)) {
            throw new Error('Payment reversal reference mismatch');
          }
        }
        if (entity === 'files') {
          const provider = await StorageProviderFactory.createProvider();
          const hash = createHash('sha256');
          for await (const chunk of await provider.getReadStream(native.storage_path)) hash.update(chunk);
          if (hash.digest('hex') !== payload.attachment.sha256) throw new Error('Restored file hash mismatch');
        }
        const declared = (warning: string) => own.table('migration_record_outcomes')
          .where({ ...job, migration_staged_record_id: record.migration_staged_record_id })
          .whereRaw('warnings::text like ?', [`%${warning}%`]).first('attempt');
        await assertDetails(trx, context, entity, payload, native, record.custom_field_values, declared);
        // A restored ticket keeps the day it was raised and the number the
        // source showed a human, or says on its outcome why it could not.
        if (entity === 'tickets') {
          const dates = carriedTicketDates(payload);
          if (dates && comparable(native.entered_at, 'timestamp') !== comparable(dates.entered_at, 'timestamp')
            && !await declared('TICKET_SOURCE_DATES_UNUSABLE')) throw new Error('Transfer ticket opening date mismatch');
          const sourceNumber = carriedSourceNumber(payload.source_ticket_number);
          // Transfers applied by an earlier release and not activated yet numbered their tickets themselves.
          if (sourceNumber && native.ticket_number !== sourceNumber && native.ticket_number !== `AMP-${id}`
            && !await declared(TICKET_RENUMBERED)) throw new Error('Transfer ticket number mismatch');
          // Absent only when another ticket already claimed the number, which
          // the record's own outcome reports as a conflict.
          if (sourceNumber && !await own.table('external_entity_links')
            .where({ system: PSA_IMPORT_EXTERNAL_SYSTEM_KEY, relationship: 'origin', external_id: sourceNumber }).first('link_id')) {
            throw new Error('Transfer ticket origin number missing');
          }
        }
        if (!financial && entity !== 'time_records' && entity !== 'services') continue;
        const layouts = LAYOUT_CHOICES[entity as AmpWorkspaceEntity];
        const rule = arrivingRule(entity, payload);
        // Typed as columns by name: only some entities have a layout, and ee/server compiles without strict.
        const columns: Readonly<Record<string, string>> = projection.columns;
        const chosen = columns.layout_package_record_id;
        if (layouts && payload.standard_layout_code != null && native[chosen] !== await builtInLayoutId(own, layouts, payload.standard_layout_code)) {
          throw new Error(`Transfer reconciliation failed for ${entity}.standard_layout_code`);
        }
        // A native column can be shared by typed references, of which one is set.
        const carried = new Set(Object.entries(projection.columns).filter(([column]) => payload[column] != null).map(([, target]) => target));
        if (layouts && payload.standard_layout_code != null) carried.add(chosen);
        for (const [column, target] of Object.entries(projection.columns)) {
          if (entity === 'quote_decisions' && column.startsWith('snapshot_')) continue; // compared as a whole below
          const kind = entity === 'client_contracts' && ['starts_on', 'ends_on'].includes(column)
            ? 'date' : workspaceFields(entity)[column].kind;
          // A payment's link to the one it reverses is inside its metadata, and was verified above.
          if (target === 'metadata' && kind === 'reference') continue;
          if (payload[column] == null) {
            // What `workspaceAppliers` fills in because the database takes no such row without it.
            const filledIn = (NAMES_ITSELF[entity]?.includes(target) && native[target] === id) || (column === 'issuance_package_record_id' && unnamedPurchase({ ...native, issuance_id: null }));
            const later = AMP_210_COLUMNS[entity]?.includes(column) || AMP_217_COLUMNS[entity]?.includes(column) || AMP_220_COLUMNS[entity]?.includes(column); // an older package does not have it, and the database has a default or reads no value as before
            if (financial && !later && native[target] != null && !carried.has(target) && !filledIn) throw new Error(`Unexpected value for ${entity}.${column}`);
            continue;
          }
          if (kind === 'reference') continue;
          // A rule switched off here says so itself; the rest of it is as it was.
          if (rule && column === 'state') { if (native.status !== rule.status) throw new Error(`Rule mismatch for ${entity}`); continue; }
          // Another policy has its key here.
          if (tenantImport && entity === 'marketplace_pricing_policies' && column === 'key' && native.policy_key.startsWith(`${payload.key}-`)) continue;
          // Compared above against the payment row it now offsets.
          if (entity === 'invoice_payments' && column === 'reference_number' && payload.reversed_payment_package_record_id) continue;
          const expectedValue = entity === 'client_contracts' && column === 'active' ? 0 : composedTexts(entity).includes(column) ? await nativeText(trx, context, payload[column]) : payload[column];
          if (kind === 'json') {
            const expectedDocument = jsonReferenceDocuments(entity).includes(column)
              ? column === 'metadata' && rule ? { ...await nativeJsonDocument(trx, context, column, expectedValue) as object, ...rule.note } : await nativeJsonDocument(trx, context, column, expectedValue)
              : JSON.parse(String(AMP_CONTENT_COLUMNS[entity]?.includes(column) ? await nativeContent(trx, context, expectedValue) : expectedValue));
            if (!isDeepStrictEqual(expectedDocument, native[target])) throw new Error(`Transfer JSON mismatch for ${entity}.${column}`);
            continue;
          }
          if (comparable(expectedValue, kind) !== comparable(native[target], kind)) {
            throw new Error(`Transfer reconciliation failed for ${entity}.${column}`);
          }
        }
        if (entity === 'quote_decisions') {
          const signed = await nativeQuoteSnapshot(trx, context, payload, workspaceId);
          if ((native.snapshot_id ?? null) !== (signed?.snapshot_id ?? null) || (native.snapshot_version ?? null) !== (signed?.snapshot_version ?? null)
            || (native.snapshot_hash ?? null) !== (signed?.snapshot_hash ?? null)
            || !isDeepStrictEqual(native.snapshot_content ?? null, signed ? JSON.parse(signed.snapshot_content) : null)) {
            throw new Error('Transfer reconciliation failed for quote_decisions.snapshot_content');
          }
        }
        if (entity === 'financial_transactions' && !isDeepStrictEqual(native.metadata, await nativeCreditProvenance(trx, context, payload.extension_json))) {
          throw new Error('Credit history reconciliation failed');
        }
        if (entity === 'contract_line_service_configs' && await readPricing(trx, context.tenant, id) !== payload.extension_json) {
          throw new Error('Service pricing reconciliation failed');
        }
        if (entity === 'invoices') {
          // Match the invoice readers, including signed refunds and reversals.
          const paid = await own.table('invoice_payments').where({ invoice_id: id }).sum('amount as paid').first();
          const source = await staged('invoice_payments').whereRaw("payload->>'invoice_package_record_id' = ?", [record.package_record_id])
            .select(trx.raw("sum((payload->>'amount_minor')::bigint) as paid")).first();
          if (BigInt(paid?.paid ?? 0) !== BigInt(source?.paid ?? 0)) throw new Error('Invoice payment mismatch');
          const balance = balances.get(native.currency_code) ?? { total: 0n, tax: 0n, credit: 0n, paid: 0n };
          balance.total += BigInt(native.total_amount);
          balance.tax += BigInt(native.tax ?? 0);
          balance.credit += BigInt(native.credit_applied ?? 0);
          balance.paid += BigInt(paid?.paid ?? 0);
          balances.set(native.currency_code, balance);
        }
      }
    }
  }
  const currencies = Object.fromEntries([...balances].map(([currency, b]) => [currency, {
    total: String(b.total), tax: String(b.tax), paid: String(b.paid), appliedCredit: String(b.credit),
    outstanding: String(b.total - b.credit - b.paid),
  }]));
  const commerce = await reconcileCommerce(trx, context, counts, compared);
  const contractUsage = await reconcileContractUsage(trx, context, counts, compared);
  const contractTemplates = await reconcileContractTemplates(trx, context, counts);
  const marketplacePricing = await reconcileMarketplacePricing(trx, context, counts);
  const summary = { sha256: transfer.digest, packageId: transfer.packageId, counts, currencies, ...(commerce ? { commerce } : {}), ...(contractUsage ? { contractUsage } : {}), ...(contractTemplates ? { contractTemplates } : {}), ...(marketplacePricing ? { marketplacePricing } : {}), adjustments: await importAdjustments(trx, context),
    ...(tenantImport ? await tenantImportSummary(trx, context, tenantImport) : { notCarried: ('notCarried' in transfer && transfer.notCarried) || [] }) };
  await own.table('migration_reports').where({ ...job, report_type: 'transfer' }).delete();
  await own.table('migration_reports').insert({ ...job, tenant: context.tenant, report_type: 'transfer', summary: JSON.stringify(summary) });
  return summary;
}

/** The fields 2.10 added to records outside billing: a package that has one says what is here, also when it says nothing. */
async function assertDetails(trx: Knex.Transaction, context: ApplierContext, entity: string, payload: Record<string, any>, native: Record<string, any>,
  named: Record<string, unknown> | null, declared: (warning: string) => PromiseLike<unknown>): Promise<void> {
  const core = CORE_DETAIL_MAPPING[entity as AmpCoreDetailEntity];
  const whole = (AMP_210_TABLES as readonly string[]).includes(entity);
  const { table, columns } = (core ?? WORKSPACE_MAPPING[entity as AmpWorkspaceEntity]) as { table: string; columns: Readonly<Record<string, string>> };
  if ((AMP_BILLING_TABLES as readonly string[]).includes(entity) || !(core || whole || AMP_210_COLUMNS[entity])) return;
  const info = await context.columns(trx, table);
  for (const [column, target] of Object.entries(columns)) {
    if (!(column in payload) || !(core || whole || AMP_210_COLUMNS[entity].includes(column)) || SETTLED_COLUMNS[entity]?.includes(target)) continue;
    if (column === 'target_type' || column === 'target_id') continue; // the row was found by them
    const { kind, target: referenced } = workspaceFields(entity)[column];
    const packaged = payload[column], actual = native[target] ?? null;
    if (packaged == null) {
      if (column === 'sla_paused_at' && clockUnfinished(native) ? !actual : actual !== null && info[target]?.nullable) throw new Error(`Unexpected value for ${entity}.${column}`);
      continue;
    }
    const expected = kind === 'reference' ? await context.resolveReference(trx, referenced as AmpEntityType, packaged)
      : kind === 'json' ? jsonReferenceDocuments(entity).includes(column) ? await nativeJsonDocument(trx, context, column, packaged) : JSON.parse(packaged)
        : comparable(AMP_CONTENT_COLUMNS[entity]?.includes(column) ? await nativeContent(trx, context, packaged) : packaged, kind);
    if (isDeepStrictEqual(expected, kind === 'reference' || kind === 'json' ? actual : comparable(actual, kind))) continue;
    if (column === 'asset_prefix' && await declared('ASSET_PREFIX_TAKEN')) continue;
    throw new Error(`Transfer reconciliation failed for ${entity}.${column}`);
  }
  if (entity !== 'organizations' && entity !== 'tickets') return;
  const kept = entity === 'tickets' ? native.attributes : native.properties;
  for (const [name, value] of Object.entries(await nativeJsonDocument(trx, context, 'properties', JSON.stringify(named ?? {})) as Record<string, unknown>)) {
    if (!isDeepStrictEqual(kept?.[name], value) && !['phone', 'description', 'source_category'].includes(name)) throw new Error(`Named value mismatch for ${entity}`);
  }
}

/** What changed on the way, or was left out, so that the records fit here. */
async function importAdjustments(trx: Knex.Transaction, { tenant, migrationJobId }: ApplierContext): Promise<Record<string, string[]>> {
  const adjustments: Record<string, string[]> = {};
  const outcomes = await tenantDb(trx, tenant).table('migration_record_outcomes').where({ migration_job_id: migrationJobId })
    .whereRaw('warnings::text like ?', [`%${IMPORT_NOTE}:%`]).select('warnings');
  for (const { warnings } of outcomes) {
    for (const warning of (typeof warnings === 'string' ? JSON.parse(warnings) : warnings) as string[]) {
      const [, code, subject] = /^TENANT_IMPORT:([A-Z_]+):(.*)$/s.exec(warning) ?? [];
      if (code) (adjustments[code] ??= []).push(subject);
    }
  }
  return adjustments;
}

/** What an admin reads beside the reconciled totals: what did not come across, and what is theirs. */
async function tenantImportSummary(trx: Knex.Transaction, context: ApplierContext, scope: TenantImportScope)
  : Promise<Omit<TenantImportReport, 'sha256' | 'packageId' | 'counts' | 'currencies' | 'commerce' | 'contractUsage' | 'contractTemplates' | 'marketplacePricing' | 'adjustments'>> {
  const { tenant, migrationJobId } = context;
  const baseline = await loadBaseline(trx, tenant, migrationJobId);
  return {
    // Accepted omissions never make an import complete.
    partial: scope.gaps.length > 0,
    gaps: scope.gaps, acceptedBy: scope.admittedBy, acceptedAt: scope.admittedAt,
    kept: await keptFromBefore(trx, tenant, migrationJobId, baseline),
    made: await madeDuringImport(trx, tenant, migrationJobId, baseline),
  };
}
