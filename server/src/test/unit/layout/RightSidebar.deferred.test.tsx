/** @vitest-environment jsdom */
import React from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

vi.stubEnv('NEXT_PUBLIC_EDITION', 'enterprise');
const loaded = vi.hoisted(() => vi.fn());
vi.mock('@enterprise/components/layout/RightSidebar', () => { loaded(); return { default: () => <div data-testid="ee-sidebar" /> }; });
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({ useTranslation: () => ({ t: (_k: string, o?: { defaultValue?: string }) => o?.defaultValue ?? '' }) }));

afterEach(cleanup);

const props = {
  setIsOpen: () => undefined, clientUrl: '', accountId: '', messages: [], userRole: '', userId: null,
  selectedAccount: '', handleSelectAccount: () => undefined, auth_token: '', setChatTitle: () => undefined, isTitleLocked: false,
};

it('does not request the Enterprise sidebar chunk while it is closed', async () => {
  const { default: RightSidebar } = await import('@/components/layout/RightSidebar');
  const view = render(<RightSidebar {...props} isOpen={false} />);
  expect(loaded).not.toHaveBeenCalled();
  expect(screen.queryByTestId('ee-sidebar')).toBeNull();

  view.rerender(<RightSidebar {...props} isOpen />);
  expect(await screen.findByTestId('ee-sidebar')).toBeTruthy();
  expect(loaded).toHaveBeenCalledTimes(1);
});
