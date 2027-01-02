/* @vitest-environment jsdom */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import type { SelectOption } from '@alga-psa/ui/components/SearchableSelect';
import { StopwatchContextProvider } from '@alga-psa/ui/context';

const h = vi.hoisted(() => ({ services: vi.fn(), defaultService: vi.fn() }));

vi.mock('../src/actions/timeEntryServices', () => ({ fetchServicesForTimeEntry: (...args: unknown[]) => h.services(...args) }));
vi.mock('../src/actions/timeEntryServiceDefaults', () => ({ resolveDefaultTicketTimeEntryService: (...args: unknown[]) => h.defaultService(...args) }));
vi.mock('../src/actions/timePeriodsActions', () => ({ getTimeEntryUserTimeZone: async () => 'UTC' }));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useOptionalI18n: () => null,
  useFormatters: () => ({ formatDate: (date: Date) => date.toISOString() }),
  useTranslation: () => ({ t: (key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? key }),
}));
vi.mock('@alga-psa/ui/components/SearchableSelect', () => ({
  default: ({ id, value, options, onChange, disabled }: {
    id: string;
    value: string;
    options: SelectOption[];
    onChange: (value: string) => void;
    disabled?: boolean;
  }) => (
    <select id={id} value={value} disabled={disabled} onChange={(event) => onChange(event.target.value)}>
      <option value="" />
      {options.map((option) => (
        <option key={option.value} value={option.value} data-group={option.group}>{option.label}</option>
      ))}
    </select>
  ),
}));
vi.mock('@alga-psa/ui/components/TimePicker', () => ({
  TimePicker: ({ id, value, onChange, disabled }: any) => (
    <input id={id} value={value} disabled={disabled} onChange={(event) => onChange(event.target.value)} />
  ),
}));

import { CommentTimeLogFields } from '../src/components/time-management/time-entry/time-sheet/CommentTimeLogFields';

const NOW = new Date('2026-12-10T12:00:30.000Z');
const session = (startedAt: string, over: Record<string, unknown> = {}) => ({
  session_id: 'session-1', service_id: null, segments: [{ segment_id: 's', started_at: startedAt, ended_at: null }], ...over,
}) as any;

const field = (name: string) => document.getElementById(`log-${name}`) as HTMLInputElement;

describe('CommentTimeLogFields', () => {
  const onChange = vi.fn();
  const last = () => onChange.mock.calls.at(-1)![0];

  beforeEach(() => {
    vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
    onChange.mockReset();
    h.services.mockReset().mockResolvedValue([
      { id: 'service-1', name: 'Remote support' }, { id: 'service-2', name: 'On site' },
    ]);
    h.defaultService.mockReset().mockResolvedValue({ serviceId: 'service-1', source: 'tenant' });
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  async function open(stopwatchSession: any = null, getSuggestedMinutes?: () => number) {
    const ui = (current: any) => (
      <StopwatchContextProvider value={{ serverOffsetMs: 0, state: 'paused', getElapsedMs: () => 0 } as any}>
        <CommentTimeLogFields idPrefix="log" ticketId="ticket-1" onChange={onChange} stopwatchSession={current} getSuggestedMinutes={getSuggestedMinutes} />
      </StopwatchContextProvider>
    );
    let view!: ReturnType<typeof render>;
    await act(async () => { view = render(ui(stopwatchSession)); });
    await waitFor(() => expect(field('service').disabled).toBe(false));
    return { rerender: (current: any) => act(async () => { view.rerender(ui(current)); }) };
  }

  it('starts with the default service and needs a duration', async () => {
    await open();
    expect(last()).toMatchObject({ isValid: false, value: { durationMinutes: 0, serviceId: 'service-1', isBillable: true } });
    fireEvent.change(field('duration-minutes'), { target: { value: '20' } });
    fireEvent.change(field('service'), { target: { value: 'service-2' } });
    expect(last()).toEqual({
      isValid: true, isSuggested: false,
      value: { durationMinutes: 20, startTime: '2026-12-10T11:40:00.000Z', serviceId: 'service-2', isBillable: true },
    });
  });

  it('lists covered services first and still lets the author log time against an out-of-scope service', async () => {
    h.defaultService.mockResolvedValue({
      serviceId: 'service-2',
      source: 'scope',
      serviceScope: { inScopeServiceIds: ['service-2'], coversAllLabor: false },
    });

    await open();

    expect(h.defaultService).toHaveBeenCalledWith({
      workItemId: 'ticket-1', workItemType: 'ticket', includeServiceScope: true,
    });
    expect(Array.from(field('service').querySelectorAll('option[value]:not([value=""])'),
      (option) => [option.getAttribute('value'), option.getAttribute('data-group')],
    )).toEqual([
      ['service-2', null],
      ['service-1', 'Out of scope'],
    ]);
    expect(field('service').value).toBe('service-2');

    fireEvent.change(field('duration-minutes'), { target: { value: '20' } });
    fireEvent.change(field('service'), { target: { value: 'service-1' } });
    expect(last()).toMatchObject({ isValid: true, value: { serviceId: 'service-1', durationMinutes: 20 } });
  });

  it.each([
    ['a block covers all labor', { inScopeServiceIds: ['service-2'], coversAllLabor: true }],
    ['no covered service is offered', { inScopeServiceIds: ['service-3'], coversAllLabor: false }],
    ['all offered services are covered', { inScopeServiceIds: ['service-1', 'service-2'], coversAllLabor: false }],
  ])('keeps the picker flat when %s', async (_label, serviceScope) => {
    h.defaultService.mockResolvedValue({ serviceId: 'service-1', source: 'scope', serviceScope });

    await open();

    expect(field('service').querySelector('[data-group]')).toBeNull();
  });

  it('asks for a service when there is no default', async () => {
    h.defaultService.mockResolvedValue({ serviceId: null, source: null });
    await open();
    fireEvent.change(field('duration-hours'), { target: { value: '1' } });
    expect(last().isValid).toBe(false);
    expect(field('error').textContent).toContain('Service is required');
  });

  it('lets the duration be emptied while typing and shows 0 once it is left', async () => {
    await open();
    fireEvent.change(field('duration-minutes'), { target: { value: '20' } });
    fireEvent.change(field('duration-minutes'), { target: { value: '' } });
    expect(field('duration-minutes').value).toBe('');
    expect(last().value.durationMinutes).toBe(0);
    fireEvent.blur(field('duration-minutes'));
    expect(field('duration-minutes').value).toBe('0');
  });

  it('refuses a duration that reaches into yesterday', async () => {
    await open();
    fireEvent.change(field('duration-hours'), { target: { value: '13' } });
    expect(last().isValid).toBe(false);
    expect(field('error').textContent).toContain('same day');
  });

  it('prefills an editable duration from the stopwatch and forgets it when the session goes away', async () => {
    const { rerender } = await open(session('2026-12-10T11:30:00.000Z', { service_id: 'service-2' }));
    expect(last()).toMatchObject({
      isValid: true, value: { durationMinutes: 31, serviceId: 'service-2', stopwatchSessionId: 'session-1' },
    });
    fireEvent.change(field('duration-minutes'), { target: { value: '25' } });
    expect(last().value.durationMinutes).toBe(25);

    await rerender(null);
    expect(last()).toMatchObject({ isValid: false, value: { durationMinutes: 0 } });
    expect(last().value).not.toHaveProperty('stopwatchSessionId');
  });

  const change = (name: string, value: string) => fireEvent.change(field(name), { target: { value } });
  const shown = () => [field('start-time').value, field('end-time').value, last().value.durationMinutes];

  it('suggests the time on this ticket, ending now', async () => {
    await open(null, () => 25);
    expect(shown()).toEqual(['11:35', '12:00', 25]);
    expect(last()).toMatchObject({ isValid: true, isSuggested: true, value: { startTime: '2026-12-10T11:35:00.000Z' } });
  });

  it('logs hours worked away from the page when the start and end are moved', async () => {
    await open(null, () => 3);
    change('start-time', '08:30');
    expect(shown()).toEqual(['08:30', '12:00', 210]);
    expect(last().isSuggested).toBe(false);
    change('end-time', '11:00');
    expect(shown()).toEqual(['08:30', '11:00', 150]);
    change('duration-hours', '1');
    expect(shown()).toEqual(['08:30', '10:00', 90]);
    change('end-time', '08:00');
    expect(last().isValid).toBe(false);
    expect(field('error').textContent).toContain('Start time must be earlier');
  });

  it('never replaces what the author typed with a newer suggestion', async () => {
    let minutes = 10;
    const { rerender } = await open(null, () => minutes);
    change('duration-minutes', '45');
    minutes = 90;
    vi.setSystemTime(new Date('2026-12-10T12:05:00.000Z'));
    await rerender(null);
    expect(shown()).toEqual(['11:20', '12:05', 45]);
  });

  it('keeps the suggestion inside the current work day', async () => {
    vi.setSystemTime(new Date('2026-12-10T00:10:00.000Z'));
    await open(null, () => 60);
    expect(shown()).toEqual(['00:00', '00:10', 10]);
    expect(last().isValid).toBe(true);
    change('end-time', '00:05');
    expect(shown()).toEqual(['00:00', '00:05', 5]);
    expect(last().isValid).toBe(true);
  });

  it('prefers the stopwatch over the suggestion, and suggests nothing once its session is gone', async () => {
    const { rerender } = await open(session('2026-12-10T11:30:00.000Z'), () => 5);
    expect(shown()).toEqual(['11:30', '12:01', 31]);
    expect(last().isSuggested).toBe(false);
    await rerender(null);
    expect(last()).toMatchObject({ isValid: false, isSuggested: false, value: { durationMinutes: 0 } });
  });

  it('locks the duration of a session that spans work days', async () => {
    await open(session('2026-12-09T23:00:00.000Z'));
    expect(field('duration-hours').disabled).toBe(true);
    expect(last().isValid).toBe(true);
    expect(last().value.durationMinutes).toBeGreaterThan(12 * 60);
    // Each day is its own entry, so each is shown instead of one editable range.
    expect(field('start-time')).toBeNull();
    expect(field('days').children).toHaveLength(2);
    expect(last().value).not.toHaveProperty('startTime');
  });
});
