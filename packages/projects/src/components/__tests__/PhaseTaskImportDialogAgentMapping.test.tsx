/* @vitest-environment jsdom */
/// <reference types="@testing-library/jest-dom/vitest" />

/**
 * Agent mapping has to survive the jump straight to import.
 *
 * When every CSV status matches, the agent-resolution step is the last screen
 * before the import starts, so the file it sends has to carry the assignee the
 * user picked a moment ago.
 */

import '@testing-library/jest-dom/vitest';

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import type { IImportReferenceData } from '@alga-psa/types';

const UNMATCHED_AGENT = 'Wicked Witch';
const FIRST_USER_ID = 'user-oz';
const MAPPED_USER_ID = 'user-glinda';
const PROJECT_ID = 'project-emerald';

const client = vi.hoisted(() => ({
  upload: vi.fn(), start: vi.fn(), status: vi.fn(), latest: vi.fn(), results: vi.fn(), cancel: vi.fn(), dismiss: vi.fn(),
}));

/**
 * No i18next instance under test, so resolve each call to its inline default and
 * interpolate {{placeholders}} the way i18next would — button labels carry counts.
 */
function translate(key: string, arg2?: unknown): string {
  const opts = arg2 && typeof arg2 === 'object' ? (arg2 as Record<string, unknown>) : {};
  const template = typeof arg2 === 'string'
    ? arg2
    : typeof opts.defaultValue === 'string' ? opts.defaultValue : key;
  return template.replace(/{{(\w+)}}/g, (match, name: string) =>
    name in opts ? String(opts[name]) : match);
}

vi.mock('react-i18next', () => ({
  useTranslation: () => {
    const i18n = { isInitialized: true, language: 'en' };
    return Object.assign([translate, i18n, true], { t: translate, i18n, ready: true });
  },
}));

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useFormatters: () => ({ formatNumber: (value: number) => String(value) }),
  useTranslation: () => ({ t: translate }),
}));

// Only the server round trips are stubbed. No status column is needed for the one
// task, so import follows agent mapping.
vi.mock('../../actions/phaseTaskImportActions', () => {
  const referenceData: IImportReferenceData = {
    users: [
      { user_id: 'user-oz', first_name: 'Oscar', last_name: 'Diggs', email: 'oz@emeraldcity.oz' },
      { user_id: 'user-glinda', first_name: 'Glinda', last_name: 'Good', email: 'glinda@emeraldcity.oz' },
    ] as IImportReferenceData['users'],
    priorities: [],
    services: [],
    phases: [],
    statusMappings: [
      {
        project_status_mapping_id: 'psm-open',
        status_name: 'To Do',
        name: 'To Do',
        custom_name: 'To Do',
      },
    ],
    userLookup: {},
    priorityLookup: {},
    serviceLookup: {},
    statusLookup: {},
  } as IImportReferenceData;

  return {
    generatePhaseTaskCSVTemplate: vi.fn(async () => ''),
    getImportReferenceData: vi.fn(async () => referenceData),
  };
});

vi.mock('@alga-psa/ui/components/Dialog', () => ({
  Dialog: ({ isOpen, children, title, footer }: any) =>
    isOpen ? (
      <div>
        <div>{title}</div>
        {children}
        {footer}
      </div>
    ) : null,
  DialogContent: ({ children }: any) => <div>{children}</div>,
}));

vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  __esModule: true,
  default: ({ id, value, options, onValueChange }: any) => (
    <select
      data-testid={id ?? 'unnamed-select'}
      value={value}
      onChange={(event) => onValueChange(event.target.value)}
    >
      {(options ?? []).map((option: any) => (
        <option key={option.value} value={option.value}>
          {option.label}
        </option>
      ))}
    </select>
  ),
}));

// The preview table is irrelevant to the agent hand-off and drags in list plumbing.
vi.mock('@alga-psa/ui/components/DataTable', () => ({
  DataTable: () => null,
}));

vi.mock('@alga-psa/ui/components/UserPicker', () => ({
  __esModule: true,
  default: ({ id, value, users, onValueChange, disabled }: any) => (
    <select
      data-testid={id}
      value={value}
      disabled={disabled}
      onChange={(event) => onValueChange(event.target.value)}
    >
      <option value="">none</option>
      {(users ?? []).map((user: any) => (
        <option key={user.user_id} value={user.user_id}>
          {user.email}
        </option>
      ))}
    </select>
  ),
}));

vi.mock('@alga-psa/user-composition/actions', () => ({
  getUserAvatarUrlsBatchAction: vi.fn(async () => new Map()),
}));

import { RecordsImportClientProvider } from '@alga-psa/ui/context/RecordsImportContext';
import PhaseTaskImportDialog from '../PhaseTaskImportDialog';

const CSV = 'task_name,assigned_to\nMelt the witch,Wicked Witch\n';

beforeEach(() => {
  vi.clearAllMocks();
  client.latest.mockResolvedValue(null);
  client.upload.mockResolvedValue({ fileId: 'file-1' });
  client.start.mockResolvedValue({ migrationJobId: 'run-1' });
});

afterEach(() => {
  cleanup();
});

describe('PhaseTaskImportDialog agent mapping', () => {
  it('imports the mapped agent when no status resolution follows', async () => {
    render(
      <RecordsImportClientProvider client={client}>
        <PhaseTaskImportDialog isOpen onClose={() => undefined} projectId={PROJECT_ID} onImportFinished={() => undefined} />
      </RecordsImportClientProvider>
    );
    await waitFor(() => expect(document.getElementById('phase-task-csv-upload')).toBeEnabled());

    // Upload → mapping (headers auto-map to task_name / assigned_to).
    const file = new File([CSV], 'tasks.csv', { type: 'text/csv' });
    // jsdom's File has no Blob.arrayBuffer(), which the dialog reads the upload with.
    Object.defineProperty(file, 'arrayBuffer', { value: async () => new TextEncoder().encode(CSV).buffer });
    fireEvent.change(document.getElementById('phase-task-csv-upload') as HTMLInputElement, {
      target: { files: [file] },
    });

    const previewButton = await screen.findByRole('button', { name: 'Preview' });

    // Mapping → preview.
    fireEvent.click(previewButton);
    const proceedButton = await screen.findByRole('button', { name: 'Next: Map agents' });

    // Preview → agent resolution.
    fireEvent.click(proceedButton);
    await screen.findByText(`"${UNMATCHED_AGENT}"`);

    // Choose "map to existing user", then pick a user other than the default.
    const mapToExistingRadio = screen.getByLabelText('Map to existing user:');
    fireEvent.click(mapToExistingRadio);
    const userPicker = screen.getByTestId(`agent-mapping-${UNMATCHED_AGENT}`);
    await waitFor(() => expect(userPicker).toHaveValue(FIRST_USER_ID));
    fireEvent.change(userPicker, { target: { value: MAPPED_USER_ID } });

    // Agent resolution → import (no unmatched statuses, so this is the last screen).
    fireEvent.click(screen.getByRole('button', { name: 'Import 1 tasks' }));

    await waitFor(() => expect(client.start).toHaveBeenCalledTimes(1));
    const sent = await new Promise<string>((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.readAsText(client.upload.mock.calls[0][0] as File);
    });
    expect(sent.split('\r\n').slice(0, 2)).toEqual([
      '"task_name","phase","assigned_to","__row"',
      `"Melt the witch","Unsorted Tasks","${MAPPED_USER_ID}","2"`,
    ]);
  });
});
