/**
 * @vitest-environment jsdom
 *
 * TagManager's existing-only behaviour (no "+" once every tag is applied, the empty state, no last-use "delete the
 * definition" prompt) belongs to the one server signal `resolverGoverned`, not to a missing `canCreateNew`: an
 * ordinary MSP user without tag:create keeps today's tagging. Until permissions load, nothing is writable.
 */
import '@testing-library/jest-dom/vitest';
import React, { useCallback, useRef, useState } from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ITag } from '@alga-psa/types';

const hoisted = vi.hoisted(() => ({
  createTag: vi.fn(),
  deleteTag: vi.fn(async () => undefined),
  getTagMappingUsageCount: vi.fn(),
  getAllTags: vi.fn(async () => []),
  findAllTagsByType: vi.fn(async () => [] as any[]),
  handleError: vi.fn(),
  context: null as any,
  confirmOpen: vi.fn(),
}));

vi.mock('../actions', () => ({
  createTag: hoisted.createTag,
  deleteTag: hoisted.deleteTag,
  getAllTags: hoisted.getAllTags,
  findAllTagsByType: hoisted.findAllTagsByType,
  getTagMappingUsageCount: hoisted.getTagMappingUsageCount,
  isTagActionError: (value: unknown) =>
    Boolean(value && typeof value === 'object' && 'actionError' in (value as object)),
}));
vi.mock('../context/TagContext', () => ({ useTags: () => hoisted.context }));
vi.mock('@alga-psa/ui', () => ({ handleError: hoisted.handleError }));
vi.mock('react-hot-toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@alga-psa/ui/components/ConfirmationDialog', () => ({
  ConfirmationDialog: ({ isOpen }: { isOpen: boolean }) => { hoisted.confirmOpen(isOpen); return isOpen ? <div>last-usage-dialog</div> : null; },
}));
vi.mock('@alga-psa/ui/components/tags', () => ({
  TagList: ({ tags, onRemoveTag }: { tags: ITag[]; onRemoveTag?: (id: string) => void }) => (
    <ul>
      {tags.map(tag => (
        <li key={tag.tag_id}>
          {tag.tag_text}
          {onRemoveTag && <button type="button" onClick={() => onRemoveTag(tag.tag_id)}>remove-{tag.tag_text}</button>}
        </li>
      ))}
    </ul>
  ),
  TagInput: ({ existingTags, onOpen }: { existingTags: ITag[]; onOpen?: () => void }) => (
    <div data-testid="picker"><button type="button" onClick={() => onOpen?.()}>open-picker</button>{existingTags.map(t => <span key={t.tag_id}>offer-{t.tag_text}</span>)}</div>
  ),
  TagInputInline: ({ existingTags, onOpen }: { existingTags: ITag[]; onOpen?: () => void }) => (
    <div data-testid="picker"><button type="button" onClick={() => onOpen?.()}>open-picker</button>{existingTags.map(t => <span key={t.tag_id}>offer-{t.tag_text}</span>)}</div>
  ),
}));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

import { TagManager, type SharedTagChoices } from './TagManager';

const BASE = { canAddExisting: true, canCreateNew: false, canEditColors: false, canEditText: false, canDelete: true, canDeleteAll: false };
const SEAT = { ...BASE, canDeleteDefinition: false, resolverGoverned: true };
const MSP_NO_CREATE = { ...BASE, canEditColors: true, canEditText: true, canDeleteDefinition: true, resolverGoverned: false };

const mapping = (id: string, text: string): ITag =>
  ({ tag_id: id, tag_text: text, tagged_id: 'task-1', tagged_type: 'project_task' }) as ITag;
const definition = (id: string, text: string): ITag =>
  ({ tag_id: id, tag_text: text, tagged_id: '', tagged_type: 'project_task' }) as ITag;

function setContext(options: { tags?: ITag[]; loaded?: boolean; perms?: unknown }) {
  hoisted.context = {
    tags: options.tags ?? [],
    tagsLoaded: options.loaded ?? true,
    getPermissions: vi.fn(async () => options.perms),
    refetchTags: vi.fn(),
  };
}

const EMPTY = 'No project-task tags available';
const renderManager = (initialTags: ITag[], permissions?: object) =>
  render(
    <TagManager
      id="t"
      entityId="task-1"
      entityType="project_task"
      initialTags={initialTags}
      useInlineInput
      emptyChoicesMessage={EMPTY}
      permissions={permissions as any}
    />
  );

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('TagManager existing-only behaviour keys on resolverGoverned', () => {
  it('an MSP user without tag:create keeps "+" when every tag is applied and never sees the empty state', async () => {
    setContext({ tags: [mapping('m1', 'blocked')], perms: MSP_NO_CREATE });
    renderManager([mapping('m1', 'blocked')]);
    expect(await screen.findByTestId('picker')).toBeInTheDocument();
    expect(screen.queryByText(EMPTY)).not.toBeInTheDocument();
  });

  it('an MSP user without tag:create keeps "+" and no empty state when there are no tags at all', async () => {
    setContext({ tags: [], perms: MSP_NO_CREATE });
    renderManager([]);
    expect(await screen.findByTestId('picker')).toBeInTheDocument();
    expect(screen.queryByText(EMPTY)).not.toBeInTheDocument();
  });

  it('an MSP user is still asked about deleting a definition when removing its last use', async () => {
    setContext({ tags: [mapping('m1', 'blocked')], perms: MSP_NO_CREATE });
    hoisted.getTagMappingUsageCount.mockResolvedValue({ tagId: 'd1', tagText: 'blocked', usageCount: 1 });
    renderManager([mapping('m1', 'blocked')], MSP_NO_CREATE);
    fireEvent.click(await screen.findByText('remove-blocked'));
    expect(await screen.findByText('last-usage-dialog')).toBeInTheDocument();
    expect(hoisted.deleteTag).not.toHaveBeenCalled();
  });

  it('a seat gets no "+" once every visible tag is applied', async () => {
    hoisted.findAllTagsByType.mockResolvedValue([definition('d1', 'blocked')]);
    setContext({ perms: SEAT });
    renderManager([mapping('m1', 'blocked')], SEAT);
    await waitFor(() => expect(hoisted.findAllTagsByType).toHaveBeenCalledWith('project_task'));
    await waitFor(() => expect(screen.queryByTestId('picker')).not.toBeInTheDocument());
    expect(screen.queryByText(EMPTY)).not.toBeInTheDocument();
    expect(screen.getByText('remove-blocked')).toBeInTheDocument();
  });

  it('a seat gets no "+" while its choices are still loading', async () => {
    let resolveChoices: (choices: ITag[]) => void = () => undefined;
    hoisted.findAllTagsByType.mockImplementation(() => new Promise<ITag[]>(resolve => { resolveChoices = resolve; }));
    setContext({ perms: SEAT });
    renderManager([mapping('m1', 'blocked')], SEAT);
    await waitFor(() => expect(hoisted.findAllTagsByType).toHaveBeenCalledWith('project_task'));
    expect(screen.getByText('remove-blocked')).toBeInTheDocument();
    expect(screen.queryByTestId('picker')).not.toBeInTheDocument();
    expect(screen.queryByText(EMPTY)).not.toBeInTheDocument();
    resolveChoices([definition('d1', 'blocked'), definition('d2', 'urgent')]);
    expect(await screen.findByText('offer-urgent')).toBeInTheDocument();
  });

  it('a seat with nothing to pick or remove sees the empty state', async () => {
    hoisted.findAllTagsByType.mockResolvedValue([]);
    setContext({ perms: SEAT });
    renderManager([], SEAT);
    expect(await screen.findByText(EMPTY)).toBeInTheDocument();
    expect(screen.queryByTestId('picker')).not.toBeInTheDocument();
  });

  it('a seat removing a last use is not asked to delete the definition, and is still offered it afterwards', async () => {
    hoisted.getTagMappingUsageCount.mockResolvedValue({ tagId: 'd1', tagText: 'blocked', usageCount: 1 });
    // Before the removal the seat sees the definition through its mapping; afterwards it has no use left.
    hoisted.findAllTagsByType.mockResolvedValue([definition('d1', 'blocked')]);
    setContext({ perms: SEAT });
    renderManager([mapping('m1', 'blocked')], SEAT);
    fireEvent.click(await screen.findByText('remove-blocked'));
    await waitFor(() => expect(hoisted.deleteTag).toHaveBeenCalledWith('m1', false));
    expect(screen.queryByText('last-usage-dialog')).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByText('offer-blocked')).toBeInTheDocument());
  });

  it('a seat is offered a definition the global mapping list no longer carries', async () => {
    // The context's list is built from mappings and has dropped the zero-use definition; the seat's choices have not.
    hoisted.findAllTagsByType.mockResolvedValue([definition('d1', 'blocked')]);
    setContext({ tags: [], perms: SEAT });
    renderManager([], SEAT);
    expect(await screen.findByText('offer-blocked')).toBeInTheDocument();
  });
});

describe('TagManager before permissions load', () => {
  it('offers no write affordance while the permission check has not settled', async () => {
    hoisted.context = { tags: [], tagsLoaded: false, getPermissions: vi.fn(() => new Promise(() => undefined)), refetchTags: vi.fn() };
    renderManager([mapping('m1', 'blocked')]);
    expect(screen.getByText('blocked')).toBeInTheDocument();
    expect(screen.queryByTestId('picker')).not.toBeInTheDocument();
    expect(screen.queryByText('remove-blocked')).not.toBeInTheDocument();
    expect(screen.queryByText(EMPTY)).not.toBeInTheDocument();
  });

  it('stays non-writable when the permission check fails', async () => {
    hoisted.context = { tags: [], tagsLoaded: true, getPermissions: vi.fn(async () => { throw new Error('boom'); }), refetchTags: vi.fn() };
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    renderManager([mapping('m1', 'blocked')]);
    await waitFor(() => expect(spy).toHaveBeenCalled());
    expect(screen.queryByTestId('picker')).not.toBeInTheDocument();
    expect(screen.queryByText('remove-blocked')).not.toBeInTheDocument();
    spy.mockRestore();
  });
});

/**
 * Mirrors clients' useListTagChoices (one lazy, screen-scoped catalog fetched through findAllTagsByType; invalidate
 * refetches a catalog that had been requested, keeping the old list until the new one lands).
 */
function useCatalog(): SharedTagChoices {
  const [tags, setTags] = useState<ITag[] | null>(null);
  const status = useRef<'idle' | 'loading' | 'loaded'>('idle');
  const version = useRef(0);
  const load = useCallback(() => {
    if (status.current !== 'idle') return;
    status.current = 'loading';
    const v = version.current;
    void (hoisted.findAllTagsByType as any)('project_task').then((r: ITag[]) => {
      if (v !== version.current) return;
      setTags(r);
      status.current = 'loaded';
    });
  }, []);
  const invalidate = useCallback(() => {
    if (status.current === 'idle') return;
    version.current++;
    status.current = 'idle';
    load();
  }, [load]);
  return { tags, load, invalidate };
}

const SharedRow: React.FC<{ initialTags: ITag[]; permissions: object }> = ({ initialTags, permissions }) => {
  const sharedChoices = useCatalog();
  return (
    <TagManager
      id="t"
      entityId="task-1"
      entityType="project_task"
      initialTags={initialTags}
      useInlineInput
      emptyChoicesMessage={EMPTY}
      permissions={permissions as any}
      sharedChoices={sharedChoices}
    />
  );
};
const renderShared = (initialTags: ITag[], permissions: object) =>
  render(<SharedRow initialTags={initialTags} permissions={permissions} />);

describe('TagManager seat with a screen-shared catalog keeps main\'s choices and gating', () => {
  beforeEach(() => {
    // clearAllMocks keeps implementations: do not let one case's pending fetch leak into the next.
    hoisted.findAllTagsByType.mockReset();
    hoisted.findAllTagsByType.mockResolvedValue([]);
  });

  it('offers the visible unapplied definitions, and only once they have loaded', async () => {
    let resolveChoices: (choices: ITag[]) => void = () => undefined;
    hoisted.findAllTagsByType.mockImplementation(() => new Promise<ITag[]>(resolve => { resolveChoices = resolve; }));
    setContext({ perms: SEAT });
    renderShared([mapping('m1', 'blocked')], SEAT);
    await waitFor(() => expect(hoisted.findAllTagsByType).toHaveBeenCalledWith('project_task'));
    expect(screen.getByText('remove-blocked')).toBeInTheDocument();
    expect(screen.queryByTestId('picker')).not.toBeInTheDocument();
    resolveChoices([definition('d1', 'blocked'), definition('d2', 'urgent')]);
    expect(await screen.findByText('offer-urgent')).toBeInTheDocument();
    expect(hoisted.findAllTagsByType).toHaveBeenCalledTimes(1);
  });

  it('shows no "+" when every visible tag is applied, and applied tags stay removable', async () => {
    hoisted.findAllTagsByType.mockResolvedValue([definition('d1', 'blocked')]);
    setContext({ perms: SEAT });
    renderShared([mapping('m1', 'blocked')], SEAT);
    await waitFor(() => expect(hoisted.findAllTagsByType).toHaveBeenCalled());
    await new Promise(r => setTimeout(r, 20));
    expect(screen.queryByTestId('picker')).not.toBeInTheDocument();
    expect(screen.getByText('remove-blocked')).toBeInTheDocument();
  });

  it('shows the empty state and no picker when there is nothing to pick or remove', async () => {
    hoisted.findAllTagsByType.mockResolvedValue([]);
    setContext({ perms: SEAT });
    renderShared([], SEAT);
    expect(await screen.findByText(EMPTY)).toBeInTheDocument();
    expect(screen.queryByTestId('picker')).not.toBeInTheDocument();
  });

  it('offers a definition again after its last use is removed (the catalog is refetched)', async () => {
    hoisted.getTagMappingUsageCount.mockResolvedValue({ tagId: 'd1', tagText: 'blocked', usageCount: 1 });
    hoisted.findAllTagsByType
      .mockResolvedValueOnce([definition('d1', 'blocked')])
      .mockResolvedValue([definition('d1', 'blocked'), definition('d2', 'urgent')]);
    setContext({ perms: SEAT });
    renderShared([mapping('m1', 'blocked')], SEAT);
    await waitFor(() => expect(hoisted.findAllTagsByType).toHaveBeenCalledTimes(1));
    fireEvent.click(await screen.findByText('remove-blocked'));
    await waitFor(() => expect(hoisted.deleteTag).toHaveBeenCalledWith('m1', false));
    await waitFor(() => expect(hoisted.findAllTagsByType).toHaveBeenCalledTimes(2));
    expect(await screen.findByText('offer-blocked')).toBeInTheDocument();
  });

  it('two seat rows on one screen share a single eager request, and both are offered the definition after a last-use removal', async () => {
    hoisted.getTagMappingUsageCount.mockResolvedValue({ tagId: 'd1', tagText: 'blocked', usageCount: 1 });
    hoisted.findAllTagsByType
      .mockResolvedValueOnce([definition('d1', 'blocked')])
      .mockResolvedValue([definition('d1', 'blocked'), definition('d2', 'urgent')]);
    setContext({ perms: SEAT });
    const Screen: React.FC = () => {
      const sharedChoices = useCatalog();
      return (
        <>
          <TagManager id="a" entityId="task-1" entityType="project_task" initialTags={[mapping('m1', 'blocked')]}
            useInlineInput emptyChoicesMessage={EMPTY} permissions={SEAT as any} sharedChoices={sharedChoices} />
          <TagManager id="b" entityId="task-2" entityType="project_task" initialTags={[]}
            useInlineInput emptyChoicesMessage={EMPTY} permissions={SEAT as any} sharedChoices={sharedChoices} />
        </>
      );
    };
    render(<Screen />);
    // Row b has nothing applied, so it is offered the one visible definition; both rows loaded off one request.
    expect(await screen.findByText('offer-blocked')).toBeInTheDocument();
    expect(hoisted.findAllTagsByType).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByText('remove-blocked'));
    await waitFor(() => expect(hoisted.findAllTagsByType).toHaveBeenCalledTimes(2));
    // The other row (which did not remove anything) sees the refreshed catalog too.
    expect(await screen.findAllByText('offer-urgent')).toHaveLength(2);
    expect(hoisted.findAllTagsByType).toHaveBeenCalledTimes(2);
  });

  it('control: a non-governed caller loads the catalog lazily on picker open, with no fetch on mount', async () => {
    hoisted.findAllTagsByType.mockResolvedValue([definition('d2', 'urgent')]);
    setContext({ perms: MSP_NO_CREATE });
    renderShared([mapping('m1', 'blocked')], MSP_NO_CREATE);
    expect(await screen.findByTestId('picker')).toBeInTheDocument();
    await new Promise(r => setTimeout(r, 20));
    expect(hoisted.findAllTagsByType).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('open-picker'));
    expect(await screen.findByText('offer-urgent')).toBeInTheDocument();
    expect(hoisted.findAllTagsByType).toHaveBeenCalledTimes(1);
  });
});
