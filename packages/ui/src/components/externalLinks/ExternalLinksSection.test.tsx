/** @vitest-environment jsdom */
import React from 'react';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import '@testing-library/jest-dom/vitest';
import { toExternalSystemOptions } from '@alga-psa/types';
import { ExternalLinkChips, ExternalLinksSection, type ExternalLinkItem } from './index';

vi.mock('../../lib/i18n/client', () => ({
  useTranslation: () => ({ t: (key: string, fallback?: unknown) => (typeof fallback === 'string' ? fallback : key) }),
}));

const SITE = 'acme.atlassian.net';
const link = (overrides: Partial<ExternalLinkItem> = {}): ExternalLinkItem => ({
  link_id: 'l1', entity_type: 'project_task', system: 'jira', external_id: 'OPS-42', realm: SITE, url: null, title: 'Paint the roses',
  relationship: 'mirror', external_status: 'To Do', actor: null, portal_visible: false,
  display: { label: 'Jira', icon: 'Kanban', href: `https://${SITE}/browse/OPS-42` },
  ...overrides,
});

const source = {
  list: vi.fn(), add: vi.fn(), update: vi.fn(), remove: vi.fn(),
  listSystems: vi.fn(async () => toExternalSystemOptions([])),
};
const copy = {
  relationshipDescription: { origin: 'It came from here.', mirror: 'It is tracked there too.', reference: 'It is about this.' },
  originExistsHint: 'One origin only.',
  removeMessage: 'Remove it from the record?',
  visibilityHelp: 'Clients will see it.',
};
const element = (id: string) => document.getElementById(id)!;
const found = (id: string) => waitFor(() => {
  expect(element(id)).not.toBeNull();
  return element(id);
});

function show(entityType: 'ticket' | 'project' | 'project_task', props: Partial<React.ComponentProps<typeof ExternalLinksSection>> = {}) {
  render(<ExternalLinksSection id="links" entityType={entityType} entityId="r1" dataSource={source} copy={copy} {...props} />);
  return userEvent.setup();
}
async function choose(user: ReturnType<typeof userEvent.setup>, select: string, option: string) {
  await user.click(await found(select));
  await user.click(await screen.findByRole('option', { name: option }));
}

// Radix menus and selects ask for these, which jsdom lacks.
beforeAll(() => {
  Object.assign(Element.prototype, {
    hasPointerCapture: () => false, setPointerCapture: () => undefined, releasePointerCapture: () => undefined, scrollIntoView: () => undefined,
  });
});

beforeEach(() => {
  for (const call of [source.list, source.add, source.update, source.remove]) call.mockReset().mockResolvedValue([]);
});

describe('ExternalLinksSection', () => {
  it('lists the links of its own level and passes every link on', async () => {
    const onComment = link({ link_id: 'c1', entity_type: 'project_task_comment', external_id: 'OPS-42-1', title: 'A comment' });
    source.list.mockResolvedValue([link(), onComment]);
    const onLinksChanged = vi.fn();
    show('project_task', { onLinksChanged });
    const anchor = await found('links-link-l1');
    expect(anchor).toHaveAttribute('href', `https://${SITE}/browse/OPS-42`);
    expect(anchor).toHaveAttribute('target', '_blank');
    expect(anchor).toHaveAttribute('rel', 'noopener noreferrer');
    expect(screen.queryByText('A comment')).not.toBeInTheDocument();
    expect(onLinksChanged).toHaveBeenCalledWith([link(), onComment]);
  });

  it('previews and adds a project link at the project address, without a client portal choice', async () => {
    const user = show('project');
    await user.click(element('links-add-button'));
    await waitFor(() => expect(source.listSystems).toHaveBeenCalled());
    await choose(user, 'links-system', 'Trello');
    await user.type(element('links-external-id'), 'dQHqCohZ');
    expect(await screen.findByText('https://trello.com/b/dQHqCohZ')).toBeInTheDocument();
    expect(screen.getByText('It is about this.')).toBeInTheDocument();
    expect(element('links-visibility')).toBeNull();
    await user.click(await found('links-dialog-save'));
    await waitFor(() => expect(source.add).toHaveBeenCalledWith({
      system: 'trello', external_id: 'dQHqCohZ', realm: null, url: null, title: null, relationship: 'reference', actor: null,
    }));
  });

  it('shares a link with the client portal when the record offers it', async () => {
    source.list.mockResolvedValue([link({ entity_type: 'ticket' })]);
    const user = show('ticket', { allowPortalVisibility: true });
    expect(await screen.findByText('Internal only')).toBeInTheDocument();
    await user.click(element('links-actions-l1'));
    await user.click(await found('links-edit-l1'));
    await choose(user, 'links-visibility', 'Visible in client portal');
    expect(screen.getByText('Clients will see it.')).toBeInTheDocument();
    await user.click(await found('links-dialog-save'));
    await waitFor(() => expect(source.update).toHaveBeenCalledWith('l1', expect.objectContaining({ portal_visible: true, relationship: 'mirror' })));
  });

  it('keeps an update free of visibility when the record does not offer it', async () => {
    source.list.mockResolvedValue([link({ entity_type: 'project', url: `https://${SITE}/jira/software/projects/OPS` })]);
    const user = show('project');
    await user.click(await found('links-actions-l1'));
    await user.click(await found('links-edit-l1'));
    await user.click(await found('links-dialog-save'));
    await waitFor(() => expect(source.update).toHaveBeenCalled());
    expect(source.update.mock.calls[0][1]).not.toHaveProperty('portal_visible');
    expect(screen.queryByText('Internal only')).not.toBeInTheDocument();
  });

  it('removes a link after asking, and loads the list again', async () => {
    source.list.mockResolvedValueOnce([link()]);
    const user = show('project_task');
    await user.click(await found('links-actions-l1'));
    await user.click(await found('links-remove-l1'));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('Remove it from the record?')).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(source.remove).toHaveBeenCalledWith('l1'));
    expect(await screen.findByText('No external links')).toBeInTheDocument();
  });

  it('names what is missing under its field, and asks for an address only once the record is named', async () => {
    source.listSystems.mockResolvedValueOnce(toExternalSystemOptions([
      { tenant: 't', key: 'custom:acme', label: 'Acme', url_template: null } as never,
    ]));
    const user = show('project_task');
    const errors = () => Array.from(document.querySelectorAll('[data-field-error]')).map((error) => error.textContent);
    await user.click(element('links-add-button'));
    expect(errors()).toEqual([]);
    expect(element('links-dialog-save')).toHaveTextContent('Add link');
    await user.click(element('links-dialog-save'));
    expect(errors()).toEqual(['Choose an external system.', 'External ID is required']);

    await choose(user, 'links-system', 'Acme');
    await user.type(element('links-external-id'), '7');
    await user.click(element('links-dialog-save'));
    expect(errors()).toEqual(['A URL is required for systems without a URL template.']);
    expect(source.add).not.toHaveBeenCalled();

    await user.type(element('links-url'), 'https://acme.example/7');
    await user.click(element('links-dialog-save'));
    await waitFor(() => expect(source.add).toHaveBeenCalledWith(expect.objectContaining({ external_id: '7', url: 'https://acme.example/7' })));
  });

  it('keeps the dialog and its values when the save is refused, and says why', async () => {
    source.list.mockResolvedValue([link()]);
    source.update.mockResolvedValueOnce({ actionError: 'That external record is already linked' });
    const user = show('project_task');
    await user.click(await found('links-actions-l1'));
    await user.click(await found('links-edit-l1'));
    await user.type(await found('links-title'), '!');
    await user.click(element('links-dialog-save'));
    expect(await screen.findByRole('alert')).toHaveTextContent('That external record is already linked');
    expect(element('links-title')).toHaveValue('Paint the roses!');
    expect(source.list).toHaveBeenCalledTimes(1);

    await user.click(element('links-dialog-save'));
    await waitFor(() => expect(element('links-form')).toBeNull());
    expect(source.update).toHaveBeenCalledTimes(2);
  });

  it('only shows the links when disabled', async () => {
    source.list.mockResolvedValue([link()]);
    show('project_task', { disabled: true });
    await found('links-link-l1');
    for (const id of ['links-add-button', 'links-empty-add-button', 'links-actions-l1']) expect(element(id)).toBeNull();
  });

  it('does not submit the form it sits in', async () => {
    source.list.mockResolvedValue([link()]);
    const outer = vi.fn((event: React.FormEvent) => event.preventDefault());
    render(
      <form onSubmit={outer}>
        <ExternalLinksSection id="links" entityType="project_task" entityId="r1" dataSource={source} copy={copy} />
      </form>,
    );
    const user = userEvent.setup();
    await user.click(await found('links-actions-l1'));
    await user.click(await found('links-edit-l1'));
    fireEvent.submit(await found('links-form'));
    await waitFor(() => expect(source.update).toHaveBeenCalled());
    expect(outer).not.toHaveBeenCalled();
  });
});

describe('ExternalLinkChips', () => {
  it('shows the first links and counts the rest, without acting on the card around them', async () => {
    const onCard = vi.fn();
    render(
      <div onClick={onCard}>
        <ExternalLinkChips id="chips" max={1} links={[link(), link({ link_id: 'l2', external_id: 'OPS-43' }), link({ link_id: 'l3', external_id: 'OPS-44' })]} />
      </div>,
    );
    const chip = element('chips-l1');
    expect(chip).toHaveTextContent(/Jira · .*OPS-42.*To Do/);
    expect(chip).toHaveAttribute('target', '_blank');
    expect(chip).toHaveAttribute('rel', 'noopener noreferrer');
    expect(chip).toHaveAttribute('draggable', 'false');
    chip.addEventListener('click', (event) => event.preventDefault());
    await userEvent.setup().click(chip);
    expect(onCard).not.toHaveBeenCalled();
    expect(element('chips-l2')).toBeNull();
    expect(element('chips-more')).toHaveTextContent('+2');
  });

  it('keeps the key apart from what may be cut, and leaves the site to the title when short', () => {
    const { rerender } = render(<ExternalLinkChips id="chips" max={1} links={[link()]} />);
    expect(element('chips-l1')).toHaveTextContent(`Jira · ${SITE}/OPS-42`);
    expect(within(element('chips-l1')).getByText('OPS-42')).toBeInTheDocument();
    rerender(<ExternalLinkChips id="chips" max={1} links={[link()]} short />);
    expect(element('chips-l1')).toHaveTextContent('Jira · OPS-42');
    expect(element('chips-l1')).not.toHaveTextContent(SITE);
    expect(element('chips-l1').title).toContain(`${SITE}/OPS-42`);
  });

  it('shows a record without an address as text, and nothing without links', () => {
    const { container, rerender } = render(<ExternalLinkChips id="chips" max={1} links={[link({ display: { label: 'Jira', icon: 'Kanban', href: null } })]} />);
    expect(element('chips-l1').tagName).toBe('SPAN');
    rerender(<ExternalLinkChips id="chips" max={1} links={[]} />);
    expect(container).toBeEmptyDOMElement();
  });
});
