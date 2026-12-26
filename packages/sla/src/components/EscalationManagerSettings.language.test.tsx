/* @vitest-environment jsdom */

/** Switching the app language keeps the unsaved manager choices. */
import React from 'react';
import { expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';

const h = vi.hoisted(() => ({
  t: (_key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? _key,
  getConfigs: vi.fn(async () => [{ board_id: 'b1', board_name: 'Support' }]),
}));

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({ useTranslation: () => ({ t: h.t }) }));
vi.mock('../actions/escalationManagerActions', () => ({ getBoardEscalationConfigs: h.getConfigs, setEscalationManager: vi.fn() }));
vi.mock('@alga-psa/user-composition/actions', () => ({ getAllUsers: vi.fn(async () => []) }));
vi.mock('@alga-psa/ui/components/UserPicker', () => ({
  default: ({ id, value, onValueChange }: any) => <input id={id} aria-label={id} value={value} onChange={(e) => onValueChange(e.target.value)} />,
}));
vi.mock('@alga-psa/ui/components/DataTable', () => ({
  DataTable: ({ data, columns }: any) => <>{columns.map((column: any, i: number) => <div key={i}>{column.render(null, data[0])}</div>)}</>,
}));

import { EscalationManagerSettings } from './EscalationManagerSettings';

it('keeps unsaved managers when the language changes', async () => {
  const { rerender } = render(<EscalationManagerSettings />);
  fireEvent.change(await screen.findByLabelText('escalation-l1-b1'), { target: { value: 'u1' } });

  h.t = (key) => `[de] ${key}`;
  rerender(<EscalationManagerSettings />);

  expect(await screen.findByText('[de] escalationManager.title')).toBeTruthy();
  expect((screen.getByLabelText('escalation-l1-b1') as HTMLInputElement).value).toBe('u1');
  expect(h.getConfigs).toHaveBeenCalledTimes(1);
});
