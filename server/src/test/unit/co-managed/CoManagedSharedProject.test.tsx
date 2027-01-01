/** @vitest-environment jsdom */
import React from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useProjectDataSource } from '@alga-psa/projects/context/ProjectDataSourceContext';
import type { IProjectTask } from '@alga-psa/types';
import CoManagedSharedProject from '@/components/co-managed/CoManagedSharedProject';
import type { CoManagedSharedProjectRead } from '@/lib/co-managed/sharedProjectDataSource';

const actions = vi.hoisted(() => ({ load: vi.fn(), snapshot: vi.fn(), edit: vi.fn(), assign: vi.fn() }));
vi.mock('@/lib/actions/coManagedProjectTaskActions', () => ({
  getCoManagedSharedProjectScreenAction: actions.load,
  getCoManagedProjectTaskSnapshotAction: actions.snapshot,
  editCoManagedProjectTaskAction: actions.edit,
  assignCoManagedProjectTaskAction: actions.assign,
}));
vi.mock('@alga-psa/projects/components/ProjectPage', () => ({
  default: function ProjectPageStub() {
    return useProjectDataSource().screen.slots.taskAside?.({ task_id: 'task' } as IProjectTask);
  },
}));
vi.mock('@/components/co-managed/CoManagedSharedProviders', () => ({ default: ({ children }: React.PropsWithChildren) => children }));
vi.mock('@/components/co-managed/CoManagedProjectTaskHistory', () => ({ default: () => null }));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { defaultValue: string; name?: string }) =>
      options?.defaultValue.replace('{{name}}', options.name ?? '') ?? key,
  }),
}));

afterEach(cleanup);

it.each([
  { isAssigned: null, assigneeName: null, label: 'Assignment unavailable', canCollaborate: true },
  { isAssigned: null, assigneeName: null, label: 'Assignment unavailable', canCollaborate: false },
  { isAssigned: true, assigneeName: 'Quinn Tech', label: 'Assigned to Quinn Tech', canCollaborate: true },
  { isAssigned: null, assigneeName: 'Quinn Tech', label: 'Assigned to Quinn Tech', canCollaborate: true },
  { isAssigned: true, assigneeName: null, label: 'Assigned (name hidden)', canCollaborate: true },
  { isAssigned: false, assigneeName: null, label: 'Not assigned', canCollaborate: true },
  { isAssigned: false, assigneeName: null, label: 'Not assigned', canCollaborate: true, assignmentAvailable: false },
  { isAssigned: true, assigneeName: 'Quinn Tech', label: 'Assigned to Quinn Tech', canCollaborate: true, assignmentAvailable: false },
])('shared task drawer displays $label (collaboration $canCollaborate, assignable $assignmentAvailable)', async ({ isAssigned, assigneeName, label, canCollaborate, assignmentAvailable = true }) => {
  const data: CoManagedSharedProjectRead = {
    project: { projectId: 'project', projectName: 'Rollout', statusName: null, isClosed: null, startDate: null, endDate: null, organizationName: null },
    canCollaborate, phases: [], statuses: [], statusesByPhase: {},
    tasks: [{
      taskId: 'task', taskName: 'Patch', phaseId: null, statusMappingId: null, dueDate: null, wbsCode: null,
      orderKey: null, taskCreatedAt: null, taskUpdatedAt: null,
      reference: { revision: 3, isAssigned, assigneeName, assignedToMe: null },
    }],
    redactedFields: [], hiddenTaskFields: [], assignmentAvailable,
  };
  actions.load.mockResolvedValue(data);
  render(<CoManagedSharedProject customerTenant="customer" relationshipId="relationship" projectId="project" userId="user" />);
  await screen.findByText(label);
  if (isAssigned === null) expect(screen.queryByText(/Not assigned|Assigned \(name hidden\)/)).toBeNull();
  expect(Boolean(screen.queryByRole('button', { name: 'Assign to me' }))).toBe(canCollaborate && assignmentAvailable);
});
