'use client';

import { Form } from '@alga-psa/ui/components/Form';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import { FormField } from '@alga-psa/ui/components/FormField';
import { ActionTrigger } from '@alga-psa/ui/components/ActionSurface';
import { useEffect, useMemo, useState } from 'react';
import { Dialog } from '@alga-psa/ui/components/Dialog';
import { SearchableSelect } from '@alga-psa/ui/components/SearchableSelect';
import { Link } from 'lucide-react';
import type { IProject, IProjectPhase, IProjectTask } from '@alga-psa/types';
import { getProjects, getProjectDetails } from '../actions/projectActions';
import { addTicketLinkAction } from '../actions/projectTaskActions';
import { toast } from 'react-hot-toast';
import {
  getErrorMessage,
  handleError,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { useTranslation } from 'react-i18next';

interface LinkTicketToTaskDialogProps {
  ticket: {
    ticket_id: string;
    ticket_number: string;
    title: string;
    client_id?: string | null;
  };
}

function isReturnedActionError(value: unknown): value is { actionError: string } | { permissionError: string } {
  return isActionMessageError(value) || isActionPermissionError(value);
}

export default function LinkTicketToTaskDialog({
  ticket
}: LinkTicketToTaskDialogProps): React.JSX.Element {
  const { t } = useTranslation(['features/projects', 'common']);
  const [open, setOpen] = useState(false);
  const [projects, setProjects] = useState<IProject[]>([]);
  const [selectedProjectId, setSelectedProjectId] = useState('');
  const [phases, setPhases] = useState<IProjectPhase[]>([]);
  const [tasks, setTasks] = useState<IProjectTask[]>([]);
  const [selectedPhaseId, setSelectedPhaseId] = useState('');
  const [selectedTaskId, setSelectedTaskId] = useState('');
  const [isLinking, setIsLinking] = useState(false);

  useEffect(() => {
    if (!open) return;
    const fetchProjects = async () => {
      try {
        const projectList = await getProjects();
        if (isActionPermissionError(projectList)) {
          handleError(projectList.permissionError);
          return;
        }
        if (ticket.client_id) {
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
        setTasks([]);
        const projectDetails = await getProjectDetails(selectedProjectId);
        if (isReturnedActionError(projectDetails)) {
          handleError(getErrorMessage(projectDetails));
          return;
        }
        setPhases(projectDetails.phases || []);
        setTasks(projectDetails.tasks || []);
      } catch (error) {
        console.error('Error fetching project details:', error);
        setPhases([]);
        setTasks([]);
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

  const filteredTasks = useMemo(
    () =>
      selectedPhaseId
        ? tasks.filter((task) => task.phase_id === selectedPhaseId)
        : tasks,
    [tasks, selectedPhaseId]
  );

  const taskOptions = useMemo(
    () =>
      filteredTasks.map((task) => ({
        value: task.task_id,
        label: task.task_name
      })),
    [filteredTasks]
  );

  const handleLink = async () => {
    if (isLinking) return;
    if (!selectedProjectId || !selectedTaskId) return;
    setIsLinking(true);
    try {
      const task = tasks.find((t) => t.task_id === selectedTaskId);
      const phaseId = task?.phase_id || selectedPhaseId;
      const result = await addTicketLinkAction(selectedProjectId, selectedTaskId, ticket.ticket_id, phaseId);
      if (isReturnedActionError(result)) {
        handleError(result);
        return;
      }
      toast.success(t('dialogs.linkTicketToTask.linkedSuccess', 'Ticket linked to task successfully'));
      setOpen(false);
      setSelectedProjectId('');
      setSelectedPhaseId('');
      setSelectedTaskId('');
    } catch (error) {
      handleError(error, t('dialogs.linkTicketToTask.linkTicketError', 'Failed to link ticket'));
    } finally {
      setIsLinking(false);
    }
  };

  return (
    <>
      <ActionTrigger
        id="link-ticket-to-task-button"
        onClick={() => setOpen(true)}
        icon={<Link />}
        label={t('dialogs.linkTicketToTask.button', 'Link to task')}
      />

      <Dialog width="small"
        isOpen={open}
        onClose={() => setOpen(false)}
        title={t('dialogs.linkTicketToTask.title', 'Link ticket to task')}
        footer={
          <FormActions
            id="link-ticket-to-task-dialog"
            form="link-ticket-to-task-dialog-form"
            mode="create"
            cancelId="link-task-cancel"
            saveId="link-task-confirm"
            saveLabel={isLinking
              ? t('dialogs.linkTicketToTask.linking', 'Linking...')
              : t('dialogs.linkTicketToTask.confirm', 'Link')}
            onCancel={() => setOpen(false)}
            isSaving={isLinking}
          />
        }
      >
        <Form id="link-ticket-to-task-dialog-form" onSubmit={() => void (handleLink)()}>
        <div className="space-y-field">
          <FormField label={t('dialogs.linkTicketToTask.projectLabel', 'Project')} required error={!selectedProjectId ? t('common:form.missing.selectOption') : null}>
            <SearchableSelect
              id="link-task-project"
              value={selectedProjectId}
              onChange={(value) => {
                setSelectedProjectId(value);
                setSelectedPhaseId('');
                setSelectedTaskId('');
              }}
              options={projectOptions}
              placeholder={t('dialogs.linkTicketToTask.projectPlaceholder', 'Select a project')}
              dropdownMode="overlay"
            />
          </FormField>

          <FormField label={t('dialogs.linkTicketToTask.phaseLabel', 'Phase (optional filter)')}>
            <SearchableSelect
              id="link-task-phase"
              value={selectedPhaseId}
              onChange={(value) => {
                setSelectedPhaseId(value);
                setSelectedTaskId('');
              }}
              options={phaseOptions}
              placeholder={t('dialogs.linkTicketToTask.phasePlaceholder', 'All phases')}
              disabled={!selectedProjectId || phaseOptions.length === 0}
              dropdownMode="overlay"
            />
          </FormField>

          <FormField label={t('dialogs.linkTicketToTask.taskLabel', 'Task')} required error={!selectedTaskId ? t('common:form.missing.selectOption') : null}>
            <SearchableSelect
              id="link-task-select"
              value={selectedTaskId}
              onChange={setSelectedTaskId}
              options={taskOptions}
              placeholder={t('dialogs.linkTicketToTask.taskPlaceholder', 'Select a task')}
              disabled={!selectedProjectId || taskOptions.length === 0}
              dropdownMode="overlay"
            />
          </FormField>
        </div>
        </Form>
      </Dialog>
    </>
  );
}
