/** @vitest-environment jsdom */
import React from 'react';
import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../lib/i18n/client', () => {
  const t = (_key: string, options: Record<string, unknown>) =>
    String(options.defaultValue).replace(/{{(\w+)}}/g, (_match, name) => String(options[name]));
  return { useTranslation: () => ({ t }) };
});
vi.mock('../CustomSelect', () => ({
  default: ({ id, label, options, value, onValueChange }: any) => (
    <label>{label}
      <select id={id} value={value} onChange={(event) => onValueChange(event.target.value)}>
        {options.map((option: any) => <option key={option.value} value={option.value}>{option.label}</option>)}
      </select>
    </label>
  ),
}));

import { CsvFileFormatControls, CsvUnevenRowsNotice } from './CsvFileFormatControls';
import { useCsvFile } from './useCsvFile';

const windows1252 = (text: string) => Uint8Array.from(text, (char) => char.charCodeAt(0));
const fileOf = (bytes: Uint8Array) => ({ arrayBuffer: async () => bytes.buffer }) as unknown as File;

afterEach(cleanup);

describe('useCsvFile', () => {
  it('reads the file again as the user says, and keeps the last reading when that fails', async () => {
    const { result } = renderHook(() => useCsvFile());
    await act(() => result.current.open(fileOf(windows1252('Name;Preis\nMüller;1,5\nKurz\n'))));
    expect(result.current.contents).toMatchObject({
      headers: ['Name', 'Preis'], rows: [['Müller', '1,5']], rowNumbers: [2],
      format: { encoding: 'windows-1252', delimiter: ';', decimalMark: 'comma' },
    });
    expect(result.current.unevenRowText(result.current.contents!.unevenRows[0])).toBe('Row 3 has the wrong number of columns: 1 instead of 2.');

    let failure: unknown;
    act(() => { try { result.current.change({ encoding: 'utf-8' }); } catch (error) { failure = error; } });
    expect(result.current.errorText(failure)).toMatch(/text encoding of this file could not be read/);
    expect(result.current.errorText(new Error('x'))).toBeNull();
    expect(result.current.contents?.format.encoding).toBe('windows-1252');

    // The decimal mark follows the separator until the user chooses one.
    act(() => { result.current.change({ delimiter: ',' }); });
    expect(result.current.contents?.format).toEqual({ encoding: 'windows-1252', delimiter: ',', decimalMark: 'point' });
    act(() => { result.current.change({ decimalMark: 'point' }); });
    act(() => { result.current.change({ delimiter: ';' }); });
    expect(result.current.contents?.format.decimalMark).toBe('point');

    act(() => result.current.clear());
    expect(result.current.contents).toBeNull();
  });

  it('forgets the former file when the next one cannot be read', async () => {
    const { result } = renderHook(() => useCsvFile());
    await act(() => result.current.open(fileOf(windows1252('a,b\n1,2\n'))));
    await act(() => expect(result.current.open(fileOf(windows1252('')))).rejects.toMatchObject({ code: 'empty' }));
    expect(result.current.contents).toBeNull();
  });
});

describe('CsvFileFormatControls', () => {
  it('shows what was detected, a row to judge it by, and reports a change', () => {
    const onChange = vi.fn();
    render(
      <CsvFileFormatControls
        id="x"
        format={{ encoding: 'utf-8', delimiter: ',', decimalMark: 'point' }}
        detected={{ encoding: 'windows-1252', delimiter: ';' }}
        onChange={onChange}
        sampleRows={[['Plain'], ['Müller', '', 'Köln']]}
      />,
    );
    expect(screen.getByText('Windows-1252 (ANSI) – detected')).toBeTruthy();
    expect(screen.getByText('Semicolon (;) – detected')).toBeTruthy();
    expect(screen.queryByText('Vertical bar (|)')).toBeNull();
    expect(screen.queryByLabelText('Decimal mark')).toBeNull();
    expect(document.getElementById('x-csv-sample')?.textContent).toContain('Müller · Köln');
    fireEvent.change(document.getElementById('x-csv-delimiter')!, { target: { value: '\t' } });
    expect(onChange).toHaveBeenCalledWith({ delimiter: '\t' });
  });

  it('lists the first rows that are left out, and says when none is left', () => {
    const rows = Array.from({ length: 25 }, (_, index) => ({ row: index + 2, found: 1, expected: 2 }));
    const notice = (hasUsableRows: boolean) => (
      <CsvUnevenRowsNotice id="x" rows={rows} hasUsableRows={hasUsableRows} textOf={({ row }) => `Row ${row}`} />
    );
    const { rerender } = render(notice(true));
    expect(screen.getByText(/which will be left out: 25/)).toBeTruthy();
    expect(screen.getAllByText(/^Row /)).toHaveLength(20);
    expect(screen.getByText('…and 5 more')).toBeTruthy();
    rerender(notice(false));
    expect(screen.getByText(/nothing can be imported/)).toBeTruthy();
  });
});
