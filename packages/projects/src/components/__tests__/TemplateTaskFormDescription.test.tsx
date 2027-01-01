/* @vitest-environment jsdom */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { IProjectTemplateTask } from '@alga-psa/types';
import { TemplateTaskForm } from '../project-templates/TemplateTaskForm';
import { serializeTaskDescriptions } from '../../lib/taskRichText';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: string | { defaultValue?: string }) =>
      typeof fallback === 'string' ? fallback : fallback?.defaultValue ?? key,
  }),
}));
vi.mock('react-hot-toast', () => ({ toast: { error: vi.fn() } }));
vi.mock('@alga-psa/user-composition/actions', () => ({
  searchUsersForMentions: vi.fn(), getUserAvatarUrlsBatchAction: vi.fn(),
}));
vi.mock('@alga-psa/teams/actions', () => ({
  getTeams: async () => [], getTeamAvatarUrlsBatchAction: vi.fn(), isTeamActionError: () => false,
}));
vi.mock('@alga-psa/projects/actions/serviceCatalogActions', () => ({ getServices: async () => ({ services: [] }) }));
vi.mock('@alga-psa/ui/components/Dialog', () => ({
  Dialog: ({ isOpen, children, footer }: any) => isOpen ? <div>{children}{footer}</div> : null,
  DialogContent: ({ children }: any) => <div>{children}</div>, DialogFooter: () => null,
}));
vi.mock('@alga-psa/ui/components/Button', () => ({ Button: ({ children, variant, ...props }: any) => <button {...props}>{children}</button> }));
vi.mock('@alga-psa/ui/components/ConfirmationDialog', () => ({ ConfirmationDialog: () => null }));
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({ default: () => null }));
vi.mock('@alga-psa/ui/components/UserAndTeamPicker', () => ({ default: () => null }));
vi.mock('@alga-psa/ui/components/MultiUserAndTeamPicker', () => ({ default: () => null }));
vi.mock('../TaskTypeSelector', () => ({ TaskTypeSelector: () => null }));
vi.mock('@alga-psa/ui/editor', () => ({
  TextEditor: ({ initialContent, editorRef, onContentChange }: any) => {
    editorRef.current = { document: initialContent };
    return <div>
      {initialContent.filter((block: any) => block.type === 'image').map((block: any, index: number) =>
        <img key={index} alt="Saved screenshot" src={block.props.url} />)}
      <button type="button" onClick={() => {
        const empty = [{ type: 'paragraph', content: [] }];
        editorRef.current.document = empty;
        onContentChange(empty);
      }}>Remove description</button>
    </div>;
  },
}));

afterEach(cleanup);

it('links a blank name to the task name field with its original message', async () => {
  const onSave = vi.fn();
  render(<TemplateTaskForm open task={null} onClose={vi.fn()} onSave={onSave} statusMappings={[]}
    priorities={[]} users={[]} taskTypes={[]} taskAssignments={[]} checklistItems={[]}
    dependencies={[]} allTasks={[]} />);
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  expect(await screen.findByText('Task name is required')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Task name' }));
  expect(document.activeElement).toBe(document.getElementById('task-name'));
  expect(onSave).not.toHaveBeenCalled();
});

describe('template task description clearing', () => {
  it.each(['image', 'text'])('submits explicit nulls after removing the last %s and stays empty on reopen', async kind => {
    const blocks: any[] = kind === 'image'
      ? [{ type: 'image', props: { url: '/api/documents/view/saved-file', caption: 'Screenshot' } }]
      : [{ type: 'paragraph', content: [{ type: 'text', text: 'Legacy description', styles: {} }] }];
    const task: IProjectTemplateTask = {
      tenant: 'tenant', template_task_id: 'task', template_phase_id: 'phase', task_name: 'Copied task',
      ...serializeTaskDescriptions(blocks),
    };
    const onSave = vi.fn().mockResolvedValue(undefined);
    const props = {
      open: true, onClose: vi.fn(), onSave, task, statusMappings: [], priorities: [], users: [], taskTypes: [],
      taskAssignments: [], checklistItems: [], dependencies: [], allTasks: [],
    };
    const view = render(<TemplateTaskForm {...props} />);
    if (kind === 'image') expect(screen.getByAltText('Saved screenshot')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Remove description' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(onSave).toHaveBeenCalledOnce());
    const saved = onSave.mock.calls[0][0];
    expect(saved).toMatchObject({ description: null, description_rich_text: null });
    view.unmount();
    render(<TemplateTaskForm {...props} task={{ ...task, ...saved }} />);
    expect(screen.queryByAltText('Saved screenshot')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(2));
    expect(onSave.mock.calls[1][0]).toMatchObject({ description: null, description_rich_text: null });
    onSave.mockRejectedValueOnce(new Error('Save rejected'));
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    const failure = await screen.findByText('Failed to save task');
    expect(failure.closest('[data-form-error-summary]')).toBeTruthy();
  });
});
