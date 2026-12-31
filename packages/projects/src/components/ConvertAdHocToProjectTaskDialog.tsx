'use client';

import { Form } from '@alga-psa/ui/components/Form';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import { FormField } from '@alga-psa/ui/components/FormField';
import { useEffect, useMemo, useState } from 'react';
import { Dialog } from '@alga-psa/ui/components/Dialog';
import { SearchableSelect } from '@alga-psa/ui/components/SearchableSelect';
import type { IProject, ProjectStatus, IProjectPhase, IUserWithRoles } from '@alga-psa/types';
import { getProjects, getProjectDetails } from '../actions/projectActions';
import { mapTicketToTaskFields, TaskPrefillFields } from '../lib/taskTicketMapping';
import { useDrawer } from '@alga-psa/ui';
import TaskQuickAdd from './TaskQuickAdd';
import { ProjectDataSourceProvider, useProjectDataSource } from '../context/ProjectDataSourceContext';
import { useTicketIntegration, TicketIntegrationProvider } from '../context/TicketIntegrationContext';
import {
  getErrorMessage,
  handleError,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { useTranslation } from 'react-i18next';

interface ConvertAdHocToProjectTaskDialogProps {
  isOpen: boolean;
  onClose: () => void;
  /** Ad-hoc fields used to prefill the new task. */
  title: string;
  description?: string;
  assignedTo?: string | null;
  /** Called after the task is successfully created. */
  onConverted: () => void | Promise<void>;
}

function isReturnedActionError(value: unknown): value is { actionError: string } | { permissionError: string } {
  return isActionMessageError(value) || isActionPermissionError(value);
}

/**
 * Convert an ad-hoc item into a project task. Mirrors CreateTaskFromTicketDialog's
 * project → phase → status selection, but is controlled (no trigger button) and is
 * seeded from arbitrary title/description rather than a ticket (no ticket linking).
 */
export default function ConvertAdHocToProjectTaskDialog({
  isOpen,
  onClose,
  title,
  description,
  assignedTo,
  onConverted,
}: ConvertAdHocToProjectTaskDialogProps): React.JSX.Element {
  const { t } = useTranslation(['features/projects', 'common']);
  const [projects, setProjects] = useState<IProject[]>([]);
  const [selectedProjectId, setSelectedProjectId] = useState('');
  const [phases, setPhases] = useState<IProjectPhase[]>([]);
  const [statuses, setStatuses] = useState<ProjectStatus[]>([]);
  const [selectedPhaseId, setSelectedPhaseId] = useState('');
  const [selectedStatusId, setSelectedStatusId] = useState('');
  const [users, setUsers] = useState<IUserWithRoles[]>([]);
  const { openDrawer, closeDrawer } = useDrawer();
  const ticketIntegration = useTicketIntegration();
  const projectSource = useProjectDataSource();

  useEffect(() => {
    if (!isOpen) return;
    setSelectedProjectId('');
    setSelectedPhaseId('');
    setSelectedStatusId('');
    const fetchProjects = async () => {
      try {
        const projectList = await getProjects();
        if (isActionPermissionError(projectList)) {
          handleError(projectList.permissionError);
          return;
        }
        setProjects(projectList);
      } catch (error) {
        console.error('Error fetching projects:', error);
        setProjects([]);
      }
    };
    fetchProjects();
  }, [isOpen]);

  useEffect(() => {
    if (!selectedProjectId) return;
    const fetchProjectDetails = async () => {
      try {
        setPhases([]);
        setStatuses([]);
        const projectDetails = await getProjectDetails(selectedProjectId);
        if (isReturnedActionError(projectDetails)) {
          handleError(getErrorMessage(projectDetails));
          return;
        }
        setPhases(projectDetails.phases || []);
        setStatuses(projectDetails.statuses || []);
        setUsers(projectDetails.users || []);
      } catch (error) {
        console.error('Error fetching project phases/statuses:', error);
        setPhases([]);
        setStatuses([]);
        setUsers([]);
      }
    };
    fetchProjectDetails();
  }, [selectedProjectId]);

  const projectOptions = useMemo(
    () =>
      projects.map((project) => ({
        value: project.project_id,
        label: project.client_name
          ? `${project.project_name} (${project.client_name})`
          : project.project_name,
      })),
    [projects]
  );

  const phaseOptions = useMemo(
    () => phases.map((phase) => ({ value: phase.phase_id, label: phase.phase_name })),
    [phases]
  );

  const statusOptions = useMemo(
    () =>
      statuses.map((status) => ({
        value: status.project_status_mapping_id,
        label: status.custom_name || status.name,
      })),
    [statuses]
  );

  const handleCreate = () => {
    if (!selectedProjectId || !selectedPhaseId || !selectedStatusId) return;

    const selectedPhase = phases.find((phase) => phase.phase_id === selectedPhaseId);
    if (!selectedPhase) return;

    const defaultStatus = statuses.find(
      (status) => status.project_status_mapping_id === selectedStatusId
    );

    const prefillData: TaskPrefillFields = mapTicketToTaskFields({
      title,
      description: description ?? '',
      assigned_to: assignedTo ?? null,
      due_date: undefined,
      additional_agents: undefined,
    });

    onClose();
    openDrawer(
      <TicketIntegrationProvider value={ticketIntegration}>
        <ProjectDataSourceProvider dataSource={projectSource}>
          <TaskQuickAdd
            inDrawer
            phase={selectedPhase}
            onClose={closeDrawer}
            onTaskAdded={(task) => {
              if (task) {
                void onConverted();
              }
              closeDrawer();
            }}
            onTaskUpdated={async () => undefined}
            projectStatuses={statuses}
            defaultStatus={defaultStatus}
            onCancel={() => undefined}
            users={users}
            projectTreeData={undefined}
            prefillData={prefillData}
          />
        </ProjectDataSourceProvider>
      </TicketIntegrationProvider>
    );
  };

  return (
    <Dialog width="small"
      isOpen={isOpen}
      onClose={onClose}
      title={t('dialogs.convertAdHocToTask.title', 'Convert to project task')}
      footer={
        <FormActions
          id="convert-ad-hoc-to-project-task-dialog"
          form="convert-ad-hoc-to-project-task-dialog-form"
          mode="create"
          cancelId="convert-adhoc-task-cancel"
          saveId="convert-adhoc-task-confirm"
          saveLabel={t('common:actions.continue', 'Continue')}
          onCancel={onClose}
        />
      }
    >
      <Form id="convert-ad-hoc-to-project-task-dialog-form" onSubmit={() => void (handleCreate)()}>
        <FormField label={t('dialogs.createTaskFromTicket.projectLabel', 'Project')} required error={!selectedProjectId ? t('common:form.missing.selectOption') : null}>
          <SearchableSelect
            id="convert-adhoc-task-project"
            value={selectedProjectId}
            onChange={(value) => {
              setSelectedProjectId(value);
              setSelectedPhaseId('');
              setSelectedStatusId('');
            }}
            options={projectOptions}
            placeholder={t('dialogs.createTaskFromTicket.projectPlaceholder', 'Select a project')}
            dropdownMode="overlay"
          />
        </FormField>

        <FormField label={t('dialogs.createTaskFromTicket.phaseLabel', 'Phase')} required error={!selectedPhaseId ? t('common:form.missing.selectOption') : null}>
          <SearchableSelect
            id="convert-adhoc-task-phase"
            value={selectedPhaseId}
            onChange={setSelectedPhaseId}
            options={phaseOptions}
            placeholder={t('dialogs.createTaskFromTicket.phasePlaceholder', 'Select a phase')}
            disabled={!selectedProjectId || phaseOptions.length === 0}
            dropdownMode="overlay"
          />
        </FormField>

        <FormField label={t('dialogs.createTaskFromTicket.statusLabel', 'Status')} required error={!selectedStatusId ? t('common:form.missing.selectOption') : null}>
          <SearchableSelect
            id="convert-adhoc-task-status"
            value={selectedStatusId}
            onChange={setSelectedStatusId}
            options={statusOptions}
            placeholder={t('dialogs.createTaskFromTicket.statusPlaceholder', 'Select a status')}
            disabled={!selectedProjectId || statusOptions.length === 0}
            dropdownMode="overlay"
          />
        </FormField>
      </Form>
    </Dialog>
  );
}
