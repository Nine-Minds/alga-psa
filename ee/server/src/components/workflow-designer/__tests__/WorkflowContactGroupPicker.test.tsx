/** @vitest-environment jsdom */

import React from 'react';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const GROUPS = vi.hoisted(() => [
  { group_id: 'group-1', name: 'Approvers', client_id: 'client-1', client_name: 'Acme' },
  { group_id: 'group-2', name: 'Night shift', client_id: 'client-2', client_name: 'Birch' },
]);

vi.mock('@alga-psa/ui/components/SearchableSelect', () => ({
  __esModule: true,
  default: ({ id, options, value, disabled, placeholder }: { id?: string; options: Array<{ value: string; label: string }>; value?: string; disabled?: boolean; placeholder?: string }) => (
    <select data-testid={id} value={value ?? ''} disabled={disabled} title={placeholder} onChange={() => undefined}>
      <option value="">--</option>
      {options.map((option) => (
        <option key={option.value} value={option.value}>{option.label}</option>
      ))}
    </select>
  ),
}));
vi.mock('@alga-psa/ui/components/UserAndTeamPicker', () => ({ __esModule: true, default: () => null }));
vi.mock('@alga-psa/ui/components/MultiUserAndTeamPicker', () => ({ __esModule: true, default: () => null }));
vi.mock('@alga-psa/ui/components/UserPicker', () => ({ __esModule: true, default: () => null }));
vi.mock('@alga-psa/ui/components/ClientPicker', () => ({ ClientPicker: () => null }));
vi.mock('@alga-psa/ui/components/ContactPicker', () => ({ ContactPicker: () => null }));
vi.mock('@alga-psa/ui/components/settings/general/BoardPicker', () => ({ BoardPicker: () => null }));
vi.mock('@alga-psa/ui/components/AsyncSearchableSelect', () => ({ AsyncSearchableSelect: () => null }));
vi.mock('@alga-psa/clients/actions', () => ({ getAllContacts: vi.fn(), getContactsByClient: vi.fn() }));
vi.mock('@alga-psa/integrations/actions', () => ({
  getAvailableStatuses: vi.fn().mockResolvedValue({ statuses: [] }),
  getTicketFieldOptions: vi.fn(),
}));
vi.mock('@alga-psa/tickets/actions/ticketActions', () => ({
  getTicketById: vi.fn(async () => ({ ticket_id: 'ticket-1', client_id: 'client-2' })),
}));
vi.mock('@alga-psa/tickets/actions/clientLookupActions', () => ({
  listTicketFilterContactGroups: vi.fn(async (clientId?: string | null) =>
    GROUPS.filter((group) => !clientId || group.client_id === clientId)
      .map((group) => ({ ...group, client_name: clientId ? null : group.client_name }))),
}));
vi.mock('@alga-psa/auth/actions', () => ({ getRoles: vi.fn() }));
vi.mock('@alga-psa/projects/actions/projectActions', () => ({ getProjectsWithPhases: vi.fn() }));
vi.mock('@alga-psa/projects/actions/projectTaskActions', () => ({ getProjectTaskData: vi.fn() }));
vi.mock('@alga-psa/user-composition/actions', () => ({ getAllUsersBasic: vi.fn(), getUserAvatarUrlsBatchAction: vi.fn() }));
vi.mock('@alga-psa/teams/actions', () => ({ getTeamsBasic: vi.fn(), getTeamAvatarUrlsBatchAction: vi.fn(), isTeamActionError: () => false }));
vi.mock('../workflowTicketPickerSearch', () => ({ formatWorkflowTicketLabel: vi.fn(), searchWorkflowTickets: vi.fn() }));
vi.mock('../workflowPickerServerActions', () => ({
  listWorkflowAssetOptionsAction: vi.fn().mockResolvedValue([]),
  listWorkflowContractOptionsAction: vi.fn().mockResolvedValue([]),
}));

import { WorkflowActionInputFixedPicker } from '../WorkflowActionInputFixedPicker';

const picker = () => screen.getByTestId('step-contact_group_id-literal-picker') as HTMLSelectElement;
const optionLabels = () => Array.from(picker().options).map((option) => option.textContent);

const renderPicker = (dependency: 'client_id' | 'ticket_id', rootInputMapping: Record<string, unknown>) =>
  render(
    <WorkflowActionInputFixedPicker
      field={{
        name: 'contact_group_id',
        editor: { kind: 'picker', picker: { resource: 'contact-group' }, dependencies: [dependency] },
      }}
      value={null}
      onChange={vi.fn()}
      idPrefix="step-contact_group_id"
      rootInputMapping={rootInputMapping as never}
    />
  );

describe('workflow designer contact group picker', () => {
  afterEach(() => cleanup());

  it('creating a ticket: lists the chosen client\'s groups', async () => {
    renderPicker('client_id', { client_id: 'client-1' });
    await waitFor(() => expect(optionLabels()).toEqual(['--', 'Approvers']));
  });

  it('creating a ticket: asks for a fixed client first', async () => {
    renderPicker('client_id', { client_id: { $expr: 'trigger.client_id' } });
    await waitFor(() => expect(picker().disabled).toBe(true));
    expect(document.body.innerHTML).toContain('Choose a fixed client first to load contact group options.');
  });

  it('updating a ticket: lists the groups of the chosen ticket\'s client', async () => {
    renderPicker('ticket_id', { ticket_id: 'ticket-1' });
    await waitFor(() => expect(optionLabels()).toEqual(['--', 'Night shift']));
  });

  it('updating a ticket from an expression: lists every group under its client', async () => {
    renderPicker('ticket_id', { ticket_id: { $expr: 'trigger.ticket_id' } });
    await waitFor(() => expect(optionLabels()).toEqual(['--', 'Acme · Approvers', 'Birch · Night shift']));
    expect(picker().disabled).toBe(false);
  });
});
