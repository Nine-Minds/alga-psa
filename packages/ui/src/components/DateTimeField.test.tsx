/** @vitest-environment jsdom */

import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { countryDateFormat } from '@alga-psa/core/i18n/countryDateFormat';
import { DateTimeField as Field, type DateTimeFieldProps } from './DateTimeField';
import { DateFormatProvider, SYSTEM_DATE_FORMAT } from '../lib/dateFormat/useDateFormat';
import {
  buildTimeOptions,
  formatTimeDisplay,
  getDatePlaceholder,
  isTypableDateText,
  diffTextEdit,
  isTypableTimeText,
  parseDateInput,
  parseTimeInput,
} from '../lib/dateTimeInput';
import { format as formatDateFns } from 'date-fns';

/**
 * The family's contract, in the order it was argued for: you can type, the
 * panel is an assist, arbitrary minutes survive, back-dating works, and nothing
 * the user set is replaced behind their back.
 */

let mockLocale: string | null = 'en';
let mockTexts: Record<string, string> = {};

vi.mock('../lib/i18n/client', () => ({
  useOptionalI18n: () => (mockLocale ? { locale: mockLocale } : null),
  useTranslation: () => ({
    t: (key: string, fallback?: string) => mockTexts[key] ?? fallback ?? key,
  }),
}));

vi.mock('../ui-reflection/useAutomationIdAndRegister', () => ({
  useAutomationIdAndRegister: ({ id }: { id?: string }) => ({
    automationIdProps: { id },
    updateMetadata: vi.fn(),
  }),
}));

/** The country decides the clock: the default is US, and Great Britain reads 24 hours. */
function DateTimeField({ clock = '12h', ...props }: DateTimeFieldProps & { clock?: '12h' | '24h' }) {
  if (clock === '12h') return <Field {...props} />;
  return <DateFormatProvider countryCode="GB"><Field {...props} /></DateFormatProvider>;
}

const fields = () => screen.getAllByRole('combobox') as HTMLInputElement[];
const railValues = () => screen.queryAllByRole('option').map((option) => option.textContent);

afterEach(() => {
  cleanup();
  mockLocale = 'en';
  mockTexts = {};
});

describe('typing', () => {
  it('accepts a bare 4-digit time and commits it on Enter', () => {
    const onChange = vi.fn();
    render(<DateTimeField variant="time" value="09:00" onChange={onChange} clock="24h" />);

    const [input] = fields();
    fireEvent.change(input, { target: { value: '1437' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    expect(onChange).toHaveBeenCalledWith('14:37');
  });

  it('parses a date in the country field order, including back-dated years', () => {
    const onChange = vi.fn();
    render(
      <DateFormatProvider countryCode="DE">
        <DateTimeField variant="date" value={new Date(2026, 7, 13)} onChange={onChange} />
      </DateFormatProvider>
    );

    const [input] = fields();
    fireEvent.change(input, { target: { value: '1.3.2019' } });
    fireEvent.blur(input);

    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange.mock.calls[0][0]).toEqual(new Date(2019, 2, 1));
  });

  it('refuses a character no entry could hold, rather than failing on it later', () => {
    const onChange = vi.fn();
    render(<DateTimeField variant="date" value={new Date(2026, 7, 13)} onChange={onChange} />);

    const [input] = fields();
    fireEvent.change(input, { target: { value: '08/13/2026x' } });

    expect(input.value).toBe('08/13/2026');
    expect(input.getAttribute('aria-invalid')).toBeNull();
    expect(onChange).not.toHaveBeenCalled();
  });

  it('still takes the words and shortcuts the parser understands', () => {
    render(<DateTimeField variant="date" value={new Date(2026, 7, 13)} onChange={() => {}} />);

    const [input] = fields();
    fireEvent.change(input, { target: { value: 'tomorrow' } });
    expect(input.value).toBe('tomorrow');

    cleanup();
    render(<DateTimeField variant="time" value="09:00" onChange={() => {}} />);
    const [timeInput] = fields();
    fireEvent.change(timeInput, { target: { value: '2:35p' } });
    expect(timeInput.value).toBe('2:35p');
  });

  it('keeps the previous value when the text does not parse', () => {
    const onChange = vi.fn();
    render(
      <DateFormatProvider countryCode="DE">
        <DateTimeField variant="date" value={new Date(2026, 7, 13)} onChange={onChange} />
      </DateFormatProvider>
    );

    const [input] = fields();
    fireEvent.change(input, { target: { value: '31.02.2026' } });
    fireEvent.blur(input);

    expect(onChange).not.toHaveBeenCalled();
    expect(input.getAttribute('aria-invalid')).toBe('true');
    // The text stays put so it can be corrected rather than retyped, and the
    // field says which value it is still holding.
    expect(input.value).toBe('31.02.2026');
    expect(screen.getByText('Not a date — kept 13.08.2026')).toBeTruthy();
  });
});

describe('the rail', () => {
  it('inserts the exact minute in sequence instead of rounding it away', () => {
    render(<DateTimeField variant="time" value="14:37" onChange={() => {}} clock="24h" />);

    fireEvent.focus(fields()[0]);

    const values = railValues();
    expect(values).toContain('14:37');
    expect(values.indexOf('14:37')).toBe(values.indexOf('14:30') + 1);
    expect(values.indexOf('14:45')).toBe(values.indexOf('14:37') + 1);
  });

  it('follows the time while it is typed, before anything is committed', () => {
    const onChange = vi.fn();
    render(<DateTimeField variant="time" value="09:00" onChange={onChange} clock="24h" />);

    const [input] = fields();
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: '14:37' } });

    expect(railValues()).toContain('14:37');
    expect(onChange).not.toHaveBeenCalled();
  });

  it('reads on a 12-hour dial where the country does', () => {
    render(<DateTimeField variant="time" value="14:35" onChange={() => {}} />);

    fireEvent.focus(fields()[0]);

    expect(railValues()).toContain('2:35 PM');
    expect(railValues()).toContain('2:30 PM');
  });

  it('commits and closes on a click', () => {
    const onChange = vi.fn();
    render(<DateTimeField variant="time" value="14:37" onChange={onChange} clock="24h" />);

    fireEvent.focus(fields()[0]);
    fireEvent.click(screen.getByRole('option', { name: '15:00' }));

    expect(onChange).toHaveBeenCalledWith('15:00');
    expect(screen.queryAllByRole('option')).toHaveLength(0);
  });

  // Inside a dialog or drawer the scroll lock cancels the wheel over the
  // portalled panel, so the rail has to turn itself. It claims the event as it
  // mounts; binding that from an effect keyed on the open state was too early,
  // and left the rail movable only by dragging its scrollbar.
  it('turns under the wheel, not only under the scrollbar', () => {
    render(<DateTimeField variant="time" value="09:00" onChange={() => {}} clock="24h" />);

    fireEvent.focus(fields()[0]);
    const rail = screen.getByRole('listbox');
    const wheel = new WheelEvent('wheel', { deltaY: 240, bubbles: true, cancelable: true });
    rail.dispatchEvent(wheel);

    expect(wheel.defaultPrevented).toBe(true);
  });
});

describe('the exit contract', () => {
  it('commits a typed datetime on Enter and closes without submitting the enclosing form', () => {
    const onChange = vi.fn();
    const onSubmit = vi.fn((event: React.FormEvent) => event.preventDefault());
    render(
      <form onSubmit={onSubmit}>
        <DateTimeField
          variant="datetime"
          value={new Date(2026, 8, 17, 12, 0)}
          onChange={onChange}
        />
        <button type="submit">Save entry</button>
      </form>
    );

    const [, timeInput] = fields();
    fireEvent.focus(timeInput);
    fireEvent.change(timeInput, { target: { value: '12:30 PM' } });
    expect(timeInput.getAttribute('aria-expanded')).toBe('true');

    // Prevent the Enter default action as well as closing the panel: the
    // schedule entry should only submit when its Save button is clicked.
    expect(fireEvent.keyDown(timeInput, { key: 'Enter' })).toBe(false);
    expect(onChange).toHaveBeenCalledExactlyOnceWith(new Date(2026, 8, 17, 12, 30));
    expect(timeInput.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryAllByRole('option')).toHaveLength(0);
    expect(onSubmit).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Save entry' }));
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it('keeps the panel for the time half after a day is picked, then closes on the time', () => {
    const onChange = vi.fn();
    render(
      <DateTimeField
        variant="datetime"
        value={new Date(2026, 7, 13, 14, 35)}
        onChange={onChange}
        clock="24h"
      />
    );

    const [dateInput] = fields();
    fireEvent.focus(dateInput);
    fireEvent.click(screen.getByRole('button', { name: 'Today' }));

    // Day picked, panel stays: the time half is still to come.
    expect(railValues().length).toBeGreaterThan(0);
    const afterDay = onChange.mock.calls.length;
    expect(afterDay).toBe(1);
    // The minute the user set survives the day change.
    expect((onChange.mock.calls[0][0] as Date).getMinutes()).toBe(35);

    fireEvent.click(screen.getByRole('option', { name: '14:35' }));
    expect(screen.queryAllByRole('option')).toHaveLength(0);
    // The time pick is committed, not just the panel closed: same day as picked, 14:35.
    expect(onChange).toHaveBeenCalledTimes(2);
    const committed = onChange.mock.calls[1][0] as Date;
    expect(committed.getHours()).toBe(14);
    expect(committed.getMinutes()).toBe(35);
    expect(formatDateFns(committed, 'yyyy-MM-dd')).toBe(formatDateFns(new Date(), 'yyyy-MM-dd'));
  });

  it('opens again on a tap in the field that a pick left focused', async () => {
    const user = userEvent.setup();
    const isOpen = () => screen.queryByRole('button', { name: 'Close' }) !== null;
    render(
      <>
        <DateTimeField variant="date" value={new Date(2026, 7, 13)} onChange={() => {}} />
        <DateTimeField variant="time" value="09:00" onChange={() => {}} clock="24h" />
      </>
    );
    const [dateInput, timeInput] = fields();

    await user.click(dateInput);
    await user.click(screen.getByRole('button', { name: 'Today' }));
    expect([isOpen(), document.activeElement]).toEqual([false, dateInput]);
    await user.click(dateInput);
    expect(isOpen()).toBe(true);

    await user.click(timeInput);
    await user.click(screen.getByRole('option', { name: '09:15' }));
    expect([isOpen(), document.activeElement]).toEqual([false, timeInput]);
    await user.click(timeInput);
    expect(isOpen()).toBe(true);
  });

  it('closes on Escape without committing what was typed', () => {
    const onChange = vi.fn();
    render(<DateTimeField variant="time" value="09:00" onChange={onChange} clock="24h" />);

    const [input] = fields();
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: '14:37' } });
    fireEvent.keyDown(input, { key: 'Escape' });

    expect(screen.queryAllByRole('option')).toHaveLength(0);
    expect(onChange).not.toHaveBeenCalled();
    expect(input.value).toBe('14:37');
  });

  it('offers a written way out and a close button', () => {
    render(<DateTimeField variant="date" value={new Date(2026, 7, 13)} onChange={() => {}} />);

    fireEvent.focus(fields()[0]);

    expect(screen.getByText('Pick a day to save and close')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Close' })).toBeTruthy();
  });
});

describe('ruled-out days', () => {
  // Aug 17–23 2026 is off limits; everything else in range is fine.
  const lockedWeek = (day: Date) => day >= new Date(2026, 7, 17) && day <= new Date(2026, 7, 23);

  it('refuses a typed day the caller has ruled out and keeps the previous value', () => {
    const onChange = vi.fn();
    render(
      <DateFormatProvider countryCode="DE">
        <DateTimeField variant="date" value={new Date(2026, 7, 13)} onChange={onChange} isDateDisabled={lockedWeek} />
      </DateFormatProvider>
    );

    const [input] = fields();
    fireEvent.change(input, { target: { value: '18.08.2026' } });
    fireEvent.blur(input);

    expect(onChange).not.toHaveBeenCalled();
    expect(input.getAttribute('aria-invalid')).toBe('true');
    // A real date that is merely unavailable is not described as "not a date".
    expect(screen.getByRole('status').textContent).toMatch(/^That day can’t be chosen/);
  });

  it('still commits a typed day the rule allows', () => {
    const onChange = vi.fn();
    render(
      <DateFormatProvider countryCode="DE">
        <DateTimeField variant="date" value={new Date(2026, 7, 13)} onChange={onChange} isDateDisabled={lockedWeek} />
      </DateFormatProvider>
    );

    const [input] = fields();
    fireEvent.change(input, { target: { value: '25.08.2026' } });
    fireEvent.blur(input);

    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange.mock.calls[0][0]).toEqual(new Date(2026, 7, 25));
  });

  it('disables ruled-out days in the calendar and ignores clicks on them', () => {
    const onChange = vi.fn();
    render(<DateTimeField variant="date" value={new Date(2026, 7, 13)} onChange={onChange} isDateDisabled={lockedWeek} />);

    fireEvent.focus(fields()[0]);
    const dayButton = (day: number) =>
      screen.getAllByRole('button').find((button) => button.textContent === String(day) && button.closest('[role="grid"]'))!;

    expect((dayButton(18) as HTMLButtonElement).disabled).toBe(true);
    expect((dayButton(12) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(dayButton(18));
    expect(onChange).not.toHaveBeenCalled();
  });

  it('follows typed text to a ruled-out day without marking it selected', () => {
    render(<DateTimeField variant="date" value={new Date(2026, 7, 13)} onChange={() => {}} isDateDisabled={lockedWeek} />);

    const [input] = fields();
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: '08/18/2026' } });

    const day = (n: number) =>
      screen.getAllByRole('button').find((button) => button.textContent === String(n) && button.closest('[role="grid"]'))!;
    expect(day(18).closest('[aria-selected="true"]')).toBeNull();
    expect(day(13).closest('[aria-selected="true"]')).not.toBeNull();
  });

  it('disables the Today shortcut when today is ruled out', () => {
    render(<DateTimeField variant="date" value={new Date(2026, 7, 13)} onChange={() => {}} isDateDisabled={() => true} />);

    fireEvent.focus(fields()[0]);

    expect((screen.getByRole('button', { name: 'Today' }) as HTMLButtonElement).disabled).toBe(true);
  });
});

describe('an empty field', () => {
  const letters: Record<string, string> = {
    'datePicker.format.day': 'TT',
    'datePicker.format.month': 'MM',
    'datePicker.format.year': 'JJJJ',
  };
  const inGermany = (field: React.ReactElement) =>
    render(<DateFormatProvider countryCode="DE">{field}</DateFormatProvider>);
  const placeholders = () => fields().map((input) => input.placeholder);

  it('shows the format: order from the country, letters from the language', () => {
    render(<Field variant="datetime" onChange={() => {}} />);
    expect(placeholders()).toEqual(['mm/dd/yyyy', 'h:mm am']);
    cleanup();

    mockTexts = letters;
    inGermany(<Field variant="datetime" onChange={() => {}} />);
    expect(placeholders()).toEqual(['TT.MM.JJJJ', 'hh:mm']);
    cleanup();

    inGermany(<Field variant="time" onChange={() => {}} />);
    expect(placeholders()).toEqual(['hh:mm']);
  });

  it('shows the words of the screen in every variant', () => {
    render(<Field variant="date" placeholder="No end date" onChange={() => {}} />);
    expect(placeholders()).toEqual(['No end date']);
    cleanup();
    render(<Field variant="time" placeholder="No time" onChange={() => {}} />);
    expect(placeholders()).toEqual(['No time']);
    cleanup();
    render(<Field variant="datetime" placeholder="No time" onChange={() => {}} />);
    expect(placeholders()).toEqual(['No time', 'h:mm am']);
  });

  it('takes its name from the label of the screen', () => {
    for (const variant of ['date', 'time', 'datetime'] as const) {
      render(<><label htmlFor="due">Due</label><Field id="due" variant={variant} onChange={() => {}} /></>);
      expect(screen.getByRole('combobox', { name: 'Due' })).toBe(fields()[0]);
      cleanup();
    }
  });
});

describe('clearing', () => {
  it('empties a time from the button, from the keyboard and by deleting its text', () => {
    const onChange = vi.fn();
    render(<DateTimeField variant="time" value="14:35" onChange={onChange} clearable />);
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
    expect(onChange).toHaveBeenLastCalledWith('');
    cleanup();

    render(<DateTimeField variant="time" value="14:35" onChange={onChange} clearable />);
    fields()[0].setSelectionRange(0, fields()[0].value.length);
    fireEvent.keyDown(fields()[0], { key: 'Backspace' });
    expect(onChange).toHaveBeenCalledTimes(2);
    cleanup();

    render(<DateTimeField variant="time" value="14:35" onChange={onChange} clearable />);
    fireEvent.change(fields()[0], { target: { value: '' } });
    fireEvent.blur(fields()[0]);
    expect(onChange).toHaveBeenCalledTimes(3);
    expect(onChange).toHaveBeenLastCalledWith('');
  });

  it('clears from the button when the field is clearable', () => {
    const onChange = vi.fn();
    render(
      <DateTimeField variant="date" value={new Date(2026, 7, 13)} onChange={onChange} clearable />
    );

    fireEvent.click(screen.getByRole('button', { name: 'Clear' }));

    expect(onChange).toHaveBeenCalledWith(undefined);
    expect(fields()[0].value).toBe('');
  });

  it('clears on Backspace only when the whole field is selected', () => {
    const onChange = vi.fn();
    render(
      <DateTimeField variant="date" value={new Date(2026, 7, 13)} onChange={onChange} clearable />
    );

    const [input] = fields();
    input.setSelectionRange(2, 2);
    fireEvent.keyDown(input, { key: 'Backspace' });
    expect(onChange).not.toHaveBeenCalled();

    input.setSelectionRange(0, input.value.length);
    fireEvent.keyDown(input, { key: 'Backspace' });
    expect(onChange).toHaveBeenCalledWith(undefined);
  });

  it('leaves a non-clearable value alone when its text is emptied', () => {
    const onChange = vi.fn();
    render(<DateTimeField variant="date" value={new Date(2026, 7, 13)} onChange={onChange} />);

    const [input] = fields();
    fireEvent.change(input, { target: { value: '' } });
    fireEvent.blur(input);

    expect(onChange).not.toHaveBeenCalled();
    expect(input.value).toBe('08/13/2026');
  });
});

describe('keyboard', () => {
  it('steps the date a day at a time without committing', () => {
    const onChange = vi.fn();
    render(<DateTimeField variant="date" value={new Date(2026, 7, 13)} onChange={onChange} />);

    const [input] = fields();
    fireEvent.keyDown(input, { key: 'ArrowUp' });

    expect(input.value).toBe('08/12/2026');
    expect(onChange).not.toHaveBeenCalled();

    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onChange.mock.calls[0][0]).toEqual(new Date(2026, 7, 12));
  });

  it('steps time by the rail granularity, and by five minutes with Shift', () => {
    render(<DateTimeField variant="time" value="14:37" onChange={() => {}} clock="24h" />);

    const [input] = fields();
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(input.value).toBe('14:45');

    fireEvent.keyDown(input, { key: 'ArrowUp', shiftKey: true });
    expect(input.value).toBe('14:40');
  });
});

describe('parsing rules', () => {
  // What the field prints must be what the field will take back. A display
  // pattern and a parse order derived from different sources is how a date
  // silently moves on a blur.
  it('round-trips display -> parse in every country shape we ship', () => {
    const date = new Date(2026, 7, 13);

    for (const country of ['US', 'AU', 'GB', 'DE', 'CA', 'BR', 'NL', 'SE', 'HU', 'XX']) {
      const shape = countryDateFormat(country);
      const printed = formatDateFns(date, shape.datePattern);
      expect(parseDateInput(printed, shape)).toEqual(date);
      // The placeholder promises the same order the parser reads.
      expect(getDatePlaceholder(shape)).toBe(
        shape.datePattern.replace('MM', 'mm').replace('dd', 'dd')
      );
    }
  });

  it('takes the shortcuts the timesheet already knew, and refuses nonsense', () => {
    expect(parseTimeInput('930p')).toBe('21:30');
    expect(parseTimeInput('9a')).toBe('09:00');
    expect(parseTimeInput('14.35')).toBe('14:35');
    expect(parseTimeInput('1435')).toBe('14:35');
    expect(parseTimeInput('25:00')).toBeNull();
  });

  it('reads dates in the country order, with relative words and offsets', () => {
    const today = new Date(2026, 7, 13);

    const IT = countryDateFormat('IT');
    const US = countryDateFormat('US');

    expect(parseDateInput('13/8', IT, { today })).toEqual(new Date(2026, 7, 13));
    expect(parseDateInput('13/08/26', IT, { today })).toEqual(new Date(2026, 7, 13));
    expect(parseDateInput('130826', IT, { today })).toEqual(new Date(2026, 7, 13));
    expect(parseDateInput('08/13/2026', US, { today })).toEqual(new Date(2026, 7, 13));
    // Pasted ISO reads as ISO in every country, never as 2026 months.
    expect(parseDateInput('2026-08-13', IT, { today })).toEqual(new Date(2026, 7, 13));
    expect(parseDateInput('yesterday', US, { today })).toEqual(new Date(2026, 7, 12));
    expect(parseDateInput('+7', US, { today })).toEqual(new Date(2026, 7, 20));
    expect(parseDateInput('31/02/2026', IT, { today })).toBeNull();
  });

  it('lets only characters a valid entry could hold be typed', () => {
    expect(isTypableDateText('13/08/2026')).toBe(true);
    expect(isTypableDateText('13/')).toBe(true);
    expect(isTypableDateText('-3')).toBe(true);
    expect(isTypableDateText('tod')).toBe(true);
    expect(isTypableDateText('ogg', { words: ['Oggi'] })).toBe(true);
    expect(isTypableDateText('abc')).toBe(false);
    expect(isTypableDateText('13/08/2026x')).toBe(false);

    expect(isTypableTimeText('14:3')).toBe(true);
    expect(isTypableTimeText('1435')).toBe(true);
    expect(isTypableTimeText('2:35p')).toBe(true);
    expect(isTypableTimeText('9a')).toBe(true);
    expect(isTypableTimeText('p')).toBe(false);
    expect(isTypableTimeText('abc')).toBe(false);
  });

  it('builds a quarter-hour rail that still carries the odd minute', () => {
    expect(buildTimeOptions(undefined, 15)).toHaveLength(96);
    expect(buildTimeOptions('14:30', 15)).toHaveLength(96);

    const withExact = buildTimeOptions('14:37', 15);
    expect(withExact).toHaveLength(97);
    expect(withExact[withExact.indexOf('14:30') + 1]).toBe('14:37');
  });
});

/**
 * alga-2026-0002591: a day pick followed by a time that is NOT the one already
 * held (nor midnight). The older "keeps the panel" test picks the time the
 * value already had, so it could not tell a committed pick from a no-op.
 */
describe('datetime: day pick, then a time other than the held one', () => {
  function Controlled({
    initial,
    onCommit,
    timeFormat,
    minDate,
  }: {
    initial?: Date;
    onCommit: (date?: Date) => void;
    timeFormat: '12h' | '24h';
    minDate?: Date;
  }) {
    const [value, setValue] = React.useState<Date | undefined>(initial);
    return (
      <DateTimeField
        variant="datetime"
        value={value}
        minDate={minDate}
        clock={timeFormat}
        onChange={(next) => {
          const date = next instanceof Date ? next : undefined;
          setValue(date);
          onCommit(date);
        }}
      />
    );
  }

  const dayButton = (day: string) => {
    const button = screen
      .getAllByRole('button')
      .find((candidate) => candidate.textContent === day && !(candidate as HTMLButtonElement).disabled);
    if (!button) throw new Error(`no enabled day button ${day}`);
    return button;
  };

  const cases: { name: string; timeFormat: '12h' | '24h'; option: string; shown: string; h: number; m: number }[] = [
    { name: '12h, morning quarter', timeFormat: '12h', option: '9:15 AM', shown: '9:15 AM', h: 9, m: 15 },
    { name: '12h, afternoon quarter', timeFormat: '12h', option: '4:45 PM', shown: '4:45 PM', h: 16, m: 45 },
    { name: '24h, morning quarter', timeFormat: '24h', option: '09:15', shown: '09:15', h: 9, m: 15 },
    { name: '24h, evening quarter', timeFormat: '24h', option: '21:30', shown: '21:30', h: 21, m: 30 },
  ];

  for (const c of cases) {
    it(`commits the rail pick from an empty value (${c.name})`, () => {
      const seen: (Date | undefined)[] = [];
      render(<Controlled onCommit={(d) => seen.push(d)} timeFormat={c.timeFormat} />);

      const [dateInput, timeInput] = fields();
      fireEvent.focus(dateInput);
      fireEvent.click(dayButton('17'));
      fireEvent.click(screen.getByRole('option', { name: c.option }));

      const last = seen.at(-1) as Date;
      expect(last.getDate()).toBe(17);
      expect(last.getHours()).toBe(c.h);
      expect(last.getMinutes()).toBe(c.m);
      expect(timeInput.value).toBe(c.shown);
    });

    it(`commits the rail pick over a different held time (${c.name})`, () => {
      const seen: (Date | undefined)[] = [];
      render(<Controlled initial={new Date(2026, 7, 13, 14, 35)} onCommit={(d) => seen.push(d)} timeFormat={c.timeFormat} />);

      const [dateInput, timeInput] = fields();
      fireEvent.focus(dateInput);
      fireEvent.click(dayButton('17'));
      fireEvent.click(screen.getByRole('option', { name: c.option }));

      const last = seen.at(-1) as Date;
      expect(last.getDate()).toBe(17);
      expect(last.getHours()).toBe(c.h);
      expect(last.getMinutes()).toBe(c.m);
      expect(timeInput.value).toBe(c.shown);
    });
  }

  it('commits the rail pick when minDate is the same day (the End Time case)', () => {
    const seen: (Date | undefined)[] = [];
    const minDate = new Date(2026, 7, 13, 9, 0);
    render(
      <Controlled
        initial={new Date(2026, 7, 13, 9, 0)}
        minDate={minDate}
        onCommit={(d) => seen.push(d)}
        timeFormat="12h"
      />
    );

    const [dateInput, timeInput] = fields();
    fireEvent.focus(dateInput);
    fireEvent.click(dayButton('13'));
    fireEvent.click(screen.getByRole('option', { name: '10:45 AM' }));

    const last = seen.at(-1) as Date;
    expect(formatDateFns(last, 'yyyy-MM-dd HH:mm')).toBe('2026-08-13 10:45');
    expect(timeInput.value).toBe('10:45 AM');
  });

  it('commits a typed time after the day pick, in 12h and in 24h', () => {
    for (const [timeFormat, typed, shown] of [
      ['12h', '3:37 PM', '3:37 PM'],
      ['24h', '15:37', '15:37'],
    ] as const) {
      const seen: (Date | undefined)[] = [];
      const { unmount } = render(<Controlled onCommit={(d) => seen.push(d)} timeFormat={timeFormat} />);

      const [dateInput, timeInput] = fields();
      fireEvent.focus(dateInput);
      fireEvent.click(dayButton('17'));
      fireEvent.change(timeInput, { target: { value: typed } });
      fireEvent.keyDown(timeInput, { key: 'Enter' });

      const last = seen.at(-1) as Date;
      expect(last.getDate()).toBe(17);
      expect(last.getHours()).toBe(15);
      expect(last.getMinutes()).toBe(37);
      expect(timeInput.value).toBe(shown);
      unmount();
    }
  });

  it('round-trips every quarter-hour row through display and parse, in both formats', () => {
    const options = buildTimeOptions(undefined);
    expect(options).toHaveLength(96);
    for (const format of ['12h', '24h'] as const) {
      for (const option of options) {
        expect(parseTimeInput(formatTimeDisplay(option, format))).toBe(option);
      }
    }
  });
});

/**
 * alga-2026-0002591. Clicking into an input that already holds the cursor
 * collapses its selection to a caret, so the typed entry used to run on after
 * the committed text ("12:002 AM") and be refused. These tests force the caret
 * explicitly: plain user.type clicks first, which re-selects and hid the bug.
 */
describe('typing into a committed value without selecting it first', () => {
  function Controlled({
    variant,
    initial,
    onCommit,
    timeFormat = '12h',
    minDate,
  }: {
    variant: 'date' | 'datetime';
    initial?: Date;
    onCommit: (date?: Date) => void;
    timeFormat?: '12h' | '24h';
    minDate?: Date;
  }) {
    const [value, setValue] = React.useState<Date | undefined>(initial);
    return (
      <DateTimeField
        variant={variant}
        value={value}
        minDate={minDate}
        clock={timeFormat}
        onChange={(next) => {
          const date = next instanceof Date ? next : undefined;
          setValue(date);
          onCommit(date);
        }}
      />
    );
  }

  const dayButton = (day: string) => {
    const button = screen
      .getAllByRole('button')
      .find((candidate) => candidate.textContent === day && !(candidate as HTMLButtonElement).disabled);
    if (!button) throw new Error(`no enabled day button ${day}`);
    return button;
  };

  // focusField re-selects the text a frame after the day pick; wait that out so
  // the caret placed by the test is the one the user would have.
  const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

  const timeCases = [
    { name: '12h', timeFormat: '12h' as const, typed: ['2:30 PM', '2:30p', '1430'], shown: '2:30 PM' },
    { name: '24h', timeFormat: '24h' as const, typed: ['14:30', '1430'], shown: '14:30' },
  ];
  const minDates = [
    { name: 'no minDate', minDate: undefined },
    { name: 'minDate set', minDate: new Date(2026, 7, 13, 0, 0) },
  ];
  const carets = ['start', 'middle', 'end'] as const;

  for (const c of timeCases) {
    for (const m of minDates) {
      for (const where of carets) {
        for (const typed of c.typed) {
          it(`replaces the held time with "${typed}" from a caret at the ${where} (${c.name}, ${m.name})`, async () => {
            const user = userEvent.setup();
            const seen: (Date | undefined)[] = [];
            render(
              <Controlled
                variant="datetime"
                initial={new Date(2026, 7, 13, 0, 0)}
                minDate={m.minDate}
                timeFormat={c.timeFormat}
                onCommit={(d) => seen.push(d)}
              />
            );

            const [dateInput, timeInput] = fields();
            await user.click(dateInput);
            await user.click(dayButton('17'));
            await settle();

            expect(document.activeElement).toBe(timeInput);
            const held = timeInput.value;
            const caret =
              where === 'start' ? 0 : where === 'end' ? held.length : held.indexOf(':') + 3;
            timeInput.setSelectionRange(caret, caret);

            await user.keyboard(typed);
            expect(timeInput.value).toBe(typed);
            await user.keyboard('{Enter}');

            const last = seen.at(-1) as Date;
            expect(formatDateFns(last, 'yyyy-MM-dd HH:mm')).toBe('2026-08-17 14:30');
            expect(timeInput.value).toBe(c.shown);
            expect(timeInput.getAttribute('aria-invalid')).toBeNull();
          });
        }
      }
    }
  }

  it('also works on a time-only field whose caret was never moved off the end', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<DateTimeField variant="time" value="09:00" onChange={onChange} />);

    const [input] = fields();
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
    await user.keyboard('2:30 PM{Enter}');

    expect(onChange).toHaveBeenCalledWith('14:30');
  });

  for (const minDate of [undefined, new Date(2026, 8, 1)]) {
    for (const where of carets) {
      it(`replaces the held date from a caret at the ${where} (${minDate ? 'minDate set' : 'no minDate'})`, async () => {
        const user = userEvent.setup();
        const seen: (Date | undefined)[] = [];
        render(
          <Controlled
            variant="date"
            initial={new Date(2026, 8, 30)}
            minDate={minDate}
            onCommit={(d) => seen.push(d)}
          />
        );

        const [input] = fields();
        expect(input.value).toBe('09/30/2026');
        input.focus();
        const caret = where === 'start' ? 0 : where === 'end' ? input.value.length : 3;
        input.setSelectionRange(caret, caret);

        await user.keyboard('10/05/2026');
        expect(input.value).toBe('10/05/2026');
        await user.keyboard('{Enter}');

        expect(seen.at(-1)).toEqual(new Date(2026, 9, 5));
      });
    }
  }

  it('replaces the date half of a datetime from a caret, then the time half too', async () => {
    const user = userEvent.setup();
    const seen: (Date | undefined)[] = [];
    render(<Controlled variant="datetime" initial={new Date(2026, 8, 30, 9, 0)} onCommit={(d) => seen.push(d)} />);

    const [dateInput, timeInput] = fields();
    dateInput.focus();
    dateInput.setSelectionRange(dateInput.value.length, dateInput.value.length);
    await user.keyboard('10/05/2026{Enter}');
    await settle();
    timeInput.focus();
    timeInput.setSelectionRange(timeInput.value.length, timeInput.value.length);
    await user.keyboard('2:30 PM{Enter}');

    expect(formatDateFns(seen.at(-1) as Date, 'yyyy-MM-dd HH:mm')).toBe('2026-10-05 14:30');
  });

  it('keeps the whole value selected through the first click after a day pick', async () => {
    const user = userEvent.setup();
    render(<Controlled variant="datetime" initial={new Date(2026, 7, 13, 0, 0)} onCommit={() => {}} />);

    const [dateInput, timeInput] = fields();
    await user.click(dateInput);
    await user.click(dayButton('17'));
    await settle();

    await user.pointer({ keys: '[MouseLeft]', target: timeInput, offset: 3 });
    expect([timeInput.selectionStart, timeInput.selectionEnd]).toEqual([0, timeInput.value.length]);

    // Typing now replaces the value, caret or no caret.
    await user.keyboard('2:30 PM{Enter}');
    expect(timeInput.value).toBe('2:30 PM');

    // Only a later click lands a caret.
    await user.pointer({ keys: '[MouseLeft]', target: timeInput, offset: 3 });
    expect([timeInput.selectionStart, timeInput.selectionEnd]).toEqual([3, 3]);
  });

  it('keeps the selection on the date half when focus arrives from the time half', async () => {
    const user = userEvent.setup();
    render(<Controlled variant="datetime" initial={new Date(2026, 7, 13, 9, 0)} onCommit={() => {}} />);

    const [dateInput, timeInput] = fields();
    await user.click(timeInput);
    expect(document.activeElement).toBe(timeInput);

    // Chrome lands the click's caret after the focus handler has selected the
    // text; jsdom does not, so stand in for it once React has seen the focus.
    const collapse = (event: FocusEvent) => {
      const target = event.target as HTMLInputElement;
      target.setSelectionRange(3, 3);
    };
    document.addEventListener('focusin', collapse);

    // The time half blurs while the date half is claiming its first click.
    await user.pointer({ keys: '[MouseLeft]', target: dateInput, offset: 3 });
    expect(document.activeElement).toBe(dateInput);
    expect([dateInput.selectionStart, dateInput.selectionEnd]).toEqual([0, dateInput.value.length]);

    // And the other way round.
    await user.pointer({ keys: '[MouseLeft]', target: timeInput, offset: 2 });
    expect([timeInput.selectionStart, timeInput.selectionEnd]).toEqual([0, timeInput.value.length]);
    document.removeEventListener('focusin', collapse);
  });

  describe('guard: only an untouched committed value is overwritten, and only by an insertion that makes no valid entry', () => {
    it('judges a keystroke against text the user has already changed, as before', async () => {
      const user = userEvent.setup();
      const onChange = vi.fn();
      render(<DateTimeField variant="time" value="09:00" onChange={onChange} />);

      const [input] = fields();
      input.focus();
      input.setSelectionRange(input.value.length, input.value.length);
      await user.keyboard('2:30 PM');
      expect(input.value).toBe('2:30 PM');

      // A stray letter at the end is refused...
      input.setSelectionRange(input.value.length, input.value.length);
      await user.keyboard('x');
      expect(input.value).toBe('2:30 PM');

      // ...an insertion mid-text that makes no entry is refused, not turned into "5"...
      input.setSelectionRange(4, 4);
      await user.keyboard('5');
      expect(input.value).toBe('2:30 PM');

      // ...and a deliberate deletion still lands.
      input.setSelectionRange(4, 4);
      await user.keyboard('{Backspace}');
      expect(input.value).toBe('2:3 PM');
      expect(onChange).not.toHaveBeenCalled();
    });

    it('keeps an insertion that makes a valid time: 2:30 PM with a 1 before the 2 is 12:30 PM', async () => {
      const user = userEvent.setup();
      const onChange = vi.fn();
      render(<DateTimeField variant="time" value="14:30" onChange={onChange} />);

      const [input] = fields();
      expect(input.value).toBe('2:30 PM');
      input.focus();
      input.setSelectionRange(0, 0);
      await user.keyboard('1');
      expect(input.value).toBe('12:30 PM');
      await user.keyboard('{Enter}');
      expect(onChange).toHaveBeenCalledWith('12:30');
    });

    it('keeps an insertion that makes a valid time: 1:30 PM with a 0 after the 1 is 10:30 PM', async () => {
      const user = userEvent.setup();
      const onChange = vi.fn();
      render(<DateTimeField variant="time" value="13:30" onChange={onChange} />);

      const [input] = fields();
      expect(input.value).toBe('1:30 PM');
      input.focus();
      input.setSelectionRange(1, 1);
      await user.keyboard('0{Enter}');
      expect(onChange).toHaveBeenCalledWith('22:30');
    });

    it('keeps an insertion that makes a valid date when the display is not padded', async () => {
      const user = userEvent.setup();
      const onChange = vi.fn();
      render(
        <DateFormatProvider dateFormat={{ ...SYSTEM_DATE_FORMAT, datePattern: 'M/d/yyyy' }}>
          <DateTimeField variant="date" value={new Date(2026, 8, 5)} onChange={onChange} />
        </DateFormatProvider>
      );

      const [input] = fields();
      expect(input.value).toBe('9/5/2026');
      input.focus();
      input.setSelectionRange(2, 2);
      await user.keyboard('1');
      expect(input.value).toBe('9/15/2026');
      await user.keyboard('{Enter}');
      expect(onChange.mock.calls[0][0]).toEqual(new Date(2026, 8, 15));
    });

    it('does not rewrite a selection that is replaced inside a committed value', async () => {
      const user = userEvent.setup();
      render(<DateTimeField variant="date" value={new Date(2026, 8, 30)} onChange={() => {}} />);

      const [input] = fields();
      input.focus();
      input.setSelectionRange(3, 5);
      await user.keyboard('1');
      expect(input.value).toBe('09/1/2026');
    });
  });

  it('describes a plain insertion by common prefix and suffix', () => {
    expect(diffTextEdit('12:00 AM', '12:002 AM')).toEqual({ inserted: '2', removed: 0, start: 5 });
    expect(diffTextEdit('12:00 AM', '12:0 AM')).toEqual({ inserted: '', removed: 1, start: 4 });
    expect(diffTextEdit('09/30/2026', '09/1/2026')).toEqual({ inserted: '1', removed: 2, start: 3 });
    expect(diffTextEdit('', '2')).toEqual({ inserted: '2', removed: 0, start: 0 });
  });
});
