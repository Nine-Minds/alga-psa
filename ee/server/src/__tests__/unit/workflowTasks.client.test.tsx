// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import React from 'react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => ({
  taskFormProps: [] as Array<Record<string, unknown>>,
  getTaskDetails: vi.fn(),
  claimTask: vi.fn(),
  unclaimTask: vi.fn(),
  submitTaskForm: vi.fn(),
  dismissTask: vi.fn(),
  hideTask: vi.fn(),
  unhideTask: vi.fn(),
}));

vi.mock('@alga-psa/workflows/actions/workflow-actions/taskInboxActions', () => ({
  getTaskDetails: hoisted.getTaskDetails,
  claimTask: hoisted.claimTask,
  unclaimTask: hoisted.unclaimTask,
  submitTaskForm: hoisted.submitTaskForm,
  dismissTask: hoisted.dismissTask,
  hideTask: hoisted.hideTask,
  unhideTask: hoisted.unhideTask,
}));

vi.mock('@alga-psa/workflows/components/workflow/TaskForm', () => ({
  TaskForm: (props: Record<string, unknown>) => {
    hoisted.taskFormProps.push(props);
    return <div data-testid="ee-workflow-task-form">Task: {String(props.taskId)}</div>;
  },
}));

import { getWorkflowTaskCrossFeatureMembers } from '../../user-activities/workflowTasks.client';

describe('EE workflowTasks.client', () => {
  beforeEach(() => {
    hoisted.taskFormProps.length = 0;
    vi.clearAllMocks();
  });

  afterEach(() => {
    cleanup();
  });

  it('does not statically import from @alga-psa/workflows/components barrel', () => {
    const source = readFileSync(resolve(__dirname, '../../user-activities/workflowTasks.client.tsx'), 'utf8');
    expect(source).not.toMatch(/import\s+[^;]*from\s+['"]@alga-psa\/workflows\/components['"]/);
    expect(source).toContain("import('@alga-psa/workflows/components/workflow/TaskForm')");
  });

  it('renders a loading fallback and resolves TaskForm asynchronously with forwarded props', async () => {
    const members = getWorkflowTaskCrossFeatureMembers();
    const onComplete = vi.fn();
    const schema = { type: 'object', properties: { approved: { type: 'boolean' } } };
    const uiSchema = { approved: { 'ui:widget': 'radio' } };
    const initialFormData = { approved: true };
    const contextData = { ticketId: 't-1' };

    expect(members.renderWorkflowTaskForm).toBeTypeOf('function');
    const { container } = render(
      <>
        {members.renderWorkflowTaskForm!({
          taskId: 'task-42',
          schema,
          uiSchema,
          initialFormData,
          onComplete,
          contextData,
          executionId: 'exec-9',
          isInDrawer: true,
        })}
      </>,
    );

    const resolved = await screen.findByTestId('ee-workflow-task-form');
    expect(resolved).toHaveTextContent('Task: task-42');
    expect(container.querySelector('[aria-busy="true"]')).toBeNull();

    expect(hoisted.taskFormProps).toHaveLength(1);
    expect(hoisted.taskFormProps[0]).toMatchObject({
      taskId: 'task-42',
      schema,
      uiSchema,
      initialFormData,
      onComplete,
      contextData,
      executionId: 'exec-9',
      isInDrawer: true,
    });
  });

  it('delegates inbox task actions to workflow taskInboxActions', async () => {
    hoisted.getTaskDetails.mockResolvedValue({ id: 'task-1' });
    const members = getWorkflowTaskCrossFeatureMembers();

    await members.getTaskDetails!('task-1');
    await members.claimTask!('task-1');
    await members.unclaimTask!('task-1');
    await members.completeTask!('task-1', { message: 'done' });
    await members.dismissTask!('task-2');
    await members.hideTask!('task-3');
    await members.unhideTask!('task-4');

    expect(hoisted.getTaskDetails).toHaveBeenCalledWith('task-1');
    expect(hoisted.claimTask).toHaveBeenCalledWith('task-1');
    expect(hoisted.unclaimTask).toHaveBeenCalledWith('task-1');
    expect(hoisted.submitTaskForm).toHaveBeenCalledWith({ taskId: 'task-1', formData: { message: 'done' } });
    expect(hoisted.dismissTask).toHaveBeenCalledWith('task-2');
    expect(hoisted.hideTask).toHaveBeenCalledWith('task-3');
    expect(hoisted.unhideTask).toHaveBeenCalledWith('task-4');
  });
});
