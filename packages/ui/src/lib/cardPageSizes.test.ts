import { describe, expect, it } from 'vitest';
import { CARD_PAGE_SIZES, toCardPageSize } from './cardPageSizes';

describe('cards per page', () => {
  it('fills whole rows at 1, 2, 3 and 4 columns', () => {
    for (const size of CARD_PAGE_SIZES) expect(size % 12).toBe(0);
  });

  it.each([[9, 12], [18, 24], [27, 24], [36, 36], [12, 12], [48, 48], [500, 48]])('reads a stored %i as %i', (stored, size) => {
    expect(toCardPageSize(stored)).toBe(size);
  });
});
