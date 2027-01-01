/**
 * @vitest-environment jsdom
 */
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

vi.mock('@alga-psa/ui/lib/i18n/client', () => {
  const t = (_key: string, fallback?: any) => {
    if (typeof fallback === 'string') return fallback;
    const text = fallback.count === 1 ? fallback.defaultValue_one : fallback.defaultValue;
    return text.replace(/\{\{(\w+)\}\}/g, (_match: string, name: string) => String(fallback[name]));
  };
  return { useTranslation: () => ({ t }) };
});

vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  __esModule: true,
  default: ({ id, value, options, onValueChange, disabled }: any) => (
    <select id={id} data-testid="group" value={value} disabled={disabled} onChange={(event) => onValueChange(event.target.value)}>
      {options.map((option: any) => <option key={option.value} value={option.value}>{option.label}</option>)}
    </select>
  ),
}));

import { Form } from '@alga-psa/ui/components/Form';
import { TicketContactGroupField } from './TicketContactGroupField';

const group = (id: string, name: string, members: number, blocked = 0, mailable = members) => ({
  group_id: id, name, member_count: members, mailable_count: mailable, portal_blocked_count: blocked, is_client_default: false,
});

function renderField(props: Partial<React.ComponentProps<typeof TicketContactGroupField>> = {}) {
  const onChange = vi.fn();
  const view = (extra: typeof props = {}) => (
    <TicketContactGroupField
      id="field"
      clientId="client-1"
      boardId={null}
      value={null}
      onChange={onChange}
      loadOptions={async () => []}
      {...props}
      {...extra}
    />
  );
  const { rerender, container } = render(view());
  return { onChange, container, update: (extra: typeof props) => rerender(view(extra)) };
}

const optionLabels = () => [...screen.getByTestId('group').querySelectorAll('option')].map((o) => o.textContent);

describe('TicketContactGroupField', () => {
  afterEach(cleanup);

  it('lists the client groups with their member counts and reports the choice', async () => {
    const { onChange } = renderField({
      loadOptions: async () => [group('g1', 'Approvers', 1), group('g2', 'Night shift', 4)],
    });
    await waitFor(() => expect(optionLabels()).toEqual(['None', 'Approvers (1 member)', 'Night shift (4 members)']));

    fireEvent.change(screen.getByTestId('group'), { target: { value: 'g2' } });
    expect(onChange).toHaveBeenLastCalledWith('g2');
    fireEvent.change(screen.getByTestId('group'), { target: { value: 'none' } });
    expect(onChange).toHaveBeenLastCalledWith(null);
  });

  it('renders nothing without a client, and nothing while the client has no groups', async () => {
    const loadOptions = vi.fn(async () => []);
    const { container, update } = renderField({ clientId: null, loadOptions });
    expect(container.innerHTML).toBe('');
    expect(loadOptions).not.toHaveBeenCalled();

    update({ clientId: 'client-1' });
    await waitFor(() => expect(loadOptions).toHaveBeenCalledWith('client-1', null));
    expect(container.innerHTML).toBe('');
  });

  it('says nobody will be notified when no member can be emailed, and nothing when one can', async () => {
    const loadOptions = async () => [group('g1', 'Empty', 0), group('g2', 'Night shift', 4, 0, 1), group('g3', 'Left', 2, 0, 0)];
    const { container, update } = renderField({ value: 'g1', loadOptions });
    await waitFor(() => expect(container.textContent).toContain('Nobody will be notified'));

    update({ value: 'g2' });
    expect(container.textContent).not.toContain('Nobody will be notified');

    update({ value: 'g3' });
    expect(optionLabels()).toContain('Left (2 members)');
    expect(container.textContent).toContain('Nobody will be notified');
  });

  it('mentions the portal only when some members cannot open the ticket there', async () => {
    const loadOptions = async (_client: string, boardId?: string | null) => [
      group('g1', 'Night shift', 4, boardId === 'hidden' ? 2 : 0),
    ];
    const { container, update } = renderField({ value: 'g1', boardId: 'open', loadOptions });
    await waitFor(() => expect(optionLabels()).toContain('Night shift (4 members)'));
    expect(container.textContent).not.toMatch(/portal/i);

    update({ boardId: 'hidden' });
    await waitFor(() => expect(container.textContent).toContain('2 members cannot open this ticket in the portal'));
  });

  it('tells the form which groups the client has, also when they cannot be read', async () => {
    const onOptionsLoaded = vi.fn();
    const groups = [group('g1', 'Approvers', 1)];
    const { update } = renderField({ loadOptions: async () => groups, onOptionsLoaded });
    await waitFor(() => expect(onOptionsLoaded).toHaveBeenCalledWith('client-1', groups));

    const quiet = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    update({ clientId: 'client-2', loadOptions: async () => { throw new Error('nope'); } });
    await waitFor(() => expect(onOptionsLoaded).toHaveBeenLastCalledWith('client-2', []));
    quiet.mockRestore();
  });

  it('ignores the answer for a client that is no longer selected', async () => {
    const answers = new Map<string, (groups: ReturnType<typeof group>[]) => void>();
    const loadOptions = (clientId: string) => new Promise<ReturnType<typeof group>[]>((resolve) => answers.set(clientId, resolve));
    const { update } = renderField({ loadOptions });
    update({ clientId: 'client-2' });
    answers.get('client-2')!([group('g2', 'Second', 1)]);
    await waitFor(() => expect(optionLabels()).toEqual(['None', 'Second (1 member)']));

    answers.get('client-1')!([group('g1', 'First', 1)]);
    await Promise.resolve();
    expect(optionLabels()).toEqual(['None', 'Second (1 member)']);
  });

  it('keeps showing the saved group by name when the options cannot be loaded', async () => {
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    renderField({ value: 'g1', valueName: 'Approvers', disabled: true, loadOptions: async () => { throw new Error('nope'); } });
    await waitFor(() => expect(quiet).toHaveBeenCalled());
    expect(optionLabels()).toEqual(['None', 'Approvers']);
    expect(screen.getByTestId('group')).toHaveProperty('disabled', true);
    quiet.mockRestore();
  });

  it('takes the frame of a field on a form, and draws nothing there while the client has no groups', async () => {
    const onForm = (loadOptions: React.ComponentProps<typeof TicketContactGroupField>['loadOptions']) => (
      <Form onSubmit={() => undefined}>
        <TicketContactGroupField id="field" clientId="client-1" value={null} onChange={() => undefined} loadOptions={loadOptions} />
      </Form>
    );
    const { unmount } = render(onForm(async () => [group('g1', 'Approvers', 1)]));
    await waitFor(() => expect(screen.getByText('Contact group').closest('[data-form-field]')).not.toBeNull());
    unmount();

    const loadNone = vi.fn(async () => []);
    render(onForm(loadNone));
    await waitFor(() => expect(loadNone).toHaveBeenCalled());
    expect(document.querySelector('[data-form-field]')).toBeNull();
  });
});
