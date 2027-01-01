import { afterAll, describe, expect, it } from 'vitest';
import knexFactory from 'knex';
import { projectReadableRecord } from './recordProjection';
import {
  compileResourceReadAuthorizationSql,
  RequestLocalAuthorizationCache,
  type AuthorizationSubject,
  type BundleNarrowingRule,
} from './kernel';
import {
  createServiceRequestRelationshipSqlAdapter,
  compileServiceRequestRowAdmission,
  projectReadableServiceRequestRows,
  serviceRequestHasRowPolicies,
  toServiceRequestAuthorizationRecord,
  type ServiceRequestReadScope,
} from './serviceRequestReadAuthorization';

const db = knexFactory({ client: 'pg' });
afterAll(async () => {
  await db.destroy();
});

const subject: AuthorizationSubject = {
  tenant: 'tenant-1',
  userId: 'user-1',
  userType: 'client',
  clientId: 'client-1',
};

const contactVisibility = {
  ticketScope: 'contact' as const,
  effectiveTicketScope: 'contact' as const,
  serviceRequestScope: 'group' as const,
  effectiveServiceRequestScope: 'group' as const,
  isClientAdmin: false,
  contactId: 'contact-1',
  clientId: 'client-1',
  visibilityGroupIds: ['group-1'],
  visibleBoardIds: null,
  visibleContactIds: ['contact-1', 'contact-2'],
  groupContactIds: ['contact-1', 'contact-2', 'contact-3'],
  sameGroupContactIds: ['contact-1', 'contact-3'],
};

const scope = (overrides: Partial<ServiceRequestReadScope> = {}): ServiceRequestReadScope => ({
  tenant: 'tenant-1',
  subject: null,
  rules: [],
  contactVisibility,
  requestCache: new RequestLocalAuthorizationCache(),
  ...overrides,
});

describe('service request read authorization helper', () => {
  it('maps ownership with submitted_by taking precedence over requester', () => {
    expect(toServiceRequestAuthorizationRecord({
      submission_id: 's1',
      client_id: 'client-1',
      contact_id: 'contact-1',
      submitted_by_user_id: 'msp-1',
      requester_user_id: 'client-user-1',
    })).toMatchObject({ id: 's1', ownerUserId: 'msp-1', clientId: 'client-1', contactId: 'contact-1' });
    expect(toServiceRequestAuthorizationRecord({
      submission_id: 's2',
      requester_user_id: 'client-user-1',
    })).toMatchObject({ ownerUserId: 'client-user-1' });
  });

  it('compiles own and same_visibility_group bundle rules with the service-request adapter', () => {
    const rules: BundleNarrowingRule[] = [
      { id: 'own', resource: 'service_request_submission', action: 'read', templateKey: 'own' },
      { id: 'group', resource: 'service_request_submission', action: 'read', templateKey: 'same_visibility_group' },
    ];
    const builder = db('service_request_submissions as submission').select('*');
    const result = compileResourceReadAuthorizationSql(builder, {
      resourceType: 'service_request_submission',
      action: 'read',
      builtinRules: [],
      bundleRules: rules,
      ctx: {
        subject,
        contactVisibility,
        adapter: createServiceRequestRelationshipSqlAdapter('submission'),
      },
    });
    expect(result.supported).toBe(true);
    const sql = builder.toString();
    expect(sql).toContain('"submission"."submitted_by_user_id"');
    expect(sql).toContain('"submission"."contact_id" in (\'contact-1\', \'contact-3\')');
  });

  describe('a same_visibility_group policy', () => {
    const rules: BundleNarrowingRule[] = [
      { id: 'group', resource: 'service_request_submission', action: 'read', templateKey: 'same_visibility_group' },
    ];
    // contact-2 reports to the viewer and shares no group; contact-3 is in a group with the viewer.
    const rows = ['contact-1', 'contact-2', 'contact-3'].map((contact_id) => ({ submission_id: contact_id, client_id: 'client-1', contact_id }));
    const readable = async (visibility: ServiceRequestReadScope['contactVisibility']) => {
      const scoped = scope({ subject, rules, contactVisibility: visibility });
      const visible = await projectReadableServiceRequestRows({} as any, scoped, rows);
      const builder = db('service_request_submissions as submission').select('*');
      expect(compileServiceRequestRowAdmission(builder, scoped).supported).toBe(true);
      return { ids: visible.map((row) => row.submission_id), sql: builder.toString() };
    };

    it.each([
      { label: 'group', visibility: contactVisibility, ids: ['contact-1', 'contact-3'] },
      { label: 'contact', visibility: { ...contactVisibility, effectiveServiceRequestScope: 'contact' as const, groupContactIds: undefined }, ids: ['contact-1'] },
      { label: 'client', visibility: { ...contactVisibility, effectiveServiceRequestScope: 'client' as const, groupContactIds: undefined }, ids: ['contact-1', 'contact-3'] },
      { label: 'client admin', visibility: { ...contactVisibility, isClientAdmin: true, effectiveServiceRequestScope: 'client' as const, groupContactIds: undefined }, ids: ['contact-1', 'contact-3'] },
    ])('admits only requests of contacts who share a group under $label scope', async ({ visibility, ids }) => {
      const result = await readable(visibility);
      expect(result.ids).toEqual(ids);
      expect(result.sql).toContain('"submission"."contact_id" in (\'contact-1\', \'contact-3\')');
    });

    it('admits nothing for a client admin in no group, nor for an internal user', async () => {
      const admin = { ...contactVisibility, isClientAdmin: true, effectiveServiceRequestScope: 'client' as const, visibilityGroupIds: [], sameGroupContactIds: [] };
      for (const visibility of [admin, undefined]) {
        const result = await readable(visibility);
        expect(result.ids).toEqual([]);
        expect(result.sql).toContain('1 = 0');
      }
    });
  });

  it('narrows SQL for contact/group visibility client-side without a subject', () => {
    const builder = db('service_request_submissions as submission').select('*');
    expect(compileServiceRequestRowAdmission(builder, scope()).supported).toBe(true);
    const sql = builder.toString();
    expect(sql).toContain('"submission"."client_id" = \'client-1\'');
    expect(sql).toContain('"submission"."contact_id" in (\'contact-1\', \'contact-2\', \'contact-3\')');
  });

  it('drops out-of-scope rows and projects redacted fields via the shared helper', async () => {
    const rules: BundleNarrowingRule[] = [{
      id: 'redact',
      resource: 'service_request_submission',
      action: 'read',
      templateKey: null,
      constraintKey: 'hide_sensitive_fields',
      redactedFields: ['submitted_payload'],
    }];
    const scoped = scope({ subject, rules });
    expect(serviceRequestHasRowPolicies(scoped)).toBe(true);
    const rows = [
      { submission_id: 's1', client_id: 'client-1', contact_id: 'contact-1', request_name: 'Ours', submitted_payload: { secret: true } },
      { submission_id: 's2', client_id: 'client-1', contact_id: 'contact-9', request_name: 'Theirs', submitted_payload: { secret: true } },
    ];
    const visible = await projectReadableServiceRequestRows({} as any, scoped, rows);
    expect(visible).toHaveLength(1);
    expect(visible[0]).toMatchObject({ submission_id: 's1', request_name: 'Ours' });
    expect(visible[0]).not.toHaveProperty('submitted_payload');
  });
  it('masks only the targeted answers and removes representations of a hidden outcome', async () => {
    const scoped = scope({
      subject,
      rules: [{
        id: 'redact', resource: 'service_request_submission', action: 'read', templateKey: null,
        constraintKey: 'hide_sensitive_fields',
        redactedFields: [
          'service_request_submissions.submittedPayload.answers.0.privateNote',
          'submitted_payload.answers.internalCode',
          'executionStatus',
        ],
      }],
    });
    const [row] = await projectReadableServiceRequestRows(db, scoped, [{
      submission_id: 's1', client_id: 'client-1', contact_id: 'contact-1',
      execution_status: 'succeeded', created_ticket_id: 't1', ticket_number: '42',
      submitted_payload: {
        answers: [{ privateNote: 'sensitive', internalCode: '42', publicNote: 'visible' }, { privateNote: 'permitted' }],
      },
    }]);
    expect(row.submitted_payload).toEqual({ answers: [{ publicNote: 'visible' }, { privateNote: 'permitted' }] });
    for (const field of ['execution_status', 'created_ticket_id', 'ticket_number']) expect(row).not.toHaveProperty(field);
  });

  it('keeps equipment names shared by readable answers and respects metadata redactions', () => {
    const laptop = 'asset:10ab1234-1234-4abc-8abc-123456781234';
    const display = 'product:20ab1234-1234-4abc-8abc-123456781234';
    const input = {
      submission_id: 's1',
      submitted_payload: {
        laptop,
        spare: laptop,
        display,
        __equipment_names: { [laptop]: 'Latitude', [display]: 'Monitor' },
      },
    };
    const project = (...fields: string[]) => projectReadableRecord('service_request_submission', input, fields);
    expect(project()).toBe(input);
    expect(project('service_request_submissions.submittedPayload.laptop')?.submitted_payload).toEqual({
      spare: laptop, display, __equipment_names: input.submitted_payload.__equipment_names,
    });
    expect(project('submitted_payload.laptop', 'submitted_payload.spare')?.submitted_payload).toEqual({
      display, __equipment_names: { [display]: 'Monitor' },
    });
    expect(project(`submitted_payload.__equipment_names.${laptop}`)?.submitted_payload).toEqual({
      laptop, spare: laptop, display, __equipment_names: { [display]: 'Monitor' },
    });
    expect(project('submitted_payload.__equipment_names')?.submitted_payload).toEqual({
      laptop, spare: laptop, display,
    });
    expect(project('submitted_payload')).not.toHaveProperty('submitted_payload');
  });

  it.each([
    ['requester_user_id', 'audit_actor_name'],
    ['requesterUserId', 'audit_actor_name'],
    ['submitted_by_user_id', 'audit_actor_name'],
    ['submittedByUserId', 'audit_actor_name'],
    ['ticket_number', 'ticket_number'],
    ['ticketNumber', 'ticket_number'],
  ].flatMap(([field, display]) => [
    { policyField: field, display },
    { policyField: `fields.service_request_submission.${field}`, display },
    { policyField: `service_request_submissions.${field}`, display },
  ]))('omits $display under $policyField without removing independent fields', ({ policyField, display }) => {
    const input = {
      submission_id: 's1',
      audit_actor_name: 'Distinct Audit Actor',
      audit_events: true,
      created_ticket_id: 't1',
      ticket_number: 'Distinct Ticket Number',
      execution_status: 'succeeded',
    };
    const visible = projectReadableRecord('service_request_submission', input, [policyField]);
    const expected = Object.fromEntries(Object.entries(input).filter(([field]) => field !== display));

    expect(visible).toEqual(expected);
  });

  it.each([
    'created_at', 'createdAt', 'submitted_at', 'submittedAt', 'values.created_at',
    'fields.service_request_submissions.created_at',
  ])(
    'omits the submission timestamp alias when %s is hidden',
    async (redaction) => {
      const submittedAt = new Date('2026-12-21T14:30:00Z');
      const input = {
        submission_id: 's1', client_id: 'client-1', contact_id: 'contact-1',
        submitted_at: submittedAt, created_at: submittedAt,
      };
      const scoped = scope({
        subject,
        rules: [{
          id: 'redact', resource: 'service_request_submission', action: 'read', templateKey: null,
          constraintKey: 'hide_sensitive_fields', redactedFields: [redaction],
        }],
      });
      const [hidden] = await projectReadableServiceRequestRows(db, scoped, [input]);
      expect(hidden).toHaveProperty('submission_id', 's1');
      expect(hidden).not.toHaveProperty('submitted_at');
      expect(hidden).not.toHaveProperty('created_at');
      const [visible] = await projectReadableServiceRequestRows(db, scope({ subject }), [input]);
      expect(visible.submitted_at).toEqual(submittedAt);
    }
  );
});
