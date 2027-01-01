/* @vitest-environment jsdom */
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

const viewer = vi.hoisted(() => vi.fn());
vi.mock('@alga-psa/ui/editor/RichTextViewer', () => ({ default: (props: any) => {
  viewer(props);
  return <div data-testid="description-viewer" />;
} }));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({ useTranslation: () => ({
  i18n: { language: 'en' }, t: (key: string, fallback?: unknown) => typeof fallback === 'string' ? fallback : key,
}) }));
vi.mock('@alga-psa/ui', () => ({ getDateFnsLocale: () => undefined }));
vi.mock('@alga-psa/ui/hooks', () => ({
  useResponsiveColumns: () => ({ containerRef: { current: null }, isColumnVisible: () => true, hiddenColumnCount: 0 }),
  useTruncationDetection: () => ({ ref: { current: null }, isTruncated: true }),
}));
vi.mock('@alga-psa/ui/components/Tooltip', () => ({ Tooltip: ({ children }: any) => <>{children}</> }));
vi.mock('@alga-psa/ui/components/Alert', () => ({ Alert: ({ children }: any) => <div>{children}</div>, AlertDescription: ({ children }: any) => <div>{children}</div> }));
vi.mock('@alga-psa/ui/components/Spinner', () => ({ default: () => null }));
vi.mock('@alga-psa/ui/components/UserAvatar', () => ({ default: () => null }));
vi.mock('@alga-psa/ui/components/TeamAvatar', () => ({ default: () => null }));
vi.mock('./TaskDocumentUpload', () => ({ default: () => null }));
vi.mock('./RequesterTaskConversation', () => ({ RequesterTaskConversation: () => null }));
vi.mock('@alga-psa/client-portal/actions', () => ({ getClientProjectTasks: async () => ({ tasks, phases }) }));

import ClientKanbanBoard from './ClientKanbanBoard';
import ClientTaskListView from './ClientTaskListView';
import ProjectTasksSection from './ProjectTasksSection';

const description = 'Before\n\n![Screenshot](/api/documents/view/12345678-1234-4234-8234-123456789012)\n\nAfter';
const phases = [{ phase_id: 'p1', phase_name: 'Build', wbs_code: '1' }] as any;
const tasks = [{ task_id: 't1', phase_id: 'p1', task_name: 'Screenshot task', description, project_status_mapping_id: 's1', status_name: 'Open' }] as any;
const statuses = [{ project_status_mapping_id: 's1', name: 'Open', display_order: 0, is_closed: false, color: null }];
afterEach(() => { cleanup(); viewer.mockClear(); });

async function mount(kind: string, fields: string[]) {
  const config = { show_phases: true, show_tasks: true, visible_task_fields: fields };
  if (kind === 'kanban') render(<ClientKanbanBoard projectId="project" phases={phases} tasks={tasks} statuses={statuses} config={config} selectedPhaseId="p1" onPhaseSelect={() => {}} />);
  else if (kind === 'section') {
    render(<ProjectTasksSection projectId="project" visibleFields={fields} showServices={false} allowUploads={false} />);
    await screen.findByText('Screenshot task');
  } else {
    const { container } = render(<ClientTaskListView projectId="project" phases={phases} tasks={tasks} config={config} />);
    for (let i = 0; i < 5 && !screen.queryByText('Screenshot task'); i++) {
      container.querySelectorAll('tr').forEach(row => { if (!screen.queryByText('Screenshot task')) fireEvent.click(row); });
    }
  }
}

describe.each(['kanban', 'list', 'section'])('%s task descriptions', kind => {
  it('passes saved Markdown with ordered inline images to the rich viewer', async () => {
    await mount(kind, ['task_name', 'description']);
    expect(viewer).toHaveBeenCalledWith(expect.objectContaining({ content: description }));
    expect(screen.queryByText(description)).toBeNull();
    if (kind === 'kanban') {
      fireEvent.click(screen.getByText('See more'));
      expect(screen.getByText('See less')).toBeTruthy();
      expect(screen.getByTestId('description-viewer')).toBeTruthy();
    }
  });
  it('honors description field visibility', async () => {
    await mount(kind, ['task_name']);
    expect(viewer).not.toHaveBeenCalled();
  });
});
