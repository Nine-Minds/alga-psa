/* @vitest-environment jsdom */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import TaskForm from '../TaskForm';
import { ProjectDataSourceProvider } from '../../context/ProjectDataSourceContext';
import { nativeProjectDataSource } from '../../lib/nativeProjectDataSource';
import * as projectTaskActions from '../../actions/projectTaskActions';
import * as tagActions from '@alga-psa/tags/actions';
import { getTeams } from '@alga-psa/teams/actions';
import { permissionError } from '@alga-psa/ui/lib/errorHandling';
import type { IProjectPhase, ProjectStatus } from '@alga-psa/types';
import type { IUser } from '@shared/interfaces/user.interfaces';
import { TicketIntegrationProvider, type TicketIntegrationContextType } from '../../context/TicketIntegrationContext';

function createMockTicketIntegration(
  overrides: Partial<TicketIntegrationContextType> = {}
): TicketIntegrationContextType {
  return {
    getTicketsForList: vi.fn().mockResolvedValue([]),
    getConsolidatedTicketData: vi.fn().mockResolvedValue({}),
    getTicketCategories: vi.fn().mockResolvedValue([]),
    getAllBoards: vi.fn().mockResolvedValue([]),
    openTicketInDrawer: vi.fn().mockResolvedValue(undefined),
    renderQuickAddTicket: vi.fn().mockReturnValue(null),
    renderCategoryPicker: vi.fn().mockReturnValue(null),
    renderPrioritySelect: vi.fn().mockReturnValue(null),
    deleteTicket: vi.fn(),
    ...overrides,
  };
}

const getCurrentUserMock = vi.fn();
const getAllPrioritiesMock = vi.fn();
const getServicesMock = vi.fn();
const getTaskTypesMock = vi.fn();
const getProjectDetailsMock = vi.fn();

let lastAgentPickerProps: any = null;
let lastAssigneePickerProps: any = null;
let lastTaskTicketLinksProps: any = null;
let lastTaskDocumentsProps: any = null;
let liveEditorBlocks: any[] | undefined;
let descriptionSource = nativeProjectDataSource;
let pendingDependencies: any[] = [];
let lastTagPickerProps: any = null;

// A stable translator matches the app provider and prevents lookup effects
// from rerunning on every render in this standalone form harness.
vi.mock('react-i18next', () => {
  const t = (key: string, options?: string | { defaultValue?: string }) =>
    typeof options === 'string' ? options : options?.defaultValue ?? key;
  return { useTranslation: () => ({ t }) };
});

vi.mock('@alga-psa/core/context/DocumentsCrossFeatureContext', () => ({
  useDocumentsCrossFeature: () => ({
    renderDocuments: () => null,
    renderDocumentUpload: () => null,
    renderDocumentSelector: () => null,
    renderFolderSelectorModal: () => null,
    renderDocumentStorageCard: () => null,
    downloadDocument: vi.fn().mockResolvedValue(undefined),
    getDocumentDownloadUrl: vi.fn().mockResolvedValue(''),
    getDocumentsByEntity: vi.fn().mockResolvedValue({ documents: [] }),
    getDocumentCountsForEntities: vi.fn().mockResolvedValue({}),
    getDocumentsByContractId: vi.fn().mockResolvedValue([]),
    getDocumentByTicketId: vi.fn().mockResolvedValue(null),
    getImageUrl: vi.fn().mockResolvedValue(null),
    createDocumentAssociations: vi.fn().mockResolvedValue(undefined),
    removeDocumentAssociations: vi.fn().mockResolvedValue(undefined),
    deleteDocument: vi.fn().mockResolvedValue(undefined),
    updateDocument: vi.fn().mockResolvedValue(undefined),
    getBlockContent: vi.fn().mockResolvedValue(null),
    updateBlockContent: vi.fn().mockResolvedValue(undefined),
    downloadDocumentInBrowser: vi.fn().mockResolvedValue(undefined),
    uploadDocument: vi.fn().mockResolvedValue(undefined),
    createBlockDocument: vi.fn().mockResolvedValue({ document_id: 'doc-1', content_id: 'content-1' }),
    ensureEntityFolders: vi.fn().mockResolvedValue(undefined),
  }),
  DocumentsCrossFeatureProvider: ({ children }: { children?: unknown }) => children,
}));

vi.mock('@alga-psa/ui/editor', () => ({
  TextEditor: ({ initialContent, placeholder, editorRef, uploadFile, onContentChange }: any) => {
    if (editorRef) editorRef.current = { get document() { return liveEditorBlocks ?? initialContent; } };
    const text = (initialContent ?? []).map((b: any) => (b.content ?? []).map((c: any) => c.text ?? '').join('')).join('\n');
    return <textarea readOnly placeholder={placeholder} value={text} data-upload-enabled={Boolean(uploadFile)}
      onPaste={async event => {
        if (!uploadFile) return;
        const url = await uploadFile(event.clipboardData.files[0]).catch(() => undefined);
        if (!url) return;
        liveEditorBlocks = [...(liveEditorBlocks ?? initialContent), { type: 'image', props: { url } }];
        onContentChange?.(liveEditorBlocks);
      }} />;
  },
  RichTextViewer: () => null,
}));

vi.mock('@alga-psa/tags/components', () => ({
  QuickAddTagPicker: (props: any) => { lastTagPickerProps = props; return null; },
  TagManager: () => null,
}));

vi.mock('../TaskDependencies', async () => {
  const { forwardRef, useImperativeHandle } = await import('react');
  return { TaskDependencies: forwardRef((_props, ref) => {
    useImperativeHandle(ref, () => ({
      hasPendingChanges: () => false,
      getPendingDependencies: () => pendingDependencies,
    }));
    return <div data-testid="task-dependencies" />;
  }) };
});

vi.mock('@alga-psa/ui/components/UserAndTeamPicker', () => ({
  __esModule: true,
  default: (props: any) => {
    lastAssigneePickerProps = props;
    return <div data-testid="assigned-user" data-value={props.value} />;
  }
}));


vi.mock('@alga-psa/ui/components/MultiUserAndTeamPicker', () => ({
  default: (props: any) => { lastAgentPickerProps = props; return null; },
}));

vi.mock('@alga-psa/teams/actions', () => ({
  getTeams: vi.fn().mockResolvedValue([]),
  getTeamAvatarUrlsBatchAction: vi.fn().mockResolvedValue([]),
  isTeamActionError: () => false,
}));

vi.mock('@alga-psa/tags/actions', () => ({
  findTagsByEntityId: vi.fn().mockResolvedValue([]),
  createTagsForEntity: vi.fn().mockResolvedValue([]),
  deleteTag: vi.fn(),
  isTagActionError: (value: any) => Boolean(value?.permissionError || value?.actionError),
}));

vi.mock('@alga-psa/user-composition/actions', () => ({
  getCurrentUser: () => getCurrentUserMock(),
  getUserAvatarUrlsBatchAction: vi.fn(),
  getCurrentUserAvatarUrl: vi.fn().mockResolvedValue(null),
  searchUsersForMentions: vi.fn().mockResolvedValue([])
}));

vi.mock('@alga-psa/reference-data/actions', () => ({
  getAllPriorities: (...args: unknown[]) => getAllPrioritiesMock(...args)
}));

vi.mock('@alga-psa/projects/actions/serviceCatalogActions', () => ({
  getServices: (...args: unknown[]) => getServicesMock(...args)
}));

vi.mock('../../actions/projectTaskActions', () => ({
  updateTaskWithChecklist: vi.fn(),
  addTaskToPhase: vi.fn(),
  getTaskChecklistItems: vi.fn(),
  moveTaskToPhase: vi.fn(),
  deleteTask: vi.fn(),
  addTaskResourceAction: vi.fn(),
  addTaskResourcesAction: vi.fn(),
  removeTaskResourceAction: vi.fn(),
  assignTeamToProjectTask: vi.fn(),
  removeTeamFromProjectTask: vi.fn(),
  getTaskResourcesAction: vi.fn(),
  addTicketLinkAction: vi.fn(),
  getTaskTicketLinksAction: vi.fn().mockResolvedValue([]),
  setTicketLinkBillingAction: vi.fn(),
  deleteTaskTicketLinkAction: vi.fn(),
  duplicateTaskToPhase: vi.fn(),
  getTaskDependencies: vi.fn(),
  addTaskDependency: vi.fn(),
  removeTaskDependency: vi.fn(),
  getEffectiveTaskService: vi.fn().mockResolvedValue({ inherited: null }),
  getTaskTypes: (...args: unknown[]) => getTaskTypesMock(...args)
}));

vi.mock('../../actions/projectActions', () => ({
  getProjectDetails: (...args: unknown[]) => getProjectDetailsMock(...args),
  getProjectTreeData: vi.fn()
}));

vi.mock('@alga-psa/ui', () => ({
  useDrawer: () => ({ openDrawer: vi.fn(), closeDrawer: vi.fn() })
}));

vi.mock('@alga-psa/ui/hooks', () => ({
  useFeatureFlag: () => ({
    enabled: false,
    loading: false,
    error: null,
  }),
}));

vi.mock('../TaskDocumentsSimple', () => ({
  default: (props: any) => { lastTaskDocumentsProps = props; return null; },
}));

vi.mock('../TaskTicketLinks', () => ({
  __esModule: true,
  default: (props: any) => {
    lastTaskTicketLinksProps = props;
    return <div data-testid="task-ticket-links" />;
  }
}));


vi.mock('@alga-psa/ui/components/TreeSelect', () => ({
  default: ({ onValueChange, placeholder }: any) => <button type="button" onClick={() => onValueChange('phase-2', 'phase', false, { project: 'project-1', phase: 'phase-2' })}>{placeholder}</button>,
}));

vi.mock('@alga-psa/ui/components/DatePicker', () => ({
  // The form renders a start-date and a due-date picker; tell them apart by id.
  DatePicker: ({ value, id, maxDate }: { value?: Date; id?: string; maxDate?: Date }) => (
    <input
      data-testid={id === 'task-start-date-picker' ? 'start-date' : 'due-date'}
      data-max-date={maxDate ? maxDate.toISOString() : ''}
      value={value ? value.toISOString() : ''}
      readOnly
    />
  )
}));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('TaskForm start date, Created At and the dependency guard', () => {
  const phase = {
    phase_id: 'phase-1',
    project_id: 'project-1',
    phase_name: 'Phase 1',
    description: null,
    start_date: null,
    end_date: null,
    status: 'open',
    order_number: 1,
    created_at: new Date(),
    updated_at: new Date(),
    wbs_code: '1',
    tenant: 'tenant-1'
  } as IProjectPhase;

  const projectStatuses = [
    {
      project_status_mapping_id: 'status-1',
      name: 'Open',
      custom_name: null,
      is_closed: false,
      is_visible: true,
      is_standard: true,
      display_order: 1,
      project_id: 'project-1',
      status_id: 'status-1'
    } as ProjectStatus
  ];

  const users = [
    { user_id: 'user-1', first_name: 'Pat', last_name: 'Lee', email: 'pat@example.com', tenant: 'tenant-1' } as IUser
  ];

  const START = new Date('2026-10-05T00:00:00.000Z');
  const DUE = new Date('2026-10-09T00:00:00.000Z');
  const existingTask = {
    task_id: 'task-1',
    phase_id: 'phase-1',
    task_name: 'Existing Task',
    description: 'Existing description',
    assigned_to: 'user-1',
    estimated_hours: 120,
    actual_hours: null,
    project_status_mapping_id: 'status-1',
    created_at: new Date('2026-08-29T01:32:00.000Z'),
    updated_at: new Date(),
    wbs_code: '1',
    start_date: START,
    due_date: DUE,
    task_type_key: 'task',
    tenant: 'tenant-1'
  };

  let mockCtx: TicketIntegrationContextType;

  beforeEach(() => {
    vi.mocked(getTeams).mockResolvedValue([]);
    vi.mocked(projectTaskActions.assignTeamToProjectTask).mockReset();
    vi.mocked(projectTaskActions.removeTeamFromProjectTask).mockReset();
    pendingDependencies = [];
    lastTagPickerProps = null;
    vi.mocked(tagActions.findTagsByEntityId).mockReset().mockResolvedValue([]);
    vi.mocked(tagActions.createTagsForEntity).mockReset().mockResolvedValue([]);
    vi.mocked(tagActions.deleteTag).mockReset();
    vi.mocked(projectTaskActions.addTaskDependency).mockReset();
    vi.mocked(projectTaskActions.removeTaskDependency).mockReset();
    liveEditorBlocks = undefined;
    descriptionSource = nativeProjectDataSource;
    mockCtx = createMockTicketIntegration();
    getCurrentUserMock.mockResolvedValue({ user_id: 'user-1' });
    getAllPrioritiesMock.mockResolvedValue([]);
    getServicesMock.mockResolvedValue({ services: [] });
    getTaskTypesMock.mockResolvedValue([]);
    getProjectDetailsMock.mockResolvedValue({ tasks: [] });
    vi.mocked(projectTaskActions.updateTaskWithChecklist).mockResolvedValue(existingTask as any);
    vi.mocked(projectTaskActions.getTaskChecklistItems).mockResolvedValue([] as any);
    vi.mocked(projectTaskActions.getTaskResourcesAction).mockResolvedValue([] as any);
    vi.mocked(projectTaskActions.getTaskTicketLinksAction).mockResolvedValue([]);
    vi.mocked(projectTaskActions.getTaskDependencies).mockResolvedValue({ predecessors: [], successors: [] } as any);
  });

  function renderForm(props: Partial<React.ComponentProps<typeof TaskForm>> = {}) {
    return render(
      <ProjectDataSourceProvider dataSource={descriptionSource}><TicketIntegrationProvider value={mockCtx}>
        <TaskForm
          task={existingTask as any}
          phase={phase}
          onClose={() => undefined}
          onSubmit={() => undefined}
          projectStatuses={projectStatuses}
          users={users}
          mode="edit"
          onPhaseChange={() => undefined}
          inDrawer={true}
          {...props}
        />
      </TicketIntegrationProvider></ProjectDataSourceProvider>
    );
  }

  // The form keeps background work running (comments, lookups), so wait on the
  // outcome rather than on everything settling.
  function submit(container: HTMLElement) {
    fireEvent.submit((container.querySelector('form') ?? document.querySelector('form'))!);
  }

  it('loads the task start date and caps it at the due date', () => {
    renderForm();
    expect(screen.getByTestId('start-date').getAttribute('value')).toBe(START.toISOString());
    expect(screen.getByTestId('due-date').getAttribute('value')).toBe(DUE.toISOString());
    // The start picker cannot go past the due date.
    expect(screen.getByTestId('start-date').getAttribute('data-max-date')).toBe(DUE.toISOString());
  });

  it('starts blank for a task with no start date, and for a new task', () => {
    renderForm({ task: { ...existingTask, start_date: null } as any });
    expect(screen.getByTestId('start-date').getAttribute('value')).toBe('');
    cleanup();
    renderForm({ task: undefined, mode: 'create' });
    expect(screen.getByTestId('start-date').getAttribute('value')).toBe('');
  });

  it('shows Created At as a caption when editing, outside the field grid, and not when creating', () => {
    const { container } = renderForm();
    const caption = container.querySelector('#task-created-at');
    expect(caption).not.toBeNull();
    expect(caption!.tagName).toBe('P');
    expect(caption!.className).toContain('col-span-2');
    // It is no longer a boxed pseudo-field.
    expect(caption!.className).not.toContain('border');
    cleanup();
    const created = renderForm({ task: undefined, mode: 'create' });
    expect(created.container.querySelector('#task-created-at')).toBeNull();
  });

  it('leaves the due date optional on an undated task', async () => {
    const { container } = renderForm({ task: { ...existingTask, start_date: null, due_date: null } as any });
    const field = screen.getByTestId('due-date').closest('[data-form-field]');
    expect(field).toBeTruthy();
    expect(field!.querySelector('[data-required-mark]')).toBeNull();
    submit(container);
    await vi.waitFor(() => expect(projectTaskActions.updateTaskWithChecklist)
      .toHaveBeenCalledWith('task-1', expect.objectContaining({ due_date: null })));
  });

  it('saves the start date with the task', async () => {
    const { container } = renderForm();
    submit(container);
    await vi.waitFor(() =>
      expect(projectTaskActions.updateTaskWithChecklist).toHaveBeenCalledWith(
        'task-1',
        expect.objectContaining({ start_date: START, due_date: DUE })
      )
    );
  });

  it('asks the dependency guard with the dates and status being saved, and saves when it agrees', async () => {
    const confirmBeforeSave = vi.fn().mockResolvedValue(true);
    const { container } = renderForm({ confirmBeforeSave });
    submit(container);
    await vi.waitFor(() => expect(projectTaskActions.updateTaskWithChecklist).toHaveBeenCalledTimes(1));
    expect(confirmBeforeSave).toHaveBeenCalledWith('task-1', {
      start_date: START,
      due_date: DUE,
      project_status_mapping_id: 'status-1'
    });
    // The guard is asked first.
    expect(confirmBeforeSave.mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(projectTaskActions.updateTaskWithChecklist).mock.invocationCallOrder[0]
    );
  });

  it('does not save, and keeps the form open, when the guard is declined', async () => {
    const confirmBeforeSave = vi.fn().mockResolvedValue(false);
    const onClose = vi.fn();
    const onSubmit = vi.fn();
    const { container } = renderForm({ confirmBeforeSave, onClose, onSubmit });
    submit(container);
    await vi.waitFor(() => expect(confirmBeforeSave).toHaveBeenCalledTimes(1));
    // Give a wrongly-continuing save the chance to happen before asserting it did not.
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(projectTaskActions.updateTaskWithChecklist).not.toHaveBeenCalled();
    expect(projectTaskActions.moveTaskToPhase).not.toHaveBeenCalled();
    expect(onSubmit).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    // The form is usable again rather than stuck in its submitting state.
    expect(container.querySelector('form')).not.toBeNull();
  });
  it.each([['create', 'permission'], ['edit', 'permission'], ['create', 'throw'], ['edit', 'throw']] as const)('pastes into %s descriptions and retries a %s failure without uploading again', async (mode, failure) => {
    const fileId = 'b0000000-0000-4000-8000-000000000001';
    const upload = vi.fn().mockResolvedValue({ success: true, document: {
      document_id: 'a0000000-0000-4000-8000-000000000001', file_id: fileId, mime_type: 'image/png',
    } });
    const status = vi.fn().mockResolvedValue({ state: 'open', taskId: null });
    const discard = vi.fn().mockResolvedValue({ deletedDocumentIds: [], failures: [] });
    descriptionSource = { ...nativeProjectDataSource, descriptionUploads: { upload, status, discard } };
    const onClose = vi.fn();
    const action = vi.mocked(mode === 'create' ? projectTaskActions.addTaskToPhase : projectTaskActions.updateTaskWithChecklist);
    if (failure === 'throw') action.mockRejectedValueOnce(new Error('Connection lost'));
    else action.mockResolvedValueOnce({ permissionError: 'Permission denied' } as any);
    action.mockImplementationOnce(async (...args: any[]) => {
      status.mockResolvedValue({ state: 'saved', taskId: 'task-1' });
      return { ...existingTask, ...args[1] } as any;
    });
    const { container } = renderForm({ mode, task: mode === 'create' ? undefined : existingTask as any, onClose });
    await waitFor(() => expect(getCurrentUserMock).toHaveBeenCalled());
    fireEvent.change(screen.getByPlaceholderText('Enter task name...'), { target: { value: 'Image description' } });
    fireEvent.paste(screen.getByPlaceholderText('Add task description...'), { clipboardData: { files: [new File(['pixels'], 'shot.png', { type: 'image/png' })] } });
    await waitFor(() => expect(liveEditorBlocks?.some(block => block.type === 'image')).toBe(true));
    const image = { type: 'image', props: { url: `/api/documents/view/${fileId}`, caption: 'Shot', previewWidth: 320 } };
    liveEditorBlocks = mode === 'create' ? [image] : [
      { type: 'paragraph', content: [{ type: 'text', text: 'before', styles: {} }] }, image,
      { type: 'paragraph', content: [{ type: 'text', text: 'after', styles: {} }], children: [image] },
    ];
    submit(container);
    await waitFor(() => expect(action).toHaveBeenCalledTimes(1));
    expect(onClose).not.toHaveBeenCalled();
    expect(discard).not.toHaveBeenCalled();
    expect(JSON.parse((action.mock.calls[0][1] as any).description_rich_text)).toEqual(liveEditorBlocks);
    await waitFor(() => expect((container.querySelector('#save-button') as HTMLButtonElement).disabled).toBe(false));
    submit(container);
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(upload).toHaveBeenCalledOnce();
    expect(action).toHaveBeenCalledTimes(2);
    expect(upload.mock.calls[0][1].taskId).toBe(mode === 'create' ? undefined : 'task-1');
    expect(discard).toHaveBeenCalledOnce();
  });

  it('keeps the task until pending images finish and cleanup succeeds, then retries deletion errors', async () => {
    let finish!: (value: unknown) => void;
    const upload = vi.fn(() => new Promise<any>(resolve => { finish = resolve; }));
    const discard = vi.fn()
      .mockResolvedValueOnce({ deletedDocumentIds: [], failures: [{ documentId: 'new-image', reason: 'offline' }] })
      .mockResolvedValue({ deletedDocumentIds: ['new-image'], failures: [] });
    descriptionSource = { ...nativeProjectDataSource, descriptionUploads: { upload, discard, status: vi.fn() } };
    vi.mocked(projectTaskActions.deleteTask).mockResolvedValueOnce({ permissionError: 'Denied' } as any).mockResolvedValue(undefined);
    const onClose = vi.fn();
    const h = renderForm({ onClose, inDrawer: false });
    await waitFor(() => expect(screen.getByPlaceholderText('Add task description...').getAttribute('data-upload-enabled')).toBe('true'));
    const editor = screen.getByPlaceholderText('Add task description...');
    fireEvent.paste(editor, { clipboardData: { files: [new File(['png'], 'image.png', { type: 'image/png' })] } });
    await waitFor(() => expect(upload).toHaveBeenCalledOnce());
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    fireEvent.click(screen.getAllByRole('button', { name: 'Delete' }).at(-1)!);
    expect(projectTaskActions.deleteTask).not.toHaveBeenCalled();
    act(() => { finish({ success: true, document: { document_id: 'new-image', file_id: 'new-file', mime_type: 'image/png' } }); });
    await waitFor(() => expect(discard).toHaveBeenCalledOnce());
    expect(projectTaskActions.deleteTask).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(screen.getAllByRole('button', { name: 'Delete' }).at(-1)!);
    await waitFor(() => expect(projectTaskActions.deleteTask).toHaveBeenCalledOnce());
    expect(onClose).not.toHaveBeenCalled();
    expect(discard.mock.invocationCallOrder[1]).toBeLessThan(vi.mocked(projectTaskActions.deleteTask).mock.invocationCallOrder[0]);
    fireEvent.click(screen.getAllByRole('button', { name: 'Delete' }).at(-1)!);
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    h.unmount();
    await act(async () => {});
    expect(discard).toHaveBeenCalledTimes(2);
  });

  it('passes pasted blocks to ticket creation and allows keeping the ticket on task discard', async () => {
    const upload = vi.fn().mockResolvedValue({ success: true, document: { document_id: 'ticket-image', file_id: 'ticket-file', mime_type: 'image/png' } });
    // The server already transferred the image to the created ticket.
    const discard = vi.fn().mockResolvedValue({ deletedDocumentIds: [], failures: [] });
    descriptionSource = { ...nativeProjectDataSource, descriptionUploads: { upload, discard, status: vi.fn() } };
    const onClose = vi.fn();
    // Flush the initial user lookup before pasting; upload capability alone
    // does not mean the uploader has received the authenticated user yet.
    await act(async () => { renderForm({ task: existingTask, onClose, inDrawer: false }); });
    await waitFor(() => expect(screen.getByPlaceholderText('Add task description...').getAttribute('data-upload-enabled')).toBe('true'));
    fireEvent.paste(screen.getByPlaceholderText('Add task description...'), { clipboardData: { files: [new File(['pixels'], 'shot.png', { type: 'image/png' })] } });
    await waitFor(() => expect(lastTaskTicketLinksProps.taskData.description).toContain('/api/documents/view/ticket-file'));
    expect(upload).toHaveBeenCalledOnce();
    expect(JSON.parse(lastTaskTicketLinksProps.taskData.description)).toEqual(liveEditorBlocks);
    act(() => lastTaskTicketLinksProps.onTicketCreated({ ticket_id: 'kept-ticket', ticket_number: 'T-1', title: 'Screenshot' }));
    fireEvent.click(document.querySelector('#cancel-button')!);
    fireEvent.click(await screen.findByRole('button', { name: 'Discard changes' }));
    expect(discard).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole('button', { name: 'Keep tickets' }));
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(projectTaskActions.updateTaskWithChecklist).not.toHaveBeenCalled();
    expect(discard).toHaveBeenCalledOnce();
  });

  it.each([
    ['create', 'document'], ['edit', 'document'], ['create', 'ticket'], ['edit', 'ticket'],
    ['create', 'document and ticket'], ['edit', 'document and ticket'],
  ] as const)('can continue editing from %s %s cleanup and save the same image', async (mode, cleanupKind) => {
    const upload = vi.fn().mockResolvedValue({ success: true, document: {
      document_id: 'a0000000-0000-4000-8000-000000000001',
      file_id: 'b0000000-0000-4000-8000-000000000001', mime_type: 'image/png',
    } });
    const status = vi.fn().mockResolvedValue({ state: 'open', taskId: null });
    const discard = vi.fn().mockResolvedValue({ deletedDocumentIds: [], failures: [] });
    descriptionSource = { ...nativeProjectDataSource, descriptionUploads: { upload, status, discard } };
    const action = vi.mocked(mode === 'create' ? projectTaskActions.addTaskToPhase : projectTaskActions.updateTaskWithChecklist);
    action.mockImplementationOnce(async (...args: any[]) => {
      status.mockResolvedValue({ state: 'saved', taskId: 'task-1' });
      return { ...existingTask, ...args[1] } as any;
    });
    const onClose = vi.fn();
    const { container } = renderForm({ mode, task: mode === 'create' ? undefined : existingTask, onClose, inDrawer: false });
    await waitFor(() => expect(getCurrentUserMock).toHaveBeenCalled());
    fireEvent.change(screen.getByPlaceholderText('Enter task name...'), { target: { value: 'Screenshot task' } });
    fireEvent.paste(screen.getByPlaceholderText('Add task description...'), { clipboardData: { files: [new File(['pixels'], 'shot.png', { type: 'image/png' })] } });
    await waitFor(() => expect(liveEditorBlocks?.some(block => block.type === 'image')).toBe(true));
    const blocks = structuredClone(liveEditorBlocks);
    act(() => {
      if (cleanupKind.includes('document')) {
        const doc = { document_id: 'separate-document', document_name: 'Separate file', type: 'uploaded' };
        if (mode === 'create') lastTaskDocumentsProps.onPendingDocumentsChange([doc]);
        else lastTaskDocumentsProps.onDocumentAdded(doc);
      }
      if (cleanupKind.includes('ticket')) lastTaskTicketLinksProps.onTicketCreated({ ticket_id: 'kept-ticket', ticket_number: 'T-1', title: 'Screenshot' });
    });
    fireEvent.click(document.querySelector('#cancel-button')!);
    fireEvent.click(await screen.findByRole('button', { name: 'Discard changes' }));
    if (cleanupKind === 'document and ticket') {
      expect(discard).not.toHaveBeenCalled();
      fireEvent.click(await screen.findByRole('button', { name: 'Keep documents' }));
    }
    fireEvent.click(await screen.findByRole('button', { name: 'Continue editing' }));
    expect(discard).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(liveEditorBlocks).toEqual(blocks);
    submit(container);
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(JSON.parse((action.mock.calls[0][1] as any).description_rich_text)).toEqual(blocks);
    expect(upload).toHaveBeenCalledOnce();
    expect(discard).toHaveBeenCalledOnce();
  });

  it.each(['Keep documents', 'Delete documents', 'Keep tickets', 'Delete tickets'])('retries final image cleanup after %s without reopening continuation dialogs', async decision => {
    const upload = vi.fn().mockResolvedValue({ success: true, document: { document_id: 'new-image', file_id: 'new-file', mime_type: 'image/png' } });
    const discard = vi.fn()
      .mockResolvedValueOnce({ deletedDocumentIds: [], failures: [{ documentId: 'new-image', reason: 'Storage unavailable' }] })
      .mockResolvedValue({ deletedDocumentIds: ['new-image'], failures: [] });
    descriptionSource = { ...nativeProjectDataSource, descriptionUploads: { upload, discard, status: vi.fn() } };
    const onClose = vi.fn();
    const { container } = renderForm({ onClose, inDrawer: false });
    await waitFor(() => expect(getCurrentUserMock).toHaveBeenCalled());
    fireEvent.paste(screen.getByPlaceholderText('Add task description...'), { clipboardData: { files: [new File(['pixels'], 'shot.png', { type: 'image/png' })] } });
    await waitFor(() => expect(liveEditorBlocks?.some(block => block.type === 'image')).toBe(true));
    act(() => {
      if (decision.endsWith('documents')) lastTaskDocumentsProps.onDocumentAdded({ document_id: 'separate-document', document_name: 'Separate file', type: 'uploaded' });
      else lastTaskTicketLinksProps.onTicketCreated({ ticket_id: 'created-ticket', ticket_number: 'T-1', title: 'Screenshot' });
    });
    fireEvent.click(document.querySelector('#cancel-button')!);
    fireEvent.click(await screen.findByRole('button', { name: 'Discard changes' }));
    expect(discard).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole('button', { name: decision }));
    await waitFor(() => expect(discard).toHaveBeenCalledOnce());
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Continue editing' })).toBeNull();
    submit(container);
    expect(projectTaskActions.updateTaskWithChecklist).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole('button', { name: 'Discard changes' }));
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(discard).toHaveBeenCalledTimes(2);
    expect(upload).toHaveBeenCalledOnce();
  });

  it('keeps a saved description image when a new image is canceled', async () => {
    const saved = [{ type: 'image', props: { url: '/api/documents/view/saved-image' } }];
    const upload = vi.fn().mockResolvedValue({ success: true, document: { document_id: 'new-image', file_id: 'new-file', mime_type: 'image/png' } });
    const discard = vi.fn().mockResolvedValue({ deletedDocumentIds: ['new-image'], failures: [] });
    descriptionSource = { ...nativeProjectDataSource, descriptionUploads: { upload, discard, status: vi.fn() } };
    const onClose = vi.fn();
    renderForm({ task: { ...existingTask, description_rich_text: JSON.stringify(saved) } as any, onClose, inDrawer: false });
    await waitFor(() => expect(getCurrentUserMock).toHaveBeenCalled());
    fireEvent.paste(screen.getByPlaceholderText('Add task description...'), { clipboardData: { files: [new File(['pixels'], 'shot.png', { type: 'image/png' })] } });
    await waitFor(() => expect(liveEditorBlocks).toHaveLength(2));
    fireEvent.click(document.querySelector('#cancel-button')!);
    fireEvent.click(await screen.findByRole('button', { name: 'Discard changes' }));
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(projectTaskActions.updateTaskWithChecklist).not.toHaveBeenCalled();
    expect(discard).toHaveBeenCalledWith(expect.objectContaining({ taskId: 'task-1', sessionId: expect.any(String) }));
    expect(liveEditorBlocks![0]).toEqual(saved[0]);
  });

  it('uses the live description and upload session in move-confirmation saves', async () => {
    const fileId = 'b0000000-0000-4000-8000-000000000002';
    const upload = vi.fn().mockResolvedValue({ success: true, document: { document_id: 'move-image', file_id: fileId, mime_type: 'image/png' } });
    const status = vi.fn().mockResolvedValue({ state: 'open', taskId: null });
    const discard = vi.fn().mockResolvedValue({ deletedDocumentIds: [], failures: [] });
    descriptionSource = { ...nativeProjectDataSource, descriptionUploads: { upload, status, discard } };
    vi.mocked(projectTaskActions.moveTaskToPhase).mockResolvedValue({ ...existingTask, phase_id: 'phase-2' } as any);
    vi.mocked(projectTaskActions.updateTaskWithChecklist).mockImplementationOnce(async (_id, data) => {
      status.mockResolvedValue({ state: 'saved', taskId: 'task-1' });
      return { ...existingTask, ...data } as any;
    });
    const onClose = vi.fn();
    renderForm({ onClose, projectTreeData: [{ type: 'project', value: 'project-1', label: 'Project', children: [{ type: 'phase', value: 'phase-2', label: 'Next phase' }] }] });
    await waitFor(() => expect(getCurrentUserMock).toHaveBeenCalled());
    fireEvent.paste(screen.getByPlaceholderText('Add task description...'), { clipboardData: { files: [new File(['pixels'], 'shot.png', { type: 'image/png' })] } });
    await waitFor(() => expect(liveEditorBlocks).toHaveLength(2));
    fireEvent.click(screen.getByRole('button', { name: 'Select move destination...' }));
    fireEvent.click(await screen.findByRole('button', { name: /^Move$/ }));
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(projectTaskActions.updateTaskWithChecklist).toHaveBeenCalledWith('task-1', expect.objectContaining({ description_rich_text: JSON.stringify(liveEditorBlocks) }), expect.objectContaining({ taskId: 'task-1', phaseId: 'phase-1' }));
    expect(discard).toHaveBeenCalledOnce();
  });

  it('saves edits made after an edit reconciliation failure instead of closing with stale content', async () => {
    const upload = vi.fn().mockResolvedValue({ success: true, document: { document_id: 'edit-image', file_id: 'edit-file', mime_type: 'image/png' } });
    const status = vi.fn().mockResolvedValue({ state: 'open', taskId: null });
    const discard = vi.fn().mockRejectedValueOnce(new Error('Cleanup response lost')).mockResolvedValue({ deletedDocumentIds: [], failures: [] });
    const get = vi.fn().mockResolvedValue(existingTask);
    descriptionSource = { ...nativeProjectDataSource, tasks: { ...nativeProjectDataSource.tasks, get }, descriptionUploads: { upload, status, discard } };
    vi.mocked(projectTaskActions.updateTaskWithChecklist).mockImplementation(async (_id, data) => {
      status.mockResolvedValue({ state: 'saved', taskId: 'task-1' });
      return { ...existingTask, ...data } as any;
    });
    const onClose = vi.fn(); const onSubmit = vi.fn();
    const { container } = renderForm({ onClose, onSubmit });
    await waitFor(() => expect(getCurrentUserMock).toHaveBeenCalled());
    fireEvent.paste(screen.getByPlaceholderText('Add task description...'), { clipboardData: { files: [new File(['pixels'], 'shot.png', { type: 'image/png' })] } });
    await waitFor(() => expect(liveEditorBlocks).toHaveLength(2));
    submit(container);
    await waitFor(() => expect(discard).toHaveBeenCalledOnce());
    await waitFor(() => expect((container.querySelector('#save-button') as HTMLButtonElement).disabled).toBe(false));
    expect(onClose).not.toHaveBeenCalled();
    upload.mockResolvedValue({ success: true, document: { document_id: 'second-image', file_id: 'second-file', mime_type: 'image/png' } });
    fireEvent.paste(screen.getByPlaceholderText('Add task description...'), { clipboardData: { files: [new File(['pixels'], 'second.png', { type: 'image/png' })] } });
    await waitFor(() => expect(liveEditorBlocks).toHaveLength(3));
    submit(container);
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(projectTaskActions.updateTaskWithChecklist).toHaveBeenCalledTimes(2);
    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ description_rich_text: JSON.stringify(liveEditorBlocks) }));
    expect(upload).toHaveBeenCalledTimes(2);
    expect(upload.mock.calls[1][1].sessionId).not.toBe(upload.mock.calls[0][1].sessionId);
  });

  it('links a missing primary agent to the assignment field until an agent is chosen', async () => {
    const { container } = renderForm({ mode: 'create', task: undefined, prefillData: {
      additional_agents: [{ user_id: 'user-2', name: 'Additional Agent' }],
    } as any });
    await waitFor(() => expect(lastAgentPickerProps.values).toEqual(['user-2']));
    fireEvent.change(screen.getByPlaceholderText('Enter task name...'), { target: { value: 'Assigned task' } });
    submit(container);
    expect(screen.getByText('Primary agent is required when additional agents are assigned')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Assigned to' })).toBeTruthy();
    expect(projectTaskActions.addTaskToPhase).not.toHaveBeenCalled();
    await act(async () => lastAssigneePickerProps.onValueChange('user-1'));
    expect(screen.queryByText('Primary agent is required when additional agents are assigned')).toBeNull();
  });

  it.each(['cleanup', 'lost response', 'permission denial'])('reconciles removed agents after a partially committed create: %s', async failure => {
    let savedResources: any[] = [];
    const discard = vi.fn().mockRejectedValueOnce(new Error('Cleanup response lost'))
      .mockResolvedValue({ deletedDocumentIds: [], failures: [] });
    const status = vi.fn().mockResolvedValue({ state: 'open', taskId: null });
    descriptionSource = { ...nativeProjectDataSource,
      tasks: { ...nativeProjectDataSource.tasks, get: vi.fn().mockResolvedValue(existingTask) },
      descriptionUploads: { upload: vi.fn().mockResolvedValue({ success: true, document: { document_id: 'image', file_id: 'file', mime_type: 'image/png' } }), status, discard },
    };
    vi.mocked(projectTaskActions.addTaskToPhase).mockImplementation(async () => {
      status.mockResolvedValue({ state: 'saved', taskId: 'task-1' });
      return existingTask as any;
    });
    vi.mocked(projectTaskActions.getTaskResourcesAction).mockImplementation(async () => savedResources);
    vi.mocked(projectTaskActions.addTaskResourcesAction).mockImplementation(async (_taskId, ids) => {
      savedResources.push(...ids.map(id => ({ assignment_id: `saved-${id}`, additional_user_id: id })));
      if (failure === 'lost response') throw new Error('Assignment response lost');
      return savedResources;
    });
    vi.mocked(projectTaskActions.removeTaskResourceAction).mockImplementation(async id => {
      savedResources = savedResources.filter(resource => resource.assignment_id !== id);
    });
    if (failure === 'lost response') discard.mockReset().mockResolvedValue({ deletedDocumentIds: [], failures: [] });
    const onClose = vi.fn();
    const { container } = renderForm({ mode: 'create', task: undefined, onClose, prefillData: {
      assigned_to: 'user-1', additional_agents: [{ user_id: 'user-2', name: 'Additional Agent' }],
    } as any });
    await waitFor(() => expect(lastAgentPickerProps.values).toEqual(['user-2']));
    fireEvent.change(screen.getByPlaceholderText('Enter task name...'), { target: { value: 'Assigned task' } });
    fireEvent.paste(screen.getByPlaceholderText('Add task description...'), { clipboardData: { files: [new File(['pixels'], 'shot.png', { type: 'image/png' })] } });
    await waitFor(() => expect(liveEditorBlocks?.some(block => block.type === 'image')).toBe(true));
    submit(container);
    await waitFor(() => expect(projectTaskActions.addTaskResourcesAction).toHaveBeenCalledOnce());
    await waitFor(() => expect((container.querySelector('#save-button') as HTMLButtonElement).disabled).toBe(false));
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => lastAgentPickerProps.onValuesChange([]));
    expect(savedResources).toHaveLength(1);
    if (failure === 'permission denial') {
      vi.mocked(projectTaskActions.removeTaskResourceAction).mockResolvedValueOnce(permissionError('Denied'));
      submit(container);
      await waitFor(() => expect(projectTaskActions.removeTaskResourceAction).toHaveBeenCalledOnce());
      await waitFor(() => expect((container.querySelector('#save-button') as HTMLButtonElement).disabled).toBe(false));
      expect(onClose).not.toHaveBeenCalled();
    }
    submit(container);
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(savedResources).toEqual([]);
    expect(projectTaskActions.removeTaskResourceAction).toHaveBeenLastCalledWith('saved-user-2');
    expect(projectTaskActions.addTaskResourcesAction).toHaveBeenCalledOnce();
    expect(projectTaskActions.addTaskToPhase).toHaveBeenCalledOnce();
    vi.mocked(projectTaskActions.addTaskResourcesAction).mockReset();
    vi.mocked(projectTaskActions.removeTaskResourceAction).mockReset();
  });

  it.each(['cleanup', 'assignment response lost', 'removal response lost', 'permission denial', 'switch back'])('reconciles team removal after partially committed creation: %s', async failure => {
    const teams = ['team-1', 'team-2'].map(team_id => ({ team_id, team_name: team_id, manager_id: 'user-1', members: [] }));
    vi.mocked(getTeams).mockResolvedValue(teams as any);
    let persisted = { ...existingTask, assigned_team_id: null as string | null };
    const discard = vi.fn().mockRejectedValueOnce(new Error('Cleanup response lost'))
      .mockResolvedValue({ deletedDocumentIds: [], failures: [] });
    const status = vi.fn().mockResolvedValue({ state: 'open', taskId: null });
    descriptionSource = { ...nativeProjectDataSource,
      tasks: { ...nativeProjectDataSource.tasks, get: vi.fn(async () => ({ ...persisted })) },
      descriptionUploads: { upload: vi.fn().mockResolvedValue({ success: true, document: { document_id: 'image', file_id: 'file', mime_type: 'image/png' } }), status, discard },
    };
    vi.mocked(projectTaskActions.addTaskToPhase).mockImplementation(async (_phase, data) => {
      persisted = { ...persisted, ...data } as any;
      status.mockResolvedValue({ state: 'saved', taskId: 'task-1' });
      return { ...persisted } as any;
    });
    // Match the real model: ordinary updates do not write assigned_team_id.
    vi.mocked(projectTaskActions.updateTaskWithChecklist).mockImplementation(async (_id, { assigned_team_id, ...data }) => {
      persisted = { ...persisted, ...data } as any;
      return { ...persisted } as any;
    });
    vi.mocked(projectTaskActions.assignTeamToProjectTask).mockImplementation(async (_id, teamId) => {
      persisted.assigned_team_id = teamId;
      if (failure === 'assignment response lost') throw new Error('Assignment response lost');
    });
    vi.mocked(projectTaskActions.removeTeamFromProjectTask).mockImplementation(async () => {
      persisted.assigned_team_id = null;
      if (failure === 'removal response lost') throw new Error('Removal response lost');
    });
    if (failure === 'assignment response lost') discard.mockReset().mockResolvedValue({ deletedDocumentIds: [], failures: [] });
    const onClose = vi.fn();
    const onSubmit = vi.fn();
    const { container } = renderForm({ mode: 'create', task: undefined, onClose, onSubmit });
    await waitFor(() => expect(lastAssigneePickerProps.teams).toHaveLength(2));
    await act(async () => lastAssigneePickerProps.onTeamSelect('team-1'));
    fireEvent.change(screen.getByPlaceholderText('Enter task name...'), { target: { value: 'Team task' } });
    fireEvent.paste(screen.getByPlaceholderText('Add task description...'), { clipboardData: { files: [new File(['pixels'], 'shot.png', { type: 'image/png' })] } });
    await waitFor(() => expect(liveEditorBlocks?.some(block => block.type === 'image')).toBe(true));
    submit(container);
    await waitFor(() => expect(projectTaskActions.assignTeamToProjectTask).toHaveBeenCalledOnce());
    await waitFor(() => expect((container.querySelector('#save-button') as HTMLButtonElement).disabled).toBe(false));
    expect(onClose).not.toHaveBeenCalled();
    expect(persisted.assigned_team_id).toBe('team-1');
    if (failure === 'switch back') {
      await act(async () => lastAssigneePickerProps.onTeamSelect('team-2'));
      discard.mockRejectedValueOnce(new Error('Cleanup response lost again'));
      submit(container);
      await waitFor(() => expect(persisted.assigned_team_id).toBe('team-2'));
      await waitFor(() => expect((container.querySelector('#save-button') as HTMLButtonElement).disabled).toBe(false));
      expect(onClose).not.toHaveBeenCalled();
      await act(async () => lastAssigneePickerProps.onTeamSelect('team-1'));
    } else {
      fireEvent.click(screen.getByRole('button', { name: 'Remove team assignment' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Confirm' }));
      await waitFor(() => expect(screen.queryByRole('button', { name: 'Remove team assignment' })).toBeNull());
    }
    if (failure === 'permission denial') vi.mocked(projectTaskActions.removeTeamFromProjectTask).mockResolvedValueOnce(permissionError('Denied'));
    if (['permission denial', 'removal response lost'].includes(failure)) {
      submit(container);
      await waitFor(() => expect(projectTaskActions.removeTeamFromProjectTask).toHaveBeenCalledOnce());
      await waitFor(() => expect((container.querySelector('#save-button') as HTMLButtonElement).disabled).toBe(false));
      expect(onClose).not.toHaveBeenCalled();
    }
    submit(container);
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(persisted.assigned_team_id).toBe(failure === 'switch back' ? 'team-1' : null);
    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ assigned_team_id: persisted.assigned_team_id }));
    expect(projectTaskActions.removeTeamFromProjectTask).toHaveBeenCalledWith('task-1', { mode: 'keep_all' });
    expect(projectTaskActions.addTaskToPhase).toHaveBeenCalledOnce();
    expect(projectTaskActions.assignTeamToProjectTask).toHaveBeenCalledTimes(failure === 'switch back' ? 3 : 1);
  });

  it.each(['billing', 'remove', 'lost response'])('reconciles persisted ticket links on create retry: %s', async change => {
    const savedLink = { link_id: 'persisted-link', ticket_id: 'ticket-1', bill_under_project: true };
    const pendingLink = { ...savedLink, link_id: 'temp-link' };
    const discard = vi.fn().mockRejectedValueOnce(new Error('Cleanup response lost'))
      .mockResolvedValue({ deletedDocumentIds: [], failures: [] });
    const status = vi.fn().mockResolvedValue({ state: 'open', taskId: null });
    descriptionSource = { ...nativeProjectDataSource,
      tasks: { ...nativeProjectDataSource.tasks, get: vi.fn().mockResolvedValue(existingTask) },
      descriptionUploads: { upload: vi.fn().mockResolvedValue({ success: true, document: { document_id: 'image', file_id: 'file', mime_type: 'image/png' } }), status, discard },
    };
    vi.mocked(projectTaskActions.addTaskToPhase).mockImplementation(async () => {
      status.mockResolvedValue({ state: 'saved', taskId: 'task-1' });
      return existingTask as any;
    });
    vi.mocked(projectTaskActions.getTaskTicketLinksAction).mockResolvedValue([savedLink] as any);
    vi.mocked(projectTaskActions.addTicketLinkAction).mockResolvedValue(savedLink as any);
    if (change === 'lost response') {
      vi.mocked(projectTaskActions.addTicketLinkAction).mockRejectedValueOnce(new Error('Link response lost'));
      discard.mockReset().mockResolvedValue({ deletedDocumentIds: [], failures: [] });
    }
    const onClose = vi.fn();
    const { container } = renderForm({ mode: 'create', task: undefined, onClose });
    await waitFor(() => expect(getCurrentUserMock).toHaveBeenCalled());
    fireEvent.change(screen.getByPlaceholderText('Enter task name...'), { target: { value: 'Linked task' } });
    act(() => lastTaskTicketLinksProps.onLinksChange([pendingLink]));
    fireEvent.paste(screen.getByPlaceholderText('Add task description...'), { clipboardData: { files: [new File(['pixels'], 'shot.png', { type: 'image/png' })] } });
    await waitFor(() => expect(liveEditorBlocks?.some(block => block.type === 'image')).toBe(true));
    submit(container);
    await waitFor(() => expect(projectTaskActions.addTicketLinkAction).toHaveBeenCalledOnce());
    await waitFor(() => expect((container.querySelector('#save-button') as HTMLButtonElement).disabled).toBe(false));
    expect(onClose).not.toHaveBeenCalled();
    act(() => lastTaskTicketLinksProps.onLinksChange(change === 'remove' ? [] : [{ ...pendingLink, bill_under_project: false }]));
    // A returned permission denial keeps the form retryable as well.
    if (change === 'billing') {
      vi.mocked(projectTaskActions.setTicketLinkBillingAction).mockResolvedValueOnce(permissionError('Denied'));
      submit(container);
      await waitFor(() => expect(projectTaskActions.setTicketLinkBillingAction).toHaveBeenCalledOnce());
      await waitFor(() => expect((container.querySelector('#save-button') as HTMLButtonElement).disabled).toBe(false));
      expect(onClose).not.toHaveBeenCalled();
    }
    submit(container);
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(projectTaskActions.addTaskToPhase).toHaveBeenCalledOnce();
    expect(projectTaskActions.addTicketLinkAction).toHaveBeenCalledOnce();
    expect(projectTaskActions.getTaskTicketLinksAction).toHaveBeenCalledWith('task-1');
    if (change === 'remove') expect(projectTaskActions.deleteTaskTicketLinkAction).toHaveBeenCalledWith('persisted-link');
    else expect(projectTaskActions.setTicketLinkBillingAction).toHaveBeenLastCalledWith('persisted-link', false);
  });

  it.each([
    ['remove', 'blocks'],
    ['replace', 'blocked_by'],
    ['replace', 'related_to'],
    ['lost dependency add', 'blocks'],
    ['lost dependency add', 'blocked_by'],
    ['lost dependency add', 'related_to'],
    ['lost tag add', 'blocks'],
    ['partial tag add', 'blocks'],
    ['lost removal', 'blocked_by'],
    ['denied removal', 'blocks'],
    ['denied read', 'blocks'],
  ])('reconciles persisted dependencies and tags on create retry: %s (%s)', async (change, dependencyType) => {
    getProjectDetailsMock.mockResolvedValue({ tasks: [{ ...existingTask, task_id: 'target-1' }] });
    let savedDependencies: any[] = [];
    let savedTags: any[] = [];
    const discard = vi.fn().mockResolvedValue({ deletedDocumentIds: [], failures: [] });
    if (!['lost dependency add', 'lost tag add', 'partial tag add'].includes(change)) {
      discard.mockRejectedValueOnce(new Error('Image reconciliation response lost'));
    }
    const status = vi.fn().mockResolvedValue({ state: 'open', taskId: null });
    descriptionSource = { ...nativeProjectDataSource,
      tasks: { ...nativeProjectDataSource.tasks, get: vi.fn().mockResolvedValue(existingTask) },
      descriptionUploads: { upload: vi.fn().mockResolvedValue({ success: true, document: { document_id: 'image', file_id: 'file', mime_type: 'image/png' } }), status, discard },
    };
    vi.mocked(projectTaskActions.addTaskToPhase).mockImplementation(async () => {
      status.mockResolvedValue({ state: 'saved', taskId: 'task-1' });
      return existingTask as any;
    });
    vi.mocked(projectTaskActions.getTaskDependencies).mockImplementation(async () => ({
      predecessors: savedDependencies.filter(dep => dep.successor_task_id === 'task-1'),
      successors: savedDependencies.filter(dep => dep.predecessor_task_id === 'task-1'),
    }));
    vi.mocked(projectTaskActions.addTaskDependency).mockImplementation(async (from, to, type) => {
      const dependency = {
        dependency_id: `saved-${to}-${type}`,
        predecessor_task_id: type === 'blocked_by' ? to : from,
        successor_task_id: type === 'blocked_by' ? from : to,
        dependency_type: type === 'blocked_by' ? 'blocks' : type,
      };
      if (savedDependencies.some(dep => dep.dependency_id === dependency.dependency_id)) throw new Error('This dependency already exists.');
      savedDependencies.push(dependency);
      if (change === 'lost dependency add') throw new Error('Dependency response lost after commit');
      return dependency as any;
    });
    vi.mocked(projectTaskActions.removeTaskDependency).mockImplementation(async id => {
      savedDependencies = savedDependencies.filter(dep => dep.dependency_id !== id);
      if (change === 'lost removal') throw new Error('Dependency removal response lost');
    });
    vi.mocked(tagActions.findTagsByEntityId).mockImplementation(async () => [...savedTags]);
    vi.mocked(tagActions.createTagsForEntity).mockImplementation(async (id, type, tags) => {
      const added = tags.map(tag => ({ ...tag, tag_id: `saved-${tag.tag_text}`, tagged_id: id, tagged_type: type }));
      if (added.some(tag => savedTags.some(saved => saved.tag_id === tag.tag_id))) throw new Error('Duplicate tag mapping');
      savedTags.push(...added);
      if (change === 'lost tag add') throw new Error('Tag response lost after commit');
      // The batch helper can omit a committed tag after an individual action fails.
      if (change === 'partial tag add') return [];
      return added;
    });
    vi.mocked(tagActions.deleteTag).mockImplementation(async id => {
      savedTags = savedTags.filter(tag => tag.tag_id !== id);
      if (change === 'lost removal') throw new Error('Tag removal response lost');
    });
    pendingDependencies = [{ targetTaskId: 'target-1', dependencyType }];
    const onClose = vi.fn();
    const onSubmit = vi.fn();
    const { container } = renderForm({ mode: 'create', task: undefined, onClose, onSubmit });
    await screen.findByTestId('task-dependencies');
    fireEvent.change(screen.getByPlaceholderText('Enter task name...'), { target: { value: 'Task with collections' } });
    act(() => lastTagPickerProps.onPendingTagsChange([{ tag_text: 'Original', isNew: true }]));
    fireEvent.paste(screen.getByPlaceholderText('Add task description...'), { clipboardData: { files: [new File(['pixels'], 'shot.png', { type: 'image/png' })] } });
    await waitFor(() => expect(liveEditorBlocks?.some(block => block.type === 'image')).toBe(true));
    submit(container);
    await waitFor(() => expect(tagActions.createTagsForEntity).toHaveBeenCalledOnce());
    await waitFor(() => expect((container.querySelector('#save-button') as HTMLButtonElement).disabled).toBe(false));
    expect(onClose).not.toHaveBeenCalled();
    expect(savedDependencies).toHaveLength(1);
    expect(savedTags).toHaveLength(1);

    const replacing = change === 'replace';
    const retaining = ['lost dependency add', 'lost tag add', 'partial tag add'].includes(change);
    if (!retaining) {
      // Keep the target but change direction/type, exercising normalization too.
      pendingDependencies = replacing ? [{ targetTaskId: 'target-1', dependencyType: 'blocks' }] : [];
      act(() => lastTagPickerProps.onPendingTagsChange(replacing ? [{ tag_text: 'Replacement', isNew: true }] : []));
    }
    if (change === 'denied removal') {
      vi.mocked(projectTaskActions.removeTaskDependency).mockResolvedValueOnce(permissionError('Denied'));
      vi.mocked(tagActions.deleteTag).mockResolvedValueOnce(permissionError('Denied'));
    }
    if (change === 'denied read') {
      vi.mocked(projectTaskActions.getTaskDependencies).mockResolvedValueOnce(permissionError('Denied'));
      vi.mocked(tagActions.findTagsByEntityId).mockResolvedValueOnce(permissionError('Denied'));
    }
    if (['lost removal', 'denied removal', 'denied read'].includes(change)) {
      submit(container);
      await waitFor(() => expect(tagActions.findTagsByEntityId).toHaveBeenCalledOnce());
      await waitFor(() => expect((container.querySelector('#save-button') as HTMLButtonElement).disabled).toBe(false));
      expect(onClose).not.toHaveBeenCalled();
      expect(onSubmit).not.toHaveBeenCalled();
    }
    submit(container);
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(projectTaskActions.addTaskToPhase).toHaveBeenCalledOnce();
    expect(descriptionSource.descriptionUploads!.upload).toHaveBeenCalledOnce();
    expect(projectTaskActions.getTaskDependencies).toHaveBeenCalledWith('task-1');
    expect(tagActions.findTagsByEntityId).toHaveBeenCalledWith('task-1', 'project_task');
    expect(savedTags.map(tag => tag.tag_text)).toEqual(retaining ? ['Original'] : replacing ? ['Replacement'] : []);
    expect(savedDependencies).toHaveLength(retaining || replacing ? 1 : 0);
    if (replacing) expect(savedDependencies[0]).toMatchObject({ predecessor_task_id: 'task-1', successor_task_id: 'target-1', dependency_type: 'blocks' });
    expect(projectTaskActions.addTaskDependency).toHaveBeenCalledTimes(replacing ? 2 : 1);
    expect(tagActions.createTagsForEntity).toHaveBeenCalledTimes(replacing ? 2 : 1);
    expect(tagActions.deleteTag).toHaveBeenCalledTimes(retaining ? 0 : change === 'denied removal' ? 2 : 1);
    expect(projectTaskActions.removeTaskDependency).toHaveBeenCalledTimes(retaining ? 0 : change === 'denied removal' ? 2 : 1);
    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ tags: savedTags }));
    expect(projectTaskActions.updateTaskWithChecklist).toHaveBeenLastCalledWith('task-1', expect.objectContaining({
      description_rich_text: expect.stringContaining('/api/documents/view/file'),
    }), expect.any(Object));
  });

  it.each(['create', 'create, lost response', 'edit', 'move', 'denied read'])('keeps the ids of stored checklist items on retry: %s', async path => {
    const creating = path !== 'edit' && path !== 'move';
    // Stores a sent checklist like the server does: known ids stay, other rows get a new one.
    let stored: any[] = creating ? [] : [{ checklist_item_id: 'stored-0', item_name: 'Existing', completed: false, order_number: 1 }];
    let nextId = 1;
    const store = (items: any[]) => {
      stored = items.map(item => ({ ...item, checklist_item_id: stored.some(row => row.checklist_item_id === item.checklist_item_id)
        ? item.checklist_item_id : `stored-${nextId++}` }));
    };
    const status = vi.fn().mockResolvedValue({ state: 'open', taskId: null });
    const discard = vi.fn().mockRejectedValueOnce(new Error('Cleanup response lost')).mockResolvedValue({ deletedDocumentIds: [], failures: [] });
    if (path === 'create, lost response') discard.mockReset().mockResolvedValue({ deletedDocumentIds: [], failures: [] });
    const savedTask = { ...existingTask, phase_id: path === 'move' ? 'phase-2' : 'phase-1' };
    descriptionSource = { ...nativeProjectDataSource,
      tasks: { ...nativeProjectDataSource.tasks, get: vi.fn().mockResolvedValue(savedTask) },
      descriptionUploads: { upload: vi.fn().mockResolvedValue({ success: true, document: { document_id: 'image', file_id: 'file', mime_type: 'image/png' } }), status, discard },
    };
    const commit = (items: any[]) => {
      store(items);
      status.mockResolvedValue({ state: 'saved', taskId: 'task-1' });
      return savedTask as any;
    };
    vi.mocked(projectTaskActions.addTaskToPhase).mockImplementation(async (_phaseId, _data, items) => {
      const result = commit(items);
      if (path === 'create, lost response') throw new Error('Response lost after commit');
      return result;
    });
    vi.mocked(projectTaskActions.updateTaskWithChecklist).mockImplementation(async (_id, data) => commit((data as any).checklist_items));
    vi.mocked(projectTaskActions.moveTaskToPhase).mockResolvedValue(savedTask as any);
    vi.mocked(projectTaskActions.getTaskChecklistItems).mockImplementation(async () => stored.map(row => ({ ...row })));

    const onClose = vi.fn();
    const { container } = renderForm(creating
      ? { mode: 'create', task: undefined, onClose }
      : { task: { ...existingTask, checklist_items: stored } as any, onClose,
          projectTreeData: [{ type: 'project', value: 'project-1', label: 'Project', children: [{ type: 'phase', value: 'phase-2', label: 'Next phase' }] }] });
    await waitFor(() => expect(getCurrentUserMock).toHaveBeenCalled());
    fireEvent.change(screen.getByPlaceholderText('Enter task name...'), { target: { value: 'Task with checklist' } });
    fireEvent.paste(screen.getByPlaceholderText('Add task description...'), { clipboardData: { files: [new File(['pixels'], 'shot.png', { type: 'image/png' })] } });
    await waitFor(() => expect(liveEditorBlocks?.some(block => block.type === 'image')).toBe(true));
    const names = () => screen.getAllByPlaceholderText('Checklist item') as HTMLTextAreaElement[];
    // Two rows with the same name can only be told apart by their position. Temporary ids are clock based.
    const clock = vi.spyOn(Date, 'now');
    let now = 1_800_000_000_000;
    clock.mockImplementation(() => now++);
    for (const name of ['Twin', 'Twin', 'Dropped']) {
      fireEvent.click(container.querySelector('#add-checklist-item-header')!);
      fireEvent.change(names().at(-1)!, { target: { value: name } });
    }
    clock.mockRestore();

    const save = async () => {
      if (path !== 'move') return submit(container);
      fireEvent.click(screen.getByRole('button', { name: 'Select move destination...' }));
      fireEvent.click(await screen.findByRole('button', { name: /^Move$/ }));
    };
    const saveButtonReady = () => waitFor(() => expect((container.querySelector('#save-button') as HTMLButtonElement).disabled).toBe(false));
    await save();
    await waitFor(() => expect(status).toHaveBeenCalled());
    await waitFor(() => expect(stored).toHaveLength(creating ? 3 : 4));
    await saveButtonReady();
    expect(onClose).not.toHaveBeenCalled();
    const firstIds = stored.map(row => row.checklist_item_id);

    if (path === 'denied read') {
      vi.mocked(projectTaskActions.getTaskChecklistItems).mockResolvedValueOnce(permissionError('Denied'));
      await save();
      await waitFor(() => expect(projectTaskActions.getTaskChecklistItems).toHaveBeenCalledOnce());
      await saveButtonReady();
      expect(projectTaskActions.updateTaskWithChecklist).not.toHaveBeenCalled();
    }

    // Edits made while the form stayed open still belong to the stored items.
    fireEvent.change(names().at(-2)!, { target: { value: 'Renamed twin' } });
    const removeButtons = container.querySelectorAll('[id^="remove-checklist-"]');
    fireEvent.mouseDown(removeButtons[removeButtons.length - 1]);
    await save();
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(stored.map(row => row.checklist_item_id)).toEqual(firstIds.slice(0, -1));
    expect(stored.map(row => row.item_name)).toEqual([...(creating ? [] : ['Existing']), 'Twin', 'Renamed twin']);
  });

  it('blocks submission during upload and recovers an ambiguously committed create on retry', async () => {
    let finish!: (value: any) => void;
    const upload = vi.fn().mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    const status = vi.fn().mockResolvedValue({ state: 'open', taskId: null });
    const discard = vi.fn().mockResolvedValue({ deletedDocumentIds: [], failures: [] });
    const get = vi.fn().mockResolvedValue(existingTask);
    descriptionSource = { ...nativeProjectDataSource, tasks: { ...nativeProjectDataSource.tasks, get }, descriptionUploads: { upload, status, discard } };
    vi.mocked(projectTaskActions.addTaskToPhase).mockImplementationOnce(async () => {
      status.mockResolvedValue({ state: 'saved', taskId: 'task-1' });
      throw new Error('Response lost after commit');
    });
    const onClose = vi.fn();
    const { container } = renderForm({ task: undefined, mode: 'create', onClose, prefillData: {
      assigned_to: 'user-1', additional_agents: [{ user_id: 'user-2', name: 'Additional Agent' }],
      pendingTicketLink: { ticket_id: 'ticket-1', ticket_number: 'T-1', title: 'Source ticket' },
    } as any });
    await waitFor(() => expect(getCurrentUserMock).toHaveBeenCalled());
    fireEvent.change(screen.getByPlaceholderText('Enter task name...'), { target: { value: 'Image description' } });
    fireEvent.paste(screen.getByPlaceholderText('Add task description...'), { clipboardData: { files: [new File(['pixels'], 'shot.png', { type: 'image/png' })] } });
    await waitFor(() => expect(upload).toHaveBeenCalledOnce());
    submit(container);
    expect(projectTaskActions.addTaskToPhase).not.toHaveBeenCalled();
    finish({ success: true, document: { document_id: 'pending-image', file_id: 'pending-file', mime_type: 'image/png' } });
    await waitFor(() => expect(liveEditorBlocks?.some(block => block.type === 'image')).toBe(true));
    submit(container);
    await waitFor(() => expect(projectTaskActions.addTaskToPhase).toHaveBeenCalledOnce());
    await waitFor(() => expect((container.querySelector('#save-button') as HTMLButtonElement).disabled).toBe(false));
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.change(screen.getByPlaceholderText('Enter task name...'), { target: { value: 'Edited after ambiguous save' } });
    liveEditorBlocks = [...liveEditorBlocks!, { type: 'paragraph', content: [{ type: 'text', text: 'A later edit', styles: {} }] }];
    submit(container);
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(projectTaskActions.updateTaskWithChecklist).toHaveBeenCalledWith('task-1', expect.objectContaining({
      task_name: 'Edited after ambiguous save', description_rich_text: JSON.stringify(liveEditorBlocks),
    }), expect.objectContaining({ sessionId: expect.any(String) }));
    expect(projectTaskActions.addTaskToPhase).toHaveBeenCalledOnce();
    expect(upload).toHaveBeenCalledOnce();
    expect(get).toHaveBeenCalledWith('task-1');
    expect(projectTaskActions.addTicketLinkAction).toHaveBeenCalledWith('project-1', 'task-1', 'ticket-1', 'phase-1', true);
    expect(projectTaskActions.addTaskResourcesAction).toHaveBeenCalledWith('task-1', ['user-2']);
    expect(discard).toHaveBeenCalledOnce();
  });

});
