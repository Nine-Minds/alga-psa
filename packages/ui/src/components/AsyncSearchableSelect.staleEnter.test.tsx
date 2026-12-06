/** @vitest-environment jsdom */

import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import AsyncSearchableSelect from './AsyncSearchableSelect';

vi.mock('../ui-reflection/useAutomationIdAndRegister', () => ({
  useAutomationIdAndRegister: () => ({ automationIdProps: {}, updateMetadata: vi.fn() }),
}));

if (!('ResizeObserver' in globalThis)) {
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}
if (typeof Element !== 'undefined' && !Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = () => {};
}

const catalog = [
  { value: 'sfp', label: '10Gbps Bidirectional Single-Mode SFP' },
  { value: 'hdmi', label: 'HDMI Cable 2m FTS-00068' },
];

const loadOptions = vi.fn(async ({ search }: { search: string }) => {
  const options = catalog.filter((o) => o.label.toLowerCase().includes(search.toLowerCase()));
  return { options, total: options.length };
});

describe('AsyncSearchableSelect Enter before the search has run', () => {
  it('selects the typed term\'s result, not the first row of the stale list', async () => {
    const onChange = vi.fn();
    render(<AsyncSearchableSelect id="scan" value="" onChange={onChange} loadOptions={loadOptions} debounceMs={300} />);
    fireEvent.click(screen.getByRole('combobox'));
    await screen.findByText('10Gbps Bidirectional Single-Mode SFP');

    // Scanner: the whole SKU and Enter land inside the debounce window.
    const searchInput = screen.getByPlaceholderText('Search...');
    fireEvent.change(searchInput, { target: { value: 'FTS-00068' } });
    fireEvent.keyDown(searchInput, { key: 'Enter' });

    await waitFor(() => expect(onChange).toHaveBeenCalledTimes(1));
    expect(onChange.mock.calls[0][0]).toBe('hdmi');
  });

  it('selects nothing when the typed term has no results', async () => {
    const onChange = vi.fn();
    render(<AsyncSearchableSelect id="scan-miss" value="" onChange={onChange} loadOptions={loadOptions} debounceMs={300} />);
    fireEvent.click(screen.getByRole('combobox'));
    await screen.findByText('10Gbps Bidirectional Single-Mode SFP');

    const searchInput = screen.getByPlaceholderText('Search...');
    fireEvent.change(searchInput, { target: { value: 'NOPE-1' } });
    fireEvent.keyDown(searchInput, { key: 'Enter' });

    await screen.findByText('No results found');
    expect(onChange).not.toHaveBeenCalled();
  });
});
