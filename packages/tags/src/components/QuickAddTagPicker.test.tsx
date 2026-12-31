// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ITag } from '@alga-psa/types';

const hoisted = vi.hoisted(() => ({
  getAllTags: vi.fn(),
}));

vi.mock('../actions', () => ({
  getAllTags: hoisted.getAllTags,
  updateTagColor: vi.fn(),
  updateTagText: vi.fn(),
  deleteAllTagsByText: vi.fn(),
  checkTagPermissions: vi.fn(),
  isTagActionError: (value: unknown) => Boolean(value && typeof value === 'object' && ('permissionError' in value || 'message' in value)),
}));

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({
    t: (_key: string, opts?: { defaultValue?: string }) => opts?.defaultValue ?? _key,
  }),
}));

import { TagProvider } from '../context/TagContext';
import { QuickAddTagPicker } from './QuickAddTagPicker';

const sampleTags: ITag[] = [
  {
    tag_id: 't-1',
    tag_text: 'VIP',
    tagged_type: 'contact',
    tagged_id: 'c-1',
    tenant: 'ten-1',
    background_color: '#fee2e2',
    text_color: '#991b1b',
    created_at: '2026-01-01',
    updated_at: '2026-01-01',
  } as ITag,
];

describe('QuickAddTagPicker (W4)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    hoisted.getAllTags.mockResolvedValue(sampleTags);
  });

  afterEach(() => {
    cleanup();
  });

  it('skips getAllTags while skipAutoLoad is true and uses initialTags for suggestions without fetching', async () => {
    const { rerender } = render(
      <TagProvider>
        <QuickAddTagPicker
          entityType="contact"
          pendingTags={[]}
          onPendingTagsChange={vi.fn()}
          skipAutoLoad={true}
          initialTags={undefined}
        />
      </TagProvider>,
    );

    await new Promise((r) => setTimeout(r, 20));
    expect(hoisted.getAllTags).not.toHaveBeenCalled();

    rerender(
      <TagProvider>
        <QuickAddTagPicker
          entityType="contact"
          pendingTags={[]}
          onPendingTagsChange={vi.fn()}
          skipAutoLoad={false}
          initialTags={sampleTags}
        />
      </TagProvider>,
    );

    await new Promise((r) => setTimeout(r, 20));
    expect(hoisted.getAllTags).not.toHaveBeenCalled();

    // Open input and verify autocomplete suggestion comes from initialTags
    fireEvent.click(document.getElementById('quick-add-tag-picker-add-button')!);
    fireEvent.change(document.getElementById('quick-add-tag-picker-input')!, { target: { value: 'vi' } });
    expect(await screen.findByText('VIP')).toBeInTheDocument();
    expect(hoisted.getAllTags).not.toHaveBeenCalled();
  });

  it('falls back to getAllTags when skipAutoLoad clears and initialTags remains undefined', async () => {
    render(
      <TagProvider>
        <QuickAddTagPicker
          entityType="contact"
          pendingTags={[]}
          onPendingTagsChange={vi.fn()}
          skipAutoLoad={false}
          initialTags={undefined}
        />
      </TagProvider>,
    );

    await waitFor(() => expect(hoisted.getAllTags).toHaveBeenCalledTimes(1));
  });
});
