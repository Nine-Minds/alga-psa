/* @vitest-environment jsdom */

import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render } from '@testing-library/react';

const ENTRY_ID = '3f2b8c1e-6a4d-4e7b-9c1a-2d5e8f0a7b64';

const hoisted = vi.hoisted(() => ({
  search: '',
  panelProps: [] as any[],
  calendarProps: [] as any[],
}));

vi.mock('@alga-psa/scheduling/actions', () => ({
  getAppointmentRequests: vi.fn(async () => ({ success: true, data: [] })),
  getAvailabilitySettingsAccess: vi.fn(async () => ({
    success: true,
    data: { canReadSystemSettings: true, canManageUserHours: true },
  })),
}));

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(hoisted.search),
  usePathname: () => '/msp/schedule',
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({
    t: (_key: string, opts?: { defaultValue?: string }) => opts?.defaultValue ?? _key,
  }),
}));

vi.mock('lucide-react', () => ({
  Calendar: () => null,
  Settings: () => null,
}));

vi.mock('@alga-psa/ui/components/Button', () => ({
  Button: ({ id, onClick, className, children }: any) => (
    <button id={id} className={className} onClick={onClick}>{children}</button>
  ),
}));

vi.mock('@alga-psa/ui/components/Badge', () => ({
  Badge: ({ children }: any) => <span>{children}</span>,
}));

vi.mock('../src/components/schedule/ScheduleCalendar', () => ({
  default: (props: any) => {
    hoisted.calendarProps.push(props);
    return null;
  },
}));
vi.mock('../src/components/schedule/AvailabilitySettings', () => ({ default: () => null }));
vi.mock('../src/components/schedule/AppointmentRequestsPanel', () => ({
  default: (props: any) => {
    hoisted.panelProps.push(props);
    return null;
  },
}));

import SchedulePage from '../src/components/schedule/SchedulePage';

const lastCalendar = () => hoisted.calendarProps[hoisted.calendarProps.length - 1];

describe('SchedulePage schedule entry URL selection', () => {
  beforeEach(() => {
    window.sessionStorage.clear();
    hoisted.panelProps.length = 0;
    hoisted.calendarProps.length = 0;
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('passes a valid URL selection to the calendar', async () => {
    hoisted.search = `entryId=${ENTRY_ID}&scheduleDate=2031-03-10&scheduleView=day`;
    render(<SchedulePage />);
    await act(async () => {});

    expect(lastCalendar().entrySelection).toEqual({ entryId: ENTRY_ID, date: '2031-03-10', view: 'day' });
  });

  it('parses the occurrence and ignores a malformed one', async () => {
    hoisted.search = `entryId=${ENTRY_ID}&occurrenceStart=2031-03-10T09%3A00%3A00.000Z&scheduleDate=2031-03-10&scheduleView=week`;
    render(<SchedulePage />);
    await act(async () => {});
    expect(lastCalendar().entrySelection).toEqual({ entryId: ENTRY_ID, occurrenceStart: '2031-03-10T09:00:00.000Z', date: '2031-03-10', view: 'week' });

    hoisted.calendarProps.length = 0;
    hoisted.search = `entryId=${ENTRY_ID}&occurrenceStart=garbage&scheduleDate=2031-03-10`;
    render(<SchedulePage />);
    await act(async () => {});
    expect(lastCalendar().entrySelection).toBeNull();
  });

  it('passes no link without the parameter, and leaves the requests panel closed', async () => {
    hoisted.search = '';
    render(<SchedulePage />);
    await act(async () => {});
    expect(lastCalendar().entrySelection).toBeNull();
    expect(hoisted.panelProps[hoisted.panelProps.length - 1].isOpen).toBe(false);
  });
});
