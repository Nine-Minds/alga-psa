'use client';

import { Fragment, useEffect, useState } from 'react';
import type { IProjectPhase } from '@alga-psa/types';
import { Button } from '@alga-psa/ui/components/Button';
import { CreateButton } from '@alga-psa/ui/components/CreateButton';
import { Upload } from 'lucide-react';
import PhaseListItem from './PhaseListItem';
import { getServices } from '../actions/serviceCatalogActions';
import { projectScreenOffers } from '../lib/projectSurface';
import type { PhaseBillingBadge, TimeEntryServiceChoice } from '@alga-psa/core';
import styles from './ProjectDetail.module.css';
import { useTranslation } from 'react-i18next';
import { useProjectDataSource } from '../context/ProjectDataSourceContext';

interface ProjectPhasesProps {
  viewMode: 'kanban' | 'list' | 'billing';
  phases: IProjectPhase[];
  projectId: string;
  selectedPhase: IProjectPhase | null;
  isAddingTask: boolean;
  editingPhaseId: string | null;
  editingPhaseName: string;
  editingPhaseDescription: string | null;
  editingStartDate?: Date;
  editingEndDate?: Date;
  editingPhaseServiceId?: string | null;
  phaseTaskCounts?: Record<string, number>;
  phaseDropTarget: {
    phaseId: string;
    position: 'before' | 'after';
  } | null;
  taskDraggingOverPhaseId: string | null;
  animatingPhases: Set<string>;
  onPhaseSelect: (phase: IProjectPhase) => void;
  onEditingPhaseNameChange: (name: string) => void;
  onEditingPhaseDescriptionChange: (description: string | null) => void;
  onEditingStartDateChange?: (date: Date | undefined) => void;
  onEditingEndDateChange?: (date: Date | undefined) => void;
  onEditingPhaseServiceChange?: (serviceId: string | null) => void;
  onAddTask: () => void;
  onAddPhase: () => void;
  onEditPhase: (phase: IProjectPhase) => void;
  onSavePhase: (phase: IProjectPhase) => void;
  onCancelEdit: () => void;
  onDeletePhase: (phase: IProjectPhase) => void;
  onDragOver: (e: React.DragEvent, phaseId: string, dropPosition: 'before' | 'after' | '', isOverPhaseItemBody?: boolean) => void;
  onDragLeave: () => void;
  onDrop: (e: React.DragEvent, phase: IProjectPhase, beforePhaseId: string | null, afterPhaseId: string | null) => void;
  onDragStart: (e: React.DragEvent, phaseId: string) => void;
  onDragEnd: (e: React.DragEvent) => void;
  onStatusesChanged?: () => void;
  onImport?: () => void;
  /** Per-phase billing badges keyed by phase_id (F136). */
  phaseBillingBadges?: Record<string, PhaseBillingBadge>;
  /** Per-phase "all tasks closed" flags for the completion nudge (F138). */
  phaseAllTasksClosed?: Record<string, boolean>;
  /** Per-phase count of phase-scoped status columns; 0/absent = inherits project defaults. */
  phaseCustomStatusCounts?: Record<string, number>;
  /** Whether the user can mark phases complete / reopen them (F137). */
  canCompletePhase?: boolean;
  onMarkPhaseComplete?: (phase: IProjectPhase) => void;
  onReopenPhase?: (phase: IProjectPhase) => void;
}

export const ProjectPhases: React.FC<ProjectPhasesProps> = ({
  viewMode,
  phases,
  projectId,
  selectedPhase,
  isAddingTask,
  editingPhaseId,
  editingPhaseName,
  editingPhaseDescription,
  editingStartDate,
  editingEndDate,
  editingPhaseServiceId,
  phaseTaskCounts = {},
  phaseDropTarget,
  taskDraggingOverPhaseId,
  animatingPhases,
  onPhaseSelect,
  onAddTask,
  onAddPhase,
  onEditPhase,
  onSavePhase,
  onCancelEdit,
  onDeletePhase,
  onEditingPhaseNameChange,
  onEditingPhaseDescriptionChange,
  onEditingStartDateChange,
  onEditingEndDateChange,
  onEditingPhaseServiceChange,
  onDragOver,
  onDragLeave,
  onDrop,
  onDragStart,
  onDragEnd,
  onStatusesChanged,
  onImport,
  phaseBillingBadges,
  phaseAllTasksClosed,
  phaseCustomStatusCounts,
  canCompletePhase,
  onMarkPhaseComplete,
  onReopenPhase,
}) => {
  const { t } = useTranslation(['features/projects', 'common']);
  const projectSource = useProjectDataSource();
  const sharedMode = projectSource.kind !== 'native';
  const screen = projectSource.screen;
  const createHidden = sharedMode || screen.hideCreate || screen.readOnly;
  // One catalog load for the whole list — the picker in the phase editor and the
  // service name on phases that already have a default both read from it.
  const [services, setServices] = useState<TimeEntryServiceChoice[]>([]);
  const needsServices = !sharedMode && projectScreenOffers(screen, 'service_catalog') && (Boolean(editingPhaseId) || phases.some((phase) => Boolean(phase.service_id)));
  useEffect(() => {
    if (!needsServices || services.length > 0) return;
    let cancelled = false;
    getServices(1, 999)
      .then((response) => {
        if (!cancelled) setServices(response.services);
      })
      .catch(() => { if (!cancelled) setServices([]); });
    return () => { cancelled = true; };
  }, [needsServices, services.length]);

  const handleContainerDragOver = (e: React.DragEvent) => {
    e.preventDefault();
    
    // Check if we're dragging over the empty space at the top
    const rect = e.currentTarget.getBoundingClientRect();
    const relativeY = e.clientY - rect.top;
    
    // If dragging in the top area before the first phase
    if (relativeY < 100 && phases.length > 0) {
      const sortedPhases = [...phases].sort((a, b) => {
        const aKey = a.order_key || 'zzz';
        const bKey = b.order_key || 'zzz';
        return aKey < bKey ? -1 : aKey > bKey ? 1 : 0;
      });
      
      if (sortedPhases.length > 0) {
        // For container drag over, it's always for phase reordering (not over item body)
        onDragOver(e, sortedPhases[0].phase_id, 'before', false); 
      }
    }
  };

  const handleContainerDrop = (e: React.DragEvent) => {
    e.preventDefault();
    
    // Check if we're dropping at the top
    const rect = e.currentTarget.getBoundingClientRect();
    const relativeY = e.clientY - rect.top;
    
    if (relativeY < 100 && phases.length > 0) {
      const sortedPhases = [...phases].sort((a, b) => {
        const aKey = a.order_key || 'zzz';
        const bKey = b.order_key || 'zzz';
        return aKey < bKey ? -1 : aKey > bKey ? 1 : 0;
      });
      
      if (sortedPhases.length > 0) {
        // When dropping before all phases, beforePhaseId is null and afterPhaseId is the first phase
        onDrop(e, sortedPhases[0], null, sortedPhases[0].phase_id);
      }
    }
  };

  // Component for drop placeholders that can accept drops
  const DropPlaceholder: React.FC<{ 
    beforePhaseId: string | null; 
    afterPhaseId: string | null;
    phase: IProjectPhase;
    visible: boolean;
  }> = ({ beforePhaseId, afterPhaseId, phase, visible }) => {
    const handlePlaceholderDrop = (e: React.DragEvent) => {
      e.preventDefault();
      e.stopPropagation();
      onDrop(e, phase, beforePhaseId, afterPhaseId);
    };

    const handlePlaceholderDragOver = (e: React.DragEvent) => {
      e.preventDefault();
      e.stopPropagation();
    };

    return (
      <li
        aria-hidden="true"
        className={`${styles.phaseDropPlaceholder} ${visible ? styles.visible : ''}`}
        onDrop={handlePlaceholderDrop}
        onDragOver={handlePlaceholderDragOver}
      />
    );
  };

  return (
    <div className={styles.phasesPanel}>
      {/* Fixed header section */}
      <div className={styles.phasesPanelHeader}>
        <h2 className="text-xl font-bold mb-head">{t('projectPhases.title', 'Project phases')}</h2>
        <div className="flex gap-toolbar flex-wrap">
          {!createHidden && <CreateButton
            id="add-task-button"
            onClick={onAddTask}
            size="sm"
            disabled={!selectedPhase}
            busy={isAddingTask}
            label={t('projectPhases.addTask', 'Add task')}
          />}
          {viewMode !== 'billing' && !createHidden && (
            <CreateButton
              id="add-phase-button"
              onClick={onAddPhase}
              size="sm"
              label={t('projectPhases.addPhase', 'Add phase')}
            />
          )}
          {viewMode !== 'billing' && !createHidden && onImport && (
            <Button
              id="import-phases-tasks-button"
              onClick={onImport}
              variant="outline"
              size="sm"
            >
              <Upload className="h-4 w-4 mr-1" />
              {t('projectPhases.import', 'Import')}
            </Button>
          )}
        </div>
      </div>
      {/* Scrollable phases list */}
      <ul
        data-phase-scroll-area="true"
        className={styles.phasesScrollArea}
        onDragOver={handleContainerDragOver}
        onDrop={handleContainerDrop}
      >
        {(() => {
          const sortedPhases = [...phases]
            .sort((a, b) => {
              // Sort by order_key if available, otherwise fall back to end_date
              if (a.order_key || b.order_key) {
                // Handle cases where one or both might be missing order_key
                const aKey = a.order_key || 'zzz'; // Put phases without order_key at the end
                const bKey = b.order_key || 'zzz';
                // Use standard string comparison for fractional-indexing keys
                return aKey < bKey ? -1 : aKey > bKey ? 1 : 0;
              }
              const aDate = a.end_date ? new Date(a.end_date).getTime() : Infinity;
              const bDate = b.end_date ? new Date(b.end_date).getTime() : Infinity;
              return aDate - bDate;
            });
          
          return (
            <>
              {/* Drop placeholder before all phases */}
              {sortedPhases.length > 0 && 
               phaseDropTarget?.phaseId === sortedPhases[0].phase_id && 
               phaseDropTarget.position === 'before' && (
                <DropPlaceholder
                  beforePhaseId={null}
                  afterPhaseId={sortedPhases[0].phase_id}
                  phase={sortedPhases[0]}
                  visible={true}
                />
              )}
              {sortedPhases.map((phase: IProjectPhase, index: number): React.JSX.Element => (
          <Fragment key={phase.phase_id}>
            {/* Drop placeholder before phase - but not for first phase as it's handled above */}
            {phaseDropTarget?.phaseId === phase.phase_id && phaseDropTarget.position === 'before' && index > 0 && (
              <DropPlaceholder
                beforePhaseId={sortedPhases[index - 1].phase_id}
                afterPhaseId={phase.phase_id}
                phase={phase}
                visible={true}
              />
            )}
            <PhaseListItem
              viewMode={viewMode}
              phase={phase}
              projectId={projectId}
              phases={phases}
              isSelected={selectedPhase?.phase_id === phase.phase_id}
              isEditing={editingPhaseId === phase.phase_id}
              isAnimating={animatingPhases.has(phase.phase_id)}
              editingName={editingPhaseName}
              editingDescription={editingPhaseDescription}
              editingStartDate={editingStartDate}
              editingEndDate={editingEndDate}
              editingServiceId={editingPhaseServiceId}
              services={services}
              taskCount={phaseTaskCounts[phase.phase_id]}
              taskDraggingOverPhaseId={taskDraggingOverPhaseId}
              onSelect={onPhaseSelect}
              onEdit={onEditPhase}
              onSave={onSavePhase}
              onCancel={onCancelEdit}
              onDelete={onDeletePhase}
              onNameChange={onEditingPhaseNameChange}
              onDescriptionChange={onEditingPhaseDescriptionChange}
              onStartDateChange={onEditingStartDateChange}
              onEndDateChange={onEditingEndDateChange}
              onServiceChange={onEditingPhaseServiceChange}
              onDragOver={onDragOver}
              onDragLeave={onDragLeave}
              onDrop={onDrop}
              onDragStart={onDragStart}
              onDragEnd={onDragEnd}
              onStatusesChanged={onStatusesChanged}
              billingBadge={phaseBillingBadges?.[phase.phase_id]}
              allTasksClosed={phaseAllTasksClosed?.[phase.phase_id]}
              customStatusCount={phaseCustomStatusCounts ? phaseCustomStatusCounts[phase.phase_id] ?? 0 : undefined}
              canCompletePhase={canCompletePhase}
              onMarkComplete={onMarkPhaseComplete}
              onReopen={onReopenPhase}
            />
            {/* Drop placeholder after phase */}
            {phaseDropTarget?.phaseId === phase.phase_id && phaseDropTarget.position === 'after' && (
              <DropPlaceholder
                beforePhaseId={phase.phase_id}
                afterPhaseId={index < sortedPhases.length - 1 ? sortedPhases[index + 1].phase_id : null}
                phase={phase}
                visible={true}
              />
            )}
          </Fragment>
        ))}
            </>
          );
        })()}
      </ul>
    </div>
  );
};

export default ProjectPhases;
