import { describe, expect, it } from 'vitest';
import {
  isRecordFieldHidden,
  isSubmissionAnswerHidden,
  projectRecord,
  recordProjectionFieldAliases,
} from '../recordProjection';

const resource = 'service_request_submission';
const paths = (field: string) => [
  field, `fields.${field}`, `values.${field}`, `fields.values.${field}`,
  `${resource}.${field}`, `fields.${resource}.${field}`,
  `service_request_submissions.${field}`, `fields.service_request_submissions.${field}`,
];

// Inventory from the portal list/detail/confirmation, dashboard queries, audit
// actor assembly and the live source used by full search and typeahead.
const fields = [
  ['client_id', 'clientId'], ['client_name', 'clientName'],
  ['contact_id', 'contactId'], ['contact_name', 'contactName'],
  ['requester_user_id', 'requesterUserId'], ['submitted_by_user_id', 'submittedByUserId'],
  ['request_name', 'requestName'], ['submitted_payload', 'submittedPayload'],
  ['execution_status', 'executionStatus'], ['status_name', 'statusName'],
  ['created_at', 'createdAt'], ['submitted_at', 'submittedAt'],
  ['updated_at', 'updatedAt'], ['source_updated_at', 'sourceUpdatedAt'],
  ['created_ticket_id', 'createdTicketId'], ['ticket_number', 'ticketNumber'],
  ['form_schema_snapshot', 'formSchemaSnapshot'], ['lookup_labels', 'lookupLabels'],
  ['attachments', 'attachments'], ['withheld_answer_keys', 'withheldAnswerKeys'],
  ['audit_events', 'auditEvents'], ['audit_actor_name', 'auditActorName'], ['actor_name', 'actorName'],
  ['url', 'url'], ['tenant', 'tenant'],
] as const;

const dependencies = [
  ['request_name', 'title', 'title'],
  ['submitted_payload', 'body', 'body'],
  ['client_name', 'client_id', 'clientId'],
  ['contact_name', 'contact_id', 'contactId'],
  ['contact_name', 'contacts.full_name', 'contacts.fullName'],
  ['audit_actor_name', 'actor_name', 'actorName'],
  ['audit_actor_name', 'audit_events.actor_name', 'auditEvents.actorName'],
  ['audit_actor_name', 'audit_events.actor_name', 'audit_events.actorName'],
  ['audit_actor_name', 'contact_name', 'contactName'],
  ['audit_actor_name', 'contact_id', 'contactId'],
  ['audit_actor_name', 'requester_user_id', 'requesterUserId'],
  ['audit_actor_name', 'submitted_by_user_id', 'submittedByUserId'],
  ['audit_actor_name', 'audit_logs.user_id', 'audit_logs.userId'],
  ['audit_actor_name', 'users.first_name', 'users.firstName'],
  ['audit_actor_name', 'users.last_name', 'users.lastName'],
  ['execution_status', 'status', 'status'],
  ['status_name', 'execution_status', 'executionStatus'],
  ['created_at', 'submitted_at', 'submittedAt'],
  ['submitted_at', 'created_at', 'createdAt'],
  ['created_ticket_id', 'execution_status', 'executionStatus'],
  ['ticket_number', 'created_ticket_id', 'createdTicketId'],
  ['ticket_number', 'execution_status', 'executionStatus'],
  ['source_updated_at', 'updated_at', 'updatedAt'],
  ['source_updated_at', 'created_at', 'createdAt'],
  ['source_updated_at', 'submitted_at', 'submittedAt'],
] as const;

describe('service request projection field contract', () => {
  const row = {
    ...Object.fromEntries(fields.map(([field]) => [field, `value:${field}`])),
    submission_id: 'submission-1',
    safe: 'readable',
  };

  it('preserves unrestricted values', () => {
    expect(projectRecord(resource, row, [])).toEqual(row);
    for (const [field] of fields) expect(isRecordFieldHidden(resource, field, [])).toBe(false);
  });

  it.each(fields)('applies both policy spellings to %s', (field, camel) => {
    const aliases = recordProjectionFieldAliases(resource, field);
    for (const policy of new Set([field, camel].flatMap(paths))) {
      const projected = projectRecord(resource, row, [policy]);
      expect.soft(aliases, policy).toContain(policy.replace(/^fields\./, ''));
      expect.soft(isRecordFieldHidden(resource, field, [policy]), policy).toBe(true);
      expect.soft(projected, policy).not.toHaveProperty(field);
      expect(projected, policy).toMatchObject({ submission_id: row.submission_id, safe: row.safe });
    }
    expect(projectRecord(resource, { submissionId: row.submission_id, [camel]: 'sensitive', safe: row.safe }, [field]))
      .toEqual({ submissionId: row.submission_id, safe: row.safe });
  });

  it.each(dependencies)('%s inherits redaction from %s / %s', (field, snake, camel) => {
    const externalSources = ['contacts', 'audit_logs', 'users'];
    const aliases = externalSources.some(source => snake.startsWith(`${source}.`))
      ? [snake, camel, `fields.${snake}`, `fields.${camel}`]
      : [snake, camel].flatMap(paths);
    for (const policy of new Set(aliases)) {
      expect.soft(isRecordFieldHidden(resource, field, [policy]), policy).toBe(true);
      expect.soft(projectRecord(resource, row, [policy]), policy).not.toHaveProperty(field);
      expect(projectRecord(resource, row, [policy]), policy).toMatchObject({ submission_id: row.submission_id, safe: row.safe });
    }
  });

  it.each([
    'audit_events.actor_name', 'auditEvents.actorName', 'auditEvents.actor_name',
    'audit_actor_name', 'auditActorName', 'actor_name', 'actorName',
    'requester_user_id', 'requesterUserId',
  ].flatMap(paths))(
    'retains readable history with an independently protected actor at %s',
    policy => {
      const audit_events = [{ audit_id: 'event-1', actor_name: 'Protected actor', operation: 'created', timestamp: 'recorded time' }];
      const [event] = audit_events;
      expect(isRecordFieldHidden(resource, 'audit_events', [policy])).toBe(false);
      expect(isRecordFieldHidden(resource, 'audit_actor_name', [policy])).toBe(true);
      expect(projectRecord(resource, { ...row, audit_events }, [policy])).toHaveProperty(
        'audit_events', [{ audit_id: event.audit_id, operation: event.operation, timestamp: event.timestamp }],
      );
    },
  );

  it('retains whole-history redaction for other protected event fields', () => {
    expect(projectRecord(resource, row, ['auditEvents.timestamp'])).not.toHaveProperty('audit_events');
    expect(projectRecord(resource, row, ['audit_events.*'])).not.toHaveProperty('audit_events');
  });

  it.each([
    ['audit_events.audit_id', 'auditEvents.auditId'],
    ['audit_events.operation', 'auditEvents.operation'],
    ['audit_events.timestamp', 'auditEvents.timestamp'],
    ['attachments.submission_attachment_id', 'attachments.submissionAttachmentId'],
    ['attachments.field_key', 'attachments.fieldKey'],
    ['attachments.file_name', 'attachments.fileName'],
    ['attachments.mime_type', 'attachments.mimeType'],
    ['form_schema_snapshot.settings.success_message', 'formSchemaSnapshot.settings.successMessage'],
  ])('withholds the enclosing projection for restricted nested metadata %s', (snake, camel) => {
    const container = snake.split('.')[0];
    for (const policy of new Set([snake, camel].flatMap(paths))) {
      expect(isRecordFieldHidden(resource, container, [policy]), policy).toBe(true);
      expect(projectRecord(resource, row, [policy]), policy).not.toHaveProperty(container);
    }
  });

  it.each(['submission_id', 'submissionId'].flatMap(paths))('suppresses the entire row for identity policy %s', policy => {
    expect(projectRecord(resource, row, [policy])).toBeNull();
    expect(isRecordFieldHidden(resource, 'request_name', [policy])).toBe(true);
  });

  it.each(['submitted_payload', 'submittedPayload'].flatMap(paths))('preserves case-sensitive customer answer keys under %s', path => {
    const payload = {
      privateNote: { item_id: 'hidden', itemId: 'readable' },
      private_note: { item_id: 'different answer' },
      request_name: 'customer answer',
      device: 'asset:readable',
      __equipment_names: { 'asset:readable': 'Readable device' },
    };
    const policy = [`${path}.privateNote.item_id`];
    for (const field of ['submitted_payload', 'submittedPayload']) {
      expect.soft(projectRecord(resource, { ...row, [field]: payload }, policy)?.[field]).toEqual({
        ...payload, privateNote: { itemId: 'readable' },
      });
    }
    expect(isSubmissionAnswerHidden('privateNote.item_id', policy)).toBe(true);
    expect(isSubmissionAnswerHidden('privateNote.itemId', policy)).toBe(false);
    expect(isSubmissionAnswerHidden('private_note.item_id', policy)).toBe(false);
  });
});
