// @vitest-environment jsdom
import React from 'react';
import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import Pagination from './Pagination';

vi.mock('../lib/i18n/client', () => ({
  useTranslation: () => ({ t: (_key: string, options?: any) => (typeof options === 'string' ? options : options?.defaultValue ?? _key) }),
}));

afterEach(cleanup);

describe('Pagination, clients variant', () => {
  it.each([['one page', 5], ['several pages', 50]])('stands on the page without a strip of its own: %s', (_name, totalItems) => {
    render(
      <Pagination id="p" totalItems={totalItems} itemsPerPage={12} currentPage={1} onPageChange={() => {}} onItemsPerPageChange={() => {}} variant="clients" />,
    );
    const row = document.querySelector('p')!.parentElement!;
    expect(row.className).toContain('justify-end');
    expect(row.className).not.toMatch(/\bbg-|\bp[xy]?-\d/);
  });

  it('gives the page buttons the height of the page size field', () => {
    render(
      <Pagination id="p" totalItems={50} itemsPerPage={12} currentPage={1} onPageChange={() => {}} onItemsPerPageChange={() => {}} variant="clients" />,
    );
    const pageButtons = [...document.querySelectorAll('[aria-label="Pagination"] button')];
    expect(pageButtons.length).toBeGreaterThan(3);
    for (const control of [...pageButtons, document.getElementById('p-items-per-page')!]) {
      expect(control.className.split(/\s+/)).toContain('h-control');
    }
  });
});
