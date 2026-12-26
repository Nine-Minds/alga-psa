/**
 * @vitest-environment jsdom
 *
 * The project tasks import dialog around a background import: the file and choices it sends, what it asks before it
 * sends them, and what it does about an import of another project. The shared progress view has its own tests in
 * packages/ui.
 */
import '@testing-library/jest-dom/vitest';
import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IImportReferenceData } from '@alga-psa/types';

const actions = vi.hoisted(() => ({ getImportReferenceData: vi.fn(), generatePhaseTaskCSVTemplate: vi.fn() }));
const client = vi.hoisted(() => ({
  upload: vi.fn(), start: vi.fn(), status: vi.fn(), latest: vi.fn(), results: vi.fn(), cancel: vi.fn(), dismiss: vi.fn(),
}));
const translation = vi.hoisted(() => ({
  t: (key: string, fallback?: any, values?: Record<string, any>) => {
    const options = typeof fallback === 'string' ? { ...values, defaultValue: fallback } : fallback;
    return String(options?.defaultValue ?? key).replace(/{{(\w+)}}/g, (_match, name) => String(options?.[name]));
  },
}));
vi.mock('../../actions/phaseTaskImportActions', () => actions);
// The real limit of 200 would put 201 status cards on the screen, which jsdom takes a minute to click through.
vi.mock('../../lib/recordsImport/fields', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../lib/recordsImport/fields')>(), MAX_PROJECT_TASK_IMPORT_CREATED_STATUSES: 3,
}));
vi.mock('@alga-psa/user-composition/actions', () => ({ getUserAvatarUrlsBatchAction: vi.fn() }));
vi.mock('next/link', () => ({ default: ({ children, ...props }: any) => <a {...props}>{children}</a> }));
vi.mock('react-i18next', () => ({ useTranslation: () => translation }));
vi.mock('@alga-psa/ui/lib/i18n/client', () => {
  const formatters = { formatNumber: String };
  return { useTranslation: () => translation, useFormatters: () => formatters };
});
vi.mock('@alga-psa/ui/components/Dialog', () => ({
  Dialog: ({ isOpen, onClose, children, footer }: any) => (isOpen ? <div>{children}{footer}<button type="button" id="dialog-x" onClick={onClose} /></div> : null),
  DialogContent: ({ children }: any) => <div>{children}</div>,
}));
vi.mock('@alga-psa/ui/components/Button', () => ({ Button: ({ children, variant: _v, size: _s, ...props }: any) => <button type="button" {...props}>{children}</button> }));
vi.mock('@alga-psa/ui/components/Checkbox', () => ({ Checkbox: ({ label, containerClassName: _c, ...props }: any) => <label><input type="checkbox" {...props} />{label}</label> }));
vi.mock('@alga-psa/ui/components/Input', () => ({ Input: (props: any) => <input {...props} /> }));
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({ default: () => null }));
vi.mock('@alga-psa/ui/components/DataTable', () => ({ DataTable: ({ data }: any) => <pre>{data.map((row: any) => [...(row.errors ?? []), ...(row.warnings ?? [])].join()).join('\n')}</pre> }));
vi.mock('@alga-psa/ui/components/Switch', () => ({ Switch: ({ checked, onCheckedChange }: any) => <input type="checkbox" role="switch" checked={checked} onChange={(event) => onCheckedChange(event.target.checked)} /> }));
vi.mock('@alga-psa/ui/components/Progress', () => ({ Progress: () => null }));
vi.mock('@alga-psa/ui/components/UserPicker', () => ({ default: () => null }));
vi.mock('@alga-psa/ui/components/Tooltip', () => ({ Tooltip: ({ children }: any) => <>{children}</> }));
vi.mock('@alga-psa/ui/components/Badge', () => ({ Badge: ({ children }: any) => <span>{children}</span> }));
vi.mock('@alga-psa/ui/components/Alert', () => ({ Alert: ({ children, id }: any) => <div id={id}>{children}</div>, AlertDescription: ({ children }: any) => <div>{children}</div> }));

import { RecordsImportClientProvider } from '@alga-psa/ui/context/RecordsImportContext';
import PhaseTaskImportDialog from '../PhaseTaskImportDialog';

const PROJECT = 'project-1';
const reference = (overrides: Partial<IImportReferenceData> = {}): IImportReferenceData => ({
  users: [], priorities: [], services: [], phases: [{ phase_id: 'ph-1', phase_name: 'Planning' }],
  statusMappings: [{ project_status_mapping_id: 'todo', status_name: 'To Do', name: 'To Do' }],
  userLookup: { 'ann lee': 'ann', 'bob ray': 'bob' }, priorityLookup: {}, serviceLookup: {},
  statusLookup: { 'to do': 'todo' }, statusLookupByPhase: { planning: { 'to do': 'todo' } }, ...overrides,
});
const importOf = (overrides: object = {}) => ({
  migrationJobId: 'old', recordType: 'project_tasks', fileName: 'tasks.csv', state: 'completed', existing: 'skip', total: 2, processed: 2, created: 2,
  updated: 0, skipped: 0, failed: 0, notProcessed: 0, cancelRequested: false, dismissed: true, resultsAvailable: false, failureCode: null,
  createdAt: '', finishedAt: '', options: { projectId: PROJECT, notifyAssignees: false }, ...overrides,
});
const readFile = (file: File) => new Promise<string>((resolve) => {
  const reader = new FileReader();
  reader.onload = () => resolve(String(reader.result));
  reader.readAsText(file);
});
const bytesOf = (csv: string | Uint8Array) => (typeof csv === 'string' ? new TextEncoder().encode(csv) : csv);
/** The text as Excel saves it in Western Europe. */
const windows1252 = (text: string) => Uint8Array.from(text, (char) => char.charCodeAt(0));
const byId = (id: string) => document.getElementById(id) as HTMLButtonElement;
const click = (id: string) => act(async () => { fireEvent.click(byId(id)); });
const notifyBox = () => document.getElementById('phase-task-import-notify-assignees') as HTMLInputElement | null;

describe('PhaseTaskImportDialog with a background import', () => {
  const onImportFinished = vi.fn();
  const onClose = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    actions.getImportReferenceData.mockResolvedValue(reference());
    client.latest.mockResolvedValue(null);
    client.upload.mockResolvedValue({ fileId: 'file-1' });
    client.start.mockResolvedValue({ migrationJobId: 'run-1' });
    client.dismiss.mockResolvedValue(undefined);
  });
  afterEach(() => { cleanup(); vi.useRealTimers(); });

  const dialog = (isOpen = true) => (
    <RecordsImportClientProvider client={client}>
      <PhaseTaskImportDialog isOpen={isOpen} onClose={onClose} projectId={PROJECT} onImportFinished={onImportFinished} />
    </RecordsImportClientProvider>
  );
  async function choose(csv: string | Uint8Array, name = 'tasks.csv') {
    await waitFor(() => expect(byId('phase-task-csv-upload')).toBeEnabled());
    await act(async () => { fireEvent.change(byId('phase-task-csv-upload'), { target: { files: [{ name, arrayBuffer: async () => bytesOf(csv).buffer }] } }); });
    await click('mapping-preview-btn');
    await waitFor(() => expect(byId('preview-import-btn')).toBeInTheDocument());
  }
  /** Chooses a file and stops at the preview. */
  async function preview(csv: string | Uint8Array, name?: string) {
    render(dialog());
    await choose(csv, name);
  }
  const uploaded = async () => (await readFile(client.upload.mock.calls[0][0] as File)).split('\r\n').slice(0, -1);
  const startedOptions = () => client.start.mock.calls[0][0].options;

  it('recognizes the column names of a German file', async () => {
    await preview(windows1252('Phase;Aufgabe;Beschreibung;Aufgabentyp;Geplante Stunden\nPlanning;Entwurf prüfen;Erster Schritt;Fehler;1,5\n'));
    await click('preview-import-btn');
    const [header, row] = await uploaded();
    expect(header).toContain('"task_name"');
    for (const value of ['Entwurf prüfen', 'Erster Schritt', 'Planning', '1.5']) expect(row).toContain(`"${value}"`);
    // A type is stored by its key, so a German name of one is not taken over without the user's choice.
    expect(row).not.toContain('Fehler');
  });

  it('does not take a German "Art" or "Typ" for a part of an English field name', async () => {
    await preview('Phase,Aufgabe,Desc,Art,Typ,Startdatum,Fälligkeitsdatum\nPlanning,Entwurf prüfen,Erster Schritt,Fehler,Intern,2026-03-02,2026-03-09\n');
    await click('preview-import-btn');
    const [header, row] = await uploaded();
    for (const field of ['task_name', 'start_date', 'due_date']) expect(header).toContain(`"${field}"`);
    for (const value of ['Entwurf prüfen', 'Erster Schritt', '2026-03-02', '2026-03-09']) expect(row).toContain(value);
    for (const value of ['Fehler', 'Intern']) expect(row).not.toContain(value);
  });

  it('sends the resolved rows with the names to create, and shows the progress at once', async () => {
    await preview('phase_name,task_name,status\nPlanning,Plan,To Do\nBuild,Code,Waiting\n,Loose,\n');
    await click('preview-import-btn');
    fireEvent.click(screen.getByLabelText('Create new status column "Waiting"'));
    await click('status-resolution-import-btn');

    expect(client.upload).toHaveBeenCalledWith(expect.any(File), 'project_tasks', expect.any(Function));
    expect(await uploaded()).toEqual([
      '"task_name","phase","status_mapping_id","new_status","__row"',
      '"Plan","Planning","todo",,"2"',
      '"Code","Build",,"Waiting","3"',
      '"Loose","Unsorted Tasks",,,"4"',
    ]);
    expect(client.start).toHaveBeenCalledWith({
      recordType: 'project_tasks', fileId: 'file-1', fileName: 'tasks.csv', existing: 'skip',
      options: {
        projectId: PROJECT, defaultPhaseName: 'Unsorted Tasks', defaultStatusMappingId: 'todo',
        create: { phases: ['Build', 'Unsorted Tasks'], statuses: ['Waiting'] }, notifyAssignees: false,
      },
    });
    expect(byId('project-tasks-import-progress')).toBeInTheDocument();
    expect(onImportFinished).not.toHaveBeenCalled();
    await click('project-tasks-import-close-btn');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('stays where it is when the start is refused, and says why', async () => {
    client.start.mockResolvedValue({ actionError: 'Another import is still running.' });
    await preview('task_name\nPlan\n');
    await click('preview-import-btn');
    expect(screen.getByText('Another import is still running.')).toBeInTheDocument();
    expect(byId('preview-import-btn')).toBeEnabled();
  });

  it('leaves out invalid rows and keeps the row numbers', async () => {
    await preview(`task_name,task_description\nFirst,\n,no name\nToo long,${'x'.repeat(140_000)}\nLast,\n`);
    expect(screen.getByText(/too long to import/)).toBeInTheDocument();
    expect(byId('preview-import-btn')).toBeDisabled();
    await act(async () => { fireEvent.click(screen.getByRole('switch')); });
    await click('preview-import-btn');
    expect((await uploaded()).slice(1)).toEqual(['"First","Unsorted Tasks","2"', '"Last","Unsorted Tasks","5"']);
  });

  it('reads a semicolon file with decimal commas, and flags what it cannot be sure of', async () => {
    await preview(windows1252([
      'task_name;estimated_hours;start_date;due_date',
      'Prüfung;1,5;24.12.2026;31.12.2026',
      'Kurz;2',
      'Unklar;1.234;03/04/2026;24.12.2026',
    ].join('\n')));
    expect(screen.getByText(/Row 3 has the wrong number of columns: 2 instead of 4/)).toBeInTheDocument();
    expect(screen.getByText(/"1\.234" can mean a decimal number or thousands/)).toBeInTheDocument();
    expect(screen.getByText(/"03\/04\/2026" does not say which number is the day/)).toBeInTheDocument();
    await act(async () => { fireEvent.click(screen.getByRole('switch')); });
    await click('preview-import-btn');
    expect(await uploaded()).toEqual([
      '"task_name","phase","estimated_hours","start_date","due_date","__row"',
      '"Prüfung","Unsorted Tasks","1.5","24.12.2026","31.12.2026","2"',
      '"Unklar","Unsorted Tasks",,,"24.12.2026","4"',
    ]);
  });

  it('refuses a file that would create too many phases', async () => {
    await preview(`task_name,phase_name\n${Array.from({ length: 501 }, (_, index) => `T,Phase ${index}`).join('\n')}\n`);
    expect(byId('phase-task-import-blocked')).toHaveTextContent('501 new phases');
    await click('phase-task-import-large-confirm');
    expect(byId('preview-import-btn')).toBeDisabled();
  });

  it('refuses a file that would create too many statuses', async () => {
    await preview('task_name,status\nA,One\nB,Two\nC,Three\nD,Four\n');
    await click('preview-import-btn');
    expect(byId('status-resolution-import-btn')).toBeEnabled(); // they all go to "No Status Specified"
    for (const radio of screen.getAllByLabelText(/Create new status column/)) fireEvent.click(radio);
    expect(byId('phase-task-import-blocked')).toHaveTextContent('4 new statuses');
    expect(byId('status-resolution-import-btn')).toBeDisabled();
  });

  it('has nothing to offer in a project without statuses', async () => {
    actions.getImportReferenceData.mockResolvedValue(reference({ statusMappings: [], statusLookup: {}, statusLookupByPhase: {} }));
    await preview('task_name\nPlan\n');
    expect(byId('phase-task-import-blocked')).toHaveTextContent('no task statuses');
    expect(byId('preview-import-btn')).toBeDisabled();
  });

  describe('a file like the last one', () => {
    const CSV = 'task_name\nPlan\nCode\n';

    it('is only imported again after a confirmation', async () => {
      client.latest.mockResolvedValue(importOf());
      await preview(CSV);
      expect(byId('preview-import-btn')).toBeDisabled();
      await click('phase-task-import-repeat-confirm');
      await click('preview-import-btn');
      expect(client.start).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['another name', {}, 'other.csv'],
      ['another number of rows', { total: 3 }, 'tasks.csv'],
      ['a last import that created nothing', { created: 0, failed: 2 }, 'tasks.csv'],
      ['a last import into another project', { options: { projectId: 'project-2' } }, 'tasks.csv'],
    ])('needs no confirmation with %s', async (_label, last, name) => {
      client.latest.mockResolvedValue(importOf(last));
      await preview(CSV, name);
      expect(byId('phase-task-import-repeat-confirm')).toBeNull();
      expect(byId('preview-import-btn')).toBeEnabled();
    });
  });

  describe('telling assignees', () => {
    const CSV = 'task_name,assigned_to\nPlan,Ann Lee\nCode,"Bob Ray, Ann Lee"\nTest,Ann Lee\nLoose,\n';

    it('is off until the user asks for it, and says what each choice means', async () => {
      await preview(CSV);
      expect(notifyBox()).not.toBeChecked();
      expect(byId('phase-task-import-notify-help')).toHaveTextContent('No emails or notifications are sent.');
      await act(async () => { fireEvent.click(notifyBox()!); });
      expect(byId('phase-task-import-notify-help')).toHaveTextContent('People who will get an email and a notification for each of their tasks: 2. Tasks: 3.');
      await click('preview-import-btn');
      expect(startedOptions().notifyAssignees).toBe(true);
      // Known at once, although the first poll has not brought the options yet.
      expect(byId('phase-task-import-notify-status')).toHaveTextContent('Assignees are notified as their tasks are created');
    });

    it('sends the import silently when the box is left alone', async () => {
      await preview(CSV);
      await click('preview-import-btn');
      expect(startedOptions().notifyAssignees).toBe(false);
      expect(byId('phase-task-import-notify-status')).toHaveTextContent('Assignees were not notified');
    });

    it('starts off again with every file', async () => {
      await preview(CSV);
      await act(async () => { fireEvent.click(notifyBox()!); });
      expect(notifyBox()).toBeChecked();
      await click('preview-back-btn');
      await click('mapping-back-btn');
      await choose(CSV, 'more.csv');
      expect(notifyBox()).not.toBeChecked();
    });

    it('is only asked on the step that starts the import', async () => {
      await preview('task_name,assigned_to,status\nPlan,Ann Lee,Waiting\n');
      expect(notifyBox()).toBeNull();
      await click('preview-import-btn');
      expect(notifyBox()).toBeInTheDocument();
    });

    it('is not asked when nobody is assigned', async () => {
      await preview('task_name,assigned_to\nPlan,\n');
      expect(notifyBox()).toBeNull();
    });

    it.each([[true, 'Assignees are notified as their tasks are created'], [false, 'Assignees were not notified']])(
      'shows what was chosen for an import found later: %s', async (notifyAssignees, text) => {
        client.latest.mockResolvedValue(importOf({ dismissed: false, options: { projectId: PROJECT, notifyAssignees } }));
        render(dialog());
        await waitFor(() => expect(byId('phase-task-import-notify-status')).toHaveTextContent(text));
      });
  });

  describe('what the project behind the dialog hears', () => {
    it('is told once when an import seen running here ends', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      client.latest.mockResolvedValue(importOf({ state: 'running', dismissed: false }));
      client.status.mockResolvedValue(importOf({ dismissed: false }));
      render(dialog());
      await waitFor(() => expect(byId('project-tasks-import-progress')).toBeInTheDocument());
      expect(onImportFinished).not.toHaveBeenCalled();
      await act(async () => { await vi.advanceTimersByTimeAsync(2_100); });
      expect(byId('project-tasks-import-summary')).toBeInTheDocument();
      expect(onImportFinished).toHaveBeenCalledTimes(1);
      await click('project-tasks-import-another-btn');
      await click('project-tasks-import-previous-btn');
      expect(onImportFinished).toHaveBeenCalledTimes(1);
    });

    it('is not told about an import that ended before the page was opened', async () => {
      client.latest.mockResolvedValue(importOf({ dismissed: false }));
      render(dialog());
      await waitFor(() => expect(byId('project-tasks-import-summary')).toBeInTheDocument());
      expect(onImportFinished).not.toHaveBeenCalled();
    });
  });

  describe('an import into another project', () => {
    const other = { options: { projectId: 'project-2', notifyAssignees: false } };

    it('is shown while it runs, with the way to its project, and changes nothing here', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      client.latest.mockResolvedValue(importOf({ ...other, state: 'running', dismissed: false }));
      client.status.mockResolvedValue(importOf({ ...other, dismissed: false }));
      render(dialog());
      await waitFor(() => expect(byId('phase-task-import-other-project')).toHaveTextContent('adds tasks to another project'));
      expect(screen.getByRole('link', { name: 'Open that project' })).toHaveAttribute('href', '/msp/projects/project-2');
      await act(async () => { await vi.advanceTimersByTimeAsync(2_100); });
      expect(byId('project-tasks-import-summary')).toBeInTheDocument();
      expect(onImportFinished).not.toHaveBeenCalled();
    });

    it('makes way when it has ended, and stays available as the last import', async () => {
      client.latest.mockResolvedValue(importOf({ ...other, dismissed: false }));
      render(dialog());
      await waitFor(() => expect(byId('project-tasks-import-previous-btn')).toBeInTheDocument());
      expect(byId('phase-task-csv-upload')).toBeEnabled();
      expect(client.dismiss).toHaveBeenCalledWith('old');
      await click('project-tasks-import-previous-btn');
      expect(byId('project-tasks-import-summary')).toBeInTheDocument();
      expect(byId('phase-task-import-other-project')).toHaveTextContent('added tasks to another project');
    });
  });
});
