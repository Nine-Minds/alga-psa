/** @vitest-environment jsdom */

import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { NumericInput, formatNumericValue, parseNumericValue, stepNumericValue } from './NumericInput';

let mockLocale = 'en';

vi.mock('../lib/i18n/client', () => ({
  useOptionalI18n: () => ({ locale: mockLocale }),
  useTranslation: () => ({ t: (key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? key }),
}));
vi.mock('../ui-reflection/useAutomationIdAndRegister', () => ({ useAutomationIdAndRegister: () => ({ automationIdProps: {}, updateMetadata: vi.fn() }) }));

afterEach(() => {
  cleanup();
  mockLocale = 'en';
});

type HarnessProps = Omit<React.ComponentProps<typeof NumericInput>, 'value' | 'onChange'> & {
  initial?: number;
  external?: number;
  /** What the parent stores for a reported value; identity by default. */
  store?: (value: number | undefined) => number | undefined;
  onValue?: (value: number | undefined) => void;
};

/** A parent that keeps the value in state, so every keystroke is answered. */
function Harness({ initial, external, store = (value) => value, onValue, ...props }: HarnessProps) {
  const [value, setValue] = React.useState(initial);
  return (
    <>
      <NumericInput
        id="n"
        {...props}
        value={value}
        onChange={(next) => {
          onValue?.(next);
          setValue(store(next));
        }}
      />
      <button type="button" onClick={() => setValue(external)}>set externally</button>
      <output>{String(value)}</output>
    </>
  );
}

const field = () => screen.getByRole('textbox') as HTMLInputElement;
const held = () => screen.getByRole('status').textContent;
const type = (value: string) => fireEvent.change(field(), { target: { value } });
/** Key by key, so each key meets the text the field kept so far. */
const typeKeys = (keys: string) => {
  for (const key of keys) type(field().value + key);
};
const leave = () => fireEvent.blur(field());

describe('parseNumericValue', () => {
  it('parses locale decimal and grouping separators', () => {
    expect(parseNumericValue('1.234,567', 'de-DE')).toBe(1234.567);
    expect(parseNumericValue('1 234,5', 'fr-FR')).toBe(1234.5);
    expect(parseNumericValue('1,234.50', 'en')).toBe(1234.5);
    expect(parseNumericValue('1,234,567', 'en')).toBe(1234567);
  });

  it('reads the other separator as a decimal sign unless it groups thousands', () => {
    expect(parseNumericValue('1,5', 'en')).toBe(1.5);
    expect(parseNumericValue('1,50', 'en')).toBe(1.5);
    expect(parseNumericValue('1,500', 'en')).toBe(1500);
    expect(parseNumericValue('0,500', 'en')).toBe(0.5);
    expect(parseNumericValue('1.5', 'de')).toBe(1.5);
    expect(parseNumericValue('1.500', 'de')).toBe(1500);
    expect(parseNumericValue('1,500', 'de')).toBe(1.5);
  });

  it('takes the last separator for the decimal sign when both are there', () => {
    expect(parseNumericValue('1.234,50', 'en')).toBe(1234.5);
    expect(parseNumericValue('1,234.50', 'de')).toBe(1234.5);
    expect(parseNumericValue('1,234,56', 'en')).toBe(1234.56);
  });

  it('is NaN for empty and incomplete text', () => {
    for (const text of ['', '-', '.', 'abc']) expect(parseNumericValue(text, 'en')).toBeNaN();
  });

  it('rounds like the field shows it', () => {
    expect(parseNumericValue('1.005', 'en', 2)).toBe(Number(formatNumericValue(1.005, 'en', 2)));
    expect(parseNumericValue('0.0000001', 'en', 2)).toBe(0);
  });
});

describe('stepNumericValue', () => {
  it('adds the step without binary leftovers and stays in the bounds', () => {
    expect(stepNumericValue(0.1, 1, { step: 0.2 })).toBe(0.3);
    expect(stepNumericValue(10, 1, { max: 10 })).toBe(10);
    expect(stepNumericValue(0, -1, { min: 0 })).toBe(0);
    expect(stepNumericValue(0, -1)).toBe(-1);
  });
});

describe('NumericInput', () => {
  it('is a text-backed, spinner-free numeric field and honors explicit precision', () => {
    const onChange = vi.fn();
    render(<NumericInput id="hours" value={10} precision={1} onChange={onChange} />);
    const input = field();
    expect(input.type).toBe('text');
    expect(input.value).toBe('10.0');
    fireEvent.change(input, { target: { value: '10.5' } });
    expect(onChange).toHaveBeenLastCalledWith(10.5);
  });

  it('shows no value as empty, with a grey 0', () => {
    render(<NumericInput id="n" value={null} />);
    expect(field().value).toBe('');
    expect(field().placeholder).toBe('0');
  });

  it('can be emptied and stays empty for an optional value', () => {
    render(<Harness initial={3} />);
    type('');
    expect(field().value).toBe('');
    expect(held()).toBe('undefined');
    leave();
    expect(field().value).toBe('');
  });

  it('puts a default back only when the field is left', () => {
    render(<Harness initial={5} min={1} maxDecimals={0} store={(value) => value ?? 1} />);
    type('');
    expect(field().value).toBe('');
    expect(held()).toBe('1');
    leave();
    expect(field().value).toBe('1');
  });

  it('keeps a typed 0 and lets 0.5 be typed through it', () => {
    render(<Harness min={0} step={0.5} />);
    type('0');
    expect(field().value).toBe('0');
    expect(held()).toBe('0');
    type('0.');
    expect(field().value).toBe('0.');
    type('0.5');
    expect(held()).toBe('0.5');
    leave();
    expect(field().value).toBe('0.5');
  });

  it('drops leading and padded zeros when left', () => {
    render(<Harness min={0} />);
    type('01.50');
    expect(field().value).toBe('01.50');
    leave();
    expect(field().value).toBe('1.5');
    expect(held()).toBe('1.5');
  });

  it('reads pasted text', () => {
    render(<Harness min={0} />);
    type('1,234.50');
    leave();
    expect(field().value).toBe('1234.5');
    type(' 12 h');
    expect(field().value).toBe('12');
    expect(held()).toBe('12');
  });

  it('takes a decimal comma in German and shows it', () => {
    mockLocale = 'de';
    render(<Harness initial={2.25} min={0} />);
    expect(field().value).toBe('2,25');
    type('1,50');
    expect(held()).toBe('1.5');
    leave();
    expect(field().value).toBe('1,5');
  });

  it('refuses a minus sign from 0 up and takes it otherwise', () => {
    const { unmount } = render(<Harness min={0} />);
    type('-5');
    expect(field().value).toBe('5');
    unmount();
    render(<Harness />);
    type('-');
    expect(field().value).toBe('-');
    expect(held()).toBe('undefined');
    type('-5');
    expect(held()).toBe('-5');
  });

  it('shows a negative number with a sign it can read back', () => {
    mockLocale = 'sv';
    render(<Harness initial={-5} />);
    expect(parseNumericValue(field().value, 'sv')).toBe(-5);
  });

  it.each([
    ['1.5', '1'],
    ['1,5', '1'],
    ['0.5', '0'],
    ['2.25', '2'],
    ['1.9', '1'],
    ['12', '12'],
    ['1,500', '1500'],
  ])('cuts %s to %s in a whole-number field, typed or pasted', (text, whole) => {
    for (const enter of [typeKeys, type]) {
      const { unmount } = render(<Harness min={0} maxDecimals={0} />);
      expect(field().inputMode).toBe('numeric');
      enter(text);
      expect(field().value).toBe(text);
      expect(held()).toBe(whole);
      leave();
      expect(field().value).toBe(whole);
      expect(held()).toBe(whole);
      unmount();
    }
  });

  it('cuts a negative fraction towards 0', () => {
    render(<Harness maxDecimals={0} />);
    typeKeys('-1.9');
    expect(held()).toBe('-1');
    type('-0.5');
    expect(held()).toBe('0');
  });

  it.each([['.'], [',']])('never leaves a fraction in a whole-number field through the arrow keys (%s)', (sign) => {
    render(<Harness min={0} maxDecimals={0} step={0.5} />);
    type(`1${sign}5`);
    fireEvent.keyDown(field(), { key: 'ArrowUp' });
    expect(field().value).toMatch(/^\d+$/);
    expect(Number.isInteger(Number(held()))).toBe(true);
  });

  it.each([
    [{ initial: 5, maxDecimals: 0 }, '5'],
    [{ initial: 1.25, step: 0.01 }, '1.25'],
  ])('ignores the mouse wheel, focused or not', (props, shown) => {
    const onValue = vi.fn();
    render(<Harness {...props} onValue={onValue} />);
    // Not prevented: the page scrolls as usual.
    expect(fireEvent.wheel(field(), { deltaY: -100 })).toBe(true);
    field().focus();
    expect(fireEvent.wheel(field(), { deltaY: 100 })).toBe(true);
    expect(document.activeElement).toBe(field());
    expect(field().type).toBe('text');
    expect(field().value).toBe(shown);
    expect(onValue).not.toHaveBeenCalled();
  });

  it.each([
    ['en', 3, '0.001', 0.001],
    ['en', 4, '8.875', 8.875],
    ['en', 6, '0.000001', 0.000001],
    ['en', 6, '123456.789012', 123456.789012],
    ['en', 20, '0.001', 0.001],
    ['en', 20, '8.875', 8.875],
    ['en', 20, '0.000001', 0.000001],
    ['en', 20, '123456.789012', 123456.789012],
    ['de', 3, '0,001', 0.001],
    ['de', 4, '8,875', 8.875],
    ['de', 6, '0,000001', 0.000001],
    ['de', 6, '123456,789012', 123456.789012],
    ['de', 20, '0,001', 0.001],
    ['de', 20, '123456,789012', 123456.789012],
  ])('keeps every stored decimal (%s, %i decimals, %s)', (locale, maxDecimals, text, number) => {
    mockLocale = locale;
    render(<Harness maxDecimals={maxDecimals} />);
    typeKeys(text);
    expect(field().value).toBe(text);
    leave();
    expect(field().value).toBe(text);
    expect(held()).toBe(String(number));
  });

  it('steps with the arrow keys', () => {
    render(<Harness min={0} max={1.5} step={0.5} />);
    fireEvent.keyDown(field(), { key: 'ArrowDown' });
    expect(field().value).toBe('0');
    for (const expected of ['0.5', '1', '1.5', '1.5']) {
      fireEvent.keyDown(field(), { key: 'ArrowUp' });
      expect(field().value).toBe(expected);
      expect(held()).toBe(expected);
    }
    type('');
    fireEvent.keyDown(field(), { key: 'ArrowUp' });
    expect(field().value).toBe('0.5');
  });

  it('applies the bounds when left or on Enter, not while typing', () => {
    render(<Harness initial={20} min={5} max={100} maxDecimals={0} />);
    type('1');
    expect(held()).toBe('1');
    type('150');
    expect(held()).toBe('150');
    leave();
    expect(field().value).toBe('100');
    expect(held()).toBe('100');
    type('2');
    fireEvent.keyDown(field(), { key: 'Enter' });
    expect(held()).toBe('5');
  });

  it('reports nothing for a stored value that is only visited', () => {
    const onValue = vi.fn();
    render(<Harness initial={1.33333} max={1} onValue={onValue} />);
    expect(field().value).toBe('1.33');
    fireEvent.focus(field());
    leave();
    expect(onValue).not.toHaveBeenCalled();
  });

  it('does not rewrite the text while the parent answers', () => {
    render(<Harness precision={1} />);
    type('1');
    expect(field().value).toBe('1');
    type('1.');
    expect(field().value).toBe('1.');
    leave();
    expect(field().value).toBe('1.0');
  });

  it('shows what the parent made of the number once the field is left', () => {
    render(<Harness maxDecimals={0} store={(value) => Math.min(value ?? 0, 14)} />);
    type('30');
    expect(field().value).toBe('30');
    leave();
    expect(field().value).toBe('14');
  });

  it('follows a change from outside', () => {
    render(<Harness initial={1} external={7} />);
    type('12');
    fireEvent.click(screen.getByRole('button'));
    expect(field().value).toBe('7');
  });

  it('draws the unit beside the field and calls the caller’s handlers', () => {
    const onBlur = vi.fn();
    const onKeyDown = vi.fn();
    render(<Harness unit="h" onBlur={onBlur} onKeyDown={onKeyDown} />);
    expect(screen.getByText('h')).toBeTruthy();
    fireEvent.keyDown(field(), { key: 'Escape' });
    leave();
    expect(onKeyDown).toHaveBeenCalledTimes(1);
    expect(onBlur).toHaveBeenCalledTimes(1);
  });
});
