/**
 * @vitest-environment jsdom
 */
import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

(globalThis as unknown as { React?: typeof React }).React = React;

// The router's view of the URL. It trails window.history.pushState, so a test
// moves it by hand to play the moment the router catches up.
let routerSection: string | null = 'boards';
const mounts: Record<string, number> = {};

vi.mock('next/navigation', () => ({
  useSearchParams: () => ({
    get: (key: string) => (key === 'section' ? routerSection : null),
  }),
}));

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('@/context/ProductContext', () => ({
  useProduct: () => ({ isAlgaDesk: false, productCode: 'psa' }),
}));

vi.mock('@alga-psa/sla/actions/slaActions', () => ({ getSlaPolicies: vi.fn() }));
vi.mock('@alga-psa/integrations/emailSenderActions', () => ({
  clearEmailSenderRoute: vi.fn(),
  listEmailSenders: vi.fn(),
  listSelectableSenders: vi.fn(),
  setEmailSenderRoute: vi.fn(),
}));

function tabStub(name: string) {
  return function TabStub() {
    React.useEffect(() => {
      mounts[name] = (mounts[name] ?? 0) + 1;
    }, []);
    return <div data-testid={`content-${name}`} />;
  };
}

vi.mock('@alga-psa/tickets/components/settings/BoardsSettings', () => ({ default: tabStub('boards') }));
vi.mock('@alga-psa/tickets/components/settings/CategoriesSettings', () => ({ default: tabStub('categories') }));
vi.mock('@alga-psa/tickets/components/settings/DisplaySettings', () => ({ default: tabStub('display') }));
vi.mock('@alga-psa/reference-data/components/settings/NumberingSettings', () => ({ default: tabStub('ticket-numbering') }));
vi.mock('@alga-psa/reference-data/components/settings/PrioritySettings', () => ({ default: tabStub('priorities') }));
vi.mock('server/src/components/settings/general/ChecklistTemplatesSettings', () => ({ default: tabStub('checklist-templates') }));
vi.mock('server/src/components/settings/general/ExternalSystemsSettings', () => ({ default: tabStub('external-systems') }));

const { default: TicketingSettings } = await import('server/src/components/settings/general/TicketingSettings');

function clickTab(label: string) {
  const trigger = screen.getByRole('tab', { name: label });
  // Radix activates on mousedown, and again on focus while the tab is not selected.
  fireEvent.mouseDown(trigger, { button: 0 });
  fireEvent.focus(trigger);
}

describe('TicketingSettings tab switching', () => {
  beforeEach(() => {
    routerSection = 'boards';
    for (const key of Object.keys(mounts)) delete mounts[key];
    window.history.replaceState({}, '', '/msp/settings?tab=ticketing&section=boards');
  });

  afterEach(() => {
    cleanup();
  });

  it('switches on click while the router still reports the old section', () => {
    render(<TicketingSettings />);
    expect(mounts).toEqual({ boards: 1 });

    clickTab('ticketing.tabs.priorities');

    expect(screen.getByTestId('content-priorities')).toBeInTheDocument();
    expect(screen.queryByTestId('content-boards')).not.toBeInTheDocument();
    expect(window.location.search).toBe('?tab=ticketing&section=priorities');
    // One mount each: the tab being left is not loaded again, the new one is not loaded twice.
    expect(mounts).toEqual({ boards: 1, priorities: 1 });
  });

  it('does not reload anything when the router catches up', () => {
    const { rerender } = render(<TicketingSettings />);
    clickTab('ticketing.tabs.priorities');

    routerSection = 'priorities';
    rerender(<TicketingSettings />);

    expect(screen.getByTestId('content-priorities')).toBeInTheDocument();
    expect(mounts).toEqual({ boards: 1, priorities: 1 });
  });

  it('follows the URL on back and forward navigation', () => {
    const { rerender } = render(<TicketingSettings />);
    clickTab('ticketing.tabs.priorities');
    routerSection = 'priorities';
    rerender(<TicketingSettings />);

    routerSection = 'boards';
    rerender(<TicketingSettings />);

    expect(screen.getByTestId('content-boards')).toBeInTheDocument();
    expect(screen.queryByTestId('content-priorities')).not.toBeInTheDocument();
  });
});
