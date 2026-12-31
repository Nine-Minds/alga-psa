/** @vitest-environment jsdom */
import React, { useState } from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('../../lib/i18n/client', () => {
  const t = (_key: string, options?: Record<string, unknown>) =>
    String(options?.defaultValue ?? _key).replace(/{{(\w+)}}/g, (_match, name) => String(options?.[name]));
  return { useTranslation: () => ({ t }) };
});

// The real CustomSelect: it does not report a pick of the value it already has.
import { CsvFileFormatControls } from './CsvFileFormatControls';
import { useCsvFile } from './useCsvFile';

beforeAll(() => {
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
  Element.prototype.scrollIntoView ??= () => {};
});

const FILE = { arrayBuffer: async () => Uint8Array.from('Name;Preis\nMüller;1,5\n', (char) => char.charCodeAt(0)).buffer } as unknown as File;
const changes = vi.fn();

function ImportWindow() {
  const csv = useCsvFile();
  const [otherError, setOtherError] = useState('');
  return (
    <>
      <button onClick={() => { void csv.open(FILE); setOtherError('Name is not mapped'); }}>Open</button>
      <p>{otherError}</p>
      {csv.contents && (
        <CsvFileFormatControls
          id="x" format={csv.contents.format} detected={csv.contents.detected} sampleRows={csv.contents.rows} showDecimalMark
          onChange={(change) => {
            changes(change);
            if (change.delimiter || change.decimalMark) return 'Not possible';
            try { csv.change(change); return null; } catch (error) { return csv.errorText(error); }
          }}
        />
      )}
    </>
  );
}

const openList = (list: string) => act(async () => { fireEvent.keyDown(document.getElementById(`x-csv-${list}`)!, { key: 'Enter' }); });
const pick = async (list: string, name: RegExp) => {
  await openList(list);
  await act(async () => { fireEvent.keyDown(screen.getByRole('option', { name }), { key: 'Enter' }); });
};
const failure = () => document.getElementById('x-csv-format-error')?.textContent;

describe('a format change that fails', () => {
  it.each([
    ['encoding', /^UTF-8$/, /^Windows-1252/, /text encoding of this file could not be read/],
    ['delimiter', /^Tab$/, /^Semicolon/, /Not possible/],
    ['decimal-mark', /^Point/, /^Comma/, /Not possible/],
  ])('%s: is explained each time, until the user goes back to the format in use', async (list, wrong, current, message) => {
    changes.mockClear();
    render(<ImportWindow />);
    await act(async () => { fireEvent.click(screen.getByText('Open')); });

    await pick(list, wrong);
    expect(failure()).toMatch(message);
    await pick(list, wrong);
    expect(failure()).toMatch(message);
    expect(changes).toHaveBeenCalledTimes(2);

    await pick(list, current);
    expect(changes).toHaveBeenCalledTimes(2); // the select has nothing to report
    expect(failure()).toBeUndefined();
    expect(document.getElementById(`x-csv-${list}`)?.textContent).toMatch(current);
    expect(document.getElementById('x-csv-sample')?.textContent).toContain('Müller');
    expect(screen.getByText('Name is not mapped')).toBeTruthy();
  });
});
