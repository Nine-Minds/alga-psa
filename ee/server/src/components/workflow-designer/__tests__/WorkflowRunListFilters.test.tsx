/// <reference types="@testing-library/jest-dom/vitest" />
/** @vitest-environment jsdom */

import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const actionMocks = vi.hoisted(() => ({
  cancelWorkflowRunAction: vi.fn(),
  exportWorkflowRunsAction: vi.fn(),
  listWorkflowRunSummaryAction: vi.fn(),
  listWorkflowRunsAction: vi.fn(),
}));

vi.mock('@alga-psa/workflows/actions', () => actionMocks);
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(window.location.search),
}));
vi.mock('../WorkflowRunDialog', () => ({ __esModule: true, default: () => null }));
vi.mock('../../workflow-run-studio/WorkflowRunDetailsPanel', () => ({ __esModule: true, default: () => null }));
vi.mock('../useWorkflowRunTriggerPresentation', () => ({
  useDescribeWorkflowTrigger: () => () => null,
  useFormatWorkflowRunTrigger: () => () => 'Manual',
  useFormatWorkflowScheduleStatus: () => (value: string) => value,
}));
vi.mock('@alga-psa/ui/components/ShareActionsMenu', () => ({ ShareActionsMenu: () => null }));
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  __esModule: true,
  default: ({ id, options, value, onValueChange }: {
    id: string;
    options: Array<{ value: string; label: string }>;
    value: string | null;
    onValueChange: (value: string) => void;
  }) => (
    <select id={id} data-testid={id} value={value ?? 'all'} onChange={(event) => onValueChange(event.target.value)}>
      {options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
    </select>
  ),
}));
// `t` keeps one identity, as in the app: the list reloads whenever it changes.
const { t } = vi.hoisted(() => ({
  t: (key: string, options?: Record<string, unknown>) =>
    String(options?.defaultValue ?? key).replace(/\{\{(\w+)\}\}/g, (_match, name: string) => String(options?.[name] ?? '')),
}));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useOptionalI18n: () => null,
  useTranslation: () => ({ t }),
  useFormatters: () => ({ formatDate: (value: unknown) => String(value) }),
}));

import WorkflowRunList from '../WorkflowRunList';

const renderList = () => render(
  <WorkflowRunList
    isActive
    definitions={[
      { workflow_id: 'wf-idle', name: 'Idle flow' },
      { workflow_id: 'wf-busy', name: 'Busy flow' },
    ]}
    workflowStatusById={new Map([['wf-busy', 'RUNNING']])}
    workflowRunCountById={new Map([['wf-busy', 4]])}
  />
);

describe('WorkflowRunList filters', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.history.replaceState(null, '', '/msp/workflow-control');
    actionMocks.listWorkflowRunsAction.mockResolvedValue({ runs: [], nextCursor: null });
    actionMocks.listWorkflowRunSummaryAction.mockResolvedValue({ total: 0, byStatus: {} });
  });

  afterEach(() => cleanup());

  it('offers the workflows that run now first, with their status and number of runs', async () => {
    renderList();
    const options = Array.from(screen.getByTestId('workflow-runs-filter-workflow-id').querySelectorAll('option'));
    expect(options.map((option) => option.textContent)).toEqual(['All workflows', 'Busy flow · Running · 4 runs', 'Idle flow']);
    await waitFor(() => expect(actionMocks.listWorkflowRunsAction).toHaveBeenCalled());
  });

  it('applies a filter at once and keeps it in the address', async () => {
    renderList();
    fireEvent.change(screen.getByTestId('workflow-runs-filter-status'), { target: { value: 'FAILED' } });
    await waitFor(() =>
      expect(actionMocks.listWorkflowRunsAction).toHaveBeenLastCalledWith(expect.objectContaining({ status: ['FAILED'], sort: 'started_at:desc', cursor: 0 }))
    );
    expect(window.location.search).toBe('?runs.status=FAILED');
  });

  it('forgets the version when another workflow is chosen', async () => {
    window.history.replaceState(null, '', '/msp/workflow-control?runs.workflowId=wf-busy&runs.workflowVersion=2');
    renderList();
    await waitFor(() =>
      expect(actionMocks.listWorkflowRunsAction).toHaveBeenLastCalledWith(expect.objectContaining({ workflowId: 'wf-busy', version: '2' }))
    );
    fireEvent.change(screen.getByTestId('workflow-runs-filter-workflow-id'), { target: { value: 'wf-idle' } });
    await waitFor(() =>
      expect(actionMocks.listWorkflowRunsAction).toHaveBeenLastCalledWith(expect.objectContaining({ workflowId: 'wf-idle', version: undefined }))
    );
  });
});
