import type { IComment, IExternalEntityLink, IProject, IProjectTask, ITicket, ITimeEntry } from '@alga-psa/types';

/**
 * Realistic domain fixtures for the emitter contract cases. Builders are fed values read off
 * these typed domain objects (never a hand-written payload literal), so a builder input type that
 * stops matching the domain model fails `typecheck` here.
 *
 * Identifiers are UUIDs, like production rows.
 */

export const IDS = {
  tenant: 'a1b2c3d4-0000-4000-8000-000000000001',
  ticket: '11111111-1111-4111-8111-111111111111',
  otherTicket: '11111111-1111-4111-8111-222222222222',
  childTicket: '11111111-1111-4111-8111-333333333333',
  childTicket2: '11111111-1111-4111-8111-444444444444',
  user: '22222222-2222-4222-8222-222222222222',
  assignee: '22222222-2222-4222-8222-333333333333',
  previousAssignee: '22222222-2222-4222-8222-444444444444',
  contact: '66666666-6666-4666-8666-666666666666',
  comment: '33333333-3333-4333-8333-333333333333',
  statusOpen: '77777777-7777-4777-8777-000000000001',
  statusInProgress: '77777777-7777-4777-8777-000000000002',
  statusClosed: '77777777-7777-4777-8777-000000000003',
  board: '88888888-8888-4888-8888-000000000001',
  otherBoard: '88888888-8888-4888-8888-000000000002',
  priority: '99999999-9999-4999-8999-000000000001',
  slaPolicy: '99999999-9999-4999-8999-000000000009',
  otherPriority: '99999999-9999-4999-8999-000000000002',
  client: 'cccccccc-cccc-4ccc-8ccc-000000000001',
  location: 'cccccccc-cccc-4ccc-8ccc-000000000002',
  team: 'dddddddd-dddd-4ddd-8ddd-000000000001',
  timeEntry: 'eeeeeeee-eeee-4eee-8eee-000000000001',
  project: 'f0f0f0f0-0000-4000-8000-000000000001',
  phase: 'f0f0f0f0-0000-4000-8000-000000000002',
  task: 'f0f0f0f0-0000-4000-8000-000000000003',
  blockerTask: 'f0f0f0f0-0000-4000-8000-000000000004',
  taskStatusMapping: 'f0f0f0f0-0000-4000-8000-000000000005',
  invoice: 'b1b1b1b1-0000-4000-8000-000000000001',
  contract: 'b1b1b1b1-0000-4000-8000-000000000002',
  creditNote: 'b1b1b1b1-0000-4000-8000-000000000003',
  payment: 'b1b1b1b1-0000-4000-8000-000000000004',
  billingRun: 'b1b1b1b1-0000-4000-8000-000000000005',
  scheduleEntry: 'abababab-0000-4000-8000-000000000001',
  technician: '22222222-2222-4222-8222-555555555555',
  otherClient: 'cccccccc-cccc-4ccc-8ccc-000000000002',
  otherContact: '66666666-6666-4666-8666-777777777777',
  note: 'c0c0c0c0-0000-4000-8000-000000000001',
  interaction: 'c0c0c0c0-0000-4000-8000-000000000002',
  tag: 'c0c0c0c0-0000-4000-8000-000000000003',
  document: 'd0d0d0d0-0000-4000-8000-000000000001',
  otherDocument: 'd0d0d0d0-0000-4000-8000-000000000002',
  file: 'd0d0d0d0-0000-4000-8000-000000000003',
  asset: 'e0e0e0e0-0000-4000-8000-000000000001',
  survey: 'e1e1e1e1-0000-4000-8000-000000000001',
  surveyResponse: 'e1e1e1e1-0000-4000-8000-000000000002',
  surveyTemplate: 'e1e1e1e1-0000-4000-8000-000000000003',
  emailMessage: 'e2e2e2e2-0000-4000-8000-000000000001',
  emailThread: 'e2e2e2e2-0000-4000-8000-000000000002',
  notification: 'e3e3e3e3-0000-4000-8000-000000000001',
  integration: 'e4e4e4e4-0000-4000-8000-000000000001',
  externalMapping: 'e4e4e4e4-0000-4000-8000-000000000002',
  salesOrder: 'e5e5e5e5-0000-4000-8000-000000000001',
  purchaseOrder: 'e5e5e5e5-0000-4000-8000-000000000002',
  transfer: 'e5e5e5e5-0000-4000-8000-000000000003',
  countSession: 'e5e5e5e5-0000-4000-8000-000000000004',
  locationMain: 'e5e5e5e5-0000-4000-8000-000000000005',
  locationVan: 'e5e5e5e5-0000-4000-8000-000000000006',
  opportunity: 'e6e6e6e6-0000-4000-8000-000000000001',
  suggestion: 'e6e6e6e6-0000-4000-8000-000000000002',
  scheduleBillingConfig: 'e7e7e7e7-0000-4000-8000-000000000001',
  scheduleBillingEntry: 'e7e7e7e7-0000-4000-8000-000000000002',
  vendor: 'e5e5e5e5-0000-4000-8000-000000000007',
  rma: 'e5e5e5e5-0000-4000-8000-000000000008',
  service: 'e5e5e5e5-0000-4000-8000-000000000009',
  appointmentRequest: 'a9a9a9a9-0000-4000-8000-000000000001',
  taskComment: 'a9a9a9a9-0000-4000-8000-000000000002',
} as const;

export const NOW = '2026-07-16T12:00:00.000Z';
export const EARLIER = '2026-07-16T09:00:00.000Z';

export const ticket: ITicket = {
  tenant: IDS.tenant,
  ticket_id: IDS.ticket,
  ticket_number: 'TIC-000123',
  title: 'Printer offline on the second floor',
  url: null,
  board_id: IDS.board,
  client_id: IDS.client,
  contact_name_id: IDS.contact,
  status_id: IDS.statusOpen,
  category_id: null,
  subcategory_id: null,
  entered_by: IDS.user,
  updated_by: null,
  closed_by: null,
  assigned_to: IDS.assignee,
  entered_at: EARLIER,
  updated_at: null,
  closed_at: null,
  attributes: null,
  priority_id: IDS.priority,
  itil_priority_level: 3,
  response_state: null,
  // The ticket's own SLA: what the resolution stage events are now built from (F129 of
  // ee/plans/2026-11-21-itil-remediation). EARLIER + 24 hours.
  sla_policy_id: IDS.slaPolicy,
  sla_started_at: EARLIER,
  sla_resolution_due_at: '2026-07-17T09:00:00.000Z',
};

export const closedTicket: ITicket = {
  ...ticket,
  status_id: IDS.statusClosed,
  closed_by: IDS.user,
  closed_at: NOW,
  is_closed: true,
};

export const publicAgentComment: IComment = {
  tenant: IDS.tenant,
  comment_id: IDS.comment,
  ticket_id: IDS.ticket,
  user_id: IDS.user,
  author_type: 'internal',
  note: 'We are looking into it.',
  is_internal: false,
  created_at: NOW,
};

export const internalNote: IComment = { ...publicAgentComment, is_internal: true, note: 'Checked the print server.' };

export const contactReply: IComment = {
  ...publicAgentComment,
  user_id: null,
  contact_id: IDS.contact,
  author_type: 'contact',
  note: 'Still not printing.',
};

export const ticketTimeEntry: ITimeEntry = {
  tenant: IDS.tenant,
  entry_id: IDS.timeEntry,
  work_item_id: IDS.ticket,
  work_item_type: 'ticket',
  start_time: '2026-07-16T10:00:00.000Z',
  end_time: '2026-07-16T10:45:00.000Z',
  created_at: NOW,
  updated_at: NOW,
  billable_duration: 45,
  notes: 'Replaced toner',
  user_id: IDS.user,
  approval_status: 'DRAFT',
};

// ---- projects ----

const projectCreatedAt = new Date(EARLIER);

export const project: IProject = {
  tenant: IDS.tenant,
  project_id: IDS.project,
  client_id: IDS.client,
  project_name: 'Office network refresh',
  description: 'Replace the core switches and access points',
  start_date: new Date('2026-07-01T00:00:00.000Z'),
  end_date: new Date('2026-09-30T00:00:00.000Z'),
  created_at: projectCreatedAt,
  updated_at: projectCreatedAt,
  wbs_code: '1',
  is_inactive: false,
  status: IDS.statusOpen,
  status_name: 'In Progress',
  is_closed: false,
  assigned_to: IDS.assignee,
  contact_name_id: IDS.contact,
  project_number: 'PRJ-0007',
};

export const projectTask: IProjectTask = {
  tenant: IDS.tenant,
  task_id: IDS.task,
  phase_id: IDS.phase,
  task_name: 'Rack and cable the new switches',
  description: null,
  assigned_to: IDS.assignee,
  estimated_hours: 8,
  actual_hours: null,
  project_status_mapping_id: IDS.taskStatusMapping,
  created_at: projectCreatedAt,
  updated_at: projectCreatedAt,
  wbs_code: '1.1',
  start_date: null,
  due_date: new Date('2026-08-15T00:00:00.000Z'),
  task_type_key: 'task',
};

export const ticketExternalLink: IExternalEntityLink = {
  tenant: IDS.tenant,
  link_id: IDS.externalMapping,
  entity_type: 'ticket',
  entity_id: IDS.ticket,
  ticket_id: IDS.ticket,
  project_id: null,
  task_id: null,
  system: 'jira',
  external_id: 'OPS-42',
  external_parent_id: null,
  realm: 'acme.atlassian.net',
  url: null,
  title: 'Replace the core switch',
  relationship: 'origin',
  external_status: 'In Progress',
  // The driver returns timestamps as Date objects.
  external_updated_at: new Date('2026-07-01T10:00:00.000Z') as unknown as string,
};

export const projectExternalLink: IExternalEntityLink = {
  ...ticketExternalLink,
  entity_type: 'project',
  entity_id: IDS.project,
  ticket_id: null,
  project_id: IDS.project,
  external_id: 'OPS',
  url: 'https://acme.atlassian.net/projects/OPS',
};

export const taskExternalLink: IExternalEntityLink = {
  ...ticketExternalLink,
  entity_type: 'project_task',
  entity_id: IDS.task,
  ticket_id: null,
  project_id: IDS.project,
  task_id: IDS.task,
};

export const taskCommentExternalLink: IExternalEntityLink = {
  ...taskExternalLink,
  entity_type: 'project_task_comment',
  entity_id: IDS.taskComment,
  external_id: '10100',
  external_parent_id: 'OPS-42',
};
