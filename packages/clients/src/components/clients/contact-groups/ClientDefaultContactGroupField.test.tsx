/**
 * @vitest-environment jsdom
 */
import '@testing-library/jest-dom/vitest';
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Read, not imported: an import would make nx treat this package as depending on server.
const locale = JSON.parse(fs.readFileSync(
  path.resolve(__dirname, '../../../../../../server/public/locales/en/msp/clients.json'), 'utf8'));

const actions = vi.hoisted(() => ({ listClientContactGroupOptions: vi.fn(), setClientDefaultContactGroup: vi.fn() }));
vi.mock('../../../actions/contactGroupActions', () => actions);
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock('react-hot-toast', () => ({ default: toast }));
vi.mock('@alga-psa/ui/lib/i18n/client', () => {
  const t = (key: string, options: Record<string, unknown> = {}) => {
    const lookup = (name: string) => name.split('.').reduce<any>((node, part) => node?.[part], locale);
    const text = lookup(key) ?? lookup(`${key}_${options.count === 1 ? 'one' : 'other'}`) ?? key;
    return String(text).replace(/\{\{(\w+)\}\}/g, (_match, name) => String(options[name] ?? ''));
  };
  return { useTranslation: () => ({ t }) };
});
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  default: ({ id, value, options, onValueChange, disabled }: any) => (
    <select id={id} value={value} disabled={disabled} onChange={(event) => onValueChange(event.target.value)}>
      {options.map((option: any) => <option key={option.value} value={option.value}>{option.label}</option>)}
    </select>
  ),
}));

import ClientDefaultContactGroupField from './ClientDefaultContactGroupField';

const option = (group_id: string, name: string, member_count: number, is_client_default = false, mailable_count = member_count) =>
  ({ group_id, name, member_count, mailable_count, is_client_default });
const select = () => screen.getByLabelText('Default contact group') as HTMLSelectElement;

beforeEach(() => {
  vi.clearAllMocks();
  actions.listClientContactGroupOptions.mockResolvedValue({ canManage: true, groups: [option('g1', 'Approvers', 1, true), option('g2', 'Nobody yet', 0)] });
  actions.setClientDefaultContactGroup.mockImplementation(async (_client: string, group_id: string | null) => ({ group_id }));
});
afterEach(cleanup);

describe('ClientDefaultContactGroupField', () => {
  it('shows the stored default, saves another at once and tells the screen', async () => {
    const onChanged = vi.fn();
    render(<ClientDefaultContactGroupField clientId="client-1" onChanged={onChanged} />);
    await waitFor(() => expect(select().value).toBe('g1'));
    expect([...select().options].map((o) => o.textContent)).toEqual(['None', 'Approvers (1 member)', 'Nobody yet (0 members)']);
    expect(screen.queryByText('Nobody will be notified')).toBeNull();

    fireEvent.change(select(), { target: { value: 'g2' } });
    await waitFor(() => expect(select().value).toBe('g2'));
    expect(actions.setClientDefaultContactGroup).toHaveBeenLastCalledWith('client-1', 'g2');
    expect(screen.getByText('Nobody will be notified')).toBeInTheDocument();
    expect(onChanged).toHaveBeenCalledTimes(1);

    fireEvent.change(select(), { target: { value: 'none' } });
    await waitFor(() => expect(actions.setClientDefaultContactGroup).toHaveBeenLastCalledWith('client-1', null));
    await waitFor(() => expect(select().value).toBe('none'));
  });

  it('keeps the stored default when the save is refused', async () => {
    actions.setClientDefaultContactGroup.mockResolvedValue({ actionError: 'This contact group no longer exists' });
    render(<ClientDefaultContactGroupField clientId="client-1" />);
    await waitFor(() => expect(select().value).toBe('g1'));
    fireEvent.change(select(), { target: { value: 'g2' } });
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('This contact group no longer exists'));
    expect(select().value).toBe('g1');
  });

  it('is read-only without permission to edit the groups, and absent without permission to read them', async () => {
    actions.listClientContactGroupOptions.mockResolvedValue({ canManage: false, groups: [option('g1', 'Approvers', 1, true)] });
    const { unmount } = render(<ClientDefaultContactGroupField clientId="client-1" />);
    await waitFor(() => expect(select()).toBeDisabled());
    unmount();

    actions.listClientContactGroupOptions.mockResolvedValue({ permissionError: 'Permission denied' });
    const { container } = render(<ClientDefaultContactGroupField clientId="client-1" />);
    await waitFor(() => expect(actions.listClientContactGroupOptions).toHaveBeenCalledTimes(2));
    expect(container).toBeEmptyDOMElement();
  });

  it('offers the way to the Contact groups tab while the client has no groups', async () => {
    actions.listClientContactGroupOptions.mockResolvedValue({ canManage: true, groups: [] });
    const onOpenGroupsTab = vi.fn();
    render(<ClientDefaultContactGroupField clientId="client-1" onOpenGroupsTab={onOpenGroupsTab} />);
    expect(await screen.findByText('This client has no contact groups yet.')).toBeInTheDocument();
    fireEvent.click(document.getElementById('client-default-contact-group-open-groups-tab')!);
    expect(onOpenGroupsTab).toHaveBeenCalledTimes(1);
  });

  it('reads again when the star moved on the other tab', async () => {
    const { rerender } = render(<ClientDefaultContactGroupField clientId="client-1" revision={0} />);
    await waitFor(() => expect(select().value).toBe('g1'));
    actions.listClientContactGroupOptions.mockResolvedValue({ canManage: true, groups: [option('g1', 'Approvers', 1), option('g2', 'Nobody yet', 0, true)] });
    rerender(<ClientDefaultContactGroupField clientId="client-1" revision={1} />);
    await waitFor(() => expect(select().value).toBe('g2'));
  });
});
