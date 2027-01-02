/**
 * @vitest-environment jsdom
 */
import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { IProject } from '@alga-psa/types';

const openDrawer = vi.fn();
const closeDrawer = vi.fn();
const metrics = vi.hoisted(() => ({
  value: {
    taskCompletionPercentage: 0,
    hoursCompletionPercentage: 0,
    budgetedHours: 0,
    spentHours: 0,
    remainingHours: 0,
  } as {
    taskCompletionPercentage: number;
    hoursCompletionPercentage: number | null;
    budgetedHours: number | null;
    spentHours: number;
    remainingHours: number | null;
  },
}));

// A component in the render tree calls useSession; there is no SessionProvider
// in this test, so stub the hook (matches how the server suite's components
// are tested).
vi.mock('next-auth/react', () => ({
  useSession: () => ({ data: null, status: 'unauthenticated', update: vi.fn() }),
  SessionProvider: ({ children }: { children: React.ReactNode }) => children,
}));

vi.mock('@alga-psa/ui', () => ({
  useDrawer: () => ({
    openDrawer,
    closeDrawer,
  }),
}));

vi.mock('@alga-psa/projects/lib/projectUtils', () => ({
  calculateProjectCompletion: vi.fn(async () => metrics.value),
}));

vi.mock('@alga-psa/tags/components', () => ({
  TagManager: () => null,
}));

vi.mock('../src/components/ProjectDetailsEdit', () => ({
  default: () => null,
}));

vi.mock('../src/components/project-templates/CreateTemplateDialog', () => ({
  default: () => null,
}));

vi.mock('@alga-psa/ui/components/BackNav', () => ({
  default: ({ backTo }: { backTo: string }) => <div>{backTo}</div>,
}));

vi.mock('@alga-psa/ui/components/Button', () => ({
  Button: ({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) => (
    <button type="button" {...props}>{children}</button>
  ),
}));

vi.mock('../src/components/ProjectMaterialsDrawer', () => ({
  default: () => null,
}));

vi.mock('../src/components/HoursProgressBar', () => ({
  default: () => null,
}));

const getProjectExternalLinks = vi.hoisted(() => vi.fn(async () => [] as unknown[]));
vi.mock('../src/actions/externalLinks/externalLinkActions', () => ({ getProjectExternalLinks }));

describe('ProjectInfo materials drawer', () => {
  beforeEach(() => {
    openDrawer.mockClear();
    closeDrawer.mockClear();
    metrics.value = {
      taskCompletionPercentage: 0,
      hoursCompletionPercentage: 0,
      budgetedHours: 0,
      spentHours: 0,
      remainingHours: 0,
    };
  });

  it('opens the materials drawer with 560px width (T002)', async () => {
    const project = {
      project_id: 'project-1',
      project_name: 'Test Project',
      project_number: 'PRJ-100',
      client_id: 'client-1',
      client_name: 'Client One',
    } as IProject;

    const ProjectInfo = (await import('../src/components/ProjectInfo')).default;
    render(
      <ProjectInfo
        project={project}
        users={[]}
        phases={[]}
      />
    );

    await userEvent.click(screen.getByRole('button', { name: 'Materials' }));

    expect(openDrawer).toHaveBeenCalledTimes(1);
    const call = openDrawer.mock.calls[0];
    expect(call[3]).toBe('560px');
  });

  it('shows the links of the project under its title and opens their panel from the menu', async () => {
    getProjectExternalLinks.mockResolvedValueOnce([{
      link_id: 'l1', entity_type: 'project', system: 'trello', external_id: 'dQHqCohZ', realm: null, external_status: null,
      display: { label: 'Trello', icon: 'Kanban', href: 'https://trello.com/b/dQHqCohZ' },
    }]);
    const ProjectInfo = (await import('../src/components/ProjectInfo')).default;
    const { ProjectExternalLinksPanel } = await import('../src/components/ProjectExternalLinks');
    const project = { project_id: 'project-1', project_name: 'Test Project', project_number: 'PRJ-100', client_id: 'client-1' } as IProject;
    render(<ProjectInfo project={project} users={[]} phases={[]} freezeProjectEdit />);

    const chip = await screen.findByRole('link', { name: /Trello · dQHqCohZ/ });
    expect(document.getElementById('project-facts')?.contains(chip)).toBe(true);
    expect(getProjectExternalLinks).toHaveBeenCalledWith('project-1');

    await userEvent.click(screen.getByRole('button', { name: 'External links' }));
    const [panel, , , panelWidth] = openDrawer.mock.calls[0];
    expect(panel.type).toBe(ProjectExternalLinksPanel);
    expect(panel.props).toMatchObject({ projectId: 'project-1', readOnly: true });
    expect(panelWidth).toBe('560px');
  });

  it('does not render budget usage when budget metrics are redacted', async () => {
    metrics.value = {
      taskCompletionPercentage: 0,
      hoursCompletionPercentage: null,
      budgetedHours: null,
      spentHours: 12.2,
      remainingHours: null,
    };
    const project = {
      project_id: 'project-1',
      project_name: 'Test Project',
      project_number: 'PRJ-100',
      client_id: 'client-1',
      client_name: 'Client One',
    } as IProject;
    const ProjectInfo = (await import('../src/components/ProjectInfo')).default;
    render(<ProjectInfo project={project} users={[]} phases={[]} />);

    await waitFor(() => expect(screen.queryByText('Budget:')).not.toBeInTheDocument());
    expect(screen.queryByText(/12\.2 of/)).not.toBeInTheDocument();
  });
});
