/* @vitest-environment jsdom */

/**
 * A page whose server component already loaded the tags and the caller's tag
 * permissions (the MSP ticket list) hands them to the provider rather than
 * letting the first consumer spend `getAllTags` + `checkTagPermissions` on
 * mount. The offer is made during render because the first thing to ask is
 * usually a child, whose effects run before the page's own.
 *
 * Every other screen keeps fetching on first use, and a refetch after a tag
 * edit still goes to the server.
 */

import React from 'react';
import { act, render, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ITag } from '@alga-psa/types';

const actions = vi.hoisted(() => ({
  getAllTags: vi.fn(async () => [] as ITag[]),
  checkTagPermissions: vi.fn(async () => ({
    canAddExisting: false,
    canCreateNew: false,
    canEditColors: false,
    canEditText: false,
    canDelete: false,
    canDeleteAll: false,
    canDeleteDefinition: false,
    resolverGoverned: false,
  })),
  updateTagColor: vi.fn(),
  updateTagText: vi.fn(),
  deleteAllTagsByText: vi.fn(),
  isTagActionError: () => false,
}));
vi.mock('../actions', () => actions);

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

const { TagProvider, useTags } = await import('./TagContext');
const { useSeedTags } = await import('../hooks/useSeedTags');
const { useTagPermissions } = await import('../hooks/useTagPermissions');

const SEEDED_TAGS = [
  { tag_id: 'tag-1', tag_text: 'VIP', tagged_id: 't-1', tagged_type: 'ticket' },
] as unknown as ITag[];

const SEEDED_PERMISSIONS = {
  canAddExisting: true,
  canCreateNew: true,
  canEditColors: true,
  canEditText: true,
  canDelete: true,
  canDeleteAll: true,
  canDeleteDefinition: true,
  resolverGoverned: false,
};

/** Stands in for a row's TagManager: a child that asks for tags on mount. */
function TagConsumer({ onContext }: { onContext: (context: ReturnType<typeof useTags>) => void }) {
  const context = useTags();
  onContext(context);
  return <span data-testid="tag-count">{context.tags.length}</span>;
}

/** Stands in for the ticket list: offers the server's data, then asks for permissions. */
function SeedingPage({
  seed,
  onContext,
}: {
  seed: boolean;
  onContext: (context: ReturnType<typeof useTags>) => void;
}) {
  useSeedTags(seed ? SEEDED_TAGS : null, seed ? { ticket: SEEDED_PERMISSIONS } : undefined);
  useTagPermissions(['ticket']);
  return <TagConsumer onContext={onContext} />;
}

function renderPage(seed: boolean) {
  let context: ReturnType<typeof useTags> | null = null;
  const view = render(
    <TagProvider>
      <SeedingPage seed={seed} onContext={(value) => { context = value; }} />
    </TagProvider>,
  );
  return { view, getContext: () => context! };
}

describe('TagProvider seeded by the page', () => {
  beforeEach(() => {
    actions.getAllTags.mockClear();
    actions.checkTagPermissions.mockClear();
    actions.getAllTags.mockResolvedValue([]);
  });

  it('skips getAllTags and checkTagPermissions when the page offers both', async () => {
    const { view, getContext } = renderPage(true);

    await waitFor(() => expect(view.getByTestId('tag-count').textContent).toBe('1'));
    expect(actions.getAllTags).not.toHaveBeenCalled();
    expect(actions.checkTagPermissions).not.toHaveBeenCalled();
    await waitFor(() => expect(getContext().permissions.ticket).toEqual(SEEDED_PERMISSIONS));
  });

  it('fetches both when the page offers nothing', async () => {
    renderPage(false);

    await waitFor(() => expect(actions.getAllTags).toHaveBeenCalled());
    await waitFor(() => expect(actions.checkTagPermissions).toHaveBeenCalledWith('ticket'));
  });

  it('refetches from the server on demand after the seed has been used', async () => {
    const edited = [
      { tag_id: 'tag-1', tag_text: 'Renamed', tagged_id: 't-1', tagged_type: 'ticket' },
    ] as unknown as ITag[];
    const { view, getContext } = renderPage(true);
    await waitFor(() => expect(view.getByTestId('tag-count').textContent).toBe('1'));

    actions.getAllTags.mockResolvedValue(edited);
    // The provider debounces refetches to one a second; a tag edit a moment
    // later must still reach the server.
    const realNow = Date.now;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => realNow.call(Date) + 2000);
    await act(async () => {
      await getContext().refetchTags();
    });
    clock.mockRestore();

    expect(actions.getAllTags).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(getContext().tags[0].tag_text).toBe('Renamed'));
  });
});
