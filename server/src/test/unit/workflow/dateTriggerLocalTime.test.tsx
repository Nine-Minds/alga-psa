/* @vitest-environment jsdom */
import React, { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { TimePicker } from '@alga-psa/ui/components/TimePicker';
import { workflowDateTriggerSchema } from '../../../../../shared/workflow/runtime/types';

const localTime = workflowDateTriggerSchema.shape.localTime;
const onChange = vi.fn();

// The date trigger's "Local time", as the workflow designer mounts it.
function LocalTime() {
  const [value, setValue] = useState('08:00');
  return <TimePicker id="workflow-date-local-time" value={value} onChange={(next) => { onChange(next); setValue(next); }} />;
}

afterEach(() => {
  cleanup();
  onChange.mockReset();
});

describe('local time of a date trigger', () => {
  it.each([['6:30', '06:30'], ['12:05 am', '00:05'], ['11:59 pm', '23:59']])('stores "%s" as %s', (typed, stored) => {
    render(<LocalTime />);
    const field = screen.getByRole('combobox');
    fireEvent.change(field, { target: { value: typed } });
    fireEvent.blur(field);
    expect(onChange).toHaveBeenLastCalledWith(stored);
    expect(localTime.parse(stored)).toBe(stored);
  });

  it('stores a time picked from the list the same way, and cannot be emptied', () => {
    render(<LocalTime />);
    expect(screen.queryByRole('button', { name: /clear/i })).toBeNull();
    fireEvent.focus(screen.getByRole('combobox'));
    fireEvent.click(screen.getByRole('option', { name: '9:15 AM' }));
    expect(onChange).toHaveBeenLastCalledWith('09:15');
    expect(localTime.parse('09:15')).toBe('09:15');
  });
});
