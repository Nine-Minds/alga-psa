import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { IUserWithRoles } from '@alga-psa/types';
import {
  executeTeamsAction,
  listAvailableTeamsActions,
  listTeamsActionDefinitions,
  normalizeTeamsActionRequest,
  resetTeamsActionIdempotencyCache,
  resolveTeamsActionTarget,
} from '../../../../../../../ee/server/src/lib/teams/actions/teamsActionRegistry';

const {
  getTeamsIntegrationExecutionStateMock,
  buildTeamsBotResultDeepLinkFromPsaUrlMock,
  buildTeamsMessageExtensionResultDeepLinkFromPsaUrlMock,
  buildTeamsPersonalTabDeepLinkFromPsaUrlMock,
  hasPermissionMock,
  createTenantKnexMock,
  getReportsToSubordinateIdsMock,
  isFeatureFlagEnabledMock,
  writeTeamsAuditEventMock,
  teamsPsaDataMocks,
} = vi.hoisted(() => ({
  getTeamsIntegrationExecutionStateMock: vi.fn(),
  buildTeamsBotResultDeepLinkFromPsaUrlMock: vi.fn(),
  buildTeamsMessageExtensionResultDeepLinkFromPsaUrlMock: vi.fn(),
  buildTeamsPersonalTabDeepLinkFromPsaUrlMock: vi.fn(),
  hasPermissionMock: vi.fn(),
  createTenantKnexMock: vi.fn(),
  getReportsToSubordinateIdsMock: vi.fn(),
  isFeatureFlagEnabledMock: vi.fn(),
  writeTeamsAuditEventMock: vi.fn(),
  teamsPsaDataMocks: {
    addTeamsTicketComment: vi.fn(),
    approveTeamsTimeSheet: vi.fn(),
    authorizeTeamsTicketAccess: vi.fn(),
    createTeamsTimeEntry: vi.fn(),
    getTeamsApprovalById: vi.fn(),
    getTeamsContactById: vi.fn(),
    getTeamsProjectTaskById: vi.fn(),
    getTeamsTicketById: vi.fn(),
    getTeamsTimeEntryById: vi.fn(),
    listAssignedOpenTeamsTickets: vi.fn(),
    listPendingApprovalsForTeams: vi.fn(),
    requestChangesForTeamsTimeSheet: vi.fn(),
    resolveTeamsTicketByReference: vi.fn(),
    searchTeamsTickets: vi.fn(),
    updateTeamsTicketAssignee: vi.fn(),
    updateTeamsTicketStatus: vi.fn(),
  },
}));

vi.mock('@alga-psa/db', async () => {
  const actual = await vi.importActual<typeof import('@alga-psa/db')>('@alga-psa/db');
  return {
    ...actual,
    createTenantKnex: createTenantKnexMock,
    User: {
      getReportsToSubordinateIds: getReportsToSubordinateIdsMock,
    },
  };
});

vi.mock('@alga-psa/core', () => ({
  isFeatureFlagEnabled: isFeatureFlagEnabledMock,
}));

vi.mock('@alga-psa/ee-microsoft-teams/lib/actions/integrations/teamsActions', () => ({
  getTeamsIntegrationExecutionStateImpl: getTeamsIntegrationExecutionStateMock,
}));

vi.mock('@alga-psa/ee-microsoft-teams/lib/teams/teamsDeepLinks', () => ({
  buildTeamsBotResultDeepLinkFromPsaUrl: buildTeamsBotResultDeepLinkFromPsaUrlMock,
  buildTeamsMessageExtensionResultDeepLinkFromPsaUrl: buildTeamsMessageExtensionResultDeepLinkFromPsaUrlMock,
  buildTeamsPersonalTabDeepLinkFromPsaUrl: buildTeamsPersonalTabDeepLinkFromPsaUrlMock,
}));

vi.mock('@alga-psa/ee-microsoft-teams/lib/teams/teamsPsaData', () => teamsPsaDataMocks);

vi.mock('@alga-psa/ee-microsoft-teams/lib/teams/actions/teamsAuditRecorder', () => ({
  writeTeamsAuditEvent: writeTeamsAuditEventMock,
}));

vi.mock('@alga-psa/auth/rbac', () => ({
  hasPermission: hasPermissionMock,
}));

function buildUser(overrides: Partial<IUserWithRoles> = {}): IUserWithRoles {
  return {
    user_id: 'user-1',
    tenant: 'tenant-1',
    user_type: 'internal',
    first_name: 'Alex',
    last_name: 'Tech',
    email: 'alex@example.test',
    roles: [],
    permissions: [],
    ...overrides,
  } as IUserWithRoles;
}

function buildIntegrationState(overrides: Record<string, unknown> = {}) {
  return {
    selectedProfileId: 'profile-1',
    installStatus: 'active',
    enabledCapabilities: ['personal_bot', 'message_extension', 'personal_tab', 'activity_notifications'],
    allowedActions: ['assign_ticket', 'add_note', 'reply_to_contact', 'log_time', 'approval_response', 'change_status'],
    appId: 'teams-app-1',
    packageMetadata: {
      baseUrl: 'https://example.test',
    },
    ...overrides,
  };
}

describe('teamsActionRegistry', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
    resetTeamsActionIdempotencyCache();

    getTeamsIntegrationExecutionStateMock.mockResolvedValue(buildIntegrationState());
    hasPermissionMock.mockResolvedValue(true);
    buildTeamsBotResultDeepLinkFromPsaUrlMock.mockReturnValue('https://teams.test/bot-link');
    buildTeamsMessageExtensionResultDeepLinkFromPsaUrlMock.mockReturnValue('https://teams.test/message-link');
    buildTeamsPersonalTabDeepLinkFromPsaUrlMock.mockReturnValue('https://teams.test/tab-link');
    isFeatureFlagEnabledMock.mockResolvedValue(false);
    getReportsToSubordinateIdsMock.mockResolvedValue([]);
    writeTeamsAuditEventMock.mockResolvedValue(undefined);
    createTenantKnexMock.mockResolvedValue({
      knex: Object.assign(
        vi.fn(() => {
          const query = Promise.resolve([]) as any;
          const builder = {
            join: vi.fn().mockReturnThis(),
            where: vi.fn().mockReturnThis(),
            whereIn: vi.fn().mockReturnThis(),
            select: vi.fn().mockReturnThis(),
            orderBy: vi.fn().mockReturnThis(),
            limit: vi.fn().mockReturnThis(),
            distinct: vi.fn().mockReturnThis(),
            then: query.then.bind(query),
            catch: query.catch.bind(query),
            finally: query.finally.bind(query),
          };
          return builder;
        }),
        {
          ref: vi.fn((value: string) => value),
        }
      ),
    });
  });

  it('exposes reusable Teams action definitions with declared inputs, targets, operations, and business-operation metadata', () => {
    const definitions = listTeamsActionDefinitions();

    expect(definitions.map((definition) => definition.id)).toEqual([
      'my_tickets',
      'my_approvals',
      'open_record',
      'create_ticket_from_message',
      'update_from_message',
      'assign_ticket',
      'change_status',
      'add_note',
      'reply_to_contact',
      'log_time',
      'approval_response',
    ]);

    expect(definitions.find((definition) => definition.id === 'open_record')).toMatchObject({
      operation: 'lookup',
      targetEntityTypes: ['ticket', 'project_task', 'approval', 'time_entry', 'contact'],
      requiredInputs: [
        expect.objectContaining({
          name: 'target',
          type: 'entity',
          required: true,
        }),
      ],
      businessOperations: [
        'TicketService.getById',
        'ProjectService.getTaskById',
        'TimeSheetService.getById',
        'TimeEntryService.getById',
        'ContactService.getById',
      ],
    });

    expect(definitions.find((definition) => definition.id === 'assign_ticket')).toMatchObject({
      operation: 'mutation',
      targetEntityTypes: ['ticket'],
      businessOperations: ['TicketService.update', 'TicketService.addComment'],
    });

    expect(definitions.find((definition) => definition.id === 'change_status')).toMatchObject({
      operation: 'mutation',
      targetEntityTypes: ['ticket'],
      requiredInputs: [
        expect.objectContaining({ name: 'ticketId', type: 'entity', required: true }),
        expect.objectContaining({ name: 'statusId', type: 'string', required: true }),
      ],
      businessOperations: ['TicketService.update'],
    });
  });

  it('normalizes Teams action input into PSA-ready request shapes using target context', () => {
    const normalized = normalizeTeamsActionRequest({
      actionId: 'add_note',
      surface: 'bot',
      tenantId: 'tenant-1',
      user: buildUser(),
      target: {
        entityType: 'ticket',
        ticketId: 'ticket-42',
      },
      input: {
        note: 'Followed up from Teams',
      },
    });

    expect(normalized.action.id).toBe('add_note');
    expect(normalized.normalizedInput).toEqual({
      note: 'Followed up from Teams',
      ticketId: 'ticket-42',
    });
    expect(normalized.targetReference).toEqual({
      entityType: 'ticket',
      ticketId: 'ticket-42',
    });
  });

  it('resolves ticket, project-task, approval, time-entry, and contact targets through shared entity resolvers', async () => {
    teamsPsaDataMocks.resolveTeamsTicketByReference.mockResolvedValue({ ticket_id: 'ticket-1' } as any);
    teamsPsaDataMocks.getTeamsProjectTaskById.mockResolvedValue({ task_id: 'task-1', project_id: 'project-1' } as any);
    teamsPsaDataMocks.getTeamsApprovalById.mockResolvedValue({ id: 'approval-1' } as any);
    teamsPsaDataMocks.getTeamsTimeEntryById.mockResolvedValue({ entry_id: 'entry-1' } as any);
    teamsPsaDataMocks.getTeamsContactById.mockResolvedValue({ contact_name_id: 'contact-1', client_id: 'client-1' } as any);

    const user = buildUser();

    await expect(
      resolveTeamsActionTarget('tenant-1', user, { entityType: 'ticket', ticketId: 'ticket-1' })
    ).resolves.toMatchObject({
      entityType: 'ticket',
      destination: { type: 'ticket', ticketId: 'ticket-1' },
    });

    await expect(
      resolveTeamsActionTarget('tenant-1', user, { entityType: 'project_task', taskId: 'task-1' })
    ).resolves.toMatchObject({
      entityType: 'project_task',
      destination: { type: 'project_task', projectId: 'project-1', taskId: 'task-1' },
    });

    await expect(
      resolveTeamsActionTarget('tenant-1', user, { entityType: 'approval', approvalId: 'approval-1' })
    ).resolves.toMatchObject({
      entityType: 'approval',
      destination: { type: 'approval', approvalId: 'approval-1' },
    });

    await expect(
      resolveTeamsActionTarget('tenant-1', user, { entityType: 'time_entry', entryId: 'entry-1' })
    ).resolves.toMatchObject({
      entityType: 'time_entry',
      destination: { type: 'time_entry', entryId: 'entry-1' },
    });

    await expect(
      resolveTeamsActionTarget('tenant-1', user, { entityType: 'contact', contactId: 'contact-1' })
    ).resolves.toMatchObject({
      entityType: 'contact',
      destination: { type: 'contact', contactId: 'contact-1', clientId: 'client-1' },
    });
  });

  it('computes available actions from the shared registry with tenant action gating and entity compatibility', async () => {
    getTeamsIntegrationExecutionStateMock.mockResolvedValue(
      buildIntegrationState({
        allowedActions: ['assign_ticket', 'reply_to_contact', 'log_time', 'approval_response'],
      })
    );

    const actions = await listAvailableTeamsActions({
      surface: 'bot',
      tenantId: 'tenant-1',
      user: buildUser(),
      target: {
        entityType: 'ticket',
        ticketId: 'ticket-1',
      },
    });

    expect(actions.find((action) => action.actionId === 'assign_ticket')).toMatchObject({
      available: true,
    });
    expect(actions.find((action) => action.actionId === 'add_note')).toMatchObject({
      available: false,
      reason: 'capability_disabled',
    });
    expect(actions.find((action) => action.actionId === 'open_record')).toMatchObject({
      available: true,
    });
    expect(actions.find((action) => action.actionId === 'approval_response')).toMatchObject({
      available: false,
      reason: 'unsupported_action',
    });
  });

  it('maps successful lookup results into Teams-safe summaries with Teams-tab and PSA deep links for the invoking surface', async () => {
    teamsPsaDataMocks.resolveTeamsTicketByReference.mockResolvedValue({
      ticket_id: 'ticket-1',
      title: 'Broken VPN',
    } as any);

    const result = await executeTeamsAction({
      actionId: 'open_record',
      surface: 'bot',
      tenantId: 'tenant-1',
      user: buildUser(),
      target: {
        entityType: 'ticket',
        ticketId: 'ticket-1',
      },
    });

    expect(result).toMatchObject({
      success: true,
      actionId: 'open_record',
      surface: 'bot',
      target: {
        entityType: 'ticket',
        id: 'ticket-1',
      },
      metadata: {
        surface: 'bot',
        invokingSurface: 'bot',
        idempotentReplay: false,
      },
    });
    if (result.success) {
      expect(result.links).toEqual([
        {
          type: 'teams_tab',
          label: 'Open in Teams tab',
          url: 'https://teams.test/bot-link',
        },
        {
          type: 'psa',
          // When package metadata supplies a baseUrl the PSA fallback link is now
          // absolute (relative only when no baseUrl is configured).
          label: 'Open in full PSA',
          url: 'https://example.test/msp/tickets/ticket-1',
        },
      ]);
    }
    expect(buildTeamsBotResultDeepLinkFromPsaUrlMock).toHaveBeenCalledWith(
      'https://example.test',
      'teams-app-1',
      'https://example.test/msp/tickets/ticket-1'
    );
  });

  it('lists pending approvals through the shared Teams action registry with approval links and summaries', async () => {
    const approvalRows = [
      {
        id: 'approval-1',
        approval_status: 'SUBMITTED',
        first_name: 'Taylor',
        last_name: 'Nguyen',
        period_start_date: '2026-03-02',
        period_end_date: '2026-03-08',
      },
      {
        id: 'approval-2',
        approval_status: 'CHANGES_REQUESTED',
        first_name: 'Jamie',
        last_name: 'Rivera',
        period_start_date: '2026-02-24',
        period_end_date: '2026-03-01',
      },
    ];

    // my_approvals now resolves through the shared listPendingApprovalsForTeams
    // helper rather than a raw knex query in the registry.
    teamsPsaDataMocks.listPendingApprovalsForTeams.mockResolvedValue(approvalRows as any);

    const result = await executeTeamsAction({
      actionId: 'my_approvals',
      surface: 'bot',
      tenantId: 'tenant-1',
      user: buildUser(),
      input: {
        limit: 5,
      },
    });

    expect(result).toMatchObject({
      success: true,
      actionId: 'my_approvals',
      summary: {
        title: 'My approvals',
        text: 'Found 2 approval items ready for review in Teams.',
      },
    });
    if (result.success) {
      expect(result.items).toEqual([
        expect.objectContaining({
          id: 'approval-1',
          title: 'Approval approval-1',
          summary: 'Taylor Nguyen • 2026-03-02 to 2026-03-08 • SUBMITTED',
          entityType: 'approval',
          links: [
            { type: 'teams_tab', label: 'Open in Teams tab', url: 'https://teams.test/bot-link' },
            { type: 'psa', label: 'Open in full PSA', url: 'https://example.test/msp/time-sheet-approvals?approvalId=approval-1' },
          ],
        }),
        expect.objectContaining({
          id: 'approval-2',
          summary: 'Jamie Rivera • 2026-02-24 to 2026-03-01 • CHANGES_REQUESTED',
        }),
      ]);
    }
  });

  it('returns a single validation-error shape when normalized inputs are missing or invalid', async () => {
    const result = await executeTeamsAction({
      actionId: 'add_note',
      surface: 'bot',
      tenantId: 'tenant-1',
      user: buildUser(),
      target: {
        entityType: 'ticket',
        ticketId: 'ticket-1',
      },
      input: {},
    });

    expect(result).toMatchObject({
      success: false,
      actionId: 'add_note',
      error: {
        code: 'validation_error',
        fieldErrors: {
          note: expect.any(String),
        },
      },
      metadata: {
        invokingSurface: 'bot',
      },
    });
  });

  it('refuses a contact with no client when creating a ticket from a message', async () => {
    getTeamsIntegrationExecutionStateMock.mockResolvedValue(buildIntegrationState({
      allowedActions: ['create_ticket_from_message'],
    }));
    const rows: Record<string, unknown> = {
      boards: { board_id: 'board-1' },
      statuses: { status_id: 'status-1' },
      clients: { client_id: 'client-1' },
      contacts: { contact_name_id: 'contact-1', client_id: null },
    };
    createTenantKnexMock.mockResolvedValue({
      knex: vi.fn((table: string) => {
        const query: any = {
          where: () => query, andWhere: () => query, whereRaw: () => query, select: () => query,
          first: async () => rows[table] ?? null,
        };
        return query;
      }),
    });

    const result = await executeTeamsAction({
      actionId: 'create_ticket_from_message',
      surface: 'message_extension',
      tenantId: 'tenant-1',
      user: buildUser(),
      idempotencyKey: 'message-1',
      input: {
        title: 'Printer down', description: 'From Teams', boardId: 'board-1', statusId: 'status-1',
        clientId: 'client-1', contactId: 'contact-1',
      },
    });

    expect(result).toMatchObject({ success: false, error: { code: 'validation_error' } });
    expect(JSON.stringify(result)).toContain('The selected PSA contact does not belong to the selected client.');
  });

  it('wraps mutating ticket actions with central permission checks before calling PSA services', async () => {
    hasPermissionMock.mockResolvedValue(false);
    teamsPsaDataMocks.updateTeamsTicketAssignee.mockResolvedValue({ ticket_id: 'ticket-1' } as any);

    const result = await executeTeamsAction({
      actionId: 'assign_ticket',
      surface: 'bot',
      tenantId: 'tenant-1',
      user: buildUser(),
      target: {
        entityType: 'ticket',
        ticketId: 'ticket-1',
      },
      input: {
        assigneeId: 'user-2',
      },
    });

    expect(result).toMatchObject({
      success: false,
      error: {
        code: 'forbidden',
      },
    });
    expect(teamsPsaDataMocks.updateTeamsTicketAssignee).not.toHaveBeenCalled();
  });

  it('passes optional Teams message metadata through shared ticket note and reply mutations', async () => {
    teamsPsaDataMocks.addTeamsTicketComment.mockResolvedValue({ comment_id: 'comment-1' } as any);
    teamsPsaDataMocks.resolveTeamsTicketByReference.mockResolvedValue({ ticket_id: 'ticket-1', title: 'Broken VPN' } as any);

    await executeTeamsAction({
      actionId: 'add_note',
      surface: 'message_extension',
      tenantId: 'tenant-1',
      user: buildUser(),
      target: {
        entityType: 'ticket',
        ticketId: 'ticket-1',
      },
      input: {
        note: 'Captured from Teams',
        metadata: {
          message_id: 'message-1',
          link_to_message: 'https://teams.example.test/messages/1',
        },
      },
    });

    await executeTeamsAction({
      actionId: 'reply_to_contact',
      surface: 'message_extension',
      tenantId: 'tenant-1',
      user: buildUser(),
      target: {
        entityType: 'ticket',
        ticketId: 'ticket-1',
      },
      input: {
        reply: 'Customer-ready reply from Teams',
        metadata: {
          message_id: 'message-2',
          link_to_message: 'https://teams.example.test/messages/2',
        },
      },
    });

    expect(teamsPsaDataMocks.addTeamsTicketComment).toHaveBeenNthCalledWith(1, {
      ticketId: 'ticket-1',
      tenantId: 'tenant-1',
      actorUserId: 'user-1',
      user: expect.objectContaining({ user_id: 'user-1' }),
      commentText: 'Captured from Teams',
      isInternal: true,
      metadata: {
        message_id: 'message-1',
        link_to_message: 'https://teams.example.test/messages/1',
      },
    });
    expect(teamsPsaDataMocks.addTeamsTicketComment).toHaveBeenNthCalledWith(2, {
      ticketId: 'ticket-1',
      tenantId: 'tenant-1',
      actorUserId: 'user-1',
      user: expect.objectContaining({ user_id: 'user-1' }),
      commentText: 'Customer-ready reply from Teams',
      isInternal: false,
      metadata: {
        message_id: 'message-2',
        link_to_message: 'https://teams.example.test/messages/2',
      },
    });
  });

  it('deduplicates repeated mutation submits by idempotency key so the underlying mutation only runs once', async () => {
    teamsPsaDataMocks.updateTeamsTicketAssignee.mockResolvedValue({ ticket_id: 'ticket-1' } as any);
    teamsPsaDataMocks.addTeamsTicketComment.mockResolvedValue({ comment_id: 'comment-1' } as any);
    teamsPsaDataMocks.resolveTeamsTicketByReference.mockResolvedValue({ ticket_id: 'ticket-1', title: 'Broken VPN' } as any);

    const request = {
      actionId: 'assign_ticket' as const,
      surface: 'bot' as const,
      tenantId: 'tenant-1',
      user: buildUser(),
      target: {
        entityType: 'ticket' as const,
        ticketId: 'ticket-1',
      },
      input: {
        assigneeId: 'user-2',
        note: 'Assigned from Teams',
      },
      idempotencyKey: 'submit-1',
    };

    const first = await executeTeamsAction(request);
    const second = await executeTeamsAction(request);

    expect(first.success).toBe(true);
    expect(second.success).toBe(true);
    expect(teamsPsaDataMocks.updateTeamsTicketAssignee).toHaveBeenCalledTimes(1);
    expect(teamsPsaDataMocks.updateTeamsTicketAssignee).toHaveBeenCalledWith(
      expect.objectContaining({ note: 'Assigned from Teams' })
    );
    expect(second.metadata.idempotentReplay).toBe(true);
  });

  it('returns user-readable partial-failure guidance when Teams-tab links cannot be generated but PSA fallback links remain available', async () => {
    getTeamsIntegrationExecutionStateMock.mockResolvedValue(
      buildIntegrationState({
        appId: null,
        packageMetadata: null,
      })
    );
    teamsPsaDataMocks.resolveTeamsTicketByReference.mockResolvedValue({ ticket_id: 'ticket-1' } as any);

    const result = await executeTeamsAction({
      actionId: 'open_record',
      surface: 'message_extension',
      tenantId: 'tenant-1',
      user: buildUser(),
      target: {
        entityType: 'ticket',
        ticketId: 'ticket-1',
      },
    });

    expect(result).toMatchObject({
      success: true,
      warnings: [
        {
          code: 'partial_failure',
        },
      ],
    });
    if (result.success) {
      expect(result.links).toEqual([
        {
          type: 'psa',
          label: 'Open in full PSA',
          url: '/msp/tickets/ticket-1',
        },
      ]);
    }
  });

  it('reuses the existing time-entry and approval services for Teams mutations', async () => {
    teamsPsaDataMocks.createTeamsTimeEntry.mockResolvedValue({
      entry_id: 'entry-1',
      project_id: 'project-8',
    } as any);
    teamsPsaDataMocks.requestChangesForTeamsTimeSheet.mockResolvedValue({ id: 'approval-1' } as any);
    teamsPsaDataMocks.getTeamsProjectTaskById.mockResolvedValue({ task_id: 'task-9', project_id: 'project-8' } as any);
    teamsPsaDataMocks.getTeamsApprovalById.mockResolvedValue({ id: 'approval-1' } as any);

    const logTime = await executeTeamsAction({
      actionId: 'log_time',
      surface: 'bot',
      tenantId: 'tenant-1',
      user: buildUser(),
      target: {
        entityType: 'project_task',
        taskId: 'task-9',
        projectId: 'project-8',
      },
      input: {
        startTime: '2026-03-07T10:00:00.000Z',
        durationMinutes: 30,
        note: 'Worked from Teams',
      },
    });

    expect(logTime.success).toBe(true);
    expect(teamsPsaDataMocks.createTeamsTimeEntry).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: 'tenant-1',
        actorUserId: 'user-1',
        user: expect.objectContaining({ user_id: 'user-1' }),
        workItemType: 'project_task',
        workItemId: 'task-9',
        startTime: '2026-03-07T10:00:00.000Z',
        endTime: '2026-03-07T10:30:00.000Z',
      })
    );

    const approval = await executeTeamsAction({
      actionId: 'approval_response',
      surface: 'bot',
      tenantId: 'tenant-1',
      user: buildUser(),
      target: {
        entityType: 'approval',
        approvalId: 'approval-1',
      },
      input: {
        outcome: 'request_changes',
        comment: 'Please update the submitted notes',
      },
    });

    expect(approval.success).toBe(true);
    expect(teamsPsaDataMocks.requestChangesForTeamsTimeSheet).toHaveBeenCalledWith({
      approvalId: 'approval-1',
      tenantId: 'tenant-1',
      actorUserId: 'user-1',
      changeReason: 'Please update the submitted notes',
      detailedFeedback: 'Please update the submitted notes',
    });
  });

  it('marks actions unavailable when Teams is not active for the tenant', async () => {
    getTeamsIntegrationExecutionStateMock.mockResolvedValue(
      buildIntegrationState({
        installStatus: 'install_pending',
      })
    );

    const result = await executeTeamsAction({
      actionId: 'open_record',
      surface: 'bot',
      tenantId: 'tenant-1',
      user: buildUser(),
      target: {
        entityType: 'ticket',
        ticketId: 'ticket-1',
      },
    });

    expect(result).toMatchObject({
      success: false,
      error: {
        code: 'not_configured',
      },
    });
  });

  it('executes change_status through updateTeamsTicketStatus, refreshes the ticket target, and honors tenant allowed_actions and RBAC', async () => {
    teamsPsaDataMocks.resolveTeamsTicketByReference.mockResolvedValue({
      ticket_id: 'ticket-1',
      ticket_number: 'T-101',
      title: 'Broken VPN',
      status_name: 'In Progress',
    } as any);
    teamsPsaDataMocks.updateTeamsTicketStatus.mockResolvedValue({
      ticketId: 'ticket-1',
      previousStatusId: 'status-open',
      statusId: 'status-in-progress',
      statusName: 'In Progress',
      isClosed: false,
      changed: true,
    });

    const normalized = normalizeTeamsActionRequest({
      actionId: 'change_status',
      surface: 'bot',
      tenantId: 'tenant-1',
      user: buildUser(),
      target: { entityType: 'ticket', ticketId: 'ticket-1' },
      input: { statusId: 'status-in-progress' },
    });
    expect(normalized.normalizedInput).toEqual({
      ticketId: 'ticket-1',
      statusId: 'status-in-progress',
    });

    const success = await executeTeamsAction({
      actionId: 'change_status',
      surface: 'bot',
      tenantId: 'tenant-1',
      user: buildUser(),
      target: { entityType: 'ticket', ticketId: 'ticket-1' },
      input: { statusId: 'status-in-progress' },
    });

    expect(success).toMatchObject({
      success: true,
      actionId: 'change_status',
      summary: {
        title: 'Ticket status updated',
        text: 'Ticket T-101 status was updated to In Progress.',
      },
      target: {
        entityType: 'ticket',
        id: 'ticket-1',
      },
    });
    expect(teamsPsaDataMocks.updateTeamsTicketStatus).toHaveBeenCalledWith({
      ticketId: 'ticket-1',
      tenantId: 'tenant-1',
      statusId: 'status-in-progress',
      user: expect.objectContaining({ user_id: 'user-1', tenant: 'tenant-1' }),
    });

    getTeamsIntegrationExecutionStateMock.mockResolvedValue(
      buildIntegrationState({
        allowedActions: ['assign_ticket', 'add_note'],
      })
    );
    const disabled = await executeTeamsAction({
      actionId: 'change_status',
      surface: 'bot',
      tenantId: 'tenant-1',
      user: buildUser(),
      target: { entityType: 'ticket', ticketId: 'ticket-1' },
      input: { statusId: 'status-in-progress' },
    });
    expect(disabled).toMatchObject({
      success: false,
      error: {
        code: 'capability_disabled',
      },
    });
    expect(teamsPsaDataMocks.updateTeamsTicketStatus).toHaveBeenCalledTimes(1);
  });

  describe('assign_ticket guarded claim (onlyIfUnassigned)', () => {
    it('documents and normalizes optional onlyIfUnassigned for booleans and string literals', () => {
      const assignDef = listTeamsActionDefinitions().find((definition) => definition.id === 'assign_ticket');
      expect(assignDef?.requiredInputs).toContainEqual(
        expect.objectContaining({
          name: 'onlyIfUnassigned',
          type: 'boolean',
          required: false,
        })
      );

      const fromBool = normalizeTeamsActionRequest({
        actionId: 'assign_ticket',
        surface: 'bot',
        tenantId: 'tenant-1',
        user: buildUser(),
        target: { entityType: 'ticket', ticketId: 'ticket-1' },
        input: { assigneeId: 'user-2', onlyIfUnassigned: true },
      });
      expect(fromBool.normalizedInput).toEqual({
        ticketId: 'ticket-1',
        assigneeId: 'user-2',
        onlyIfUnassigned: true,
      });

      const fromStringTrue = normalizeTeamsActionRequest({
        actionId: 'assign_ticket',
        surface: 'bot',
        tenantId: 'tenant-1',
        user: buildUser(),
        target: { entityType: 'ticket', ticketId: 'ticket-1' },
        input: { assigneeId: 'user-2', onlyIfUnassigned: 'true' },
      });
      expect(fromStringTrue.normalizedInput.onlyIfUnassigned).toBe(true);

      const fromStringFalse = normalizeTeamsActionRequest({
        actionId: 'assign_ticket',
        surface: 'bot',
        tenantId: 'tenant-1',
        user: buildUser(),
        target: { entityType: 'ticket', ticketId: 'ticket-1' },
        input: { assigneeId: 'user-2', onlyIfUnassigned: 'false' },
      });
      expect(fromStringFalse.normalizedInput.onlyIfUnassigned).toBe(false);

      const omitted = normalizeTeamsActionRequest({
        actionId: 'assign_ticket',
        surface: 'bot',
        tenantId: 'tenant-1',
        user: buildUser(),
        target: { entityType: 'ticket', ticketId: 'ticket-1' },
        input: { assigneeId: 'user-2' },
      });
      expect(omitted.normalizedInput.onlyIfUnassigned).toBeUndefined();
    });

    it('propagates wasUnassigned and records audit outcome on guarded claim success', async () => {
      teamsPsaDataMocks.resolveTeamsTicketByReference.mockResolvedValue({
        ticket_id: 'ticket-1',
        ticket_number: 'T-100',
        title: 'Printer jammed',
        assigned_to: null,
      } as any);
      teamsPsaDataMocks.updateTeamsTicketAssignee.mockResolvedValue({
        updated: true,
        wasUnassigned: true,
        previousAssigneeId: null,
        previousAssigneeName: null,
        currentAssigneeId: 'user-1',
        currentAssigneeName: 'Alex Tech',
      });

      const result = await executeTeamsAction({
        actionId: 'assign_ticket',
        surface: 'bot',
        tenantId: 'tenant-1',
        user: buildUser(),
        target: { entityType: 'ticket', ticketId: 'ticket-1' },
        input: {
          assigneeId: 'user-1',
          onlyIfUnassigned: 'true',
          note: 'Claiming from Teams',
        },
      });

      expect(teamsPsaDataMocks.updateTeamsTicketAssignee).toHaveBeenCalledWith({
        ticketId: 'ticket-1',
        tenantId: 'tenant-1',
        assigneeId: 'user-1',
        actorUserId: 'user-1',
        user: expect.objectContaining({ user_id: 'user-1', tenant: 'tenant-1' }),
        onlyIfUnassigned: true,
        note: 'Claiming from Teams',
      });
      expect(teamsPsaDataMocks.addTeamsTicketComment).not.toHaveBeenCalled();
      expect(result).toMatchObject({
        success: true,
        wasUnassigned: true,
        summary: {
          title: 'Ticket assigned',
          text: 'Ticket T-100 was reassigned successfully.',
        },
      });
      expect(writeTeamsAuditEventMock).toHaveBeenCalledWith(
        expect.objectContaining({
          tenant: 'tenant-1',
          actionId: 'assign_ticket',
          targetType: 'ticket',
          targetId: 'ticket-1',
          resultStatus: 'success',
          errorCode: null,
          payload: expect.objectContaining({
            outcome: {
              wasUnassigned: true,
              onlyIfUnassigned: true,
            },
          }),
        })
      );
    });

    it('maps guarded claim conflict to already_assigned without adding a note and records failure audit', async () => {
      teamsPsaDataMocks.resolveTeamsTicketByReference.mockResolvedValue({
        ticket_id: 'ticket-1',
        ticket_number: 'T-100',
        title: 'Printer jammed',
        assigned_to: 'user-2',
        assigned_to_name: 'Sam Rivera',
      } as any);
      teamsPsaDataMocks.updateTeamsTicketAssignee.mockResolvedValue({
        updated: false,
        wasUnassigned: false,
        previousAssigneeId: 'user-2',
        previousAssigneeName: 'Sam Rivera',
        currentAssigneeId: 'user-2',
        currentAssigneeName: 'Sam Rivera',
      });

      const result = await executeTeamsAction({
        actionId: 'assign_ticket',
        surface: 'bot',
        tenantId: 'tenant-1',
        user: buildUser(),
        target: { entityType: 'ticket', ticketId: 'ticket-1' },
        input: {
          assigneeId: 'user-1',
          onlyIfUnassigned: true,
          note: 'Should not be added on conflict',
        },
      });

      expect(teamsPsaDataMocks.addTeamsTicketComment).not.toHaveBeenCalled();
      expect(result).toMatchObject({
        success: false,
        actionId: 'assign_ticket',
        error: {
          code: 'already_assigned',
          message: 'Ticket T-100 is already assigned to Sam Rivera.',
          retryable: false,
        },
      });
      if (!result.success) {
        expect(result.error.message).not.toContain('user-2');
      }
      expect(writeTeamsAuditEventMock).toHaveBeenCalledWith(
        expect.objectContaining({
          tenant: 'tenant-1',
          actionId: 'assign_ticket',
          targetType: 'ticket',
          targetId: 'ticket-1',
          resultStatus: 'failure',
          errorCode: 'already_assigned',
          payload: expect.objectContaining({
            outcome: {
              wasUnassigned: false,
              onlyIfUnassigned: true,
              alreadyAssigned: true,
            },
          }),
        })
      );
    });

    it('preserves unguarded reassignment behavior and legacy mock compatibility', async () => {
      teamsPsaDataMocks.resolveTeamsTicketByReference.mockResolvedValue({
        ticket_id: 'ticket-1',
        ticket_number: 'T-101',
        title: 'VPN outage',
        assigned_to: 'user-2',
      } as any);
      teamsPsaDataMocks.updateTeamsTicketAssignee.mockResolvedValue({
        updated: true,
        wasUnassigned: false,
        previousAssigneeId: 'user-2',
        previousAssigneeName: 'Sam Rivera',
        currentAssigneeId: 'user-3',
        currentAssigneeName: 'Casey Jordan',
      });

      const result = await executeTeamsAction({
        actionId: 'assign_ticket',
        surface: 'bot',
        tenantId: 'tenant-1',
        user: buildUser(),
        target: { entityType: 'ticket', ticketId: 'ticket-1' },
        input: {
          assigneeId: 'user-3',
        },
      });

      expect(teamsPsaDataMocks.updateTeamsTicketAssignee).toHaveBeenCalledWith({
        ticketId: 'ticket-1',
        tenantId: 'tenant-1',
        assigneeId: 'user-3',
        actorUserId: 'user-1',
        user: expect.objectContaining({ user_id: 'user-1', tenant: 'tenant-1' }),
      });
      expect(result).toMatchObject({
        success: true,
        wasUnassigned: false,
        summary: {
          title: 'Ticket assigned',
          text: 'Ticket T-101 was reassigned successfully.',
        },
      });
      expect(writeTeamsAuditEventMock).toHaveBeenCalledWith(
        expect.objectContaining({
          resultStatus: 'success',
          errorCode: null,
          payload: expect.objectContaining({
            outcome: {
              wasUnassigned: false,
              onlyIfUnassigned: false,
            },
          }),
        })
      );
    });

    it('supports channel_bot surfaceCapability on channel_bot-only tenants while keeping audit surface as bot', async () => {
      getTeamsIntegrationExecutionStateMock.mockResolvedValue(
        buildIntegrationState({
          enabledCapabilities: ['channel_bot'],
          allowedActions: ['assign_ticket'],
        })
      );
      teamsPsaDataMocks.resolveTeamsTicketByReference.mockResolvedValue({
        ticket_id: 'ticket-1',
        ticket_number: 'T-202',
        title: 'Channel claim ticket',
        assigned_to: null,
      } as any);
      teamsPsaDataMocks.updateTeamsTicketAssignee.mockResolvedValue({
        updated: true,
        wasUnassigned: true,
        previousAssigneeId: null,
        previousAssigneeName: null,
        currentAssigneeId: 'user-1',
        currentAssigneeName: 'Alex Tech',
      });

      const result = await executeTeamsAction({
        actionId: 'assign_ticket',
        surface: 'bot',
        surfaceCapability: 'channel_bot',
        tenantId: 'tenant-1',
        user: buildUser(),
        target: { entityType: 'ticket', ticketId: 'ticket-1' },
        input: {
          assigneeId: 'user-1',
          onlyIfUnassigned: true,
        },
      });

      expect(result).toMatchObject({
        success: true,
        surface: 'bot',
        wasUnassigned: true,
      });
      expect(writeTeamsAuditEventMock).toHaveBeenCalledWith(
        expect.objectContaining({
          surface: 'bot',
          actionId: 'assign_ticket',
          resultStatus: 'success',
          errorCode: null,
        })
      );

      // When channel_bot is disabled (even if personal_bot is enabled), surfaceCapability: 'channel_bot' fails closed.
      getTeamsIntegrationExecutionStateMock.mockResolvedValue(
        buildIntegrationState({
          enabledCapabilities: ['personal_bot'],
          allowedActions: ['assign_ticket'],
        })
      );
      const blocked = await executeTeamsAction({
        actionId: 'assign_ticket',
        surface: 'bot',
        surfaceCapability: 'channel_bot',
        tenantId: 'tenant-1',
        user: buildUser(),
        target: { entityType: 'ticket', ticketId: 'ticket-1' },
        input: {
          assigneeId: 'user-1',
          onlyIfUnassigned: true,
        },
      });
      expect(blocked).toMatchObject({
        success: false,
        error: {
          code: 'capability_disabled',
        },
      });
    });

    it('does not cache failed mutations in the idempotency cache so retries on an unrefreshed card succeed', async () => {
      teamsPsaDataMocks.resolveTeamsTicketByReference.mockResolvedValue({
        ticket_id: 'ticket-1',
        ticket_number: 'T-203',
        title: 'Retry after invalid assignee',
        assigned_to: null,
      } as any);
      teamsPsaDataMocks.updateTeamsTicketAssignee
        .mockRejectedValueOnce(new Error('invalid assignee'))
        .mockResolvedValueOnce({
          updated: true,
          wasUnassigned: true,
          previousAssigneeId: null,
          previousAssigneeName: null,
          currentAssigneeId: 'user-2',
          currentAssigneeName: 'Ben Baker',
        });

      const first = await executeTeamsAction({
        actionId: 'assign_ticket',
        surface: 'bot',
        tenantId: 'tenant-1',
        user: buildUser(),
        idempotencyKey: 'card-1:assign',
        target: { entityType: 'ticket', ticketId: 'ticket-1' },
        input: { assigneeId: 'bad-user' },
      });
      expect(first.success).toBe(false);

      const second = await executeTeamsAction({
        actionId: 'assign_ticket',
        surface: 'bot',
        tenantId: 'tenant-1',
        user: buildUser(),
        idempotencyKey: 'card-1:assign',
        target: { entityType: 'ticket', ticketId: 'ticket-1' },
        input: { assigneeId: 'user-2' },
      });
      expect(second.success).toBe(true);
      expect(second.metadata.idempotentReplay).toBe(false);
      expect(teamsPsaDataMocks.updateTeamsTicketAssignee).toHaveBeenCalledTimes(2);
    });

    it('supports channel_bot surfaceCapability for add_note and reply_to_contact on channel_bot-only tenants and fails closed when disabled (S17)', async () => {
      getTeamsIntegrationExecutionStateMock.mockResolvedValue(
        buildIntegrationState({
          enabledCapabilities: ['channel_bot'],
          allowedActions: ['add_note', 'reply_to_contact'],
        })
      );
      teamsPsaDataMocks.resolveTeamsTicketByReference.mockResolvedValue({
        ticket_id: 'ticket-1',
        ticket_number: 'T-204',
        title: 'Channel comment ticket',
      } as any);
      teamsPsaDataMocks.addTeamsTicketComment.mockResolvedValue(undefined);

      const user = buildUser();
      const noteResult = await executeTeamsAction({
        actionId: 'add_note',
        surface: 'bot',
        surfaceCapability: 'channel_bot',
        tenantId: 'tenant-1',
        user,
        target: { entityType: 'ticket', ticketId: 'ticket-1' },
        input: { note: 'Internal triage update from channel card' },
      });

      expect(noteResult).toMatchObject({
        success: true,
        actionId: 'add_note',
        surface: 'bot',
      });
      expect(teamsPsaDataMocks.addTeamsTicketComment).toHaveBeenCalledWith(
        expect.objectContaining({
          ticketId: 'ticket-1',
          tenantId: 'tenant-1',
          actorUserId: 'user-1',
          user,
          commentText: 'Internal triage update from channel card',
          isInternal: true,
        })
      );

      const replyResult = await executeTeamsAction({
        actionId: 'reply_to_contact',
        surface: 'bot',
        surfaceCapability: 'channel_bot',
        tenantId: 'tenant-1',
        user,
        target: { entityType: 'ticket', ticketId: 'ticket-1' },
        input: { reply: 'Customer-facing update from channel card' },
      });

      expect(replyResult).toMatchObject({
        success: true,
        actionId: 'reply_to_contact',
        surface: 'bot',
      });
      expect(teamsPsaDataMocks.addTeamsTicketComment).toHaveBeenCalledWith(
        expect.objectContaining({
          ticketId: 'ticket-1',
          tenantId: 'tenant-1',
          actorUserId: 'user-1',
          user,
          commentText: 'Customer-facing update from channel card',
          isInternal: false,
        })
      );

      // Fails closed when channel_bot is disabled even if personal_bot is enabled.
      getTeamsIntegrationExecutionStateMock.mockResolvedValue(
        buildIntegrationState({
          enabledCapabilities: ['personal_bot'],
          allowedActions: ['add_note', 'reply_to_contact'],
        })
      );
      for (const [actionId, input] of [
        ['add_note', { note: 'Should not post' }],
        ['reply_to_contact', { reply: 'Should not reply' }],
      ] as const) {
        const blocked = await executeTeamsAction({
          actionId,
          surface: 'bot',
          surfaceCapability: 'channel_bot',
          tenantId: 'tenant-1',
          user,
          target: { entityType: 'ticket', ticketId: 'ticket-1' },
          input,
        });
        expect(blocked).toMatchObject({
          success: false,
          actionId,
          error: { code: 'capability_disabled' },
        });
      }
    });
  });

  describe('record access for ticket targets', () => {
    const addNote = () =>
      executeTeamsAction({
        actionId: 'add_note',
        surface: 'bot',
        tenantId: 'tenant-1',
        user: buildUser(),
        target: { entityType: 'ticket', ticketId: 'ticket-1' },
        input: { note: 'Triage update' },
      });

    beforeEach(() => {
      teamsPsaDataMocks.resolveTeamsTicketByReference.mockResolvedValue({ ticket_id: 'ticket-1' } as any);
    });

    it('checks an action that declares no ticket access as update', async () => {
      await addNote();

      expect(teamsPsaDataMocks.authorizeTeamsTicketAccess).toHaveBeenCalledWith(
        expect.objectContaining({ tenantId: 'tenant-1', ticketId: 'ticket-1', action: 'update' })
      );
    });

    it('does not execute when the access check fails unexpectedly', async () => {
      teamsPsaDataMocks.authorizeTeamsTicketAccess.mockRejectedValueOnce(new Error('policy lookup failed'));

      const result = await addNote();

      expect(result).toMatchObject({ success: false, error: { code: 'execution_failed' } });
      expect(teamsPsaDataMocks.addTeamsTicketComment).not.toHaveBeenCalled();
    });
  });
});
