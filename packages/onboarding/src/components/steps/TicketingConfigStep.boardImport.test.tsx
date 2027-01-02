/**
 * @vitest-environment jsdom
 */
import React from 'react';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WizardData } from '@alga-psa/types';

const interpolate = (template: string, values: Record<string, unknown> = {}) =>
  template.replace(/\{\{\s*(\w+)\s*\}\}/g, (_match, key) => String(values[key] ?? ''));

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      interpolate(String(options?.defaultValue ?? key), options),
  }),
  useI18n: () => ({
    locale: 'en',
    setLocale: vi.fn(),
  }),
}));

vi.mock('next-auth/react', () => ({
  useSession: () => ({ data: { user: { id: 'user-1' } }, status: 'authenticated' }),
}));

vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  default: ({ id, options, value, onValueChange, disabled }: any) => (
    <select id={id} value={value} disabled={disabled} onChange={event => onValueChange(event.target.value)}>
      <option value="" />
      {options.map((option: any) => (
        <option key={option.value} value={option.value}>{option.label}</option>
      ))}
    </select>
  ),
}));

vi.mock('@alga-psa/ui/components/Switch', () => ({
  Switch: ({ id, checked, onCheckedChange }: any) => (
    <input
      id={id}
      type="checkbox"
      role="switch"
      checked={Boolean(checked)}
      onChange={event => onCheckedChange?.(event.target.checked)}
    />
  ),
}));

vi.mock('@alga-psa/ui/components/ColorPicker', () => ({
  default: () => <div />,
}));

vi.mock('@alga-psa/ui', () => ({
  DeleteEntityDialog: () => null,
}));

const mocks = vi.hoisted(() => ({
  getTenantTicketingData: vi.fn(),
  getAvailableReferenceData: vi.fn(),
  importReferenceData: vi.fn(),
  createBoard: vi.fn(),
  updateBoard: vi.fn(),
  deleteBoard: vi.fn(),
}));

vi.mock('@alga-psa/onboarding/actions', () => ({
  getTenantTicketingData: mocks.getTenantTicketingData,
}));

vi.mock('@alga-psa/reference-data/actions', () => ({
  getAvailableReferenceData: mocks.getAvailableReferenceData,
  importReferenceData: mocks.importReferenceData,
  deleteReferenceDataItem: vi.fn(),
  deletePriority: vi.fn(),
  validatePriorityDeletion: vi.fn(),
  createPriority: vi.fn(),
}));

vi.mock('@alga-psa/tickets/actions/board-actions/boardActions', () => ({
  createBoard: mocks.createBoard,
  updateBoard: mocks.updateBoard,
  deleteBoard: mocks.deleteBoard,
}));

vi.mock('@alga-psa/tickets/actions/board-actions/boardTicketStatusActions', () => ({
  createBoardTicketStatus: vi.fn(),
  updateBoardTicketStatus: vi.fn(),
}));

vi.mock('@alga-psa/tickets/actions/ticketCategoryActions', () => ({
  createCategory: vi.fn(),
}));

vi.mock('@alga-psa/auth/lib/preCheckDeletion', () => ({
  preCheckDeletion: vi.fn(async () => ({ canDelete: true, dependencies: [], alternatives: [] })),
}));

import { TicketingConfigStep } from './TicketingConfigStep';

const STANDARD_BOARDS = [
  { id: 'std-helpdesk', board_name: 'Help Desk', description: 'Frontline support', display_order: 1, is_default: true },
  { id: 'std-noc', board_name: 'NOC', description: 'Network ops', display_order: 2, is_default: false },
  { id: 'std-projects', board_name: 'Projects', description: 'Project delivery', display_order: 3, is_default: false },
];

const makeWizardData = (overrides: Partial<WizardData> = {}): WizardData => ({
  firstName: '',
  lastName: '',
  tenantName: '',
  email: '',
  teamMembers: [],
  clientName: '',
  clientEmail: '',
  clientPhone: '',
  clientUrl: '',
  contactName: '',
  contactEmail: '',
  contactRole: '',
  serviceName: '',
  serviceDescription: '',
  servicePrice: '',
  contractLineName: 'hourly',
  currencyCode: 'USD',
  boardName: '',
  boardId: '',
  supportEmail: '',
  categories: [],
  priorities: [],
  ...overrides,
});

const renderStep = async (data: WizardData = makeWizardData()) => {
  const updateData = vi.fn();
  await act(async () => {
    render(<TicketingConfigStep data={data} updateData={updateData} />);
  });
  return { updateData };
};

const openBoardsImportDialog = async () => {
  await userEvent.click(screen.getByRole('button', { name: /Boards/ }));
  await userEvent.click(document.getElementById('import-boards-button') as HTMLElement);
  await waitFor(() => {
    expect(document.getElementById('confirm-import-boards')).toBeTruthy();
  });
};

beforeEach(() => {
  mocks.getTenantTicketingData.mockReset().mockResolvedValue({
    success: true,
    data: {
      boards: [],
      statuses: [],
      priorities: [],
      categories: [],
    },
  });
  mocks.getAvailableReferenceData.mockReset().mockImplementation(async (type: string) =>
    type === 'boards' ? STANDARD_BOARDS : []
  );
  mocks.importReferenceData.mockReset().mockResolvedValue({ imported: [], skipped: [] });
  mocks.createBoard.mockReset();
  mocks.updateBoard.mockReset().mockResolvedValue({ success: true });
  mocks.deleteBoard.mockReset();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('TicketingConfigStep board import failure visibility', () => {
  it('keeps the dialog open, hides the green 0-boards banner, and lists per-board failure reasons when imported === 0 and skipped > 0', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.createBoard
      .mockResolvedValueOnce({ actionError: 'ITIL setup refused by policy' })
      .mockRejectedValueOnce(new Error('Database timeout while seeding ITIL SLA'))
      .mockRejectedValueOnce({});

    await renderStep();
    await openBoardsImportDialog();

    // All three standard boards are pre-selected on an empty tenant; toggle ITIL on for each.
    for (const board of STANDARD_BOARDS) {
      await userEvent.click(document.getElementById(`itil-board-${board.id}-switch`) as HTMLElement);
    }

    await userEvent.click(document.getElementById('confirm-import-boards') as HTMLElement);

    const alert = await waitFor(() => {
      const el = document.getElementById('import-boards-skipped-alert');
      expect(el).toBeTruthy();
      return el!;
    });

    // Dialog must stay open so the user immediately sees the error.
    expect(document.getElementById('confirm-import-boards')).toBeTruthy();
    // Green "Successfully imported 0 boards." banner must NEVER appear.
    expect(document.getElementById('import-boards-success-banner')).toBeNull();
    expect(screen.queryByText(/Successfully imported/)).toBeNull();

    // Alert shows failed count and each { name, reason } entry with actual error preserved + sensible fallback.
    expect(within(alert).getByText('3 boards could not be imported:')).toBeTruthy();
    expect(alert.textContent).toContain('Help Desk: ITIL setup refused by policy');
    expect(alert.textContent).toContain('NOC: Database timeout while seeding ITIL SLA');
    expect(alert.textContent).toContain('Projects: Failed to create as ITIL board');
  });

  it('shows both imported count and skipped details on partial success without closing the dialog', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.getAvailableReferenceData
      .mockImplementationOnce(async (type: string) => (type === 'boards' ? STANDARD_BOARDS.slice(0, 2) : []))
      .mockImplementation(async (type: string) => (type === 'boards' ? [STANDARD_BOARDS[1]] : []));

    mocks.importReferenceData.mockResolvedValueOnce({
      imported: [
        {
          board_id: 'board-helpdesk',
          board_name: 'Help Desk',
          is_default: true,
          display_order: 1,
          category_type: 'custom',
          priority_type: 'custom',
        },
      ],
      skipped: [],
    });
    mocks.createBoard.mockResolvedValueOnce({ actionError: 'SLA hook not registered' });

    await renderStep();
    await openBoardsImportDialog();

    // Mark only NOC as ITIL; Help Desk stays regular.
    await userEvent.click(document.getElementById('itil-board-std-noc-switch') as HTMLElement);
    await userEvent.click(document.getElementById('confirm-import-boards') as HTMLElement);

    await waitFor(() => {
      expect(document.getElementById('import-boards-skipped-alert')).toBeTruthy();
    });

    // Dialog remains open to show the partial failure.
    expect(document.getElementById('confirm-import-boards')).toBeTruthy();
    // Success banner displays the imported count.
    const successBanner = document.getElementById('import-boards-success-banner');
    expect(successBanner).toBeTruthy();
    expect(successBanner?.textContent).toContain('Successfully imported 1 board.');
    // Warning banner displays the failed board and its reason.
    const skippedAlert = document.getElementById('import-boards-skipped-alert')!;
    expect(within(skippedAlert).getByText('1 board could not be imported:')).toBeTruthy();
    expect(skippedAlert.textContent).toContain('NOC: SLA hook not registered');
  });

  it('prunes skipped boards omitted from refreshed available boards and keeps confirm disabled', async () => {
    const importedHelpDesk = {
      board_id: 'board-helpdesk',
      board_name: 'Help Desk',
      is_default: true,
      display_order: 1,
      category_type: 'custom',
      priority_type: 'custom',
    };
    mocks.getTenantTicketingData
      .mockResolvedValueOnce({
        success: true,
        data: { boards: [], statuses: [], priorities: [], categories: [] },
      })
      .mockResolvedValue({
        success: true,
        data: { boards: [importedHelpDesk], statuses: [], priorities: [], categories: [] },
      });
    mocks.getAvailableReferenceData
      .mockImplementationOnce(async (type: string) => (type === 'boards' ? STANDARD_BOARDS : []))
      .mockImplementation(async (type: string) => (type === 'boards' ? [STANDARD_BOARDS[2]] : []));
    mocks.importReferenceData.mockResolvedValueOnce({
      imported: [importedHelpDesk],
      skipped: [{ name: 'NOC', reason: 'Already exists' }],
    });

    await renderStep();
    await openBoardsImportDialog();

    // Deselect Projects so only Help Desk and NOC are imported.
    await userEvent.click(document.getElementById('select-board-std-projects-checkbox') as HTMLElement);
    await userEvent.click(document.getElementById('confirm-import-boards') as HTMLElement);

    await waitFor(() => {
      expect(document.getElementById('import-boards-skipped-alert')).toBeTruthy();
      expect(document.getElementById('select-board-std-projects-checkbox')).toBeTruthy();
      expect(document.getElementById('confirm-import-boards')?.textContent).toContain('Import (');
    });

    // Dialog remains open with both the success banner and the skipped alert.
    const confirmButton = document.getElementById('confirm-import-boards') as HTMLButtonElement;
    expect(confirmButton).toBeTruthy();
    const successBanner = document.getElementById('import-boards-success-banner');
    expect(successBanner).toBeTruthy();
    expect(successBanner?.textContent).toContain('Successfully imported 1 board.');
    const skippedAlert = document.getElementById('import-boards-skipped-alert') as HTMLElement;
    expect(skippedAlert).toBeTruthy();
    expect(within(skippedAlert).getByText('1 board could not be imported:')).toBeTruthy();
    expect(skippedAlert.textContent).toContain('NOC: Already exists');

    // Only Projects remains in the table and zero board checkboxes are checked.
    expect(document.getElementById('select-board-std-helpdesk-checkbox')).toBeNull();
    expect(document.getElementById('select-board-std-noc-checkbox')).toBeNull();
    expect((document.getElementById('select-all-boards-checkbox') as HTMLInputElement).checked).toBe(false);
    expect((document.getElementById('select-board-std-projects-checkbox') as HTMLInputElement).checked).toBe(false);

    // Confirm button is disabled and shows Import (0); clicking it leaves the dialog and alert intact.
    expect(confirmButton.disabled).toBe(true);
    expect(confirmButton.textContent).toContain('Import (0)');

    await userEvent.click(confirmButton);
    expect(document.getElementById('confirm-import-boards')).toBeTruthy();
    expect(document.getElementById('import-boards-skipped-alert')?.textContent).toContain('NOC: Already exists');
    expect(mocks.importReferenceData).toHaveBeenCalledTimes(1);
  });

  it('retains only still-available failed boards on an initially empty tenant without re-selecting unchecked boards', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const importedHelpDesk = {
      board_id: 'board-helpdesk',
      board_name: 'Help Desk',
      is_default: true,
      display_order: 1,
      category_type: 'custom',
      priority_type: 'custom',
    };
    mocks.getTenantTicketingData
      .mockResolvedValueOnce({
        success: true,
        data: { boards: [], statuses: [], priorities: [], categories: [] },
      })
      .mockResolvedValue({
        success: true,
        data: { boards: [importedHelpDesk], statuses: [], priorities: [], categories: [] },
      });
    mocks.getAvailableReferenceData
      .mockImplementationOnce(async (type: string) => (type === 'boards' ? STANDARD_BOARDS : []))
      .mockImplementation(async (type: string) =>
        type === 'boards' ? [STANDARD_BOARDS[1], STANDARD_BOARDS[2]] : []
      );
    mocks.importReferenceData.mockResolvedValueOnce({
      imported: [importedHelpDesk],
      skipped: [],
    });
    mocks.createBoard.mockResolvedValueOnce({ actionError: 'SLA hook not registered' });

    await renderStep();
    await openBoardsImportDialog();

    // Deselect Projects and enable ITIL on NOC before confirming.
    await userEvent.click(document.getElementById('select-board-std-projects-checkbox') as HTMLElement);
    await userEvent.click(document.getElementById('itil-board-std-noc-switch') as HTMLElement);
    await userEvent.click(document.getElementById('confirm-import-boards') as HTMLElement);

    await waitFor(() => {
      expect(document.getElementById('import-boards-skipped-alert')).toBeTruthy();
      expect(document.getElementById('select-board-std-noc-checkbox')).toBeTruthy();
      expect(document.getElementById('select-board-std-projects-checkbox')).toBeTruthy();
      expect(document.getElementById('confirm-import-boards')?.textContent).toContain('Import (');
    });

    // Dialog remains open with both the success banner and the skipped alert.
    const confirmButton = document.getElementById('confirm-import-boards') as HTMLButtonElement;
    expect(confirmButton).toBeTruthy();
    expect(document.getElementById('import-boards-success-banner')?.textContent).toContain('Successfully imported 1 board.');
    const skippedAlert = document.getElementById('import-boards-skipped-alert') as HTMLElement;
    expect(skippedAlert).toBeTruthy();
    expect(within(skippedAlert).getByText('1 board could not be imported:')).toBeTruthy();
    expect(skippedAlert.textContent).toContain('NOC: SLA hook not registered');

    // Only NOC remains checked (with ITIL still enabled); Projects stays unchecked.
    expect((document.getElementById('select-board-std-noc-checkbox') as HTMLInputElement).checked).toBe(true);
    expect((document.getElementById('itil-board-std-noc-switch') as HTMLInputElement).checked).toBe(true);
    expect((document.getElementById('select-board-std-projects-checkbox') as HTMLInputElement).checked).toBe(false);
    expect((document.getElementById('select-all-boards-checkbox') as HTMLInputElement).checked).toBe(false);
    expect(confirmButton.disabled).toBe(false);
    expect(confirmButton.textContent).toContain('Import (1)');
    expect(confirmButton.textContent).not.toContain('Import (2)');
  });

  it('closes the dialog on clean success and clears stale board import results on a subsequent import', async () => {
    mocks.getAvailableReferenceData.mockImplementation(async (type: string) =>
      type === 'boards' ? [STANDARD_BOARDS[0]] : []
    );
    mocks.importReferenceData.mockResolvedValueOnce({
      imported: [
        {
          board_id: 'board-helpdesk',
          board_name: 'Help Desk',
          is_default: true,
          display_order: 1,
          category_type: 'custom',
          priority_type: 'custom',
        },
      ],
      skipped: [],
    });

    await renderStep();
    await openBoardsImportDialog();
    await userEvent.click(document.getElementById('confirm-import-boards') as HTMLElement);

    await waitFor(() => {
      expect(document.getElementById('confirm-import-boards')).toBeNull();
    });

    // Reopen dialog: clean success message is displayed with no skipped alert.
    await userEvent.click(document.getElementById('import-boards-button') as HTMLElement);
    await waitFor(() => {
      expect(document.getElementById('import-boards-success-banner')).toBeTruthy();
    });
    expect(document.getElementById('import-boards-success-banner')?.textContent).toContain('Successfully imported 1 board.');
    expect(document.getElementById('import-boards-skipped-alert')).toBeNull();
  });

  it('never renders a green "Successfully imported 0 priorities." banner when all priorities are skipped', async () => {
    mocks.getAvailableReferenceData.mockImplementation(async (type: string) =>
      type === 'priorities'
        ? [{ priority_id: 'p1', priority_name: 'Critical', color: '#ef4444', order_number: 1, item_type: 'ticket' }]
        : []
    );
    mocks.importReferenceData.mockResolvedValueOnce({
      imported: [],
      skipped: [{ name: 'Critical', reason: 'Already exists' }],
    });

    await renderStep();
    await userEvent.click(screen.getByRole('button', { name: /Priorities/ }));
    await userEvent.click(document.getElementById('import-priorities-button') as HTMLElement);
    await waitFor(() => {
      expect(document.getElementById('confirm-import-priorities')).toBeTruthy();
    });

    await userEvent.click(document.getElementById('confirm-import-priorities') as HTMLElement);
    await waitFor(() => {
      expect(document.getElementById('confirm-import-priorities')).toBeNull();
    });

    await userEvent.click(document.getElementById('import-priorities-button') as HTMLElement);
    await waitFor(() => {
      expect(document.getElementById('confirm-import-priorities')).toBeTruthy();
    });
    expect(screen.queryByText(/Successfully imported 0/)).toBeNull();
  });
});
