// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TimePeriodList } from '../src/components/time-management/time-entry/TimePeriodList';

const { push } = vi.hoisted(() => ({ push: vi.fn() }));

vi.mock('next/navigation', () => ({ useRouter: () => ({ push }) }));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({ t: (key: string, options?: { defaultValue: string }) => options?.defaultValue ?? key }),
  useFormatters: () => ({ formatDate: String, formatNumber: String }),
}));
vi.mock('@alga-psa/ui/components/DataTable', () => ({ DataTable: () => null }));

afterEach(() => {
  cleanup();
  push.mockReset();
});

describe('TimePeriodList settings link', () => {
  it('hides the link when the viewer cannot open Settings', () => {
    render(<TimePeriodList timePeriods={[]} onSelectTimePeriod={vi.fn()} showTimeSettingsLink={false} />);
    expect(screen.queryByRole('button', { name: 'Manage Time Periods' })).toBeNull();
  });

  it('opens the time period settings for a viewer with access', () => {
    render(<TimePeriodList timePeriods={[]} onSelectTimePeriod={vi.fn()} showTimeSettingsLink />);
    fireEvent.click(screen.getByRole('button', { name: 'Manage Time Periods' }));
    expect(push).toHaveBeenCalledWith('/msp/settings?tab=time-entry&subtab=time-periods');
  });
});
