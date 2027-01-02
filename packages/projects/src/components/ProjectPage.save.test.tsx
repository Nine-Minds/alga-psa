// @vitest-environment jsdom
import { fireEvent, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { expect, it, vi } from 'vitest';
import ProjectPage from './ProjectPage';

const { source } = vi.hoisted(() => ({
  source: { screen: {}, project: { metadata: vi.fn(), update: vi.fn() } },
}));

vi.mock('../context/ProjectDataSourceContext', () => ({ useProjectDataSource: () => source }));
vi.mock('next/navigation', () => ({ useSearchParams: () => null, usePathname: () => '/msp/projects/project-1' }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('./ProjectDetail', () => ({ default: () => null }));
vi.mock('./TaskShareActionsContext', () => ({
  TaskShareActionsProvider: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('./TaskSelectionContext', () => ({
  TaskSelectionProvider: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('./ProjectInfo', () => ({
  default: ({ project, onProjectUpdate }: {
    project: { project_id: string; status: string; description: null };
    onProjectUpdate: (saved: typeof project) => void;
  }) => (
    <>
      <span>{project.status}</span>
      <button onClick={() => onProjectUpdate({ ...project, status: 'In Progress' })}>Editor saved</button>
    </>
  ),
}));

it('refreshes masked metadata after the editor saves without issuing a second update', async () => {
  const original = { project_id: 'project-1', status: 'Not Started', description: null };
  const metadata = { project: original, phases: [], statuses: [], users: [] };
  source.project.metadata.mockResolvedValueOnce(metadata).mockResolvedValue({
    ...metadata,
    project: { ...original, status: 'In Progress' },
  });
  source.project.update.mockResolvedValue({ actionError: 'Description is restricted' });

  render(<ProjectPage params={Promise.resolve({ id: original.project_id })} />);
  expect(await screen.findByText('Not Started')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Editor saved' }));

  expect(await screen.findByText('In Progress')).toBeTruthy();
  expect(source.project.metadata).toHaveBeenCalledTimes(2);
  expect(source.project.update).not.toHaveBeenCalled();
});
