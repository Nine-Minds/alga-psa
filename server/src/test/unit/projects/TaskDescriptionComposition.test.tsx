/** @vitest-environment jsdom */
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProjectDataSourceProvider, useProjectDataSource } from '@alga-psa/projects/context/ProjectDataSourceContext';
import { nativeProjectDataSource } from '@alga-psa/projects/lib/nativeProjectDataSource';
import { MspProjectDataSourceProvider, MSP_PROJECT_DATA_SOURCE } from '../../../../../packages/msp-composition/src/projects/MspProjectDataSourceProvider';
vi.mock('@alga-psa/documents/actions/taskDescriptionUploadActions', () => ({
  uploadTaskDescriptionImage: vi.fn(), discardTaskDescriptionImages: vi.fn(), getTaskDescriptionUploadStatus: vi.fn(),
}));
vi.mock('../../../../../packages/msp-composition/src/projects/composedClipboardActions', () => ({ uploadProjectTaskCommentDocument: vi.fn() }));
const drawer = vi.hoisted(() => ({ open: vi.fn(), close: vi.fn() }));
vi.mock('@alga-psa/ui', () => ({ useDrawer: () => ({ openDrawer: drawer.open, closeDrawer: drawer.close }) }));
vi.mock('@alga-psa/ui/components/ActionSurface', () => ({ useActionSurface: () => 'tile' }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (_key: string, fallback: string) => fallback }) }));
vi.mock('@alga-psa/projects/components/TaskEdit', () => ({ default: () => <Probe /> }));
vi.mock('@alga-psa/projects/actions/projectTaskActions', async original => ({
  ...await original<any>(), getTaskWithDetails: async () => ({ task_id: 'task' }),
}));
vi.mock('@alga-psa/projects/actions/projectActions', async original => ({
  ...await original<any>(), getProjectDetails: async () => ({ phases: [{ phase_id: 'phase' }], statuses: [], users: [] }),
}));
import TicketLinkedTasksBadge from '@alga-psa/projects/components/TicketLinkedTasksBadge';
afterEach(() => { cleanup(); drawer.open.mockClear(); });
let observed: ReturnType<typeof useProjectDataSource>;
function Probe() { observed = useProjectDataSource(); return null; }

describe('MSP task description upload composition', () => {
  it.each([false, true])('carries the source into the linked-task drawer (restricted=%s)', async restricted => {
    const source = restricted
      ? { ...nativeProjectDataSource, screen: { ...nativeProjectDataSource.screen, readOnly: true }, descriptionUploads: undefined }
      : MSP_PROJECT_DATA_SOURCE;
    const initialTasks = Promise.resolve([{ task_id: 'task', task_name: 'Linked task', project_id: 'project', phase_id: 'phase', link_id: 'link' }] as any);
    render(<ProjectDataSourceProvider dataSource={source}><MspProjectDataSourceProvider>
      <TicketLinkedTasksBadge ticketId="ticket" initialTasks={initialTasks} />
    </MspProjectDataSourceProvider></ProjectDataSourceProvider>);
    fireEvent.click(await screen.findByText('Linked task'));
    await waitFor(() => expect(drawer.open).toHaveBeenCalledTimes(1));
    // The drawer outlet is outside the ticket's provider tree.
    render(drawer.open.mock.calls[0][0]);
    expect(observed).toBe(source);
    expect(Boolean(observed.descriptionUploads)).toBe(!restricted);
  });
  it('supplies description and separate comment upload adapters to native task entry points', () => {
    render(<MspProjectDataSourceProvider><Probe /></MspProjectDataSourceProvider>);
    expect(observed).toBe(MSP_PROJECT_DATA_SOURCE);
    expect(observed.descriptionUploads?.upload).toBeTypeOf('function');
    expect(observed.uploadTaskCommentDocument).toBeTypeOf('function');
    expect(observed.descriptionUploads?.upload).not.toBe(observed.uploadTaskCommentDocument);
  });
  it('preserves explicitly restricted sources without adding an upload capability', () => {
    const restricted = { ...nativeProjectDataSource, screen: { ...nativeProjectDataSource.screen, readOnly: true }, descriptionUploads: undefined };
    render(<ProjectDataSourceProvider dataSource={restricted}><MspProjectDataSourceProvider><Probe /></MspProjectDataSourceProvider></ProjectDataSourceProvider>);
    expect(observed).toBe(restricted);
    expect(observed.descriptionUploads).toBeUndefined();
  });
});
