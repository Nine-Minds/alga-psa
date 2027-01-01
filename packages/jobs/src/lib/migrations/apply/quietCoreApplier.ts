import { contactInactive, locationTaxRegion, locationBillingDetails, clientBillingDefaults } from '../workspaceBillingSupport';
import { builtInLayoutId, clientInvoiceLayout } from '../layoutChoices';
import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { workspaceFields, type AmpCoreDetailEntity, type AmpEntityType } from '@alga-psa/migration-spec';
import { carriedSourceNumber, carriedTicketDates, carriedTimestamp, recordSourceTicketNumber, restoredTicketNumber } from './carriedHistory';
import { setAssetAssignee } from '@alga-psa/shared/models/assetAssignmentModel';
import { settleCoreClash } from './seededRowMatching';
import { nativeJsonDocument } from '../workspaceJsonReferences';
import { CORE_DETAIL_MAPPING } from './workspaceMapping';
import type { ApplierContext } from './context';
import type { AppliedTarget } from './entityAppliers';

/** Whether a restored ticket's service level clock still has something to measure. Such a clock arrives paused. */
export const clockUnfinished = (ticket: Record<string, unknown>): boolean => ticket.sla_policy_id != null && ticket.sla_resolution_at == null;

/** The one spelling a client's asset prefix is unique in; the database computes the same. */
const normalizedPrefix = (prefix: unknown): string | null =>
  String(prefix ?? '').replace(/^ +| +$/g, '').replace(/[a-z]/g, letter => letter.toUpperCase()) || null;

/** Workspace import writes business state without publishing native creation events. Ordinary
 * configured imports retain their existing model-based appliers and notifications. */
export async function applyQuietCore(trx: Knex.Transaction, context: ApplierContext, entity: AmpEntityType, row: Record<string, unknown>, customFieldValues: Record<string, unknown> = {}): Promise<AppliedTarget> {
  const own = tenantDb(trx, context.tenant), id = randomUUID();
  const ref = async (field: string, target: AmpEntityType) => {
    if (row[field] == null) return null;
    const resolved = await context.resolveReference(trx, target, String(row[field]));
    // Locations without an address are left out at preflight; dependents import without one.
    if (!resolved && target === 'locations') return null;
    if (!resolved) throw new Error(`Unapplied dependency ${entity}.${field}`);
    return resolved;
  };
  const base = { tenant: context.tenant };
  const transfer = Boolean(context.targetPolicies?.transfer);
  // A transferred record is the same record, as old as it was; an import from elsewhere starts today.
  const createdAt = transfer ? carriedTimestamp(row.created_at) : null;
  const aged = createdAt ? { created_at: createdAt } : {};
  const warnings: string[] = [];
  let assigneeContactId: string | null = null;
  let table: string, key: string, values: Record<string, unknown>;
  if (entity === 'organizations') {
    table = 'clients'; key = 'client_id'; values = { ...base, ...aged, client_name: row.name, url: row.website,
      ...(transfer ? { ...clientBillingDefaults(row.extension_json), auto_invoice: false } : {}), properties: { phone: row.phone ?? null } };
    // A layout of the tenant's own is written once it exists.
    const builtIn = transfer ? clientInvoiceLayout(row.extension_json).standardCode : null;
    if (builtIn) values.invoice_template_id = await builtInLayoutId(own, 'invoice_layouts', builtIn);
  } else if (entity === 'locations') {
    table = 'client_locations'; key = 'location_id'; values = { ...base, ...aged, client_id: await ref('organization_package_record_id', 'organizations'), location_name: row.name,
      address_line1: row.address_line1, address_line2: row.address_line2, city: row.city, state_province: row.region, postal_code: row.postal_code,
      ...(transfer
        ? { region_code: locationTaxRegion(row.extension_json), ...locationBillingDetails(row.extension_json) }
        : {}),
      country_code: row.country_code, country_name: row.country_code, phone: row.phone };
    if (context.admittedBy) {
      // What the product itself writes for an address nobody has entered yet.
      values.address_line1 ??= 'N/A'; values.city ??= 'N/A'; values.country_code ??= 'XX'; values.country_name ??= 'Unknown';
    }
  } else if (entity === 'contacts') {
    table = 'contacts'; key = 'contact_name_id'; values = { ...base, ...aged, client_id: await ref('organization_package_record_id', 'organizations'),
      full_name: [row.first_name, row.last_name].filter(Boolean).join(' '), email: row.email, role: row.title,
      is_inactive: transfer ? contactInactive(row.extension_json) : true };
  } else if (entity === 'tickets') {
    const config = context.configuration.tickets;
    if (!config) throw new Error('Ticket reference configuration required');
    // The source's own opening (and closure) instants, so a restored ticket
    // does not claim it was raised at import time. A record whose dates break
    // the model's invariants is still imported, with the warning the ordinary
    // applier raises for the same case.
    const dates = carriedTicketDates(row);
    if (!dates && carriedTimestamp(row.created_at)) warnings.push('TICKET_SOURCE_DATES_UNUSABLE');
    const numbered = transfer ? await restoredTicketNumber(trx, context, carriedSourceNumber(row.source_ticket_number)) : { number: `AMP-${id}`, warnings: [] };
    warnings.push(...numbered.warnings);
    table = 'tickets'; key = 'ticket_id'; values = { ...base, ticket_number: numbered.number, title: row.title,
      ...(dates ? { entered_at: dates.entered_at } : {}),
      client_id: await ref('organization_package_record_id', 'organizations') ?? config.defaultRequesterClientId,
      contact_name_id: await ref('requester_package_record_id', 'contacts'), location_id: await ref('location_package_record_id', 'locations'),
      board_id: await ref('board_package_record_id', 'work_boards') ?? config.boardId, status_id: await ref('status_package_record_id', 'work_statuses') ?? config.statusMapping[String(row.status_name)] ?? null,
      priority_id: await ref('priority_package_record_id', 'work_priorities') ?? config.priorityMapping[String(row.priority_name)] ?? null, category_id: await ref('category_package_record_id', 'work_categories'), assigned_to: await ref('assignee_package_record_id', 'people'), entered_by: context.actorUserId,
      closed_at: dates ? dates.closed_at : row.closed_at, is_closed: Boolean(row.closed_at), source: 'migration', attributes: { description: row.description ?? null, source_category: row.category_name ?? null } };
  } else if (entity === 'ticket_comments') {
    const ticketId = await ref('ticket_package_record_id', 'tickets');
    const parentId = await ref('parent_package_record_id', 'ticket_comments');
    const parent = parentId ? await own.table('comments').where({ comment_id: parentId }).first('thread_id') : null;
    const threadId = await ref('thread_package_record_id', 'conversation_threads') ?? parent?.thread_id ?? randomUUID();
    if (!row.thread_package_record_id && !parent) await own.table('comment_threads').insert({ ...base, thread_id: threadId, root_comment_id: id, ticket_id: ticketId, is_internal: row.is_internal === 1, collaboration_audience: row.is_internal === 1 ? 'organization_private' : 'requester', created_by: context.actorUserId });
    table = 'comments'; key = 'comment_id'; values = { ...base, ticket_id: ticketId, thread_id: threadId, user_id: await ref('author_person_package_record_id', 'people') ?? context.actorUserId, parent_comment_id: parentId,
      contact_id: await ref('author_package_record_id', 'contacts'), note: row.body, is_internal: row.is_internal === 1, is_resolution: false,
      publish_state: row.publication_state && row.publication_state !== 'published' ? 'canceled' : 'published', published_at: row.publication_state && row.publication_state !== 'published' ? null : row.published_at ?? row.created_at ?? trx.fn.now(), created_at: row.created_at ?? trx.fn.now() };
  } else if (entity === 'assets') {
    const suppliedTag = typeof row.asset_tag === 'string' && row.asset_tag.trim().length > 0
      ? row.asset_tag.trim()
      : typeof row.tag === 'string' && row.tag.trim().length > 0
        ? row.tag.trim()
        : null;
    const clientId = await ref('organization_package_record_id', 'organizations') ?? context.configuration.defaultClientId ?? null;
    const assigneeRefLabel = row.assignee_package_record_id != null
      ? String(row.assignee_package_record_id)
      : (row.assignee_external_identifier ? String(row.assignee_external_identifier) : null);
    assigneeContactId = await ref('assignee_package_record_id', 'contacts')
      ?? (row.assignee_external_identifier ? await context.resolveReference(trx, 'contacts', String(row.assignee_external_identifier)) : null);
    if (assigneeContactId) {
      const contact = clientId
        ? await own.table('contacts')
            .where({ contact_name_id: assigneeContactId, client_id: clientId })
            .whereNot({ contact_kind: 'shared_mailbox' })
            .first('contact_name_id')
        : null;
      if (!contact) {
        warnings.push(
          `Assignee "${assigneeRefLabel ?? assigneeContactId}" is not a contact of this client; the asset was imported unassigned.`
        );
        assigneeContactId = null;
      }
    }
    table = 'assets'; key = 'asset_id'; values = { ...base, ...aged, name: row.name, asset_tag: suppliedTag ?? `AMP-${id}`, status: row.status ?? 'active', asset_type: row.asset_type_name ?? 'workstation',
      client_id: clientId,
      location_id: await ref('location_package_record_id', 'locations'), contact_name_id: null, notes_document_id: await ref('notes_document_package_record_id', 'documents'), warranty_end_date: row.warranty_ends_on, attributes: customFieldValues, serial_number: row.serial_number, manufacturer: row.manufacturer, model: row.model, purchase_date: row.purchase_date };
  } else throw new Error(`No quiet core projection for ${entity}`);
  if (entity === 'ticket_comments' && row.author_historical_package_record_id) {
    const actorId = await ref('author_historical_package_record_id', 'historical_people');
    const actor = await own.table('collaboration_actor_references').where({ actor_reference_id: actorId }).first();
    if (!actor) throw new Error('Historical author has not been applied');
    Object.assign(values, { user_id: null, contact_id: null, author_type: 'internal', actor_reference_id: actorId,
      actor_display_name: row.author_name ?? actor.display_name, actor_organization_name: row.author_organization ?? actor.organization_name });
  }
  if (transfer) {
    const { table: detailed, columns } = CORE_DETAIL_MAPPING[entity as AmpCoreDetailEntity];
    const fields = workspaceFields(entity), info = await context.columns(trx, detailed);
    for (const [column, native] of Object.entries(columns)) {
      const field = fields[column];
      // An older package has no such field, and what names a later record is written with the deferred references.
      if (field.deferred || !(column in row) || (row[column] == null && !info[native].nullable)) continue;
      values[native] = field.kind === 'reference' ? await ref(column, field.target as AmpEntityType) : field.kind === 'flag' && row[column] != null ? row[column] === 1 : row[column];
    }
    if (values.asset_prefix) values.asset_prefix_normalized = normalizedPrefix(values.asset_prefix);
    if (entity === 'tickets') {
      const named = await nativeJsonDocument(trx, context, 'properties', JSON.stringify(customFieldValues)) as Record<string, unknown>;
      values.attributes = { ...named, ...values.attributes as object };
      if (clockUnfinished(values)) values.sla_paused_at ??= new Date();
    }
  }
  if (context.admittedBy) warnings.push(...await settleCoreClash(trx, context, entity, values));
  values[key] = id;
  await own.table(table).insert(values);
  if (entity === 'tickets') {
    // Whatever number the ticket has here, the one the source showed a human
    // travels beside it as the ticket's origin identity.
    const sourceNumber = carriedSourceNumber(row.source_ticket_number);
    if (sourceNumber) {
      warnings.push(...(await recordSourceTicketNumber(trx, context, id, sourceNumber, String(row.external_identifier_namespace ?? ''))));
    }
  }
  if (entity === 'assets' && assigneeContactId) {
    await setAssetAssignee(trx, context.tenant, id, assigneeContactId, {
      actorUserId: context.actorUserId,
      source: 'import',
      workspaceRestore: true,
    });
  }
  if (entity === 'contacts' && row.phone) {
    const explicit = await own.table('migration_staged_records').where({ migration_job_id: context.migrationJobId, entity_type: 'contact_phones' })
      .whereRaw("payload ->> 'contact_package_record_id' = ?", [String(row.package_record_id)]).first('package_record_id');
    if (!explicit) await own.table('contact_phone_numbers').insert({ tenant: context.tenant, contact_phone_number_id: randomUUID(),
      contact_name_id: id, phone_number: row.phone, canonical_type: 'work', is_default: true });
  }
  return { targetEntityType: table, targetEntityId: id, ...(warnings.length > 0 ? { warnings } : {}) };
}
