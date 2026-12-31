// @vitest-environment jsdom
import React, { useState } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { RecurrenceRule } from '@alga-psa/types';
import { RecurrenceRuleEditor } from '../RecurrenceRuleEditor';

vi.mock('../../../lib/i18n/client', () => ({
  useOptionalI18n: () => undefined,
  useTranslation: () => ({
    t: (key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? key,
  }),
}));

afterEach(cleanup);

const onRule = vi.fn();

function Editor() {
  const [rule, setRule] = useState<RecurrenceRule>({
    frequency: 'daily',
    interval: 2,
    weekdaysOnly: false,
    end: { type: 'afterCount', count: 5 },
  });
  return (
    <RecurrenceRuleEditor
      value={rule}
      onChange={(next) => {
        onRule(next);
        setRule(next);
      }}
    />
  );
}

it('an emptied interval stays empty while typing and comes back as 1', () => {
  render(<Editor />);
  const interval = screen.getByLabelText('Every') as HTMLInputElement;
  fireEvent.change(interval, { target: { value: '' } });
  expect(interval.value).toBe('');
  fireEvent.blur(interval);
  expect(interval.value).toBe('1');
  expect(onRule).toHaveBeenLastCalledWith(expect.objectContaining({ interval: 1 }));
});

it('the number of occurrences is whole and within its bounds', () => {
  render(<Editor />);
  const count = screen.getByLabelText('Occurrences') as HTMLInputElement;
  fireEvent.change(count, { target: { value: '7.9' } });
  fireEvent.blur(count);
  expect(count.value).toBe('7');
  fireEvent.change(count, { target: { value: '20000' } });
  fireEvent.blur(count);
  expect(count.value).toBe('10000');
  expect(onRule).toHaveBeenLastCalledWith(expect.objectContaining({ end: { type: 'afterCount', count: 10000 } }));
});
