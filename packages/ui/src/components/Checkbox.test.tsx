/** @vitest-environment jsdom */

import '@testing-library/jest-dom/vitest';
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { Checkbox } from './Checkbox';

afterEach(() => cleanup());

describe('Checkbox', () => {
  it('ticks from its label when no id is passed', () => {
    const onChange = vi.fn();
    render(<Checkbox label="Assign automatically" checked={false} onChange={onChange} />);
    fireEvent.click(screen.getByText('Assign automatically'));
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it('gives two boxes without an id different ids', () => {
    render(<><Checkbox label="One" /><Checkbox label="Two" /></>);
    const [one, two] = screen.getAllByRole('checkbox');
    expect(one.id).toBeTruthy();
    expect(one.id).not.toBe(two.id);
    expect(one).not.toHaveAttribute('data-automation-id');
  });

  it('keeps the id it is given for automation', () => {
    render(<Checkbox id="taxable" label="Taxable" />);
    expect(screen.getByLabelText('Taxable')).toHaveAttribute('id', 'taxable');
    expect(screen.getByLabelText('Taxable')).toHaveAttribute('data-automation-id', 'taxable');
  });

  it('shows the indeterminate tick until it is ticked', () => {
    const { rerender } = render(<Checkbox aria-label="All" checked={false} indeterminate onChange={() => {}} />);
    expect(screen.getByRole('checkbox')).toBePartiallyChecked();
    rerender(<Checkbox aria-label="All" checked indeterminate onChange={() => {}} />);
    expect(screen.getByRole('checkbox')).toBeChecked();
    expect(screen.getByRole('checkbox')).not.toBePartiallyChecked();
  });

  it('does not tick from its label while disabled', () => {
    const onChange = vi.fn();
    render(<Checkbox label="Locked" checked={false} disabled onChange={onChange} />);
    fireEvent.click(screen.getByText('Locked'));
    expect(onChange).not.toHaveBeenCalled();
  });
});
