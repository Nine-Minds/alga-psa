import { canOpenTicketInPortalTicketsSurface, readablePortalTicketLinkIds } from '@alga-psa/authorization/portal/ticketAccess.server';
import {
  joinServiceRequestLinkedTicket,
  linkedTicketColumns,
  withLatestPublicReplyTimes,
  type LinkedTicketActivity,
} from './clientLinkedTicketQuery';
import type { Knex } from 'knex';
import type { ServiceRequestSubmissionExecutionStatus } from '@alga-psa/shared/lib/serviceRequests/executionStatus';
import { tenantDb } from '@alga-psa/db';
import { getFieldType, resolveFieldType } from '@alga-psa/ui/form-fields';
import { resolveLookupLabels, type LookupRequester } from './lookupFields';
import {
  CLIENT_VISIBLE_SUBMISSION_AUDIT_OPERATIONS,
  type ClientVisibleSubmissionAuditOperation,
} from './submissionAudit';
import { EQUIPMENT_NAMES_PAYLOAD_KEY, normalizeBasicFormSchema, readEquipmentNames } from './formSchema';
import { isRecordFieldHidden, isSubmissionAnswerHidden } from '@alga-psa/authorization/recordProjection';
import {
  selectReadableServiceRequests,
  type ServiceRequestAuthorizationRow,
  type ServiceRequestReadScope,
} from '@alga-psa/authorization/serviceRequestReadAuthorization';

export interface ServiceRequestSubmissionHistoryDetail {
  tenant: string;
  submission_id: string;
  definition_id: string;
  definition_version_id: string;
  request_name: string;
  submitted_payload: Record<string, unknown>;
  execution_status: ServiceRequestSubmissionExecutionStatus;
  execution_error_summary: string | null;
  created_ticket_id: string | null;
  workflow_execution_id: string | null;
  submitted_at: Date;
  category_id: string | null;
  category_name_snapshot: string | null;
  linked_service_id: string | null;
  linked_service_name_snapshot: string | null;
}

interface ServiceRequestClientLinkedTicketFields {
  ticket_status_id?: string | null;
  ticket_status_name?: string | null;
  ticket_status_is_closed?: boolean | null;
  ticket_updated_at?: Date | string | null;
  can_view_ticket_link?: boolean;
}

export interface ServiceRequestClientSubmissionListRow extends ServiceRequestClientLinkedTicketFields {
  submission_id: string;
  request_name?: string;
  execution_status?: ServiceRequestSubmissionExecutionStatus;
  submitted_at?: Date | string;
  updated_at?: Date | string | null;
  /** Null when no ticket was created, omitted when the reference is redacted. */
  created_ticket_id?: string | null;
  /** Display number of the linked ticket (joined from tickets table). */
  ticket_number?: string | null;
}

/**
 * Client portal projection of a submission. Internal fields (workflow
 * execution id, raw error text, definition/version ids and numbers) are
 * deliberately absent so a portal page cannot render them.
 */
export interface ServiceRequestClientSubmissionDetail extends ServiceRequestClientLinkedTicketFields {
  requester_name?: string | null;
  submission_id: string;
  request_name?: string;
  submitted_payload?: Record<string, unknown>;
  /** Published question keys withheld from the answer display by field policy. */
  withheld_answer_keys?: string[];
  /** Present only when policy withholds the snapshot, including when no answers remain. */
  answer_fields_without_snapshot?: SubmissionAnswerFieldWithoutSnapshot[];
  execution_status?: ServiceRequestSubmissionExecutionStatus;
  created_ticket_id?: string | null;
  /** Display number of the linked ticket (joined from tickets table). */
  ticket_number?: string | null;
  submitted_at?: Date | string;
  updated_at?: Date | string | null;
  form_schema_snapshot?: Record<string, unknown>;
  /** Live display labels for lookup answers, keyed by field key; the payload itself holds ids. */
  lookup_labels?: Record<string, string>;
  attachments?: ServiceRequestClientSubmissionAttachment[];
  /** Omitted when policy withholds history. */
  audit_events?: ServiceRequestClientSubmissionHistoryEvent[];
}

export interface SubmissionAnswerFieldWithoutSnapshot {
  key: string;
  type: string;
  referenceLabel?: string;
}

/** Client-visible history event: no user id and no audit details. */
export interface ServiceRequestClientSubmissionHistoryEvent {
  audit_id: string;
  operation: ClientVisibleSubmissionAuditOperation;
  /** Display name resolved from the acting user, when one is recorded. */
  actor_name: string | null;
  timestamp?: Date;
}

/** Client-visible attachment: no file id, size or storage timestamps. */
export interface ServiceRequestClientSubmissionAttachment {
  submission_attachment_id: string;
  field_key: string | null;
  file_name: string | null;
  mime_type: string | null;
}

export interface ServiceRequestSubmissionAuditEvent {
  audit_id: string;
  operation: string;
  user_id: string | null;
  /** Display name resolved from the acting user, when one is recorded. */
  actor_name: string | null;
  timestamp: Date;
  details: Record<string, unknown>;
}

export interface ServiceRequestSubmissionAttachmentDetail {
  submission_attachment_id: string;
  field_key: string | null;
  file_id: string;
  file_name: string | null;
  mime_type: string | null;
  file_size: string | null;
  created_at: Date;
}

export interface ServiceRequestAdminDefinitionSubmissionRow {
  submission_id: string;
  request_name: string;
  requester_user_id: string | null;
  client_id: string;
  contact_id: string | null;
  execution_status: ServiceRequestSubmissionExecutionStatus;
  created_ticket_id: string | null;
  workflow_execution_id: string | null;
  submitted_at: Date;
}

export interface ServiceRequestAdminDefinitionSubmissionDetail
  extends ServiceRequestAdminDefinitionSubmissionRow {
  definition_id: string;
  definition_version_id: string;
  /** Immutable version number captured when the submission was created. */
  definition_version_number: number;
  submitted_payload: Record<string, unknown>;
  execution_error_summary: string | null;
  requester_user_name: string | null;
  client_name: string | null;
  contact_name: string | null;
  created_ticket_display: string | null;
  /** The form as it was when submitted, so answers read under the labels the requester saw. */
  form_schema_snapshot: Record<string, unknown> | null;
  /** Live display labels for lookup answers, keyed by field key; the payload itself holds ids. */
  lookup_labels: Record<string, string>;
  attachments: ServiceRequestClientSubmissionAttachment[];
  audit_events: ServiceRequestSubmissionAuditEvent[];
}

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Loads the tenant-scoped audit trail for one submission, oldest first, with
 * actor names resolved from the users table. Callers must have already
 * authorized access to the submission (client- or definition-scoped detail
 * lookup) before fetching its events. `options.operations` restricts the rows
 * to those operations in SQL; omitted, every event is returned.
 */
export async function listServiceRequestSubmissionAuditEvents(
  knex: Knex,
  tenant: string,
  submissionId: string,
  options: { operations?: readonly string[] } = {}
): Promise<ServiceRequestSubmissionAuditEvent[]> {
  const db = tenantDb(knex, tenant);
  const eventsQuery = db.table('audit_logs')
    .where({
      table_name: 'service_request_submissions',
      record_id: submissionId,
    });
  if (options.operations) {
    eventsQuery.whereIn('operation', [...options.operations]);
  }
  const rows = await eventsQuery
    .orderBy('timestamp', 'asc')
    .select('audit_id', 'operation', 'user_id', 'timestamp', 'details');

  const events = rows as unknown as Array<Omit<ServiceRequestSubmissionAuditEvent, 'actor_name'>>;
  if (events.length === 0) {
    return [];
  }

  // audit_logs.user_id is free-form text; resolve names only for values that
  // are actually user ids so legacy or system rows render without an actor.
  const actorIds = [...new Set(
    events
      .map((event) => event.user_id)
      .filter((userId): userId is string => typeof userId === 'string' && UUID_PATTERN.test(userId))
  )];

  const actorNames = new Map<string, string>();
  if (actorIds.length > 0) {
    const userRows = await db.table('users')
      .whereIn('user_id', actorIds)
      .select(
        'user_id',
        knex.raw(`
          COALESCE(
            NULLIF(TRIM(CONCAT(COALESCE(first_name, ''), ' ', COALESCE(last_name, ''))), ''),
            username,
            email,
            user_id::text
          ) as actor_name
        `)
      );
    for (const userRow of userRows as Array<{ user_id: string; actor_name: string }>) {
      actorNames.set(userRow.user_id, userRow.actor_name);
    }
  }

  return events.map((event) => ({
    ...event,
    actor_name: event.user_id ? actorNames.get(event.user_id) ?? null : null,
  }));
}

export async function listServiceRequestSubmissionsForDefinition(
  knex: Knex,
  tenant: string,
  definitionId: string
): Promise<ServiceRequestAdminDefinitionSubmissionRow[]> {
  const rows = await tenantDb(knex, tenant).table('service_request_submissions')
    .where({
      definition_id: definitionId,
    })
    .orderBy('created_at', 'desc')
    .select(
      'submission_id',
      'request_name',
      'requester_user_id',
      'client_id',
      'contact_id',
      'execution_status',
      'created_ticket_id',
      'workflow_execution_id',
      'created_at as submitted_at'
    );

  return rows as unknown as ServiceRequestAdminDefinitionSubmissionRow[];
}

/** A submission's uploaded files, oldest first; the caller has already authorized the submission. */
async function listSubmissionAttachments(
  db: ReturnType<typeof tenantDb>,
  submissionId: string
): Promise<ServiceRequestClientSubmissionAttachment[]> {
  return db.table('service_request_submission_attachments')
    .where({ submission_id: submissionId })
    .orderBy('created_at', 'asc')
    .select('submission_attachment_id', 'field_key', 'file_name', 'mime_type');
}

/**
 * Whether a submission id really belongs to the definition the caller named. Lifecycle
 * mutations resolve the pair before acting, so a submission id borrowed from another
 * definition (or another tenant) is simply "not found".
 */
export async function serviceRequestSubmissionBelongsToDefinition(
  knex: Knex,
  tenant: string,
  definitionId: string,
  submissionId: string
): Promise<boolean> {
  const row = await tenantDb(knex, tenant).table('service_request_submissions')
    .where({ submission_id: submissionId, definition_id: definitionId })
    .first('submission_id');

  return Boolean(row);
}

export async function getServiceRequestSubmissionDetailForDefinition(
  knex: Knex,
  tenant: string,
  definitionId: string,
  submissionId: string
): Promise<ServiceRequestAdminDefinitionSubmissionDetail | null> {
  if (!UUID_PATTERN.test(submissionId)) return null;

  const db = tenantDb(knex, tenant);
  const query = db.table('service_request_submissions as submission');
  db.tenantJoin(query, 'users as requester', 'requester.user_id', 'submission.requester_user_id', {
    type: 'left',
    rootTenantColumn: 'submission.tenant',
  });
  db.tenantJoin(query, 'clients as client', 'client.client_id', 'submission.client_id', {
    type: 'left',
    rootTenantColumn: 'submission.tenant',
  });
  db.tenantJoin(query, 'contacts as contact', 'contact.contact_name_id', 'submission.contact_id', {
    type: 'left',
    rootTenantColumn: 'submission.tenant',
  });
  db.tenantJoin(query, 'tickets as ticket', 'ticket.ticket_id', 'submission.created_ticket_id', {
    type: 'left',
    rootTenantColumn: 'submission.tenant',
  });
  db.tenantJoin(query, 'service_request_definition_versions as version', 'version.version_id', 'submission.definition_version_id', {
    rootTenantColumn: 'submission.tenant',
  });
  const row = await query
    .where({
      'submission.definition_id': definitionId,
      'submission.submission_id': submissionId,
    })
    .first(
      'submission.submission_id',
      'submission.request_name',
      'submission.requester_user_id',
      'submission.client_id',
      'submission.contact_id',
      'submission.definition_id',
      'submission.definition_version_id',
      'version.version_number as definition_version_number',
      'submission.submitted_payload',
      'submission.execution_status',
      'submission.execution_error_summary',
      'submission.created_ticket_id',
      'submission.workflow_execution_id',
      'submission.created_at as submitted_at',
      'submission.updated_at',
      'version.form_schema_snapshot',
      'client.client_name as client_name',
      'contact.full_name as contact_name',
      knex.raw(`
        COALESCE(
          NULLIF(TRIM(CONCAT(COALESCE(requester.first_name, ''), ' ', COALESCE(requester.last_name, ''))), ''),
          requester.username,
          requester.email,
          requester.user_id::text
        ) as requester_user_name
      `),
      knex.raw(`
        CASE
          WHEN ticket.ticket_number IS NOT NULL AND ticket.title IS NOT NULL AND LENGTH(TRIM(ticket.title)) > 0
            THEN CONCAT('#', ticket.ticket_number, ' · ', ticket.title)
          WHEN ticket.ticket_number IS NOT NULL
            THEN CONCAT('#', ticket.ticket_number)
          WHEN ticket.title IS NOT NULL AND LENGTH(TRIM(ticket.title)) > 0
            THEN ticket.title
          ELSE NULL
        END as created_ticket_display
      `)
    );

  if (!row) {
    return null;
  }

  const auditEvents = await listServiceRequestSubmissionAuditEvents(knex, tenant, submissionId);
  const attachments = await listSubmissionAttachments(db, submissionId);
  const detailRow = row as unknown as Omit<
    ServiceRequestAdminDefinitionSubmissionDetail,
    'audit_events' | 'lookup_labels' | 'attachments'
  >;
  const lookupLabels = detailRow.client_id
    ? await resolveLookupLabels(knex, tenant, detailRow.form_schema_snapshot?.fields, detailRow.submitted_payload ?? {}, {
        clientId: detailRow.client_id,
        contactId: detailRow.contact_id ?? null,
      })
    : {};

  return {
    ...detailRow,
    lookup_labels: lookupLabels,
    attachments,
    audit_events: auditEvents,
  };
}

export async function getServiceRequestSubmissionHistoryDetail(
  knex: Knex,
  tenant: string,
  submissionId: string
): Promise<ServiceRequestSubmissionHistoryDetail | null> {
  const db = tenantDb(knex, tenant);
  const query = db.table('service_request_submissions as submission');
  db.tenantJoin(query, 'service_request_definition_versions as version', 'version.version_id', 'submission.definition_version_id', {
    rootTenantColumn: 'submission.tenant',
  });
  const row = await query
    .where({
      'submission.submission_id': submissionId,
    })
    .first(
      'submission.tenant',
      'submission.submission_id',
      'submission.definition_id',
      'submission.definition_version_id',
      'submission.request_name',
      'submission.submitted_payload',
      'submission.execution_status',
      'submission.execution_error_summary',
      'submission.created_ticket_id',
      'submission.workflow_execution_id',
      'submission.created_at as submitted_at',
      'version.category_id',
      'version.category_name_snapshot',
      'version.linked_service_id',
      'version.linked_service_name_snapshot'
    );

  return (row as unknown as ServiceRequestSubmissionHistoryDetail | undefined) ?? null;
}

export async function listClientServiceRequestSubmissions(
  knex: Knex,
  tenant: string,
  readScope: ServiceRequestReadScope
): Promise<ServiceRequestClientSubmissionListRow[]> {
  const db = tenantDb(knex, tenant);
  const query = db.table('service_request_submissions as submission');
  joinServiceRequestLinkedTicket(db, query);
  const authorizedRows = await selectReadableServiceRequests<ServiceRequestAuthorizationRow & LinkedTicketActivity>(knex, readScope, query, {
    columns: [
      'submission.submission_id',
      'submission.request_name',
      'submission.execution_status',
      'submission.created_at as submitted_at',
      'submission.updated_at',
      ...linkedTicketColumns,
      'submission.client_id',
      'submission.contact_id',
      'submission.requester_user_id',
      'submission.submitted_by_user_id',
    ],
    newestFirst: true,
  });

  const ticketIds = [...new Set(authorizedRows.flatMap(row =>
    typeof row.created_ticket_id === 'string' ? [row.created_ticket_id] : []))];
  const visibleTicketIds = readScope.subject?.userId
    ? await readablePortalTicketLinkIds(knex, tenant, readScope.subject.userId, ticketIds)
    : new Set<string>();
  const rows = await withLatestPublicReplyTimes(knex, tenant, authorizedRows);
  return rows.map((row) => {
    const {
      client_id: _clientId,
      contact_id: _contactId,
      requester_user_id: _requesterUserId,
      submitted_by_user_id: _submittedByUserId,
      ...dto
    } = row;
    const projected = dto as unknown as ServiceRequestClientSubmissionListRow;
    return {
      ...projected,
      ...(projected.created_ticket_id && { can_view_ticket_link: visibleTicketIds.has(projected.created_ticket_id) }),
    };
  });
}

/**
 * The confirmation wording the form's author typed into the builder's form settings, read
 * from the version the client actually submitted — so a published snapshot keeps saying what
 * it said when it was published. Client-scoped: another client's submission resolves to null.
 */
export async function getClientServiceRequestSubmissionSuccessMessage(
  knex: Knex,
  tenant: string,
  readScope: ServiceRequestReadScope,
  submissionId: string
): Promise<string | null> {
  if (!UUID_PATTERN.test(submissionId)) return null;

  const db = tenantDb(knex, tenant);
  const query = db.table('service_request_submissions as submission');
  db.tenantJoin(
    query,
    'service_request_definition_versions as version',
    'version.version_id',
    'submission.definition_version_id',
    { rootTenantColumn: 'submission.tenant' }
  );
  query.where({
    'submission.submission_id': submissionId,
  });
  const [row] = await selectReadableServiceRequests(knex, readScope, query, {
    columns: [
      'submission.submission_id',
      'submission.client_id',
      'submission.contact_id',
      'submission.requester_user_id',
      'submission.submitted_by_user_id',
      'version.form_schema_snapshot',
    ],
    limit: 1,
  });
  if (!row || !Object.prototype.hasOwnProperty.call(row, 'form_schema_snapshot')) {
    return null;
  }

  // One normalizer decides what the settings are, so the builder and the portal agree.
  return normalizeBasicFormSchema(row.form_schema_snapshot).settings?.successMessage ?? null;
}

async function presentAnswersWithoutSnapshot(
  knex: Knex,
  tenant: string,
  snapshot: { fields: unknown; redactions: readonly string[] },
  payload: Record<string, unknown> | undefined,
  requester: LookupRequester,
  showLookupLabels: boolean | undefined,
): Promise<Pick<ServiceRequestClientSubmissionDetail, 'answer_fields_without_snapshot' | 'submitted_payload'>> {
  const answerFields: SubmissionAnswerFieldWithoutSnapshot[] = [];
  if (!payload) return { answer_fields_without_snapshot: answerFields };

  const fields = Array.isArray(snapshot.fields) ? snapshot.fields : [];
  const lookupLabels = showLookupLabels
    ? await resolveLookupLabels(knex, tenant, fields.filter(field =>
      field?.type === 'lookup' && typeof field.key === 'string' &&
      field.key !== EQUIPMENT_NAMES_PAYLOAD_KEY &&
      !isRecordFieldHidden('service_request_submission', `lookup_labels.${field.key}`, snapshot.redactions)
    ), payload, requester)
    : {};
  const equipmentNames = readEquipmentNames(payload);
  const visiblePayload: Array<[string, unknown]> = [];
  for (const field of fields) {
    const key = field?.key;
    if (typeof key !== 'string' || key === EQUIPMENT_NAMES_PAYLOAD_KEY || !Object.hasOwn(payload, key)) continue;
    const definition = getFieldType(resolveFieldType(field.type));
    if (definition?.kind !== 'input' || definition.key === 'file-upload') continue;

    const value = payload[key];
    if (definition.key === 'equipment' || definition.valueIsReference) {
      if (typeof value !== 'string') continue;
      const label = definition.key === 'equipment' ? equipmentNames[value.trim()] : lookupLabels[key];
      const referenceLabel = typeof label === 'string' ? label.trim() : '';
      // A lookup adapter may use the ID as its fallback for a nameless record.
      if (referenceLabel && referenceLabel.toLowerCase() !== value.trim().toLowerCase()) {
        answerFields.push({ key, type: definition.key, referenceLabel });
      }
    } else {
      answerFields.push({ key, type: definition.key });
      visiblePayload.push([key, value]);
    }
  }
  return {
    answer_fields_without_snapshot: answerFields,
    submitted_payload: Object.fromEntries(visiblePayload),
  };
}

// LEVERAGE: friction portal-dto-by-spread — client portal queries build DTOs as `{ ...row }` over a select list shared in spirit with admin queries, so the portal relies on JSX discipline to hide internals; a per-entity portal projection layer is the candidate if tickets/projects show the same shape.
export async function getClientServiceRequestSubmissionDetail(
  knex: Knex,
  tenant: string,
  readScope: ServiceRequestReadScope,
  submissionId: string
): Promise<ServiceRequestClientSubmissionDetail | null> {
  const db = tenantDb(knex, tenant);
  const query = db.table('service_request_submissions as submission');
  db.tenantJoin(query, 'service_request_definition_versions as version', 'version.version_id', 'submission.definition_version_id', {
    rootTenantColumn: 'submission.tenant',
  });
  joinServiceRequestLinkedTicket(db, query);
  db.tenantJoin(query, 'contacts as requester_contact', 'requester_contact.contact_name_id', 'submission.contact_id', {
    type: 'left', rootTenantColumn: 'submission.tenant',
    on: join => join.andOn('requester_contact.client_id', '=', 'submission.client_id'),
  });
  db.tenantJoin(query, 'users as requester', 'requester.user_id', 'submission.requester_user_id', {
    type: 'left', rootTenantColumn: 'submission.tenant',
  });
  query.where({
    'submission.submission_id': submissionId,
  });
  type DetailRow = ServiceRequestAuthorizationRow & Pick<ServiceRequestClientSubmissionDetail, 'execution_status' | 'submitted_at' | 'updated_at'> & {
    audit_actor_name?: boolean;
    audit_events?: boolean;
    lookup_labels?: boolean;
    attachments?: boolean;
    form_schema_snapshot?: Record<string, unknown>;
    withheld_answer_keys?: string[];
  };
  // The query selects one submission. Keep its schema and policy local to the reader
  // so reference labels can be resolved after payload projection.
  let withheldSnapshot: { fields: unknown; redactions: readonly string[] } | undefined;
  const [authorizedRow] = await selectReadableServiceRequests<DetailRow>(knex, readScope, query, {
    columns: [
      'submission.submission_id',
      'submission.request_name',
      'submission.submitted_payload',
      'submission.contact_id',
      'submission.client_id',
      'submission.requester_user_id',
      'submission.submitted_by_user_id',
      'submission.execution_status',
      ...linkedTicketColumns,
      'requester_contact.full_name as requester_contact_name',
      'requester.first_name as requester_first_name',
      'requester.last_name as requester_last_name',
      'submission.created_at as submitted_at',
      'submission.updated_at',
      'version.form_schema_snapshot',
    ],
    limit: 1,
    // Project the fields before querying their data. Lookups also depend on the projected answers.
    prepareProjection: (row, redactions) => {
      const fields = row.form_schema_snapshot?.fields;
      if (redactions.length > 0 && isRecordFieldHidden('service_request_submission', 'form_schema_snapshot', redactions)) {
        withheldSnapshot = { fields, redactions };
      }
      // Only published question keys travel with the DTO. Select them from policy
      // and schema so omission reveals nothing about whether an answer was given.
      const withheldKeys = redactions.length > 0 && Array.isArray(fields) && !withheldSnapshot
        ? fields.flatMap((field) => {
          const key: unknown = field?.key;
          return field?.type !== 'file-upload' && typeof key === 'string' && isSubmissionAnswerHidden(key, redactions) ? [key] : [];
        })
        : [];
      const { requester_contact_name, requester_first_name, requester_last_name, ...submission } = row;
      const userName = [requester_first_name, requester_last_name].filter(name => typeof name === 'string').join(' ').trim();
      return {
        ...submission,
        requester_name: typeof requester_contact_name === 'string' && requester_contact_name.trim()
          ? requester_contact_name.trim()
          : userName || null,
        audit_actor_name: true,
        audit_events: true,
        lookup_labels: true,
        attachments: true,
        ...(withheldKeys.length > 0 && { withheld_answer_keys: withheldKeys }),
      };
    },
  });
  if (!authorizedRow) {
    return null;
  }
  const {
    audit_actor_name: showActorName,
    audit_events: showHistory,
    lookup_labels: showLookupLabels,
    attachments: showAttachments,
    ...row
  } = authorizedRow;

  // Fail closed: only operations the catalog marks client-visible are loaded.
  const auditRows = showHistory ? await listServiceRequestSubmissionAuditEvents(knex, tenant, submissionId, {
    operations: row.execution_status == null
      ? ['service_request_submission_created']
      : CLIENT_VISIBLE_SUBMISSION_AUDIT_OPERATIONS,
  }) : undefined;
  const auditEvents = auditRows?.map((event): ServiceRequestClientSubmissionHistoryEvent => ({
    audit_id: event.audit_id,
    operation: event.operation as ClientVisibleSubmissionAuditOperation,
    actor_name: showActorName ? event.actor_name : null,
    // The creation audit is written in the submission transaction and can repeat its timestamp.
    ...(event.operation === 'service_request_submission_created' && row.submitted_at === undefined
      ? {}
      : { timestamp: event.timestamp }),
  }));

  // `contact_id`/`client_id`/requester fields are selected to scope authorization and
  // label resolution; they are not part of the portal DTO.
  const {
    contact_id: submissionContactId,
    client_id: rowClientId,
    requester_user_id: _requesterUserId,
    submitted_by_user_id: _submittedByUserId,
    ...clientRow
  } = row as unknown as Omit<
    ServiceRequestClientSubmissionDetail,
    'attachments' | 'audit_events' | 'lookup_labels'
  > & {
    contact_id: string | null;
    client_id: string | null;
    requester_user_id?: string | null;
    submitted_by_user_id?: string | null;
  };
  const [linkedRow] = await withLatestPublicReplyTimes(knex, tenant, [clientRow]);
  const requester = {
    clientId: rowClientId ?? readScope.contactVisibility?.clientId ?? '',
    contactId: submissionContactId,
  };
  return {
    ...linkedRow,
    ...(clientRow.created_ticket_id && readScope.subject?.userId && {
      can_view_ticket_link: await canOpenTicketInPortalTicketsSurface(knex, tenant, readScope.subject.userId, clientRow.created_ticket_id),
    }),
    ...(withheldSnapshot ? await presentAnswersWithoutSnapshot(
      knex, tenant, withheldSnapshot, clientRow.submitted_payload, requester, showLookupLabels,
    ) : showLookupLabels && {
      lookup_labels: await resolveLookupLabels(
        knex,
        tenant,
        clientRow.form_schema_snapshot?.fields,
        clientRow.submitted_payload ?? {},
        requester,
      ),
    }),
    ...(showAttachments && { attachments: await listSubmissionAttachments(db, submissionId) }),
    ...(auditEvents !== undefined && { audit_events: auditEvents }),
  };
}
