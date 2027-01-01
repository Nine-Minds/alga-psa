import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  hashSurveyToken,
  issueSurveyToken,
  resolveSurveyTenantFromToken,
} from '@alga-psa/surveys/actions/surveyTokenService';

type MockedBuilder = {
  select: ReturnType<typeof vi.fn>;
  innerJoin: ReturnType<typeof vi.fn>;
  where: ReturnType<typeof vi.fn>;
  orderBy: ReturnType<typeof vi.fn>;
  first: ReturnType<typeof vi.fn>;
};

type MockedKnex = ReturnType<typeof vi.fn> & { raw?: ReturnType<typeof vi.fn> };

const getAdminConnectionMock = vi.fn();
const createTenantKnexMock = vi.fn();
const runWithTenantMock = vi.fn(async (_tenant: string, fn: () => Promise<any>) => fn());
const publishWorkflowEventMock = vi.fn(async (..._args: unknown[]) => undefined);
vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishWorkflowEvent: (...args: unknown[]) => publishWorkflowEventMock(...args),
  publishEvent: vi.fn(async () => undefined),
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
  publishStoredWorkflowEvent: vi.fn(async () => undefined),
  publishBuiltWorkflowPayload: vi.fn(async () => undefined),
  publishNonCatalogEventByName: vi.fn(async () => undefined),
  publishUnregisteredEventType: vi.fn(async () => undefined),
}));

vi.mock('@alga-psa/db/admin', () => ({
  getAdminConnection: () => getAdminConnectionMock(),
}));

vi.mock('@alga-psa/db', () => ({
  tenantDb: (conn: any, _tenant: string) => ({
    table: (t: string) => conn(t),
    scoped: (t: string) => conn(t),
    subquery: (t: string) => conn(t),
    parentScopedTable: (t: string) => conn(t),
    unscoped: (t: string) => conn(t),
    tenantJoin: (q: any, t: string, _l?: any, _r?: any, o: any = {}) =>
      o?.type === 'left' ? (q.leftJoin?.(t) ?? q) : (q.join?.(t) ?? q),
    tenantJoinSubquery: (q: any, sub: any, _l?: any, _r?: any, o: any = {}) =>
      o?.type === 'left' ? (q.leftJoin?.(sub) ?? q) : (q.join?.(sub) ?? q),
    tenantWhereColumn: (q: any) => q,
  }),
  createTenantKnex: (...args: unknown[]) => createTenantKnexMock(...args),
  runWithTenant: (tenant: string, fn: () => Promise<any>) => runWithTenantMock(tenant, fn),
}));

describe('surveyTokenService', () => {
  beforeEach(() => {
    getAdminConnectionMock.mockReset();
    createTenantKnexMock.mockReset();
    runWithTenantMock.mockClear();
    publishWorkflowEventMock.mockClear();
  });

  it('hashes tokens deterministically', () => {
    const token = 'example-token';
    expect(hashSurveyToken(token)).toBe(hashSurveyToken(token));
  });

  it('issues unique plain tokens with hashed digest', () => {
    const first = issueSurveyToken();
    const second = issueSurveyToken();

    expect(first.plainToken).not.toBe(second.plainToken);
    expect(first.hashedToken).toBe(hashSurveyToken(first.plainToken));
  });

  it.each(['ticket', 'project'])('resolves invitation metadata for a valid %s token', async subject => {
    const plainToken = 'plain-token';
    const hashed = hashSurveyToken(plainToken);

    const adminBuilder = buildAdminBuilder({
      tenant: '9f8c6b4d-7b2e-4b5d-9a28-37a1c7dbe0c1',
      invitation_id: '5c31f824-2225-4f4d-9f4f-9f8804e6a1af',
    });
    getAdminConnectionMock.mockResolvedValue(adminBuilder.knex);

    const invitationRow = {
      invitation_id: '5c31f824-2225-4f4d-9f4f-9f8804e6a1af',
      tenant: '9f8c6b4d-7b2e-4b5d-9a28-37a1c7dbe0c1',
      template_id: '198de41a-a40c-44e3-a818-62fb6770c6ac',
      form_version_id: 'f2a1c0de-55aa-4c0b-9b3a-0d6e1f5c7b88',
      ticket_id: subject === 'ticket' ? '3bcd5a66-0f5f-4a9b-8e41-2b7cebb0d5e4' : null,
      project_id: subject === 'project' ? '4bcd5a66-0f5f-4a9b-8e41-2b7cebb0d5e4' : null,
      client_id: 'd661de94-8e87-4c02-95dd-8f7f231f9b73',
      contact_id: '2b87f95a-3c82-4c7a-9a64-2b229f8dbac7',
      token_expires_at: new Date(Date.now() + 60_000),
      responded: false,
      responded_at: null,
      opened_at: null,
      prompt_text: 'Prompt',
      comment_prompt: 'Comment',
      thank_you_text: 'Thanks',
      rating_type: 'stars',
      rating_scale: 5,
      rating_labels: { 1: 'Bad', 5: 'Great' },
    } as const;

    // The pinned version says something different from the template columns, so
    // the assertions below show which one the respond page is handed (A1).
    const pinnedLabels = { 1: 'Awful', 2: 'Poor', 3: 'Fine', 4: 'Good', 5: 'Superb' };
    const tenantBuilder = buildTenantBuilder({
      survey_invitations: invitationRow,
      survey_form_versions: {
        version_id: invitationRow.form_version_id,
        version_number: 3,
        form_schema_snapshot: {
          fields: [
            {
              key: 'rating',
              type: 'rating',
              label: 'Pinned question',
              required: true,
              rating: { type: 'emojis', scale: 5, labels: pinnedLabels },
            },
          ],
          settings: {},
        },
      },
      [subject === 'project' ? 'projects as t' : 'tickets as t']: {
        subject_number: 'TIC-1',
        subject_title: 'Printer on fire',
        client_name: 'Wonderland Ltd',
        contact_name: 'Alice Liddell',
        technician_first_name: 'March',
        technician_last_name: 'Hare',
      },
    });
    createTenantKnexMock.mockResolvedValue({ knex: tenantBuilder.knex });

    const result = await resolveSurveyTenantFromToken(plainToken);

    expect(runWithTenantMock).toHaveBeenCalledWith(invitationRow.tenant, expect.any(Function));
    expect(adminBuilder.where).toHaveBeenCalledWith('survey_token_hash', hashed);
    expect(tenantBuilder.where).toHaveBeenCalledWith('survey_invitations.survey_token_hash', hashed);

    expect(result.tenant).toBe(invitationRow.tenant);
    expect(result.invitation.invitationId).toBe(invitationRow.invitation_id);
    expect(result.invitation.form?.versionId).toBe(invitationRow.form_version_id);
    expect(result.invitation.form?.versionNumber).toBe(3);
    expect(result.invitation.template.ratingLabels).toEqual(pinnedLabels);
    expect(result.invitation.template.ratingType).toBe('emojis');
    expect(result.invitation.template.promptText).toBe('Pinned question');
    expect(result.invitation.subject?.technicianName).toBe('March Hare');
    if (subject === 'project') {
      expect(result.invitation.projectId).toBe(invitationRow.project_id);
      expect(result.invitation).not.toHaveProperty('ticketId');
    } else {
      expect(result.invitation.ticketId).toBe(invitationRow.ticket_id);
      expect(result.invitation).not.toHaveProperty('projectId');
    }
  });

  it.each(['ticket', 'project'])('rejects expired %s tokens and publishes the correct subject', async subject => {
    const plainToken = 'expired-token';

    const adminBuilder = buildAdminBuilder({
      tenant: 'e8e7dcd7-6d45-4c76-af65-3d719c849c7f',
      invitation_id: '5b8fbd02-6d6e-4e03-8f1f-9c8d87651b5e',
    });
    getAdminConnectionMock.mockResolvedValue(adminBuilder.knex);

    const invitationRow = {
      invitation_id: '5b8fbd02-6d6e-4e03-8f1f-9c8d87651b5e',
      tenant: 'e8e7dcd7-6d45-4c76-af65-3d719c849c7f',
      template_id: '198de41a-a40c-44e3-a818-62fb6770c6ac',
      ticket_id: subject === 'ticket' ? '3bcd5a66-0f5f-4a9b-8e41-2b7cebb0d5e4' : null,
      project_id: subject === 'project' ? '4bcd5a66-0f5f-4a9b-8e41-2b7cebb0d5e4' : null,
      client_id: null,
      contact_id: null,
      token_expires_at: new Date(Date.now() - 1_000),
      responded: false,
      responded_at: null,
      opened_at: null,
      prompt_text: 'Prompt',
      comment_prompt: 'Comment',
      thank_you_text: 'Thanks',
      rating_type: 'stars',
      rating_scale: 5,
      rating_labels: {},
    } as const;

    // No version row and no subject row: an expired invitation is refused before
    // either is read, so the expiry is what the visitor hears about.
    const tenantBuilder = buildTenantBuilder({ survey_invitations: invitationRow });
    createTenantKnexMock.mockResolvedValue({ knex: tenantBuilder.knex });

    await expect(resolveSurveyTenantFromToken(plainToken)).rejects.toThrow('Survey token has expired.');
    expect(tenantBuilder.knex).not.toHaveBeenCalledWith('survey_form_versions');
    expect(publishWorkflowEventMock).toHaveBeenCalledOnce();
    const event = publishWorkflowEventMock.mock.calls[0][0] as any;
    expect(event.eventType).toBe('SURVEY_EXPIRED');
    expect(event.payload.recipientId).toBe(invitationRow.ticket_id ?? invitationRow.project_id);
    expect(event.payload[`${subject}Id`]).toBe(invitationRow.ticket_id ?? invitationRow.project_id);
    expect(event.payload).not.toHaveProperty(subject === 'project' ? 'ticketId' : 'projectId');
  });
});

function buildAdminBuilder(row: { tenant: string; invitation_id: string }) {
  const builder: MockedBuilder = {
    select: vi.fn().mockImplementation(() => builder),
    innerJoin: vi.fn().mockImplementation(() => builder),
    where: vi.fn().mockImplementation(() => builder),
    orderBy: vi.fn().mockImplementation(() => builder),
    first: vi.fn().mockResolvedValue(row),
  };

  const knexFn = vi.fn().mockImplementation(() => builder) as MockedKnex;
  knexFn.raw = vi.fn();

  return {
    knex: knexFn,
    ...builder,
  };
}

/**
 * The tenant side reads three tables now — the invitation, the form version it
 * pinned and the ticket or project it is about — so the stub answers by table
 * rather than handing the same row to every query.
 */
function buildTenantBuilder(rows: Record<string, unknown>) {
  let table = '';
  const builder: MockedBuilder = {
    select: vi.fn().mockImplementation(() => builder),
    innerJoin: vi.fn().mockImplementation(() => builder),
    where: vi.fn().mockImplementation(() => builder),
    orderBy: vi.fn().mockImplementation(() => builder),
    first: vi.fn().mockImplementation(async () => rows[table]),
  };

  const knexFn = vi.fn().mockImplementation((requested: string) => {
    table = String(requested);
    return builder;
  }) as MockedKnex;
  knexFn.raw = vi.fn();

  return {
    knex: knexFn,
    ...builder,
  };
}
