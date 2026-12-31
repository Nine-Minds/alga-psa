/** @vitest-environment jsdom */

import '@testing-library/jest-dom/vitest';
import React from 'react';
import { afterEach, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Switch } from './Switch';

afterEach(cleanup);

it('shows the keyboard focus outline on the switch itself across state changes', async () => {
  const user = userEvent.setup();
  render(<Switch id="auto-sync" aria-label="Auto-sync assets" size="sm" />);
  const control = screen.getByRole('switch', { name: 'Auto-sync assets' });
  await user.tab();
  expect(control).toHaveFocus();
  expect(control).toHaveClass(
    'focus-visible:outline', 'focus-visible:outline-2',
    'focus-visible:outline-offset-2', 'focus-visible:outline-primary-500'
  );
  await user.keyboard(' ');
  expect(control).toBeChecked();
  expect(control).toHaveFocus();
});
