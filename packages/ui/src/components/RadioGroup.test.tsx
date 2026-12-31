/** @vitest-environment jsdom */

import '@testing-library/jest-dom/vitest';
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { Radio, RadioGroup } from './RadioGroup';

afterEach(() => cleanup());

describe('RadioGroup', () => {
  const options = [
    { value: 'skip', label: 'Skip' },
    { value: 'rename', label: 'Rename', disabled: true },
  ];

  it('picks an option from its label, and leaves a disabled one alone', () => {
    const onChange = vi.fn();
    render(<RadioGroup id="conflict" name="conflict" options={options} onChange={onChange} />);
    fireEvent.click(screen.getByText('Rename'));
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('Skip'));
    expect(onChange).toHaveBeenCalledWith('skip');
    expect(screen.getByLabelText('Skip')).toHaveAttribute('data-automation-id', 'conflict-skip');
  });

  it('draws its options with Radio', () => {
    render(<><RadioGroup name="a" options={options.slice(0, 1)} /><Radio name="b" aria-label="Alone" className="mt-1" /></>);
    expect(screen.getByLabelText('Alone').className).toBe(screen.getByLabelText('Skip').className);
  });
});

describe('Radio', () => {
  it('stands in the caller\'s own label', () => {
    const onChange = vi.fn();
    render(<label><Radio name="plan" value="yearly" checked={false} onChange={onChange} /> Yearly</label>);
    fireEvent.click(screen.getByText('Yearly'));
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('radio')).toHaveAttribute('value', 'yearly');
    expect(screen.getByRole('radio')).not.toHaveAttribute('id');
  });

  it('is disabled as a whole', () => {
    render(<Radio id="plan-monthly" name="plan" disabled />);
    expect(screen.getByRole('radio')).toBeDisabled();
    expect(screen.getByRole('radio')).toHaveClass('cursor-not-allowed');
  });
});
