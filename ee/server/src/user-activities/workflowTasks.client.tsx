'use client';

// EE implementation of the client-side workflow-task cross-feature members.
//
// `@alga-psa/user-activities/client/workflow-tasks` resolves here in the EE app build
// (and to packages/user-activities/src/client/workflow-tasks.tsx in CE).
// This is the only place the user-activities feature reaches into `@alga-psa/workflows`
// for client rendering/actions — it lives under ee/ so CE never bundles it.
import React from 'react';
import type {
  ActivityCrossFeatureCallbacks,
  ActivityWorkflowTaskFormRenderProps,
} from '@alga-psa/ui/context';
import dynamic from 'next/dynamic';
import {
  getTaskDetails,
  claimTask,
  unclaimTask,
  submitTaskForm,
  dismissTask,
  hideTask,
  unhideTask,
} from '@alga-psa/workflows/actions/workflow-actions/taskInboxActions';

// Load the rjsf/ajv-heavy TaskForm lazily (direct path, not the components barrel) so it is
// not part of the shared MSP provider bundle; it is fetched only when a task form renders.
const TaskForm = dynamic(
  () => import('@alga-psa/workflows/components/workflow/TaskForm').then((m) => m.TaskForm),
  {
    ssr: false,
    loading: () => <div className="h-24 animate-pulse rounded bg-[rgb(var(--color-border-100))]" aria-busy="true" />,
  },
);

type WorkflowTaskCrossFeatureMembers = Pick<
  ActivityCrossFeatureCallbacks,
  | 'getTaskDetails'
  | 'claimTask'
  | 'unclaimTask'
  | 'completeTask'
  | 'dismissTask'
  | 'hideTask'
  | 'unhideTask'
  | 'renderWorkflowTaskForm'
>;

export function getWorkflowTaskCrossFeatureMembers(): WorkflowTaskCrossFeatureMembers {
  return {
    getTaskDetails: (taskId: string) => getTaskDetails(taskId),
    claimTask: (taskId: string) => claimTask(taskId),
    unclaimTask: (taskId: string) => unclaimTask(taskId),
    completeTask: (taskId: string, formData: Record<string, any> = {}) =>
      submitTaskForm({ taskId, formData }),
    dismissTask: (taskId: string) => dismissTask(taskId),
    hideTask: (taskId: string) => hideTask(taskId),
    unhideTask: (taskId: string) => unhideTask(taskId),
    renderWorkflowTaskForm: (props: ActivityWorkflowTaskFormRenderProps) => (
      <TaskForm
        taskId={props.taskId}
        schema={props.schema}
        uiSchema={props.uiSchema}
        initialFormData={props.initialFormData}
        onComplete={props.onComplete}
        contextData={props.contextData}
        executionId={props.executionId}
        isInDrawer={props.isInDrawer}
      />
    ),
  };
}
