import { readFileSync } from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';

const readComponent = (fileName: string) =>
  readFileSync(path.resolve(__dirname, fileName), 'utf8');

describe('phase-aware MSP project UI contracts', () => {
  const projectDetailSource = readComponent('ProjectDetail.tsx');
  const kanbanBoardSource = readComponent('KanbanBoard.tsx');
  const taskStatusSelectSource = readComponent('TaskStatusSelect.tsx');
  const taskEditSource = readComponent('TaskEdit.tsx');
  const taskQuickAddSource = readComponent('TaskQuickAdd.tsx');
  const projectPhasesSource = readComponent('ProjectPhases.tsx');
  const phaseListItemSource = readComponent('PhaseListItem.tsx');

  it('T034/T035/T036: ProjectDetail refetches phase-effective statuses and derives counts from them', () => {
    expect(projectDetailSource).toContain('const [projectStatuses, setProjectStatuses] = useState<ProjectStatus[]>(initialStatuses);');
    expect(projectDetailSource).toContain('const fetchStatusesForPhase = async () => {');
    expect(projectDetailSource).toContain(
      'const statuses = await projectSource.options.taskStatuses(project.project_id, selectedPhase.phase_id);'
    );
    expect(projectDetailSource).toContain('() => new Map(projectStatuses.map((status) => [status.project_status_mapping_id, status]))');
    // Counts come from the shared completion summary, which leaves hidden statuses out of both numbers.
    expect(projectDetailSource).toContain('const phaseCompletion = useMemo(() => summarizeTaskCompletion(');
    expect(projectDetailSource).toContain('const completedTasksCount = phaseCompletion.closed;');
    expect(projectDetailSource).toContain(
      "phaseStatusLookup.get(task.project_status_mapping_id)?.is_closed === true"
    );
    expect(projectDetailSource).toContain('const visibleKanbanStatuses = useMemo(');
    expect(projectDetailSource).toContain('const statusTaskCounts = useMemo(() => {');
    expect(projectDetailSource).toContain('if (!phaseStatusLookup.has(statusId)) {');
  });

  it('T037: KanbanBoard renders from the phase-effective statuses it receives via props', () => {
    expect(projectDetailSource).toContain('<KanbanBoard');
    // KanbanBoard renders from the phase-effective visible statuses minus the
    // per-user hidden-column layer (displayedKanbanStatuses).
    expect(projectDetailSource).toContain('statuses={displayedKanbanStatuses}');
    expect(projectDetailSource).toContain('const displayedKanbanStatuses = useMemo(');
    expect(projectDetailSource).toContain('!hiddenStatusIdentitySet.has(getKanbanStatusIdentity(status))');
    expect(kanbanBoardSource).toContain('statuses: ProjectStatus[];');
    expect(kanbanBoardSource).toContain('{statuses.filter(status => status.is_visible).map((status, index)');
    expect(kanbanBoardSource).toContain(
      '!task.status_hidden && task.project_status_mapping_id === status.project_status_mapping_id,'
    );
  });

  it('T038: task status selectors use the phase-specific status list passed from their current phase', () => {
    expect(taskStatusSelectSource).toContain('statuses: ProjectStatus[];');
    expect(taskStatusSelectSource).toContain('const visibleStatuses = useMemo(() =>');
    expect(taskStatusSelectSource).toContain('.filter(s => s.is_visible)');
    expect(taskStatusSelectSource).toContain('.sort((a, b) => a.display_order - b.display_order)');
    expect(taskEditSource).toContain('projectSource.options.taskStatuses(phase.project_id, phase.phase_id)');
    expect(taskEditSource).toContain('setSelectedPhaseStatuses(statuses);');
    expect(taskEditSource).toContain(
      'const newProjectStatuses = await projectSource.options.taskStatuses(newPhase.project_id, newPhase.phase_id);'
    );
    expect(taskEditSource).toContain('projectStatuses={selectedPhaseStatuses}');
    expect(taskQuickAddSource).toContain('projectStatuses={projectStatuses}');
  });

  it('keeps billing-view phases selectable but read-only and reserves billing badges for that view', () => {
    expect(projectDetailSource).toContain('viewMode={viewMode}');
    expect(projectPhasesSource).toContain("viewMode !== 'billing'");
    expect(projectPhasesSource).toContain('viewMode={viewMode}');
    expect(phaseListItemSource).toContain("const isBillingView = viewMode === 'billing';");
    expect(phaseListItemSource).toContain('draggable={!isBillingView && !effectiveIsEditing && !phaseMovesLocked}');
    expect(phaseListItemSource).toContain('{isBillingView && billingBadge && (');
    expect(phaseListItemSource).toContain('{!isBillingView && (');
    expect(phaseListItemSource).toContain('onSelect(phase);');
  });
});
