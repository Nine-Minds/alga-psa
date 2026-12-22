// @vitest-environment jsdom
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

const toast = vi.hoisted(() => vi.fn());
vi.mock('react-hot-toast', () => ({ toast }));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({ t: (key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? key }),
}));

import { QuoteLineImage } from './QuoteLineImage';
import { warnAboutImagesLeftOut } from './quoteImagesLeftOut';
import { createCustomDraftQuoteItem, type DraftQuoteItem } from './quoteLineItemDraft';

const product = (overrides: Partial<DraftQuoteItem> = {}): DraftQuoteItem => ({
  ...createCustomDraftQuoteItem({ description: 'Core switch' }), service_id: 's', service_item_kind: 'product', ...overrides,
});
const show = (item: DraftQuoteItem, savedImage?: string) => {
  const onChoose = vi.fn();
  const view = render(<QuoteLineImage item={item} savedImage={savedImage} onChoose={onChoose} />);
  return { onChoose, container: view.container };
};
const buttons = () => screen.queryAllByRole('button').map((button) => button.textContent);

afterEach(cleanup);

describe('QuoteLineImage', () => {
  it('shows a saved picture by the line name and offers both choices', () => {
    const { onChoose } = show(product({ quote_item_id: 'line' }), 'data:image/jpeg;base64,AA');
    expect(screen.getByAltText('Core switch').getAttribute('src')).toBe('data:image/jpeg;base64,AA');
    expect(buttons()).toEqual(['No image', 'Use current product image']);
    fireEvent.click(screen.getByText('No image'));
    expect(onChoose).toHaveBeenCalledWith('none');
  });

  it('shows the product picture on a line that is not saved yet, and can undo "No image"', () => {
    const unsaved = product({ image_document_id: 'doc' });
    show(unsaved);
    expect(screen.getByAltText('Core switch').getAttribute('src')).toBe('/api/documents/doc/thumbnail');
    cleanup();
    show({ ...unsaved, image_choice: 'none' });
    expect(screen.queryByRole('img')).toBeNull();
    expect(buttons()).toEqual(['Use current product image']);
  });

  it('hides the old picture once another one was asked for', () => {
    show(product({ quote_item_id: 'line', image_choice: 'product' }), 'data:image/jpeg;base64,AA');
    expect(screen.queryByRole('img')).toBeNull();
    expect(screen.getByText('The current product image is used after saving.')).toBeTruthy();
  });

  it('leaves custom lines and unsaved products without a picture as they were', () => {
    expect(show(createCustomDraftQuoteItem({ description: 'Custom' })).container.innerHTML).toBe('');
    expect(show(product()).container.innerHTML).toBe('');
  });

  it('drops a picture that does not load', () => {
    show(product({ image_document_id: 'doc' }));
    fireEvent.error(screen.getByAltText('Core switch'));
    expect(screen.queryByRole('img')).toBeNull();
  });
});

it('names the lines a quote was sent without a picture for, and is silent otherwise', () => {
  const t = (_key: string, options: Record<string, unknown>) => String(options.defaultValue).replace('{{lines}}', String(options.lines));
  warnAboutImagesLeftOut({ quote_activities: [{ activity_type: 'sent' }] } as never, t);
  expect(toast).not.toHaveBeenCalled();
  warnAboutImagesLeftOut({ quote_activities: [{ activity_type: 'images_left_out', metadata: { lines: ['A', 'B'] } }] } as never, t);
  expect(toast.mock.calls[0][0]).toBe('The quote was sent without a picture for: A, B');
});
