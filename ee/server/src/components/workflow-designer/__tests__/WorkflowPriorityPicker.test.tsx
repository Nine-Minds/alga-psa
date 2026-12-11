/** @vitest-environment jsdom */

/**
 * T173 (behaviour) — F093 of `ee/plans/2026-11-21-itil-remediation` (`priority-pickers`).
 *
 * The workflow designer's fixed-value priority picker, rendered: with a board fixed on the step
 * it offers only the priorities of that board's family (R3), and with no fixed board it offers
 * every priority, because the board may still arrive from an expression. The second copy of this
 * picker (`ee/packages/workflows/.../WorkflowActionInputFixedPicker.priority.test.tsx`) is driven
 * the same way.
 */
import React from 'react';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const ticketFieldOptions = {
  boards: [
    { id: 'board-itil', name: 'ITIL Board', is_default: false, priority_type: 'itil' },
    { id: 'board-own', name: 'Custom Board', is_default: true, priority_type: 'custom' },
  ],
  statuses: [],
  priorities: [
    { id: 'priority-itil-1', name: 'P1 - Critical', is_from_itil_standard: true },
    { id: 'priority-itil-3', name: 'P3 - Medium', is_from_itil_standard: true },
    { id: 'priority-own-high', name: 'High', is_from_itil_standard: false },
    { id: 'priority-own-low', name: 'Low', is_from_itil_standard: null },
  ],
  categories: [],
  users: [],
  locations: [],
};

vi.mock('@alga-psa/ui/components/SearchableSelect', () => ({
  __esModule: true,
  default: ({ id, options, value }: { id?: string; options: Array<{ value: string; label: string }>; value?: string }) => (
    <select data-testid={id} value={value ?? ''} onChange={() => undefined}>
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
  getTicketFieldOptions: vi.fn(async () => ({ options: ticketFieldOptions })),
}));
vi.mock('@alga-psa/tickets/actions/ticketActions', () => ({ getTicketById: vi.fn() }));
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

const priorityField = {
  name: 'priority_id',
  editor: { kind: 'picker' as const, picker: { resource: 'ticket-priority' }, dependencies: ['board_id'] },
};

const optionLabels = () =>
  Array.from((screen.getByTestId('step-priority_id-literal-picker') as HTMLSelectElement).options).map(
    (option) => option.textContent
  );

const renderPicker = (rootInputMapping: Record<string, unknown>) =>
  render(
    <WorkflowActionInputFixedPicker
      field={priorityField}
      value={null}
      onChange={vi.fn()}
      idPrefix="step-priority_id"
      rootInputMapping={rootInputMapping as never}
    />
  );

describe('workflow designer priority picker', () => {
  afterEach(() => cleanup());

  it('T173: offers only ITIL priorities when the step names an ITIL board', async () => {
    renderPicker({ board_id: 'board-itil' });
    await waitFor(() => expect(optionLabels()).toEqual(['--', 'P1 - Critical', 'P3 - Medium']));
  });

  it("T173: offers only the tenant's own priorities when the step names a custom board", async () => {
    renderPicker({ board_id: 'board-own' });
    await waitFor(() => expect(optionLabels()).toEqual(['--', 'High', 'Low']));
  });

  it('T173: keeps every priority when the board is not fixed on the step', async () => {
    renderPicker({});
    await waitFor(() =>
      expect(optionLabels()).toEqual(['--', 'P1 - Critical', 'P3 - Medium', 'High', 'Low'])
    );
  });

  it('T173: keeps every priority when the board arrives from an expression', async () => {
    renderPicker({ board_id: { $expr: 'trigger.board_id' } });
    await waitFor(() =>
      expect(optionLabels()).toEqual(['--', 'P1 - Critical', 'P3 - Medium', 'High', 'Low'])
    );
  });
});
