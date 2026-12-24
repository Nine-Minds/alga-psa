// @vitest-environment jsdom

import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@alga-psa/ui/lib/i18n/client', async () => {
  const { createLocaleTranslationMock } = await import('@ee/__tests__/utils/localeTranslationMock');
  return createLocaleTranslationMock('msp/workflows');
});

const pushMock = vi.hoisted(() => vi.fn());
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: pushMock }),
  useSearchParams: () => new URLSearchParams(),
}));

vi.mock('next/link', () => ({
  default: ({ href, children, ...props }: any) => <a href={href} {...props}>{children}</a>,
}));

vi.mock('react-hot-toast', () => ({ default: { error: vi.fn(), success: vi.fn() } }));

vi.mock('@alga-psa/ui/components/Button', () => ({
  Button: ({ children, ...props }: any) => <button {...props}>{children}</button>,
}));
vi.mock('@alga-psa/ui/components/Card', () => ({
  Card: ({ children, ...props }: any) => <div {...props}>{children}</div>,
}));
vi.mock('@alga-psa/ui/components/Badge', () => ({
  Badge: ({ children }: any) => <span>{children}</span>,
}));

vi.mock('@alga-psa/user-composition/actions', () => ({
  getCurrentUserPermissions: vi.fn(async () => []),
}));

vi.mock('@alga-psa/workflows/hooks/useWorkflowEnumOptions', () => ({
  useFormatWorkflowRunStatus: () => (status: string) => status,
}));

vi.mock('@alga-psa/workflows/actions', () => ({
  getWorkflowRunAction: vi.fn(async () => ({ run_id: 'run-123456789', workflow_id: 'wf/1', workflow_version: 2, status: 'FAILED' })),
  listWorkflowRunStepsAction: vi.fn(async () => ({ steps: [] })),
  listWorkflowRunsAction: vi.fn(async () => ({ runs: [{ workflow_name: 'Ticket triage' }] })),
  getWorkflowDefinitionVersionAction: vi.fn(async () => ({ definition_json: { steps: [] } })),
  listWorkflowRegistryActionsAction: vi.fn(async () => []),
}));

vi.mock('../../workflow-graph/WorkflowGraph', () => ({ default: () => <div /> }));
vi.mock('../WorkflowRunDetailsPanel', () => ({ default: () => <div /> }));

import { usePageCrumb } from '@alga-psa/ui/components/RecordCrumb';
import RunStudioShell from '../RunStudioShell';

const TopBar = () => <output>{JSON.stringify(usePageCrumb())}</output>;

describe('RunStudioShell navigation', () => {
  it('names the run and its list in the top bar and links back to the workflow', async () => {
    render(<><TopBar /><RunStudioShell runId="run-123456789" /></>);

    const back = await waitFor(() => {
      const link = document.getElementById('workflow-run-studio-back-to-workflow');
      expect(link).not.toBeNull();
      return link!;
    });
    fireEvent.click(back);
    expect(pushMock).toHaveBeenCalledWith('/msp/workflow-editor/wf%2F1');
    expect(back).toHaveAccessibleName('backTo.workflow');

    await waitFor(() => expect(JSON.parse(document.querySelector('output')!.textContent!)).toMatchObject({
      record: 'Ticket triage run',
      under: '/msp/workflow-control?section=runs',
    }));
    // The trail is the top bar's alone; the page draws none of its own.
    expect(screen.queryByRole('navigation')).not.toBeInTheDocument();
  });
});
