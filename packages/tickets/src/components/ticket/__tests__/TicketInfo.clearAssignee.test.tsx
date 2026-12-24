/* @vitest-environment jsdom */
/// <reference types="@testing-library/jest-dom/vitest" />

import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import TicketInfo from '../TicketInfo';

const getTicketStatusesMock = vi.fn();

vi.mock('next-auth/react', () => ({
  useSession: () => ({ data: null, status: 'unauthenticated' }),
}));

vi.mock('@alga-psa/ui/hooks', () => ({
  useFeatureFlag: () => ({ enabled: false }),
}));

vi.mock('@alga-psa/ui/context', () => ({
  useRegisterUnsavedChanges: vi.fn(),
  useOptionalActivityCrossFeature: () => null,
}));

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({
    t: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}));

vi.mock('@alga-psa/ui/editor', () => ({
  RichTextViewer: ({ content }: { content: string }) => <div>{content}</div>,
  TextEditor: () => <div data-testid="text-editor" />,
}));

vi.mock('@alga-psa/ui/components/Button', () => ({
  Button: ({ children, id, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement> & { id: string }) => (
    <button {...props} data-testid={id}>
      {children}
    </button>
  ),
}));

vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  __esModule: true,
  default: ({ value, options, onValueChange, disabled }: {
    value?: string | null;
    options: Array<{ value: string; label: string }>;
    onValueChange: (value: string) => void;
    disabled?: boolean;
  }) => (
    <select disabled={disabled} value={value ?? ''} onChange={(event) => onValueChange(event.target.value)}>
      <option value="" />
      {options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
    </select>
  ),
}));

vi.mock('@alga-psa/ui/components/tickets/PrioritySelect', () => ({
  PrioritySelect: () => <div data-testid="priority-select" />,
}));

vi.mock('@alga-psa/ui/components/UserPicker', () => ({
  __esModule: true,
  default: () => <div data-testid="user-picker" />,
}));

// The picker itself is doubled; what matters here is the value the form buffers
// for each of its callbacks and what the save handler then does with it.
vi.mock('@alga-psa/ui/components/UserAndTeamPicker', () => ({
  __esModule: true,
  default: ({ value, placeholder, onValueChange, onTeamSelect }: {
    value?: string | null;
    placeholder?: string;
    onValueChange: (value: string) => void;
    onTeamSelect?: (teamId: string) => void | Promise<void>;
  }) => (
    <div>
      <span data-testid="assignee-value">{value ?? ''}</span>
      <span data-testid="assignee-placeholder">{placeholder}</span>
      <button type="button" data-testid="assignee-clear" onClick={() => onValueChange('')} />
      <button type="button" data-testid="assignee-other" onClick={() => onValueChange('user-2')} />
      <button type="button" data-testid="assignee-team" onClick={() => onTeamSelect?.('team-1')} />
    </div>
  ),
}));

vi.mock('../../CategoryPicker', () => ({ CategoryPicker: () => <div data-testid="category-picker" /> }));
vi.mock('../../QuickAddCategory', () => ({ __esModule: true, default: () => null }));
vi.mock('@alga-psa/ui/components/DatePicker', () => ({ DatePicker: () => <div data-testid="date-picker" /> }));
vi.mock('@alga-psa/ui/components/DateTimePicker', () => ({ DateTimePicker: () => <div data-testid="date-time-picker" /> }));
vi.mock('@alga-psa/tags/components', () => ({ TagManager: () => <div data-testid="tag-manager" /> }));
vi.mock('../../ResponseStateSelect', () => ({ ResponseStateDisplay: () => <div data-testid="response-state-display" /> }));
vi.mock('@alga-psa/ui/components/Tooltip', () => ({
  Tooltip: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock('@alga-psa/ui/components/Badge', () => ({
  Badge: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));
vi.mock('@alga-psa/ui/components/UserAvatar', () => ({ __esModule: true, default: () => <div data-testid="user-avatar" /> }));
vi.mock('@alga-psa/ui/components/TeamAvatar', () => ({ __esModule: true, default: () => <div data-testid="team-avatar" /> }));
vi.mock('@alga-psa/ui/ui-reflection/ReflectionContainer', () => ({
  ReflectionContainer: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));
vi.mock('@alga-psa/ui/components/Input', () => ({
  Input: (props: React.InputHTMLAttributes<HTMLInputElement>) => <input {...props} />,
}));
vi.mock('@alga-psa/ui/components/Alert', () => ({
  Alert: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  AlertDescription: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));
vi.mock('@alga-psa/ui/components/ConfirmationDialog', () => ({ ConfirmationDialog: () => null }));
vi.mock('@alga-psa/ui/components/sla', () => ({ SlaStatusBadge: () => <div data-testid="sla-status-badge" /> }));
vi.mock('@alga-psa/core/context/DocumentsCrossFeatureContext', () => ({
  useDocumentsCrossFeature: () => ({ deleteDocument: vi.fn() }),
}));
vi.mock('@alga-psa/user-composition/actions', () => ({
  getUserAvatarUrlsBatchAction: vi.fn(),
  searchUsersForMentions: vi.fn().mockResolvedValue([]),
}));
vi.mock('@alga-psa/teams/actions', () => ({ getTeamAvatarUrlsBatchAction: vi.fn() }));
vi.mock('@alga-psa/reference-data/actions', () => ({
  getTicketStatuses: (...args: unknown[]) => getTicketStatusesMock(...args),
}));
vi.mock('../../../actions/ticketCategoryActions', () => ({
  getTicketCategories: vi.fn().mockResolvedValue({ categories: [], boardConfig: { category_type: 'custom', priority_type: 'custom', display_itil_impact: false, display_itil_urgency: false } }),
  getTicketCategoriesByBoard: vi.fn().mockResolvedValue({ categories: [], boardConfig: { category_type: 'custom', priority_type: 'custom', display_itil_impact: false, display_itil_urgency: false } }),
}));
vi.mock('../../../lib/ticketRichText', () => ({
  parseTicketRichTextContent: vi.fn().mockReturnValue([]),
  serializeTicketRichTextContent: vi.fn().mockReturnValue('[]'),
}));
vi.mock('../useTicketRichTextUploadSession', () => ({
  useTicketRichTextUploadSession: () => ({
    uploadFile: vi.fn(),
    requestDiscard: vi.fn(),
    resetDraftTracking: vi.fn(),
    showDraftCancelDialog: false,
    setShowDraftCancelDialog: vi.fn(),
    deleteTrackedDraftClipboardImages: vi.fn(),
    keepDraftClipboardImages: vi.fn(),
  }),
}));

const teamOwnedTicket = {
  ticket_id: 'ticket-1',
  ticket_number: 'T-1001',
  title: 'Team owned',
  status_id: 'status-a',
  board_id: 'board-a',
  assigned_to: 'user-1',
  assigned_to_name: 'Queen Hearts',
  assigned_team_id: 'team-1',
  category_id: null,
  subcategory_id: null,
  priority_id: 'priority-1',
  due_date: null,
  response_state: null,
  attributes: { description: '' },
  entered_at: new Date('2026-03-14T10:00:00.000Z').toISOString(),
} as any;

const teams = [{ team_id: 'team-1', team_name: 'Oz Team', manager_id: 'user-1', members: [] }] as any;
const users = [
  { user_id: 'user-1', first_name: 'Queen', last_name: 'Hearts' },
  { user_id: 'user-2', first_name: 'Dorothy', last_name: 'Gale' },
] as any;

function renderInfo(overrides: Record<string, unknown> = {}) {
  const onSaveChanges = vi.fn().mockResolvedValue(true);
  const onRemoveTeamAssignment = vi.fn().mockResolvedValue(undefined);
  const onAssignTeam = vi.fn().mockResolvedValue(undefined);
  const view = (ticket: unknown) => (
    <TicketInfo
      id="ticket-info"
      ticket={ticket as typeof teamOwnedTicket}
      conversations={[]}
      statusOptions={[]}
      agentOptions={[]}
      boardOptions={[{ value: 'board-a', label: 'Board A' }]}
      priorityOptions={[{ value: 'priority-1', label: 'Priority 1' }]}
      users={users}
      teams={teams}
      onSelectChange={vi.fn()}
      onSaveChanges={onSaveChanges}
      onAssignTeam={onAssignTeam}
      onRemoveTeamAssignment={onRemoveTeamAssignment}
      responseStateTrackingEnabled={false}
      {...overrides}
    />
  );
  const initialTicket = (overrides.ticket as typeof teamOwnedTicket | undefined) ?? teamOwnedTicket;
  const { rerender } = render(view(initialTicket));
  return {
    onSaveChanges,
    onRemoveTeamAssignment,
    onAssignTeam,
    // The screen re-reads the saved row after an assignment change; feed that
    // refreshed row back in rather than trusting the form's own merge.
    refresh: (ticket: unknown) => rerender(view(ticket)),
  };
}

describe('TicketInfo assignee clearing', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getTicketStatusesMock.mockResolvedValue([{ status_id: 'status-a', name: 'Open', is_closed: false }]);
  });

  it('saves a cleared principal alone and leaves the team drop to the server', async () => {
    const { onSaveChanges, onRemoveTeamAssignment, refresh } = renderInfo();

    expect(screen.getByTestId('team-avatar')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('assignee-clear'));

    // The pending clear already hides the team: the save that follows removes both.
    await waitFor(() => expect(screen.queryByTestId('team-avatar')).not.toBeInTheDocument());

    fireEvent.click(screen.getByTestId('ticket-info-save-changes-btn'));

    await waitFor(() => expect(onSaveChanges).toHaveBeenCalledWith({ assigned_to: null }));
    // A separate removal call would clear the team while the server keeps the
    // principal; the unassignment itself drops both in one transaction.
    expect(onRemoveTeamAssignment).not.toHaveBeenCalled();

    refresh({ ...teamOwnedTicket, assigned_to: null, assigned_to_name: null, assigned_team_id: null });

    await waitFor(() => expect(screen.getByTestId('assignee-value')).toHaveTextContent(''));
    expect(screen.getByTestId('assignee-placeholder')).toHaveTextContent('Not assigned');
    expect(screen.queryByTestId('team-avatar')).not.toBeInTheDocument();
  });

  it('still removes the team from the form when the principal moves to another person', async () => {
    const { onSaveChanges, onRemoveTeamAssignment } = renderInfo();

    fireEvent.click(screen.getByTestId('assignee-other'));
    fireEvent.click(screen.getByTestId('ticket-info-save-changes-btn'));

    await waitFor(() => expect(onRemoveTeamAssignment).toHaveBeenCalledTimes(1));
    expect(onSaveChanges).toHaveBeenCalledWith({ assigned_to: 'user-2' });
  });

  it('assigns a picked team with its lead as the principal', async () => {
    const { onSaveChanges, onAssignTeam, onRemoveTeamAssignment } = renderInfo({
      ticket: { ...teamOwnedTicket, assigned_to: null, assigned_to_name: null, assigned_team_id: null },
    });

    fireEvent.click(screen.getByTestId('assignee-team'));
    fireEvent.click(screen.getByTestId('ticket-info-save-changes-btn'));

    await waitFor(() => expect(onAssignTeam).toHaveBeenCalledWith('team-1', undefined));
    expect(onSaveChanges).toHaveBeenCalledWith({ assigned_to: 'user-1' });
    expect(onRemoveTeamAssignment).not.toHaveBeenCalled();
  });
});
