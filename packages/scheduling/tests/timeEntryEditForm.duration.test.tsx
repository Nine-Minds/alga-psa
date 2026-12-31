// @vitest-environment jsdom
/** The duration fields of the real TimeEntryEditForm: what is typed is what the entry holds. */
import React, { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

vi.mock('../src/lib/contractLineDisambiguation', () => ({
  getEligibleContractLinesForUI: async () => [],
  getClientIdForWorkItem: async () => 'client-1',
}));
vi.mock('@alga-psa/ui/lib/i18n/client', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useTranslation: () => ({ t: (k: string, o?: any) => (typeof o === 'string' ? o : o?.defaultValue ?? k) }),
  useFormatters: () => ({ locale: 'en', dateFormat: { dateOrder: 'mdy', timeFormat: '12h' }, formatDate: (v: any) => String(v) }),
  translate: (_n: string, k: string, o?: any) => o?.defaultValue ?? k,
}));

import TimeEntryEditForm from '../src/components/time-management/time-entry/time-sheet/TimeEntryEditForm';
import { calculateDuration } from '../src/components/time-management/time-entry/time-sheet/utils';

const START = '2026-09-01T08:00:00Z';
const baseEntry: any = {
  work_item_id: 'ticket-1', work_item_type: 'ticket', entry_id: '', user_id: '', isNew: true, tempId: 't1',
  start_time: START, end_time: '2026-09-01T10:00:00Z', billable_duration: 120, notes: '',
  service_id: 'service-1', approval_status: 'DRAFT', created_at: START, updated_at: START,
};

let current: any;
function Harness({ initial, workTimeZone, showErrors }: { initial: any; workTimeZone?: string; showErrors?: boolean }) {
  const [entry, setEntry] = useState(initial);
  const [timeInputs, setTimeInputs] = useState<Record<string, string>>({});
  current = entry;
  return (
    <TimeEntryEditForm
      id="f" entry={entry} index={0} isEditable services={[]} taxRegions={[]} totalDuration={0}
      timeInputs={timeInputs} workTimeZone={workTimeZone} showErrors={showErrors}
      onDelete={async () => {}} onUpdateEntry={(_index, next) => setEntry(next)}
      onUpdateTimeInputs={(inputs) => setTimeInputs((prev) => ({ ...prev, ...inputs }) as Record<string, string>)}
    />
  );
}

const field = (part: 'hours' | 'minutes') => document.getElementById(`f-duration-${part}-0`) as HTMLInputElement;
const type = (part: 'hours' | 'minutes', keys: string) => {
  fireEvent.change(field(part), { target: { value: '' } });
  for (const key of keys) fireEvent.change(field(part), { target: { value: field(part).value + key } });
};
const saved = () => [calculateDuration(new Date(current.start_time), new Date(current.end_time)), current.billable_duration];
const shown = () => [field('hours').value, field('minutes').value];

describe('TimeEntryEditForm duration', () => {
  afterEach(cleanup);

  it.each([undefined, 'UTC'])('saves the hours typed into an emptied field (time zone %s)', (workTimeZone) => {
    // Noon in the browser's zone, so three hours stay on the same day wherever this runs.
    const start = workTimeZone ? new Date(START) : new Date(2026, 8, 1, 12);
    const initial = { ...baseEntry, start_time: start.toISOString(), end_time: new Date(+start + 2 * 3600000).toISOString() };
    render(<Harness initial={initial} workTimeZone={workTimeZone} />);
    type('hours', '');
    expect(shown()).toEqual(['', '0']);
    type('hours', '3');
    fireEvent.blur(field('hours'));
    expect(shown()).toEqual(['3', '0']);
    expect(saved()).toEqual([180, 180]);
  });

  it('saves the minutes typed into an emptied field', () => {
    render(<Harness initial={{ ...baseEntry, end_time: '2026-09-01T08:30:00Z', billable_duration: 30 }} workTimeZone="UTC" />);
    type('minutes', '45');
    fireEvent.blur(field('minutes'));
    expect(shown()).toEqual(['0', '45']);
    expect(saved()).toEqual([45, 45]);
  });

  it('keeps an entry that is not billable that way', () => {
    render(<Harness initial={{ ...baseEntry, billable_duration: 0 }} workTimeZone="UTC" />);
    type('hours', '3');
    expect(saved()).toEqual([180, 0]);
  });

  it('cuts typed hours to whole hours', () => {
    render(<Harness initial={baseEntry} workTimeZone="UTC" />);
    type('hours', '1.5');
    fireEvent.blur(field('hours'));
    expect(shown()).toEqual(['1', '0']);
    expect(saved()).toEqual([60, 60]);
  });

  it('asks for a duration while there is none and stops once one is typed', () => {
    render(<Harness initial={baseEntry} workTimeZone="UTC" showErrors />);
    type('hours', '');
    fireEvent.blur(field('hours'));
    expect(shown()).toEqual(['0', '0']);
    expect(screen.getByText('Duration must be at least 1 minute')).toBeTruthy();
    type('hours', '3');
    expect(screen.queryByText('Duration must be at least 1 minute')).toBeNull();
    expect(screen.queryByText('Start time must be earlier than end time')).toBeNull();
  });
});
