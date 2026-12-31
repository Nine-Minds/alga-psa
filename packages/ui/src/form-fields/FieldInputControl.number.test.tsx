// @vitest-environment jsdom
import React, { useState } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { FieldInputControl } from './FieldInputControl';

vi.mock('../lib/i18n/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/i18n/client')>()),
  useOptionalI18n: () => ({ locale: 'de' }),
}));

afterEach(cleanup);

it('a number answer is posted as a plain number whatever decimal sign the reader uses', () => {
  const onChange = vi.fn();
  function Form() {
    const [value, setValue] = useState<unknown>('1.5');
    return (
      <form data-testid="form">
        <FieldInputControl
          id="seats"
          name="seats"
          type="number"
          label="Seats"
          value={value}
          onChange={(next) => {
            onChange(next);
            setValue(next);
          }}
        />
      </form>
    );
  }
  render(<Form />);
  const field = screen.getByLabelText('Seats') as HTMLInputElement;
  const posted = () => new FormData(screen.getByTestId('form') as HTMLFormElement).get('seats');
  expect(field.value).toBe('1,5');

  fireEvent.change(field, { target: { value: '2,25' } });
  expect(onChange).toHaveBeenLastCalledWith('2.25');
  expect(posted()).toBe('2.25');

  fireEvent.change(field, { target: { value: '' } });
  expect(field.value).toBe('');
  expect(onChange).toHaveBeenLastCalledWith('');
  expect(posted()).toBe('');
});
