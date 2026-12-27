'use client';

import { ActionTrigger } from '@alga-psa/ui/components/ActionSurface';
import { useEffect, useMemo, useState } from 'react';
import { Dialog } from '@alga-psa/ui/components/Dialog';
import { Button } from '@alga-psa/ui/components/Button';
import { SearchableSelect } from '@alga-psa/ui/components/SearchableSelect';
import { ListTodo } from 'lucide-react';
import type { IProject, ProjectStatus } from '@alga-psa/types';
import { getProjects, getProjectDetails } from '../actions/projectActions';
import type { IProjectPhase } from '@alga-psa/types';
import { Checkbox } from '@alga-psa/ui/components/Checkbox';
import { mapTicketToTaskFields, TaskPrefillFields } from '../lib/taskTicketMapping';
import { useDrawer } from '@alga-psa/ui';
import TaskQuickAdd from './TaskQuickAdd';
import { ProjectDataSourceProvider, useProjectDataSource } from '../context/ProjectDataSourceContext';
import { IUserWithRoles } from '@alga-psa/types';
import { useTicketIntegration, TicketIntegrationProvider } from '../context/TicketIntegrationContext';
import {
  getErrorMessage,
  handleError,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { useTranslation } from 'react-i18next';
import { toast } from 'react-hot-toast';

interface CreateTaskFromTicketDialogProps {
  ticket: {
    ticket_id: string;
    ticket_number: string;
    title: string;
    description?: string | null;
    attributes?: Record<string, unknown> | null;
    assigned_to?: string | null;
    due_date?: string | null;
    client_id?: string | null;
    additional_agents?: { user_id: string; name: string }[];
  };
}

function isReturnedActionError(value: unknown): value is { actionError: string } | { permissionError: string } {
  return isActionMessageError(value) || isActionPermissionError(value);
}

export default function CreateTaskFromTicketDialog({
  ticket
}: CreateTaskFromTicketDialogProps): React.JSX.Element {
  const { t } = useTranslation(['features/projects', 'common']);
  const [open, setOpen] = useState(false);
  const [projects, setProjects] = useState<IProject[]>([]);
  const [selectedProjectId, setSelectedProjectId] = useState('');
  const [phases, setPhases] = useState<IProjectPhase[]>([]);
  const [statuses, setStatuses] = useState<ProjectStatus[]>([]);
  const [selectedPhaseId, setSelectedPhaseId] = useState('');
  const [selectedStatusId, setSelectedStatusId] = useState('');
  const [shouldLink, setShouldLink] = useState(true);
  const [users, setUsers] = useState<IUserWithRoles[]>([]);
  const { openDrawer, closeDrawer } = useDrawer();
  const ticketIntegration = useTicketIntegration();
  const projectSource = useProjectDataSource();

  useEffect(() => {
    if (!open) return;
    setShouldLink(true);
    const fetchProjects = async () => {
      try {
        const projectList = await getProjects();
        if (isActionPermissionError(projectList)) {
          handleError(projectList.permissionError);
          return;
        }
        if (ticket.client_id) {
          // Sort client-matching projects first
          const sorted = [...projectList].sort((a, b) => {
            const aMatch = a.client_id === ticket.client_id ? 0 : 1;
            const bMatch = b.client_id === ticket.client_id ? 0 : 1;
            return aMatch - bMatch;
          });
          setProjects(sorted);
        } else {
          setProjects(projectList);
        }
      } catch (error) {
        console.error('Error fetching projects:', error);
        setProjects([]);
      }
    };
    fetchProjects();
  }, [open]);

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
          : project.project_name
      })),
    [projects]
  );

  const phaseOptions = useMemo(
    () =>
      phases.map((phase) => ({
        value: phase.phase_id,
        label: phase.phase_name
      })),
    [phases]
  );

  const statusOptions = useMemo(
    () =>
      statuses.map((status) => ({
        value: status.project_status_mapping_id,
        label: status.custom_name || status.name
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

    const resolvedDescription =
      ticket.description ??
      (typeof ticket.attributes?.description === 'string' ? ticket.attributes.description : '');

    const prefillData: TaskPrefillFields = mapTicketToTaskFields({
      title: ticket.title,
      description: resolvedDescription,
      assigned_to: ticket.assigned_to ?? null,
      due_date: ticket.due_date ?? undefined,
      additional_agents: ticket.additional_agents
    });

    openDrawer(
      <TicketIntegrationProvider value={ticketIntegration}>
        <ProjectDataSourceProvider dataSource={projectSource}>
          <TaskQuickAdd
            inDrawer
            phase={selectedPhase}
            onClose={closeDrawer}
            onTaskAdded={(resultTask) => {
              closeDrawer();
              if (resultTask) {
                toast.success(
                  t('dialogs.createTaskFromTicket.createdSuccess', 'Task created successfully')
                );
              }
            }}
            onTaskUpdated={async () => undefined}
            projectStatuses={statuses}
            defaultStatus={defaultStatus}
            onCancel={() => undefined}
            users={users}
            projectTreeData={undefined}
            prefillData={{
              ...prefillData,
              pendingTicketLink: shouldLink
                ? {
                    link_id: `temp-${Date.now()}`,
                    task_id: 'temp',
                    ticket_id: ticket.ticket_id,
                    ticket_number: ticket.ticket_number,
                    title: ticket.title,
                    created_at: new Date(),
                    project_id: selectedProjectId,
                    phase_id: selectedPhaseId,
                    bill_under_project: true,
                    status_name: defaultStatus?.custom_name || defaultStatus?.name || t('taskTicketLinks.defaultNewStatus', 'New'),
                    is_closed: false
                  }
                : undefined
            }}
          />
        </ProjectDataSourceProvider>
      </TicketIntegrationProvider>
    );
    setOpen(false);
  };

  return (
    <>
      <ActionTrigger
        id="create-task-from-ticket-button"
        onClick={() => setOpen(true)}
        icon={<ListTodo />}
        label={t('dialogs.createTaskFromTicket.button', 'Create task')}
      />

      <Dialog
        isOpen={open}
        onClose={() => setOpen(false)}
        title={t('dialogs.createTaskFromTicket.title', 'Create task from ticket')}
        className="max-w-lg"
        footer={
          <div className="flex justify-end gap-2">
            <Button id="create-task-cancel" variant="ghost" onClick={() => setOpen(false)}>
              {t('common:actions.cancel', 'Cancel')}
            </Button>
            <Button
              id="create-task-confirm"
              onClick={handleCreate}
              disabled={!selectedProjectId || !selectedPhaseId || !selectedStatusId}
            >
              {t('common:actions.create', 'Create')}
            </Button>
          </div>
        }
      >
        <div className="space-y-4">
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">
              {t('dialogs.createTaskFromTicket.projectLabel', 'Project')}
            </label>
            <SearchableSelect
              id="create-task-project"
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
          </div>

          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">
              {t('dialogs.createTaskFromTicket.phaseLabel', 'Phase')}
            </label>
            <SearchableSelect
              id="create-task-phase"
              value={selectedPhaseId}
              onChange={setSelectedPhaseId}
              options={phaseOptions}
              placeholder={t('dialogs.createTaskFromTicket.phasePlaceholder', 'Select a phase')}
              disabled={!selectedProjectId || phaseOptions.length === 0}
              dropdownMode="overlay"
            />
          </div>

          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">
              {t('dialogs.createTaskFromTicket.statusLabel', 'Status')}
            </label>
            <SearchableSelect
              id="create-task-status"
              value={selectedStatusId}
              onChange={setSelectedStatusId}
              options={statusOptions}
              placeholder={t('dialogs.createTaskFromTicket.statusPlaceholder', 'Select a status')}
              disabled={!selectedProjectId || statusOptions.length === 0}
              dropdownMode="overlay"
            />
          </div>

          <Checkbox
            id="create-task-link-ticket"
            checked={shouldLink}
            onChange={(e: React.ChangeEvent<HTMLInputElement>) => setShouldLink(e.target.checked)}
            label={t('dialogs.createTaskFromTicket.linkTicketLabel', 'Link ticket to the created task')}
          />
        </div>
      </Dialog>
    </>
  );
}
