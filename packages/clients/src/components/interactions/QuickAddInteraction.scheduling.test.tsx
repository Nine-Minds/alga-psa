/* @vitest-environment jsdom */

import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { FormFieldContext } from '@alga-psa/ui/components/FormFieldContext';

type ChildrenProps = { children?: React.ReactNode };
type ValuePickerProps = { value: string; onValueChange: (value: string) => void };
type SelectProps = ValuePickerProps & {
  options: { value: string; textValue?: string; label: React.ReactNode }[];
  placeholder: string;
};
type MultiPickerProps = { values: string[]; onValuesChange: (values: string[]) => void };
type SwitchProps = { checked: boolean; onCheckedChange: (checked: boolean) => void };
type DatePickerProps = { value?: Date; onChange: (date?: Date) => void };
type DialogProps = ChildrenProps & { isOpen: boolean; onClose: () => void; footer: React.ReactNode };

/** The name a control takes from the FormField around it. */
const useFieldLabel = () => React.useContext(FormFieldContext)?.labelText;

const mocks = vi.hoisted(() => ({
  permissions: vi.fn(),
  users: vi.fn(),
  contacts: vi.fn(),
  addInteraction: vi.fn(),
  teams: {
    getTeamsMeetingCapability: vi.fn(),
    scheduleTeamsMeeting: vi.fn(),
  },
  t: (_key: string, options?: string | { defaultValue?: string }) =>
    (typeof options === 'string' ? options : options?.defaultValue) ?? _key,
}));

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({ useOptionalI18n: () => undefined, useTranslation: () => ({ t: mocks.t }) }));
vi.mock('next-auth/react', () => ({ useSession: () => ({ data: { user: { id: 'creator' } } }) }));
vi.mock('@alga-psa/ui/components/providers/TenantProvider', () => ({ useTenant: () => 'tenant' }));
vi.mock('../../context/ClientCrossFeatureContext', () => ({ useOptionalClientCrossFeature: () => mocks.teams }));
vi.mock('@alga-psa/user-composition/actions', () => ({
  getCurrentUserPermissions: mocks.permissions,
  getUserAvatarUrlsBatchAction: vi.fn(),
}));
vi.mock('../../lib/usersHelpers', () => ({ getAllUsersBasicAsync: mocks.users }));
vi.mock('@alga-psa/clients/actions', () => ({
  getAllInteractionTypes: async () => [
    { type_id: 'call', type_name: 'Call' },
    { type_id: 'online', type_name: 'Online Meeting' },
  ],
  getInteractionStatuses: async () => [{ status_id: 'open', name: 'Open', is_default: true }],
  getAllClients: async () => [],
  getAllContacts: mocks.contacts,
  getClientById: async () => null,
  getInteractionById: async () => ({ interaction_id: 'interaction' }),
  addInteraction: mocks.addInteraction,
  updateInteraction: vi.fn(),
}));

vi.mock('next/dynamic', () => ({ default: () => () => null }));
vi.mock('@alga-psa/ui/components/skeletons/RichTextEditorSkeleton', () => ({ default: () => null }));
vi.mock('@alga-psa/ui/components/InteractionIcon', () => ({ default: () => null }));
vi.mock('../contacts/QuickAddContact', () => ({ default: () => null }));
vi.mock('../clients/QuickAddClient', () => ({ default: () => null }));
vi.mock('./MeetingAttendeesPicker', () => ({
  default: ({ defaultAttendees }: { defaultAttendees?: { emailAddress: string }[] }) => (
    <div data-testid="meeting-attendee-defaults">
      {(defaultAttendees ?? []).map((attendee) => attendee.emailAddress).join(',')}
    </div>
  ),
}));
vi.mock('@alga-psa/ui/components/ClientPicker', () => ({ ClientPicker: () => null }));
vi.mock('@alga-psa/ui/components/ContactPicker', () => ({ ContactPicker: () => null }));
vi.mock('@alga-psa/ui/ui-reflection/ReflectionContainer', () => ({
  ReflectionContainer: ({ children }: ChildrenProps) => <>{children}</>,
}));
vi.mock('@alga-psa/ui/ui-reflection/useAutomationIdAndRegister', () => ({
  useAutomationIdAndRegister: ({ id }: { id: string }) => ({ automationIdProps: { id } }),
}));
vi.mock('@alga-psa/ui/components/Dialog', () => ({
  Dialog: ({ isOpen, onClose, children, footer }: DialogProps) => isOpen ? (
    <div><button onClick={onClose}>Close dialog</button>{children}{footer}</div>
  ) : null,
  DialogContent: ({ children }: ChildrenProps) => <>{children}</>,
}));
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  default: ({ value, onValueChange, options, placeholder }: SelectProps) => (
    <select aria-label={placeholder} value={value} onChange={(event) => onValueChange(event.target.value)}>
      <option value="" />
      {options.map((option) => <option key={option.value} value={option.value}>{option.textValue ?? option.label}</option>)}
    </select>
  ),
}));
vi.mock('@alga-psa/ui/components/UserPicker', () => ({
  default: ({ value, onValueChange }: ValuePickerProps) => (
    <select aria-label="Owner" value={value} onChange={(event) => onValueChange(event.target.value)}>
      <option value="creator">Creator</option><option value="colleague">Colleague</option>
    </select>
  ),
}));
vi.mock('@alga-psa/ui/components/MultiUserPicker', () => ({
  default: function MultiUserPicker({ values, onValuesChange }: MultiPickerProps) {
    return (
      <select multiple aria-label={useFieldLabel()} value={values}
        onChange={(event) => onValuesChange(Array.from(event.target.selectedOptions, (option) => option.value))}>
        <option value="creator">Creator</option><option value="colleague">Colleague</option>
      </select>
    );
  },
}));
vi.mock('@alga-psa/ui/components/Switch', () => ({
  Switch: ({ checked, onCheckedChange }: SwitchProps) => (
    <input type="checkbox" aria-label={useFieldLabel()} checked={checked} onChange={(event) => onCheckedChange(event.target.checked)} />
  ),
}));
vi.mock('@alga-psa/ui/components/DateTimePicker', () => ({
  DateTimePicker: ({ value, onChange }: DatePickerProps) => (
    <input aria-label={useFieldLabel()} value={value?.toISOString() ?? ''}
      onChange={(event) => onChange(event.target.value ? new Date(event.target.value) : undefined)} />
  ),
}));

import { QuickAddInteraction } from './QuickAddInteraction';

function deferredPermissions() {
  let resolve!: (permissions: string[]) => void;
  const promise = new Promise<string[]>((res) => { resolve = res; });
  return { promise, resolve };
}

const props = {
  entityId: 'client', entityType: 'client' as const, ticketId: 'ticket',
  isOpen: true, onClose: vi.fn(), onInteractionAdded: vi.fn(),
};

async function enableScheduling() {
  await screen.findByRole('option', { name: 'Call' });
  fireEvent.click(screen.getByRole('checkbox', { name: 'Add to schedule' }));
}

describe('QuickAddInteraction scheduling lifecycle', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.permissions.mockResolvedValue(['user_schedule:update']);
    mocks.users.mockResolvedValue([]);
    mocks.contacts.mockResolvedValue([]);
    mocks.addInteraction.mockResolvedValue({ interaction_id: 'interaction' });
    mocks.teams.getTeamsMeetingCapability.mockResolvedValue({ available: true });
    mocks.teams.scheduleTeamsMeeting.mockResolvedValue({ success: true, data: { interaction_id: 'interaction' } });
  });

  it.each(['Cancel', 'Close dialog', 'parent'])('resets scheduling after %s and waits for fresh permissions', async (closeMethod) => {
    const view = render(<QuickAddInteraction {...props} />);
    await enableScheduling();
    expect(await screen.findByRole('listbox', { name: 'Schedule for' })).toHaveValue(['creator']);
    fireEvent.change(screen.getByRole('combobox', { name: 'Owner' }), { target: { value: 'colleague' } });
    expect(screen.getByRole('listbox', { name: 'Schedule for' })).toHaveValue(['colleague']);

    if (closeMethod !== 'parent') fireEvent.click(screen.getByRole('button', { name: closeMethod }));
    view.rerender(<QuickAddInteraction {...props} isOpen={false} />);
    const nextPermissions = deferredPermissions();
    mocks.permissions.mockReturnValueOnce(nextPermissions.promise);
    view.rerender(<QuickAddInteraction {...props} />);
    expect(screen.getByRole('checkbox', { name: 'Add to schedule' })).not.toBeChecked();
    await enableScheduling();
    expect(screen.queryByRole('listbox', { name: 'Schedule for' })).toBeNull();
    await act(async () => nextPermissions.resolve(['user_schedule:update']));
    expect(screen.getByRole('listbox', { name: 'Schedule for' })).toHaveValue(['creator']);
    expect(mocks.permissions).toHaveBeenCalledTimes(2);
    expect(mocks.users).toHaveBeenCalledTimes(2);
    expect(mocks.users).toHaveBeenLastCalledWith(false, 'internal');
  });

  it('ignores a permission response from an abandoned dialog', async () => {
    const oldPermissions = deferredPermissions();
    const nextPermissions = deferredPermissions();
    mocks.permissions.mockReturnValueOnce(oldPermissions.promise).mockReturnValueOnce(nextPermissions.promise);
    const view = render(<QuickAddInteraction {...props} />);
    await enableScheduling();
    view.rerender(<QuickAddInteraction {...props} isOpen={false} />);
    view.rerender(<QuickAddInteraction {...props} />);
    await enableScheduling();
    await act(async () => oldPermissions.resolve(['user_schedule:update']));
    expect(screen.queryByRole('listbox', { name: 'Schedule for' })).toBeNull();
    await act(async () => nextPermissions.resolve([]));
    expect(screen.queryByRole('listbox', { name: 'Schedule for' })).toBeNull();
  });

  it('resets scheduling after a successful submit', async () => {
    const view = render(<QuickAddInteraction {...props} />);
    await enableScheduling();
    fireEvent.change(screen.getByRole('combobox', { name: 'Select interaction type' }), { target: { value: 'call' } });
    fireEvent.change(screen.getByRole('textbox', { name: 'Title' }), { target: { value: 'Follow-up' } });
    fireEvent.change(screen.getByRole('combobox', { name: 'Owner' }), { target: { value: 'colleague' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(props.onClose).toHaveBeenCalledOnce());
    expect(mocks.addInteraction).toHaveBeenCalledWith(
      expect.objectContaining({ user_id: 'colleague', ticket_id: 'ticket' }),
      { createScheduleEntry: true, scheduleAssignedUserIds: ['colleague'] },
    );
    view.rerender(<QuickAddInteraction {...props} isOpen={false} />);
    mocks.permissions.mockReturnValueOnce(new Promise(() => {}));
    view.rerender(<QuickAddInteraction {...props} />);
    await enableScheduling();
    expect(screen.queryByRole('listbox', { name: 'Schedule for' })).toBeNull();
  });

  it('describes the selected calendars in the Teams summary', async () => {
    render(<QuickAddInteraction {...props} />);
    await screen.findByRole('option', { name: 'Online Meeting' });
    fireEvent.change(screen.getByRole('combobox', { name: 'Select interaction type' }), { target: { value: 'online' } });
    await screen.findByRole('listbox', { name: 'Schedule for' });
    const summary = document.getElementById('quick-add-interaction-meeting-summary');
    expect(summary).toHaveTextContent('your AlgaPSA calendar');
    fireEvent.change(screen.getByRole('combobox', { name: 'Owner' }), { target: { value: 'colleague' } });
    expect(summary).toHaveTextContent("the selected users' AlgaPSA calendars");
    expect(summary).not.toHaveTextContent('your AlgaPSA calendar');
    fireEvent.change(screen.getByRole('combobox', { name: 'Owner' }), { target: { value: 'creator' } });
    expect(summary).toHaveTextContent('your AlgaPSA calendar');
    expect(mocks.permissions).toHaveBeenCalledOnce();
    expect(mocks.users).toHaveBeenCalledOnce();
  });

  it('submits multiple calendar assignees through Teams from a ticket', async () => {
    render(<QuickAddInteraction {...props} />);
    await screen.findByRole('option', { name: 'Online Meeting' });
    fireEvent.change(screen.getByRole('combobox', { name: 'Select interaction type' }), { target: { value: 'online' } });
    const picker = await screen.findByRole('listbox', { name: 'Schedule for' });
    fireEvent.change(screen.getByRole('textbox', { name: 'Title' }), { target: { value: 'Team follow-up' } });
    fireEvent.change(screen.getByRole('textbox', { name: 'Start time' }), { target: { value: '2026-10-01T12:00:00.000Z' } });
    fireEvent.change(screen.getByRole('textbox', { name: 'End time' }), { target: { value: '2026-10-01T12:30:00.000Z' } });
    fireEvent.change(screen.getByRole('combobox', { name: 'Owner' }), { target: { value: 'colleague' } });
    for (const option of Array.from((picker as HTMLSelectElement).options)) option.selected = true;
    fireEvent.change(picker);
    expect(screen.queryByRole('checkbox', { name: 'Add to schedule' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(props.onClose).toHaveBeenCalledOnce());
    expect(mocks.teams.scheduleTeamsMeeting).toHaveBeenCalledWith(expect.objectContaining({
      subject: 'Team follow-up',
      startDateTime: new Date('2026-10-01T12:00:00.000Z'),
      endDateTime: new Date('2026-10-01T12:30:00.000Z'),
      interactionUserId: 'colleague',
      createScheduleEntry: true,
      scheduleAssignedUserIds: ['creator', 'colleague'],
    }));
    expect(mocks.addInteraction).not.toHaveBeenCalled();
  });

  it.each(['call', 'online'])('books only self without schedule permission when the %s owner is a colleague', async (type) => {
    mocks.permissions.mockResolvedValue([]);
    render(<QuickAddInteraction {...props} />);
    await screen.findByRole('option', { name: 'Call' });
    fireEvent.change(screen.getByRole('combobox', { name: 'Select interaction type' }), { target: { value: type } });
    fireEvent.change(screen.getByRole('textbox', { name: 'Title' }), { target: { value: 'Follow-up' } });
    fireEvent.change(screen.getByRole('textbox', { name: 'Start time' }), { target: { value: '2026-10-01T12:00:00.000Z' } });
    fireEvent.change(screen.getByRole('textbox', { name: 'End time' }), { target: { value: '2026-10-01T12:30:00.000Z' } });
    fireEvent.change(screen.getByRole('combobox', { name: 'Owner' }), { target: { value: 'colleague' } });
    if (type === 'online') {
      await waitFor(() => expect(screen.queryByRole('checkbox', { name: 'Add to schedule' })).toBeNull());
    } else {
      const toggle = screen.getByRole('checkbox', { name: 'Add to schedule' }) as HTMLInputElement;
      if (!toggle.checked) fireEvent.click(toggle);
    }
    expect(screen.queryByRole('listbox', { name: 'Schedule for' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(props.onClose).toHaveBeenCalledOnce());
    if (type === 'online') {
      expect(mocks.teams.scheduleTeamsMeeting).toHaveBeenCalledWith(expect.objectContaining({
        interactionUserId: 'colleague', createScheduleEntry: true, scheduleAssignedUserIds: ['creator'],
      }));
      expect(mocks.addInteraction).not.toHaveBeenCalled();
    } else {
      expect(mocks.addInteraction).toHaveBeenCalledWith(
        expect.objectContaining({ user_id: 'colleague', ticket_id: 'ticket' }),
        { createScheduleEntry: true, scheduleAssignedUserIds: ['creator'] },
      );
      expect(mocks.teams.scheduleTeamsMeeting).not.toHaveBeenCalled();
    }
  });

  it('keeps the selected assignee and draft open when Teams creation fails', async () => {
    const error = 'Microsoft Teams meeting could not be created. Please try again or create it manually in Teams.';
    mocks.teams.scheduleTeamsMeeting.mockResolvedValue({ success: false, error });
    render(<QuickAddInteraction {...props} />);
    await screen.findByRole('option', { name: 'Online Meeting' });
    fireEvent.change(screen.getByRole('combobox', { name: 'Select interaction type' }), { target: { value: 'online' } });
    await screen.findByRole('listbox', { name: 'Schedule for' });
    fireEvent.change(screen.getByRole('textbox', { name: 'Title' }), { target: { value: 'Follow-up' } });
    fireEvent.change(screen.getByRole('textbox', { name: 'Start time' }), { target: { value: '2026-10-01T12:00:00.000Z' } });
    fireEvent.change(screen.getByRole('textbox', { name: 'End time' }), { target: { value: '2026-10-01T12:30:00.000Z' } });
    fireEvent.change(screen.getByRole('combobox', { name: 'Owner' }), { target: { value: 'colleague' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    expect(await screen.findByText(error)).toBeInTheDocument();
    expect(screen.getByRole('listbox', { name: 'Schedule for' })).toHaveValue(['colleague']);
    expect(screen.getByRole('textbox', { name: 'Title' })).toHaveValue('Follow-up');
    expect(props.onClose).not.toHaveBeenCalled();
    expect(props.onInteractionAdded).not.toHaveBeenCalled();
    expect(mocks.addInteraction).not.toHaveBeenCalled();
  });

  it('carries the deal context through the Teams seam and invites the deal contact', async () => {
    mocks.contacts.mockResolvedValue([
      {
        contact_name_id: 'deal-contact',
        client_id: 'deal-client',
        full_name: 'Dana Decisionmaker',
        email: 'dana@example.com',
      },
    ]);

    render(
      <QuickAddInteraction
        {...props}
        entityId="deal-opportunity"
        entityType="opportunity"
        clientId="deal-client"
        contactId="deal-contact"
        ticketId={undefined}
      />,
    );
    await screen.findByRole('option', { name: 'Online Meeting' });
    fireEvent.change(screen.getByRole('combobox', { name: 'Select interaction type' }), { target: { value: 'online' } });

    // 0a00f3ad7c: the deal's contact seeds the invite instead of falling back to the client.
    await waitFor(() =>
      expect(screen.getByTestId('meeting-attendee-defaults')).toHaveTextContent('dana@example.com'),
    );

    fireEvent.change(screen.getByRole('textbox', { name: 'Title' }), { target: { value: 'Deal review' } });
    fireEvent.change(screen.getByRole('textbox', { name: 'Start time' }), { target: { value: '2026-10-01T12:00:00.000Z' } });
    fireEvent.change(screen.getByRole('textbox', { name: 'End time' }), { target: { value: '2026-10-01T12:30:00.000Z' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(props.onClose).toHaveBeenCalledOnce());
    expect(mocks.teams.scheduleTeamsMeeting).toHaveBeenCalledWith(expect.objectContaining({
      subject: 'Deal review',
      client_id: 'deal-client',
      contact_name_id: 'deal-contact',
      opportunity_id: 'deal-opportunity',
      notes: '[]',
      interactionUserId: 'creator',
      createScheduleEntry: true,
    }));
    expect(mocks.addInteraction).not.toHaveBeenCalled();
  });

  it('asks for the end time only while a Teams meeting will be created', async () => {
    render(<QuickAddInteraction {...props} />);
    await screen.findByRole('option', { name: 'Online Meeting' });
    fireEvent.change(screen.getByRole('combobox', { name: 'Select interaction type' }), { target: { value: 'online' } });
    fireEvent.change(screen.getByRole('textbox', { name: 'Title' }), { target: { value: 'Follow-up' } });
    const teamsToggle = await screen.findByRole('checkbox', { name: 'Create Teams meeting' });

    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('Enter an end time. A Teams meeting needs one.')).toBeInTheDocument();
    expect(mocks.teams.scheduleTeamsMeeting).not.toHaveBeenCalled();

    fireEvent.click(teamsToggle);
    expect(screen.queryByText('Enter an end time. A Teams meeting needs one.')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(mocks.addInteraction).toHaveBeenCalledOnce());
  });
});
