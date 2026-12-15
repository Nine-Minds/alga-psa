import '@testing-library/jest-dom/vitest';
import React, { useState } from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SearchInput } from './SearchInput';
import * as automation from '../ui-reflection/useAutomationIdAndRegister';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('SearchInput', () => {
  it('keeps the caller DOM id independent of reflection registration', () => {
    vi.spyOn(automation, 'useAutomationIdAndRegister').mockReturnValue({
      automationIdProps: { id: 'registered-search', 'data-automation-id': 'registered-search' },
      updateMetadata: vi.fn(),
      updateActions: vi.fn(),
    });
    render(<>
      <label htmlFor="records-search">Search records</label>
      <SearchInput id="records-search" />
    </>);

    const input = screen.getByLabelText('Search records');
    expect(document.getElementById('records-search')).toBe(input);
    expect(input).toHaveAttribute('data-automation-id', 'records-search');
  });

  it('cancels a pending debounced search when cleared', async () => {
    vi.useFakeTimers();
    const onSearch = vi.fn();
    function Search() {
      const [value, setValue] = useState('');
      return <SearchInput
        aria-label="Search"
        value={value}
        onInput={(event) => setValue(event.currentTarget.value)}
        onChange={(event) => onSearch(event.target.value)}
        debounceMs={300}
        onClear={() => { setValue(''); onSearch(''); }}
      />;
    }
    render(<Search />);
    fireEvent.input(screen.getByRole('textbox'), { target: { value: 'pending' } });
    fireEvent.click(screen.getByRole('button'));
    await act(async () => { vi.advanceTimersByTime(300); });

    expect(screen.getByRole('textbox')).toHaveValue('');
    expect(onSearch).toHaveBeenCalledExactlyOnceWith('');
  });

  it.each(['disabled', 'readOnly'] as const)('prevents clearing a %s field', (prop) => {
    const onClear = vi.fn();
    render(<SearchInput value="locked" onClear={onClear} {...{ [prop]: true }} />);
    const clear = screen.getByRole('button');
    expect(clear).toBeDisabled();
    fireEvent.click(clear);
    expect(onClear).not.toHaveBeenCalled();
  });

  it('preserves labels, refs, and input keyboard handlers without submitting when cleared', () => {
    const ref = React.createRef<HTMLInputElement>();
    const onKeyDown = vi.fn();
    const onSubmit = vi.fn((event: React.FormEvent) => event.preventDefault());
    const onClear = vi.fn();
    render(<form onSubmit={onSubmit}>
      <label htmlFor="search">Search records</label>
      <SearchInput id="search" ref={ref} value="records" onChange={() => {}}
        containerClassName="flex-1" onKeyDown={onKeyDown} onClear={onClear} />
    </form>);
    const input = screen.getByLabelText('Search records');
    expect(ref.current).toBe(input);
    expect(input.parentElement).toHaveClass('flex-1');
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onKeyDown).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole('button'));
    expect(onClear).toHaveBeenCalledOnce();
    expect(onSubmit).not.toHaveBeenCalled();
  });
});
