/* @vitest-environment jsdom */
/** The external links of a task and of a project: what each section asks of the project link actions, and who may change them. */
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { toExternalSystemOptions } from '@alga-psa/types';
import { Dialog } from '@alga-psa/ui/components/Dialog';

const translate = vi.hoisted(() => () => ({ t: (key: string, fallback?: unknown) => (typeof fallback === 'string' ? fallback : key) }));
vi.mock('react-i18next', () => ({ useTranslation: translate }));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({ useTranslation: translate }));
const actions = vi.hoisted(() => ({
  getProjectExternalLinks: vi.fn(), getTaskExternalLinks: vi.fn(), addProjectExternalLink: vi.fn(), addTaskExternalLink: vi.fn(),
  updateProjectExternalLink: vi.fn(), removeProjectExternalLink: vi.fn(), listProjectExternalSystems: vi.fn(),
}));
vi.mock('../../actions/externalLinks/externalLinkActions', () => actions);
const checkPermissions = vi.hoisted(() => vi.fn());
vi.mock('@alga-psa/auth/actions', () => ({ checkCurrentUserPermissions: checkPermissions }));

import { ProjectExternalLinksFact, ProjectExternalLinksPanel, useProjectExternalLinks } from '../ProjectExternalLinks';
import { TaskExternalLinksSection } from '../TaskExternalLinksSection';

const link = (overrides: Record<string, unknown> = {}) => ({
  link_id: 'l1', entity_type: 'project_task', entity_id: 'task-1', project_id: 'p1', task_id: 'task-1', system: 'trello', external_id: 'nC8QJJoZ',
  external_parent_id: null, realm: null, url: null, title: null, relationship: 'mirror', actor: null, external_status: 'Doing',
  display: { label: 'Trello', icon: 'Kanban', href: 'https://trello.com/c/nC8QJJoZ' },
  ...overrides,
}) as any;
const onProject = (overrides: Record<string, unknown> = {}) => link({
  entity_type: 'project', entity_id: 'p1', task_id: null, external_id: 'dQHqCohZ',
  display: { label: 'Trello', icon: 'Kanban', href: 'https://trello.com/b/dQHqCohZ' }, ...overrides,
});
const element = (id: string) => document.getElementById(id)!;
const found = (id: string) => waitFor(() => { expect(element(id)).not.toBeNull(); return element(id); });

beforeAll(() => {
  Object.assign(Element.prototype, {
    hasPointerCapture: () => false, setPointerCapture: () => undefined, releasePointerCapture: () => undefined, scrollIntoView: () => undefined,
  });
});
beforeEach(() => {
  for (const action of Object.values(actions)) action.mockReset().mockResolvedValue([]);
  actions.listProjectExternalSystems.mockResolvedValue(toExternalSystemOptions([]));
  checkPermissions.mockReset().mockResolvedValue([{ resource: 'project', action: 'update', granted: true }]);
});

afterEach(cleanup);

async function add(prefix: string, key: string, { open = false } = {}) {
  const user = userEvent.setup();
  if (!open) await user.click(await found(`${prefix}-add-button`));
  await user.click(await found(`${prefix}-system`));
  await user.click(await screen.findByRole('option', { name: 'Trello' }));
  await user.type(element(`${prefix}-external-id`), key);
  await user.click(element(`${prefix}-dialog-save`));
}

describe('TaskExternalLinksSection', () => {
  it('adds a link to the task', async () => {
    render(<TaskExternalLinksSection taskId="task-1" />);
    await add('task-external-links', 'nC8QJJoZ');
    await waitFor(() => expect(actions.addTaskExternalLink).toHaveBeenCalledWith(expect.objectContaining({
      task_id: 'task-1', system: 'trello', external_id: 'nC8QJJoZ', relationship: 'reference',
    })));
    // The database keeps task links internal, so the choice is not offered.
    expect(actions.addTaskExternalLink.mock.calls[0][0]).not.toHaveProperty('portal_visible');
  });

  it('edits and removes a link, and reports the links on comments with those of the task', async () => {
    const onComment = link({ link_id: 'c1', entity_type: 'project_task_comment', entity_id: 'comment-1' });
    actions.getTaskExternalLinks.mockResolvedValue([link(), onComment]);
    const onLinksChanged = vi.fn();
    render(<TaskExternalLinksSection taskId="task-1" onLinksChanged={onLinksChanged} />);
    const user = userEvent.setup();
    await user.click(await found('task-external-links-actions-l1'));
    expect(onLinksChanged).toHaveBeenCalledWith([link(), onComment]);
    expect(element('task-external-links-row-c1')).toBeNull();
    await user.click(await found('task-external-links-edit-l1'));
    expect(await screen.findByText('Another record tracking the same work as this task.')).toBeInTheDocument();
    expect(element('task-external-links-visibility')).toBeNull();
    await user.type(await found('task-external-links-title'), 'Paint the roses');
    await user.click(element('task-external-links-dialog-save'));
    await waitFor(() => expect(actions.updateProjectExternalLink).toHaveBeenCalledWith('l1', expect.objectContaining({ title: 'Paint the roses' })));

    await user.click(await found('task-external-links-actions-l1'));
    await user.click(await found('task-external-links-remove-l1'));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('Remove this external link from the task?')).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(actions.removeProjectExternalLink).toHaveBeenCalledWith('l1'));
  });

  it.each([
    ['a read-only screen', true, true],
    ['a user who may not change projects', false, false],
  ])('only shows the links of %s', async (_case, disabled, granted) => {
    checkPermissions.mockResolvedValue([{ resource: 'project', action: 'update', granted }]);
    actions.getTaskExternalLinks.mockResolvedValue([link()]);
    render(<TaskExternalLinksSection taskId="task-1" disabled={disabled} />);
    await found('task-external-links-link-l1');
    if (!disabled) await waitFor(() => expect(checkPermissions).toHaveBeenCalledWith([{ resource: 'project', action: 'update' }]));
    for (const id of ['add-button', 'empty-add-button', 'actions-l1']) expect(element(`task-external-links-${id}`)).toBeNull();
  });
});

// Browsers keep the submit of a form in a form from React and reload the page; jsdom does not, so the place is what is checked.
it('opens the link dialog of a task outside the form of the task', async () => {
  const onTask = vi.fn();
  render(
    <Dialog id="task" isOpen onClose={() => undefined} title="Task">
      <form id="task-form" onSubmit={onTask}><TaskExternalLinksSection taskId="task-1" /></form>
    </Dialog>,
  );
  await userEvent.setup().click(await found('task-external-links-add-button'));
  expect((await found('task-external-links-form')).parentElement!.closest('form')).toBeNull();
  await add('task-external-links', 'nC8QJJoZ', { open: true });
  await waitFor(() => expect(actions.addTaskExternalLink).toHaveBeenCalled());
  expect(onTask).not.toHaveBeenCalled();
});

describe('ProjectExternalLinksPanel', () => {
  it('adds a link to the project, at the address of a project', async () => {
    const onLinksChanged = vi.fn();
    render(<ProjectExternalLinksPanel projectId="p1" onLinksChanged={onLinksChanged} readOnly={false} />);
    await found('project-external-links-add-button');
    actions.getProjectExternalLinks.mockResolvedValue([onProject()]);
    await add('project-external-links', 'dQHqCohZ');
    await waitFor(() => expect(actions.addProjectExternalLink).toHaveBeenCalledWith(expect.objectContaining({
      project_id: 'p1', system: 'trello', external_id: 'dQHqCohZ',
    })));
    await waitFor(() => expect(onLinksChanged).toHaveBeenLastCalledWith([onProject()]));
  });

  it.each([
    ['a frozen project', true, true],
    ['a user who may not change projects', false, false],
  ])('only shows the links of %s', async (_case, readOnly, granted) => {
    checkPermissions.mockResolvedValue([{ resource: 'project', action: 'update', granted }]);
    actions.getProjectExternalLinks.mockResolvedValue([onProject()]);
    render(<ProjectExternalLinksPanel projectId="p1" onLinksChanged={() => undefined} readOnly={readOnly} />);
    await found('project-external-links-link-l1');
    expect(element('project-external-links-add-button')).toBeNull();
    expect(element('project-external-links-actions-l1')).toBeNull();
  });
});

describe('the external links under the project title', () => {
  function Facts({ enabled = true }: { enabled?: boolean }) {
    const [links] = useProjectExternalLinks('p1', enabled);
    return <ProjectExternalLinksFact links={links} />;
  }

  it('shows three chips and counts the rest', async () => {
    actions.getProjectExternalLinks.mockResolvedValue(['l1', 'l2', 'l3', 'l4'].map((link_id) => onProject({ link_id })));
    render(<Facts />);
    expect(await found('project-external-link-l1')).toHaveAttribute('href', 'https://trello.com/b/dQHqCohZ');
    expect(element('project-external-link-l3')).not.toBeNull();
    expect(element('project-external-link-l4')).toBeNull();
    expect(element('project-external-link-more')).toHaveTextContent('+1');
  });

  it('asks for nothing where the screen does not offer links', () => {
    const { container } = render(<Facts enabled={false} />);
    expect(actions.getProjectExternalLinks).not.toHaveBeenCalled();
    expect(container).toBeEmptyDOMElement();
  });
});
