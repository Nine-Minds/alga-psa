'use client';

import { useEffect, useState } from 'react';
import { IProject, IProjectPhase, IUserWithRoles } from '@alga-psa/types';
import { ITag } from '@alga-psa/types';
import HoursProgressBar from './HoursProgressBar';
import { calculateProjectCompletion } from '@alga-psa/projects/lib/projectUtils';
import { projectScreenOffers } from '../lib/projectSurface';
import { Boxes, Download, Edit2, ExternalLink, Mail, Package, Printer, Save, Settings2 } from 'lucide-react';
import BackNav from '@alga-psa/ui/components/BackNav';
import { useRecordCrumb } from '@alga-psa/ui/components/RecordCrumb';
import { Button } from '@alga-psa/ui/components/Button';
import { PageActions, RecordHeading } from '@alga-psa/ui/components/RecordPage';
import { ShareActionsMenu, type ShareAction } from '@alga-psa/ui/components/ShareActionsMenu';
import { useDrawer } from "@alga-psa/ui";
import ProjectDetailsEdit from './ProjectDetailsEdit';
import { TagManager } from '@alga-psa/tags/components';
import { toast } from 'react-hot-toast';
import CreateTemplateDialog from './project-templates/CreateTemplateDialog';
import ProjectMaterialsDrawer from './ProjectMaterialsDrawer';
import { RecordsExportStatus } from '@alga-psa/ui/components/recordsExport/RecordsExportStatus';
import { useRecordsExport } from '@alga-psa/ui/components/recordsExport/useRecordsExport';
import { ProjectExternalLinksFact, ProjectExternalLinksPanel, useProjectExternalLinks } from './ProjectExternalLinks';
import ProjectTaskExportDialog from './ProjectTaskExportDialog';
import SendStatusUpdateDialog from './SendStatusUpdateDialog';
import { useProjectBillingIntegration } from '../context/ProjectBillingIntegrationContext';
import { useTaskShareActions } from './TaskShareActionsContext';
import { useTaskSelection } from './TaskSelectionContext';
import { useTranslation } from 'react-i18next';
import { isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import { useProjectDataSource } from '../context/ProjectDataSourceContext';

interface ProjectBilledSummary {
  invoicedCents: number;
  readyCents: number;
  approvedCents: number;
  totalCents: number | null;
  currency: string | null;
}

interface ProjectInfoProps {
  project: IProject;
  phases: IProjectPhase[];
  contact?: {
    full_name: string;
  };
  assignedUser?: IUserWithRoles;
  users: IUserWithRoles[];
  onContactChange?: (contactId: string | null) => void;
  onAssignedUserChange?: (userId: string | null) => void;
  onProjectUpdate?: (project: IProject) => void;
  /**
   * Fired when the edit drawer closes. Its status-column editor writes
   * deletions (and the task moves they trigger) straight away, so the board
   * next to us has to re-read its statuses and tasks or it keeps showing
   * tasks in a column that no longer exists.
   */
  onStatusesChanged?: () => void;
  projectTags?: ITag[];
  allTagTexts?: string[];
  onTagsChange?: (tags: ITag[]) => void;
  /** Hide project-level editing (assigned user, contact, edit drawer, tags). Defaults to the screen's setting. */
  freezeProjectEdit?: boolean;
}

export default function ProjectInfo({
  project,
  phases,
  contact,
  assignedUser,
  users,
  onContactChange,
  onAssignedUserChange,
  onProjectUpdate,
  onStatusesChanged,
  projectTags = [],
  allTagTexts = [],
  onTagsChange,
  freezeProjectEdit = false
}: ProjectInfoProps) {
  const { t } = useTranslation(['features/projects', 'common']);
  const billingIntegration = useProjectBillingIntegration();
  const projectSource = useProjectDataSource();
  const sharedMode = projectSource.kind !== 'native';
  // Project management (edit, template, export, status update, materials, staging) is closed to a viewer who works
  // tasks but does not run the project (a seat technician); a screen that closes nothing offers all of it, as before.
  const manageOffered = !sharedMode && projectScreenOffers(projectSource.screen, 'project_manage');
  const materialsOffered = projectScreenOffers(projectSource.screen, 'project_materials');
  const projectFrozen = freezeProjectEdit || projectSource.screen.freezeProjectEdit;
  const backHref = projectSource.screen.backHref;
  const [externalLinks, setExternalLinks] = useProjectExternalLinks(project.project_id, manageOffered);
  const { openDrawer, closeDrawer } = useDrawer();
  const { selectedTaskIds } = useTaskSelection();
  const selectedTaskCount = selectedTaskIds.size;

  const [savedProject, setSavedProject] = useState<{ base: IProject; value: IProject } | null>(null);
  const currentProject = savedProject?.base === project ? savedProject.value : project;
  useRecordCrumb(currentProject.project_name);
  const [showTemplateDialog, setShowTemplateDialog] = useState(false);
  const [showExportDialog, setShowExportDialog] = useState(false);
  const exportRun = useRecordsExport('project_tasks', project.project_id);
  const [showStatusUpdateDialog, setShowStatusUpdateDialog] = useState(false);
  const [projectMetrics, setProjectMetrics] = useState<{
    taskCompletionPercentage: number;
    hoursCompletionPercentage: number;
    budgetedHours: number;
    spentHours: number;
    remainingHours: number;
  } | null>(null);
  const [billedSummary, setBilledSummary] = useState<ProjectBilledSummary | null>(null);

  useEffect(() => {
    if (sharedMode) return;
    let stale = false;
    // The billed summary is project billing: not fetched where the screen closes it (the action refuses it anyway).
    const billingOffered = projectScreenOffers(projectSource.screen, 'project_billing');
    // Fetch project metrics and the ambient billing summary concurrently so the
    // billed bar (F135) extends the existing metadata load rather than adding a
    // second waterfall. The overview action enforces billing:read and throws for
    // users without it — that simply leaves the bar hidden.
    const fetchProjectMetrics = async () => {
      const [metricsResult, billingResult] = await Promise.allSettled([
        calculateProjectCompletion(project.project_id),
        billingIntegration && billingOffered
          ? billingIntegration.fetchOverview(project.project_id)
          : Promise.resolve(null),
      ]);
      if (stale) return;

      if (metricsResult.status === 'fulfilled') {
        const metrics = metricsResult.value;
        // The budget section renders only with a budget: a seat technician's metrics carry none (the keys are absent).
        setProjectMetrics(metrics.budgetedHours == null ? null : {
          taskCompletionPercentage: metrics.taskCompletionPercentage,
          hoursCompletionPercentage: metrics.hoursCompletionPercentage || 0,
          budgetedHours: metrics.budgetedHours || 0,
          spentHours: metrics.spentHours || 0,
          remainingHours: metrics.remainingHours || 0
        });
      } else {
        setProjectMetrics(null);
        console.error('Error fetching project metrics:', metricsResult.reason);
      }

      if (
        billingResult.status === 'fulfilled'
        && billingResult.value
        && !isActionMessageError(billingResult.value)
        && !isActionPermissionError(billingResult.value)
        && billingResult.value.config
      ) {
        const { config, rollup } = billingResult.value;
        setBilledSummary({
          invoicedCents: rollup?.invoiced_amount ?? 0,
          readyCents: rollup?.ready_amount ?? 0,
          approvedCents: rollup?.approved_amount ?? 0,
          totalCents: rollup?.total_price ?? config.total_price ?? null,
          currency: config.currency,
        });
      } else {
        setBilledSummary(null);
      }
    };

    fetchProjectMetrics();
    return () => { stale = true; };
  }, [project.project_id, project.budgeted_hours, billingIntegration, sharedMode]);

  const handleEditClick = () => {
    openDrawer(
      <ProjectDetailsEdit
        initialProject={currentProject}
        onSave={(updatedProject) => {
          setSavedProject({ base: project, value: updatedProject });
          if (onProjectUpdate) {
            onProjectUpdate(updatedProject);
          }
          onStatusesChanged?.();
          closeDrawer();
        }}
        onCancel={() => {
          onStatusesChanged?.();
          closeDrawer();
        }}
      />,
      undefined,
      // The status-column editor writes its adds and deletes immediately, so
      // every dismissal has to refresh the board — including Escape and the
      // header X, which never reach Save or Cancel. Those two go through this
      // `onClose`; Save and Cancel report for themselves because the
      // `closeDrawer` they captured is the one from before this drawer opened
      // (it is memoized on the current history entry) and so skips `onClose`.
      () => onStatusesChanged?.(),
    );
  };

  const handleMaterialsClick = () => {
    const clientId = currentProject.client_id;
    openDrawer(
      <ProjectMaterialsDrawer
        projectId={currentProject.project_id}
        clientId={clientId}
      />,
      undefined,
      undefined,
      '560px'
    );
  };

  const handleExternalLinksClick = () => {
    openDrawer(
      <ProjectExternalLinksPanel
        projectId={currentProject.project_id}
        onLinksChanged={setExternalLinks}
        readOnly={projectFrozen || projectSource.screen.readOnly}
      />,
      undefined,
      undefined,
      '560px'
    );
  };

  return (
    <>
      <RecordHeading
        back={sharedMode
          ? (backHref ? <BackNav href={backHref} backTo="sharedTasks" /> : null)
          : <BackNav href="/msp/projects" backTo="projects" />}
        title={currentProject.project_name}
        badges={(
          <>
            <span className="text-sm font-medium text-[rgb(var(--color-text-500))]">{currentProject.project_number}</span>
            {onTagsChange && !projectFrozen && !sharedMode && (
              <TagManager
                entityId={project.project_id}
                entityType="project"
                initialTags={projectTags}
                onTagsChange={onTagsChange}
              />
            )}
          </>
        )}
        actions={manageOffered ? (
          <PageActions
            id="project-actions"
            controls={<ProjectTasksShareMenu />}
            secondary={[
              {
                id: 'save-as-template-button',
                label: t('projectInfo.saveAsTemplate', 'Save as template'),
                icon: Save,
                onSelect: () => setShowTemplateDialog(true),
              },
              {
                id: 'export-tasks-button',
                label: selectedTaskCount > 0
                  ? t('export.exportSelected', 'Export {{count}} selected', { count: selectedTaskCount })
                  : t('export.exportTasks', 'Export tasks'),
                icon: Download,
                onSelect: () => setShowExportDialog(true),
              },
              {
                id: 'send-status-update-button',
                label: t('statusUpdate.button', 'Send status update'),
                icon: Mail,
                onSelect: () => setShowStatusUpdateDialog(true),
              },
              ...(materialsOffered ? [{
                id: 'project-materials-button',
                label: t('projectInfo.materials', 'Materials'),
                icon: Boxes,
                onSelect: handleMaterialsClick,
              }] : []),
              {
                id: 'project-external-links-button',
                label: t('projectInfo.externalLinks', 'External links'),
                icon: ExternalLink,
                onSelect: handleExternalLinksClick,
              },
              {
                id: 'project-staging-button',
                label: t('projectInfo.staging', 'Staging'),
                icon: Package,
                href: `/msp/projects/${project.project_id}/staging`,
              },
            ]}
            primary={(
              <Button id="edit-project-button" onClick={handleEditClick}>
                <Edit2 className="h-4 w-4" />
                {t('common:actions.edit', 'Edit')}
              </Button>
            )}
          />
        ) : null}
      />

      {manageOffered && <RecordsExportStatus idPrefix="project-tasks" run={exportRun} className="mb-block" />}

      {currentProject.description && (
        <p className="mb-head text-sm text-[rgb(var(--color-text-500))]">{currentProject.description}</p>
      )}

      <div id="project-facts" className="mb-block flex flex-wrap items-center gap-x-block gap-y-fact text-sm text-[rgb(var(--color-text-800))]">
        <div className="flex items-center gap-label">
          <span className="font-semibold">{t('projectInfo.client', 'Client:')}</span>
          <span>{currentProject.client_name || t('projectInfo.notAvailable', 'N/A')}</span>
        </div>
        <div className="flex items-center gap-label">
          <span className="font-semibold">{t('projectInfo.contact', 'Contact:')}</span>
          <span>{contact?.full_name || t('projectInfo.notAvailable', 'N/A')}</span>
        </div>

        <ProjectExternalLinksFact links={externalLinks} />

        {/* Project Budget Section - takes remaining space */}
        {Object.hasOwn(project, 'budgeted_hours') && projectMetrics && (
          <div className="flex min-w-60 flex-1 items-center gap-label">
            <span className="font-semibold">{t('projectInfo.budget', 'Budget:')}</span>
            <div className="flex flex-1 items-center gap-toolbar">
              <span className="whitespace-nowrap">
                {t('hoursUsed', '{{spent}} of {{budgeted}} hours', { spent: projectMetrics.spentHours.toFixed(1), budgeted: projectMetrics.budgetedHours.toFixed(1) })}
              </span>
              <div className="flex-1">
                <HoursProgressBar 
                  percentage={projectMetrics.hoursCompletionPercentage}
                  width="100%"
                  height={8}
                  showTooltip={true}
                  tooltipContent={
                    <div className="p-inset">
                      <p className="font-medium">{t('hoursUsage', 'Hours usage')}</p>
                      <p className="text-sm">{t('hoursUsedDetail', '{{spent}} of {{budgeted}} hours used', { spent: projectMetrics.spentHours.toFixed(1), budgeted: projectMetrics.budgetedHours.toFixed(1) })}</p>
                      <p className="text-sm">{t('hoursRemaining', '{{remaining}} hours remaining', { remaining: projectMetrics.remainingHours.toFixed(1) })}</p>
                      <p className="text-sm text-gray-300 mt-fact">{t('projectInfo.hoursUsageDescription', 'Shows budget hours usage for the entire project')}</p>
                    </div>
                  }
                />
              </div>
            </div>
          </div>
        )}

        {/* Billed bar (F135) — only when project billing is enabled */}
        {billingIntegration && billedSummary && (
          <billingIntegration.BilledBar
            invoicedCents={billedSummary.invoicedCents}
            readyCents={billedSummary.readyCents}
            approvedCents={billedSummary.approvedCents}
            totalCents={billedSummary.totalCents}
            currency={billedSummary.currency}
          />
        )}
      </div>

      {/* Template Dialog */}
      {showTemplateDialog && (
        <CreateTemplateDialog
          onClose={() => setShowTemplateDialog(false)}
          initialProjectId={currentProject.project_id}
          onTemplateCreated={(templateId) => {
            setShowTemplateDialog(false);
            toast.success(t('projectInfo.templateCreatedSuccess', 'Template created successfully'));
          }}
        />
      )}

      {/* Customer status update */}
      {showStatusUpdateDialog && (
        <SendStatusUpdateDialog
          isOpen={showStatusUpdateDialog}
          onClose={() => setShowStatusUpdateDialog(false)}
          projectId={currentProject.project_id}
        />
      )}

      {/* Export Tasks Dialog */}
      <ProjectTaskExportDialog
        isOpen={showExportDialog}
        onClose={() => setShowExportDialog(false)}
        projectId={currentProject.project_id}
        phases={phases}
        selectedTaskIds={selectedTaskIds}
        run={exportRun}
      />
    </>
  );
}

function ProjectTasksShareMenu() {
  const { t } = useTranslation('features/projects');
  const { t: tCommon } = useTranslation('common');
  const { registration } = useTaskShareActions();
  const { selectedTaskIds } = useTaskSelection();
  const selectedTaskCount = selectedTaskIds.size;

  if (!registration) return null;

  const actions: ShareAction[] = [
    {
      id: 'project-tasks-share-print',
      icon: Printer,
      label: selectedTaskCount > 0
        ? tCommon('actions.printSelected', { defaultValue: 'Print selected ({{count}})', count: selectedTaskCount })
        : tCommon('actions.print', { defaultValue: 'Print' }),
      onSelect: () => { void registration.triggerPrint(); },
      disabled: registration.isPrinting,
    },
    {
      id: 'project-tasks-share-print-options',
      icon: Settings2,
      label: tCommon('actions.printOptions', { defaultValue: 'Print options' }),
      onSelect: () => registration.openPrintOptions(),
    },
  ];

  return (
    <ShareActionsMenu
      id="project-tasks-share-actions"
      tooltip={t('projectInfo.shareTooltip', { defaultValue: 'Print, import and export' })}
      actions={actions}
    />
  );
}
