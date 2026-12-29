// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import OperationsDashboard from '@/app/msp/operations/OperationsDashboard';
import { makeWidget, type DashboardSnapshot } from '@/lib/operationsDashboard/model';

const actions = vi.hoisted(() => ({ loadDashboard: vi.fn(), saveDashboardView: vi.fn(), deleteDashboardView: vi.fn() }));
vi.mock('@/lib/actions/operationsDashboardActions', () => actions);
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({
    i18n: { language: 'en' },
    t: (key: string, args?: { name?: string }) => args?.name ? key + ' ' + args.name : key,
  }),
}));

function snapshot(): DashboardSnapshot {
  return {
    selectedId: '', views: [], available: ['open', 'hours'],
    asOf: '2026-12-01T09:55:00Z', data: { open: { count: 23, overdue: 1, unassigned: 3 }, hours: 6.5 },
  };
}

describe('operations dashboard', () => {
  beforeEach(() => {
    actions.loadDashboard.mockResolvedValue(snapshot());
    actions.saveDashboardView.mockResolvedValue('saved');
  });
  afterEach(() => {
    cleanup();
    localStorage.clear();
    vi.resetAllMocks();
  });

  it('edits a private draft without loading metrics or persisting until Save', async () => {
    render(<OperationsDashboard preferenceKey="viewer" />);
    expect(await screen.findByText('23')).toBeTruthy();
    expect(screen.queryByText('widget.payments')).toBeNull();
    fireEvent.click(screen.getByText('newView'));
    await screen.findByText('instructions');
    const share = screen.getByRole('checkbox', { name: 'share' }) as HTMLInputElement;
    expect(share.checked).toBe(false);
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Dispatch' } });
    fireEvent.click(share);
    fireEvent.click(screen.getByLabelText('remove widget.hours'));
    fireEvent.keyDown(screen.getByLabelText('resize widget.open'), { key: 'ArrowRight' });
    expect(actions.loadDashboard).toHaveBeenCalledTimes(1);
    expect(actions.saveDashboardView).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('actions.save'));
    await waitFor(() => expect(actions.loadDashboard).toHaveBeenLastCalledWith('saved'));
    expect(actions.saveDashboardView).toHaveBeenCalledWith({
      name: 'Dispatch', shared: true, layout: { days: 7, myTickets: false, widgets: [{ kind: 'open', width: 2, height: 1 }] },
    });
  });

  it('restores a shared view without giving its reader owner controls', async () => {
    localStorage.setItem('viewer', 'shared-id');
    actions.loadDashboard.mockResolvedValue({
      ...snapshot(), selectedId: 'shared-id',
      views: [{ id: 'shared-id', owned: false, shared: true, name: 'Team', owner: 'Ada',
        layout: { days: 7, myTickets: false, widgets: [makeWidget('hours')] } }],
    });
    render(<OperationsDashboard preferenceKey="viewer" />);
    expect(await screen.findByText('6.5')).toBeTruthy();
    expect(actions.loadDashboard).toHaveBeenCalledWith('shared-id');
    expect(screen.queryByText('23')).toBeNull();
    expect(screen.queryByText('actions.edit')).toBeNull();
    expect(screen.queryByText('actions.delete')).toBeNull();
    fireEvent.click(screen.getByText('newView'));
    await screen.findByText('instructions');
    fireEvent.keyDown(screen.getByRole('button', { name: 'add' }), { key: 'Enter' });
    fireEvent.click(await screen.findByRole('menuitem', { name: 'widget.open' }));
    expect(screen.getByLabelText('move widget.open')).toBeTruthy();
    fireEvent.click(screen.getByText('actions.cancel'));
    expect(actions.saveDashboardView).not.toHaveBeenCalled();
    expect(actions.deleteDashboardView).not.toHaveBeenCalled();
  });

  it('can retry a failed read without creating a view', async () => {
    actions.loadDashboard.mockRejectedValueOnce(new Error('offline'));
    render(<OperationsDashboard preferenceKey="viewer" />);
    await screen.findByRole('alert');
    fireEvent.click(screen.getByText('actions.refresh'));
    expect(await screen.findByText('23')).toBeTruthy();
    expect(actions.saveDashboardView).not.toHaveBeenCalled();
  });
});
