/* @vitest-environment jsdom */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { StopwatchContextProvider } from '@alga-psa/ui/context';

const h = vi.hoisted(() => ({ services: vi.fn(), defaultService: vi.fn() }));

vi.mock('../src/actions/timeEntryServices', () => ({ fetchServicesForTimeEntry: (...args: unknown[]) => h.services(...args) }));
vi.mock('../src/actions/timeEntryServiceDefaults', () => ({ resolveDefaultTicketTimeEntryService: (...args: unknown[]) => h.defaultService(...args) }));
vi.mock('../src/actions/timePeriodsActions', () => ({ getTimeEntryUserTimeZone: async () => 'UTC' }));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({ t: (key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? key }),
}));
vi.mock('@alga-psa/ui/components/SearchableSelect', () => ({
  default: ({ id, value, options, onChange, disabled }: any) => (
    <select id={id} value={value} disabled={disabled} onChange={(event) => onChange(event.target.value)}>
      <option value="" />
      {options.map((option: any) => <option key={option.value} value={option.value}>{option.label}</option>)}
    </select>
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

  async function open(stopwatchSession: any = null) {
    const ui = (current: any) => (
      <StopwatchContextProvider value={{ serverOffsetMs: 0, state: 'paused', getElapsedMs: () => 0 } as any}>
        <CommentTimeLogFields idPrefix="log" ticketId="ticket-1" onChange={onChange} stopwatchSession={current} />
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
    expect(last()).toEqual({ isValid: true, value: { durationMinutes: 20, serviceId: 'service-2', isBillable: true } });
  });

  it('asks for a service when there is no default', async () => {
    h.defaultService.mockResolvedValue({ serviceId: null, source: null });
    await open();
    fireEvent.change(field('duration-hours'), { target: { value: '1' } });
    expect(last().isValid).toBe(false);
    expect(field('error').textContent).toContain('Service is required');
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

  it('locks the duration of a session that spans work days', async () => {
    await open(session('2026-12-09T23:00:00.000Z'));
    expect(field('duration-hours').disabled).toBe(true);
    expect(last().isValid).toBe(true);
    expect(last().value.durationMinutes).toBeGreaterThan(12 * 60);
  });
});
