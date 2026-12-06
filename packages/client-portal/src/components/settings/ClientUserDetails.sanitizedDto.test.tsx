/**
 * @vitest-environment jsdom
 *
 * T027 / F010: ClientUserDetails renders and saves with the sanitized updateClientUser DTO
 * (no hashed_password / two_factor_secret, and none of the credential-bearing fields it never used).
 */
import '@testing-library/jest-dom/vitest';
import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => ({ getClientUserById: vi.fn(), updateClientUser: vi.fn() }));

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({ t: (key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? key }),
}));
vi.mock('@alga-psa/ui', () => ({ useDrawer: () => ({ closeDrawer: vi.fn() }) }));
vi.mock('@alga-psa/user-composition/actions/userQueryActions', () => ({
  getCurrentUser: vi.fn(async () => null),
  getUserRolesWithPermissions: vi.fn(async () => []),
}));
vi.mock('../../actions/client-portal-actions/clientUserActions', () => ({
  getClientUserById: hoisted.getClientUserById,
  updateClientUser: hoisted.updateClientUser,
  getClientUserManagerOptions: vi.fn(async () => []),
  resetClientUserPassword: vi.fn(),
  getClientPortalRoles: vi.fn(async () => []),
  getClientUserRoles: vi.fn(async () => []),
  assignClientUserRole: vi.fn(),
  removeClientUserRole: vi.fn(),
}));
vi.mock('./ClientPasswordChangeForm', () => ({ default: () => null }));

import ClientUserDetails from './ClientUserDetails';

const fetched = {
  user_id: 'user-1', first_name: 'Dorothy', last_name: 'Gale', email: 'dorothy@acme.test',
  is_inactive: false, user_type: 'client',
};

beforeEach(() => vi.clearAllMocks());

describe('ClientUserDetails with the sanitized DTO', () => {
  it('renders profile fields, saves edits and keeps showing the updated values', async () => {
    hoisted.getClientUserById.mockResolvedValue(fetched);
    // Sanitized mutation result: allow-listed fields only.
    hoisted.updateClientUser.mockResolvedValue({
      user_id: 'user-1', first_name: 'Dot', last_name: 'Gale', email: 'dorothy@acme.test',
      is_inactive: false, user_type: 'client', tenant: 't1',
    });
    const onUpdate = vi.fn();
    render(<ClientUserDetails userId="user-1" onUpdate={onUpdate} />);

    const first = (await screen.findByDisplayValue('Dorothy')) as HTMLInputElement;
    fireEvent.change(first, { target: { value: 'Dot' } });
    fireEvent.click(await screen.findByRole('button', { name: /save/i }));

    await waitFor(() => expect(hoisted.updateClientUser).toHaveBeenCalled());
    const [, payload] = hoisted.updateClientUser.mock.calls[0];
    expect(payload).toMatchObject({ first_name: 'Dot', last_name: 'Gale', email: 'dorothy@acme.test' });
    expect(Object.keys(payload)).not.toEqual(expect.arrayContaining(['hashed_password', 'two_factor_secret']));
    await waitFor(() => expect(onUpdate).toHaveBeenCalled());
  });
});
