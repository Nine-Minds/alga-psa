import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { isValidInteractionType } from '@alga-psa/shared/lib/interactions/interactionType';
import { AMP_210_COLUMNS, AMP_210_TABLES, AMP_BILLING_TABLES, AMP_SOURCE_REFERENCES, AMP_WORKSPACE_TABLES, workspaceFields, type AmpEntityType, type AmpWorkspaceEntity } from '@alga-psa/migration-spec';
import { templateAmountSlotKey } from '@alga-psa/shared/billingClients/templateAmounts';
import { projectInsertWithCompletion } from '@alga-psa/shared/lib/projects/projectCompletion';
import { asSoftwareWriteError, SoftwareChangesPausedError, unboundSoftwareInstallationKey } from '@alga-psa/shared/rmm/softwareInventory';
import { stageFileUpload } from '@alga-psa/storage/fileUploadTransaction';
import { StorageProviderFactory } from '@alga-psa/storage/StorageProviderFactory';
import { IMMUTABLE_ENTITIES, composedTexts, jsonReferenceDocuments, nativeJsonDocument, nativeText } from '../workspaceJsonReferences';
import { LAYOUT_CHOICES, builtInLayoutId } from '../layoutChoices';
import { packagedQuoteSnapshot } from '../quoteSnapshot';
import '../unregisteredTables';
import { recurringSchedule, tenantBillingDefaultReferences, workspaceBillingPolicy } from '../workspaceBillingSupport';
import { pricingRows } from '../workspacePricing';
import { isParentScoped } from '../ownRows';
import { WORKSPACE_MAPPING } from './workspaceMapping';
import { auditHistoryRow } from './auditHistory';
import { TAG_REFERRER_TYPES, TAG_TARGET_TYPES, folderRuleEntityType, nativeTagOwner } from './documentTargetTypes';
import { carriedSourceNumber, restoredProjectNumber } from './carriedHistory';
import { DOCUMENT_AUDIENCE_ENTITIES, restoredAudience } from './documentAudience';
import { nativeOwnerType, settleFolder } from './documentFolders';
import { arrivingRule } from './marketplaceRules';
import { freePosition, matchSeededRow } from './seededRowMatching';
import { NATURAL_KEYS, type ApplierContext } from './context';
import type { AppliedTarget, EntityApplier } from './entityAppliers';

/** A JSON value as its native column takes it: the driver binds an array itself, and an array column refuses a JSON string. */
export function nativeJson(value: unknown, columnType: string | undefined): unknown {
  const document = JSON.parse(String(value));
  if (columnType !== 'ARRAY') return JSON.stringify(document);
  if (!Array.isArray(document)) throw new Error('Expected a list of values');
  return document;
}

/**
 * Packages before 2.9 do not say which purchase or period brought a contract's prepaid block, and the
 * database takes no such block. The hours matter more: the purchase is made up from the block itself.
 */
export function unnamedPurchase(block: Record<string, any>): Record<string, unknown> | undefined {
  if (block.source_type !== 'contract' || block.issuance_id || block.service_period_record_id) return undefined;
  return { issuance_id: randomUUID(), contract_line_id: block.contract_line_id, client_contract_id: block.client_contract_id, client_id: block.client_id, trigger_kind: 'manual', status: 'invoiced',
    due_date: String(block.valid_from ?? block.purchased_at ?? block.created_at ?? new Date().toISOString()).slice(0, 10), invoice_id: block.source_invoice_id, invoice_charge_id: block.source_invoice_charge_id,
    block_minutes: block.total_minutes, block_price: block.purchase_amount, currency_code: block.currency_code };
}

/**
 * A record has one logo of each kind. A packaged one takes the place of the logo this tenant or client had;
 * an account that was here keeps its own picture.
 */
async function settleLogo(own: ReturnType<typeof tenantDb>, native: Record<string, unknown>, intoOwnTenant: boolean): Promise<void> {
  if (!intoOwnTenant) return;
  const current = () => own.table('document_associations').where({ entity_id: native.entity_id, entity_type: native.entity_type, is_entity_logo: true })
    .where(query => { if (native.entity_logo_variant == null) query.whereNull('entity_logo_variant'); else query.where({ entity_logo_variant: native.entity_logo_variant }); });
  if (!await current().first('association_id')) return;
  if (native.entity_type === 'user') native.is_entity_logo = false;
  else await current().update({ is_entity_logo: false });
}

/** The key a template price is found by, made of the ids its line, service and bucket have here. */
export const restoredSlotKey = (native: Record<string, any>): string =>
  templateAmountSlotKey(native.slot_kind, native as Parameters<typeof templateAmountSlotKey>[1]);

/** Columns that take no empty value although the record they name may be deleted at the source, or have stayed there. */
export const NAMES_ITSELF: Readonly<Record<string, readonly string[]>> = {
  unit_pricing_revision_history: ['revision_id'], unit_adjustments: ['revision_id'], unit_adjustment_segments: ['revision_id'],
  marketplace_invoice_evidence_segments: ['service_id', 'client_id', 'client_contract_id', 'contract_line_id', 'binding_id'],
} satisfies Partial<Record<AmpWorkspaceEntity, readonly string[]>>;

/** Create-only native projections of the neutral dictionary. No source IDs, credentials, execution
 * claims or provider bindings become native keys. The caller owns the transaction and identity ledger. */
class WorkspaceApplier implements EntityApplier {
  readonly targetEntityType: string;
  constructor(readonly entityType: AmpWorkspaceEntity) { this.targetEntityType = WORKSPACE_MAPPING[entityType].table; }
  async apply(trx: Knex.Transaction, context: ApplierContext, payload: Record<string, unknown>): Promise<AppliedTarget> {
    const mapping = WORKSPACE_MAPPING[this.entityType];
    const id = randomUUID();
    const transfer = context.targetPolicies?.transfer;
    const billing = AMP_BILLING_TABLES.includes(this.entityType);
    if (!transfer && billing) throw new Error('Billing requires a fresh transfer destination');
    const info = await context.columns(trx, mapping.table);
    const added = (AMP_210_TABLES as readonly string[]).includes(this.entityType);
    const warnings: string[] = [];
    const native: Record<string, unknown> = { [mapping.key]: id, tenant: context.tenant };
    const documents = jsonReferenceDocuments(this.entityType);
    // Refused here when it does not match its signed hash; written with the deferred references.
    if (this.entityType === 'quote_decisions') packagedQuoteSnapshot(payload);
    const restoresAudience = DOCUMENT_AUDIENCE_ENTITIES.has(this.entityType);
    for (const [column, nativeColumn] of Object.entries(mapping.columns)) {
      const field = workspaceFields(this.entityType)[column];
      const value = payload[column];
      if (field.deferred || (restoresAudience && column === 'audience')
        || (this.entityType === 'quote_decisions' && column.startsWith('snapshot_'))) continue;
      if (value != null && documents.includes(column)) {
        // Names records that may not exist yet; written with the deferred references. A row nobody may change has them now.
        if (IMMUTABLE_ENTITIES.has(this.entityType)) native[nativeColumn] = JSON.stringify(await nativeJsonDocument(trx, context, column, value));
        continue;
      }
      // A historical null must not become today's default on a transfer. Several typed references can share one column.
      // A field that a package of its minor could not have yet keeps the default of the database.
      // So does a NOT NULL column the package holds no value for: a null there would be refused.
      if (value == null) {
        const later = added || AMP_210_COLUMNS[this.entityType]?.includes(column);
        const nullable = info[nativeColumn]?.nullable !== false;
        if (transfer && (later ? column in payload && info[nativeColumn]?.nullable : billing && nullable)) native[nativeColumn] ??= null;
        continue;
      }
      if (field.kind === 'reference') {
        const resolved = await context.resolveReference(trx, field.target as AmpEntityType, String(value));
        if (!resolved) throw new Error(`Unapplied dependency: ${this.entityType}.${column}`);
        native[nativeColumn] = resolved;
      } else if (field.kind === 'flag') native[nativeColumn] = value === 1;
      else if (field.kind === 'json') native[nativeColumn] = nativeJson(value, info[nativeColumn]?.type);
      else native[nativeColumn] = composedTexts(this.entityType).includes(column) ? await nativeText(trx, context, value) : value;
    }
    if (restoresAudience) {
      const { audience, is_client_visible } = restoredAudience(payload);
      native.is_client_visible = is_client_visible;
      if (info.audience) native.audience = audience;
    }
    // Created/updated metadata is retained; operational clocks and provider identities are never inferred.
    if (payload.created_at != null) native.created_at = payload.created_at;
    if (payload.updated_at != null) native.updated_at = payload.updated_at;
    const own = tenantDb(trx, context.tenant);
    const origin = AMP_SOURCE_REFERENCES[this.entityType];
    if (origin && Object.values(origin.columns).some(column => payload[column] != null && column !== origin.columns[String(payload[origin.kindColumn])])) {
      throw new Error(`${this.entityType} names a record of another kind than its ${origin.kindColumn}`);
    }
    const layouts = LAYOUT_CHOICES[this.entityType];
    if (layouts && payload.standard_layout_code != null) {
      native[(mapping.columns as Record<string, string>).layout_package_record_id] = await builtInLayoutId(own, layouts, payload.standard_layout_code);
    }
    if (this.entityType === 'workspaces') {
      const policy = transfer ? workspaceBillingPolicy(payload.extension_json) : null;
      if (policy?.currency) {
        const settings = { default_currency_code: policy.currency, ...policy.defaults };
        const insert = own.table('default_billing_settings').insert({ tenant: context.tenant, ...settings });
        // Setup may have saved these already. What names another record is restored once those records are.
        await (context.admittedBy ? insert.onConflict('tenant').merge({ ...settings, credit_eligible_service_type_ids: null,
          ...Object.fromEntries(Object.keys(tenantBillingDefaultReferences).map(column => [column, null])) }) : insert);
      }
      if (policy?.taxSource) {
        // Inherited tax policy, not a provider binding: a source that priced
        // externally by default must not quietly become internal-tax billing.
        const tax = { default_tax_source: policy.taxSource,
          ...(policy.allowExternalTaxOverride == null ? {} : { allow_external_tax_override: policy.allowExternalTaxOverride }) };
        await own.table('tenant_settings').insert({ tenant: context.tenant, ...tax }).onConflict('tenant').merge(tax);
      }
      for (const sequence of policy?.numbering ?? []) {
        // Restored invoice and quote numbers are history. The allocator starts
        // where the source left off so the first number issued after activation
        // cannot collide with a number already on a restored invoice.
        await own.table('next_number').insert({ tenant: context.tenant, entity_type: sequence.entity_kind,
          prefix: sequence.prefix, prefix_date_format: sequence.prefix_date_format, padding_length: sequence.padding_length,
          initial_value: sequence.initial_value, last_number: sequence.last_number })
          .onConflict(['tenant', 'entity_type']).merge();
      }
      const profile = { phone_number: payload.phone ?? null, industry: payload.industry ?? null };
      await own.table('tenants').update(context.admittedBy
        ? { phone_number: trx.raw('coalesce(?, phone_number)', [profile.phone_number]), industry: trx.raw('coalesce(?, industry)', [profile.industry]) }
        : profile);
      return { targetEntityType: 'tenants', targetEntityId: context.tenant, matchedExisting: true };
    }
    if (this.entityType === 'checklist_rules') native.is_enabled = false;
    if (this.entityType === 'asset_maintenance_rules') native.is_active = false;
    if (this.entityType === 'time_rules') native.is_active = false;
    if (this.entityType === 'conversation_threads') { native.root_comment_id = id; native.created_by = context.actorUserId; native.is_internal ??= true; native.collaboration_audience ??= native.is_internal ? 'organization_private' : 'requester'; }
    if (this.entityType === 'work_messages') {
      native.user_id ??= context.actorUserId;
      if (!native.thread_id) {
        const parent = native.parent_comment_id ? await own.table('project_task_comments').where({ task_comment_id: native.parent_comment_id }).first('thread_id') : null;
        native.thread_id = parent?.thread_id ?? randomUUID();
        if (!parent) await own.table('comment_threads').insert({ tenant: context.tenant, thread_id: native.thread_id,
          project_task_id: native.task_id, root_comment_id: id, is_internal: true, collaboration_audience: 'organization_private', created_by: context.actorUserId });
      }
    }
    if (this.entityType === 'conversation_files') { native.created_by = context.actorUserId; native.state = payload.state === 'removed' ? 'removed' : 'attached'; native.expires_at = new Date(Date.now() + 24 * 60 * 60 * 1000); }
    if (this.entityType === 'people') {
      native.username = native.username || `imported-${id}`;
      native.email = native.email || `imported-${id}@invalid`;
      native.hashed_password = randomBytes(64).toString('hex');
      native.is_inactive = true;
      native.user_type = transfer ? payload.principal_type : 'internal';
    }
    if (this.entityType === 'work_boards' || this.entityType === 'work_statuses') native.is_default = false; // `restoreDefaults` decides once all of them are here
    if (this.entityType === 'work_categories' && payload.standard_name != null) {
      native.standard_category_id = (await own.unscoped('standard_categories', 'The global category this one is a copy of')
        .where({ category_name: payload.standard_name, is_itil_standard: true }).first('id'))?.id ?? null;
    }
    if (this.entityType === 'work_statuses') { native.status_type ??= 'ticket'; native.item_type ??= native.status_type; native.order_number ??= 0; }
    if (this.entityType === 'projects') {
      native.wbs_code = id;
      const numbered = transfer ? await restoredProjectNumber(trx, context, carriedSourceNumber(payload.number)) : { number: `AMP-${id}`, warnings: [] };
      native.project_number = numbered.number; warnings.push(...numbered.warnings);
    }
    if (this.entityType === 'project_phases') { native.wbs_code = id; native.status ??= 'pending'; native.order_number ??= 0; }
    if (this.entityType === 'project_states') { native.display_order ??= 0; native.is_standard = false; }
    if (this.entityType === 'work_items') native.wbs_code = id;
    if (this.entityType === 'document_text') { native.created_by_id ??= context.actorUserId; native.updated_by_id = native.created_by_id; }
    if (this.entityType === 'documents') { native.user_id = context.actorUserId; native.created_by ??= context.actorUserId; }
    if (this.entityType === 'historical_people') { native.actor_tenant = randomUUID(); native.actor_user_id = randomUUID(); }
    if (this.entityType === 'document_folder_rules') {
      // A rule for content AMP has no entity for travels under the native
      // namespace; the producer's own value is restored as it stood.
      const nativeType = folderRuleEntityType(payload.kind);
      if (!nativeType) throw new Error('Unsupported document folder rule kind');
      native.entity_type = nativeType;
    }
    if (this.entityType === 'work_activity' || this.entityType === 'handoff_activity') {
      await own.table('ticket_audit_logs').insert({ tenant: context.tenant, audit_id: id, ticket_id: native.ticket_id,
        event_type: payload.kind, entity_type: 'ticket', entity_id: native.ticket_id, actor_type: 'system',
        actor_display_name: payload.actor_name ?? null, actor_organization_name: payload.actor_organization ?? null,
        source: 'migration', occurred_at: payload.occurred_at ?? payload.created_at ?? trx.fn.now(),
        changes: payload.changes == null ? {} : JSON.parse(String(payload.changes)), details: payload.details == null ? { amp_history: payload } : JSON.parse(String(payload.details)) });
      return { targetEntityType: 'ticket_audit_logs', targetEntityId: id };
    }
    if (this.entityType === 'document_links' || this.entityType === 'asset_links') {
      const targetType = String(payload.target_type) as AmpEntityType;
      const target = await context.resolveReference(trx, targetType, String(payload.target_id));
      const nativeType = await nativeOwnerType(trx, context, targetType, String(payload.target_id));
      if (!target || !nativeType) throw new Error('Document association has no supported applied owner');
      native.entity_id = target; native.entity_type = nativeType;
      if (native.is_entity_logo) await settleLogo(own, native, context.admittedBy !== undefined);
    }
    if (this.entityType === 'tag_links' || this.entityType === 'tag_references') {
      const link = this.entityType === 'tag_links' ? { types: TAG_TARGET_TYPES, type: 'tagged_type', id: 'tagged_id' } : { types: TAG_REFERRER_TYPES, type: 'referrer_type', id: 'referrer_id' };
      native[link.type] = nativeTagOwner(link.types, payload.target_type);
      native[link.id] = await context.resolveReference(trx, String(payload.target_type) as AmpEntityType, String(payload.target_id));
      if (!native[link.type] || !native[link.id]) throw new Error('A tag names a record that has not been applied');
    }
    if (this.entityType === 'time_records' || this.entityType === 'calendar_entries') {
      // The discriminator follows whichever typed edge the package carried. A
      // transfer also carries the kind itself, so an ad-hoc or interaction
      // entry keeps its own classification instead of being demoted.
      const carried = this.entityType === 'time_records' && transfer ? String(payload.work_item_kind ?? '') : '';
      native.work_item_type = payload.ticket_package_record_id ? 'ticket'
        : payload.work_item_package_record_id ? 'project_task'
        : payload.calendar_entry_package_record_id || carried === 'ad_hoc' ? 'ad_hoc'
        : payload.interaction_package_record_id || carried === 'interaction' ? 'interaction'
        : this.entityType === 'calendar_entries' ? 'ad_hoc' : 'non_billable_category';
      if (this.entityType === 'time_records') {
        native.end_time ??= native.start_time;
        native.work_date ??= String(native.start_time).slice(0, 10);
        native.work_timezone ??= 'UTC';
        if (!transfer) {
          native.billable_duration = 0;
          native.billing_mode = 'operational';
          native.service_id = null;
        }
      } else { native.status = 'cancelled'; native.is_recurring = false; }
    }
    if (this.entityType === 'software') native.normalized_name = String(native.name).trim().toLowerCase();
    // Spaces run together, as when a label is typed on a contact.
    if (this.entityType === 'contact_phone_labels' || this.entityType === 'contact_email_labels') native.normalized_label = String(native.label).trim().replace(/\s+/g, ' ').toLowerCase();
    if (this.entityType === 'recurring_periods') native.schedule_key = recurringSchedule(context.tenant, native);
    if (this.entityType === 'contract_template_lines' && payload.shared_line_package_record_id != null) {
      native.template_line_id = await context.resolveReference(trx, 'contract_lines', String(payload.shared_line_package_record_id));
      if (!native.template_line_id) throw new Error('Unapplied dependency: contract_template_lines.shared_line_package_record_id');
    }
    if (this.entityType === 'contract_template_prices') native.slot_key = restoredSlotKey(native);
    if (this.entityType === 'services') native.billing_method ??= 'fixed';
    // The row names itself in place of the missing record, as `reconcileTransfer` expects.
    for (const column of NAMES_ITSELF[this.entityType] ?? []) native[column] ??= id;
    const rule = arrivingRule(this.entityType, payload);
    if (rule) Object.assign(native, { status: rule.status, metadata: JSON.stringify({ ...JSON.parse(String(native.metadata ?? '{}')), ...rule.note }) });
    const purchase = this.entityType === 'hour_blocks' ? unnamedPurchase(native) : undefined;
    if (purchase) {
      await own.table('contract_line_block_issuances').insert({ tenant: context.tenant, ...purchase });
      native.issuance_id = purchase.issuance_id;
    }
    // Hold recurring assignment generation until the operator activates the reviewed tenant.
    if (this.entityType === 'client_contracts') native.is_active = false;
    if (this.entityType === 'meeting_artifacts') native.provider_artifact_id = `amp-history:${id}`;
    if (this.entityType === 'interactions') {
      // A ledger mapping can outlive an unused type between apply attempts.
      if (typeof native.type_id !== 'string' || !await isValidInteractionType(trx, context.tenant, native.type_id)) {
        throw new Error('INTERACTION_TYPE_MISSING');
      }
      native.user_id ??= context.actorUserId;
    }
    if (this.entityType === 'appointments') native.status = 'cancelled';
    if (this.entityType === 'meetings') { native.status = 'ended'; native.provider_meeting_id = null; }
    if (this.entityType === 'workflow_definitions') { native.is_paused = true; native.payload_schema_ref ??= 'payload.Empty.v1'; native.draft_definition ??= {}; }
    // Task responses and task activity are historical business evidence. Recreating execution_id would
    // fabricate a live engine run. Preserve the canonical record in audit storage, with a ledger identity.
    if (this.entityType === 'workflow_tasks' || this.entityType === 'workflow_history') {
      await own.table('audit_logs').insert({ tenant: context.tenant, audit_id: id, user_id: context.actorUserId,
        operation: 'amp_workflow_history_imported', table_name: mapping.table, record_id: id,
        timestamp: payload.updated_at ?? payload.created_at ?? trx.fn.now(), changed_data: {}, details: { amp_entity: this.entityType, amp_record: payload, amp_references: Object.fromEntries(Object.entries(workspaceFields(this.entityType)).filter(([, field]) => field.kind === 'reference').map(([column, field]) => [column, { entityType: field.target, id: native[(mapping.columns as Record<string, string>)[column]] ?? null }])), dispatch: 'paused' } });
      return { targetEntityType: 'audit_logs', targetEntityId: id };
    }
    if (this.entityType === 'audit_entries') {
      await own.table('audit_logs').insert({ tenant: context.tenant, audit_id: id, ...await auditHistoryRow(trx, context, id, payload) });
      return { targetEntityType: 'audit_logs', targetEntityId: id };
    }
    if (this.entityType === 'files') {
      const attachment = payload.attachment as Record<string, unknown> | undefined;
      if (!attachment) throw new Error('File has no verified AMP attachment');
      const content = await own.table('migration_staged_attachments').where({ migration_job_id: context.migrationJobId, sha256: attachment.sha256 }).first();
      if (!content || Number(content.size) !== Number(attachment.size) || createHash('sha256').update(content.content).digest('hex') !== attachment.sha256) throw new Error('Staged attachment digest or size mismatch');
      const storagePath = `${context.tenant}/amp-imports/${id}`;
      if (!await stageFileUpload(context.tenant, id, storagePath)) throw new Error('AMP files require a recoverable upload transaction');
      const provider = await StorageProviderFactory.createProvider();
      await provider.upload(Readable.from([content.content]), storagePath, { size: Number(content.size), mime_type: String(payload.media_type ?? 'application/octet-stream') });
      native.file_name = id; native.storage_path = storagePath; native.file_size = Number(content.size);
      native.mime_type ??= 'application/octet-stream'; native.uploaded_by_id ??= context.actorUserId; native.is_deleted = false;
    }
    if (this.entityType === 'document_folders') {
      const settled = await settleFolder(trx, context, id, payload, native);
      if (settled) return settled;
    }
    if (context.admittedBy) {
      const settled = await matchSeededRow(trx, context, this.entityType, id, native, payload, warnings);
      if (settled) return settled;
    }
    if (this.entityType === 'interaction_kinds') await freePosition(own, mapping.table, 'display_order', native);
    if (this.entityType === 'service_types') await freePosition(own, mapping.table, 'order_number', native);
    // A few native catalogs deliberately have no updated_at/created_at. Only transport-declared
    // business columns are inserted; schema metadata is used solely for optional timestamp support.
    if (!info.created_at) delete native.created_at;
    if (!info.updated_at) delete native.updated_at;
    // Native catalogs (categories, severities, urgencies, impacts...) require an author; the import actor owns them.
    // A record that carries its own author and has none stays without one.
    if (info.created_by && native.created_by == null && !((billing || added) && 'created_by' in native)) native.created_by = context.actorUserId;
    if (this.entityType === 'software_installations') {
      const installation = { ...native, inventory_source: null };
      const key = unboundSoftwareInstallationKey({
        version: native.version as string | null | undefined,
        install_path: native.install_path as string | null | undefined,
        architecture: native.architecture as string | null | undefined,
      });
      try {
        if (key) {
          const inserted = await own.table('asset_software').insert({ ...installation, install_key: key })
            .onConflict(['tenant', 'asset_id', 'software_id', 'install_key']).ignore().returning('install_id');
          if (inserted.length) return { targetEntityType: this.targetEntityType, targetEntityId: id };
        }
        // Older packages or multiple observations can carry the same tuple.
        // Keep every transferred row, even when its discriminators are identical.
        await own.table('asset_software').insert({ ...installation, install_key: `legacy:${id}` });
      } catch (error) {
        // The import report stores codes and translates them when read.
        if (asSoftwareWriteError(error) instanceof SoftwareChangesPausedError) throw new Error('SOFTWARE_CHANGES_PAUSED');
        throw error;
      }
    } else if (isParentScoped(mapping.table)) {
      delete native.tenant;
      await own.insertParentScoped(mapping.table, native);
    } else await own.table(mapping.table).insert(this.entityType === 'projects'
      ? await projectInsertWithCompletion(trx, context.tenant, native) : native);
    if (purchase) await own.table('contract_line_block_issuances').where({ issuance_id: purchase.issuance_id }).update({ block_id: id });
    if (this.entityType === 'quote_items' && native.image_file_id) {
      // As the product marks a picture a quote took: it outlives the document it came from.
      await own.table('external_files').where({ file_id: native.image_file_id })
        .update({ metadata: trx.raw(`coalesce(metadata, '{}'::jsonb) || '{"kept_for_quotes": true}'::jsonb`) });
    }
    if (this.entityType === 'contract_line_service_configs') {
      for (const { table, rows } of pricingRows(payload.extension_json)) {
        if (rows.length) await own.table(table).insert(rows.map(row => ({ ...row, tenant: context.tenant, config_id: id })));
      }
    }
    return { targetEntityType: this.targetEntityType, targetEntityId: NATURAL_KEYS[this.entityType] ? id : String(native[mapping.key] ?? id), ...(warnings.length ? { warnings } : {}) };
  }
}

export const WORKSPACE_APPLIERS = Object.fromEntries(
  AMP_WORKSPACE_TABLES.map(entity => [entity, new WorkspaceApplier(entity)])
) as Record<AmpWorkspaceEntity, EntityApplier>;
