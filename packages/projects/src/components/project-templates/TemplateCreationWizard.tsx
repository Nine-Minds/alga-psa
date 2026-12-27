'use client';

import React, { useEffect, useMemo, useState } from 'react';
import { Dialog } from '@alga-psa/ui/components/Dialog';
import { WizardProgress } from '@alga-psa/ui/components/onboarding/WizardProgress';
import { WizardNavigation } from '@alga-psa/ui/components/onboarding/WizardNavigation';
import { TemplateBasicsStep } from './wizard-steps/TemplateBasicsStep';
import { TemplateStatusColumnsStep } from './wizard-steps/TemplateStatusColumnsStep';
import { TemplatePhasesStep } from './wizard-steps/TemplatePhasesStep';
import { TemplateTasksStep } from './wizard-steps/TemplateTasksStep';
import { TemplateClientPortalStep } from './wizard-steps/TemplateClientPortalStep';
import { TemplateReviewStep } from './wizard-steps/TemplateReviewStep';
import { createTemplateFromWizard } from '../../actions/projectTemplateWizardActions';
import { getTenantProjectStatuses } from '../../actions/projectTaskStatusActions';
import { getTaskTypes } from '../../actions/projectTaskActions';
import { getAllPriorities } from '@alga-psa/reference-data/actions';
import { getAllUsers } from '@alga-psa/user-composition/actions';
import { loadServiceOptions } from '@alga-psa/projects/lib/serviceOptions';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { ConfirmationDialog } from '@alga-psa/ui/components/ConfirmationDialog';
import { useUnsavedChangesGuard } from '../../lib/useUnsavedChangesGuard';
import { IUserWithRoles } from '@alga-psa/types';
import { IStatus } from '@alga-psa/types';
import type { CatalogChoice } from '@alga-psa/authorization/catalogQuery';
import { DEFAULT_CLIENT_PORTAL_CONFIG, type IClientPortalConfig } from '@alga-psa/types';
import type {
  TemplateChecklistItem,
  TemplatePhase,
  TemplateStatusMapping,
  TemplateTask,
  TemplateWizardData,
} from '../../types/templateWizard';
import { useTranslation } from 'react-i18next';
import {
  getErrorMessage,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';

export type {
  TemplateChecklistItem,
  TemplatePhase,
  TemplateStatusMapping,
  TemplateTask,
  TemplateWizardData,
} from '../../types/templateWizard';

function isReturnedActionError(value: unknown): value is { actionError: string } | { permissionError: string } {
  return isActionMessageError(value) || isActionPermissionError(value);
}

const REQUIRED_STEPS = [0, 5]; // Basics and Review are required

interface TemplateCreationWizardProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onComplete?: (templateId: string) => void;
}

export function TemplateCreationWizard({
  open,
  onOpenChange,
  onComplete,
}: TemplateCreationWizardProps) {
  const { t } = useTranslation(['features/projects', 'common']);
  const [currentStep, setCurrentStep] = useState(0);
  const [isLoading, setIsLoading] = useState(false);
  const [errors, setErrors] = useState<Record<number, string>>({});
  const [completedSteps, setCompletedSteps] = useState<Set<number>>(new Set());
  // Dirty means "the user authored a change" — set only from updateData (the
  // single funnel every step's edit handlers go through), never from
  // reference-data loads, validation, or step navigation.
  const [isDirty, setIsDirty] = useState(false);

  const [availableStatuses, setAvailableStatuses] = useState<
    Array<{ status_id: string; name: string; color?: string; is_closed?: boolean }>
  >([]);
  const [isLoadingStatuses, setIsLoadingStatuses] = useState(true);

  const [taskTypes, setTaskTypes] = useState<
    Array<{ type_key: string; type_name: string; color?: string }>
  >([]);
  const [priorities, setPriorities] = useState<
    Array<{ priority_id: string; priority_name: string }>
  >([]);
  const [users, setUsers] = useState<IUserWithRoles[]>([]);
  const [services, setServices] = useState<CatalogChoice[]>([]);

  const [wizardData, setWizardData] = useState<TemplateWizardData>({
    template_name: '',
    description: '',
    category: '',
    status_mappings: [],
    phases: [],
    tasks: [],
    checklist_items: [],
    client_portal_config: DEFAULT_CLIENT_PORTAL_CONFIG,
  });

  const steps = useMemo(
    () => [
      t('templates.wizard.steps.basics', 'Template basics'),
      t('templates.wizard.steps.statusColumns', 'Task status columns'),
      t('templates.wizard.steps.phases', 'Phases'),
      t('templates.wizard.steps.tasks', 'Tasks'),
      t('templates.wizard.steps.clientPortal', 'Client portal'),
      t('templates.wizard.steps.reviewCreate', 'Review & create'),
    ],
    [t]
  );

  useEffect(() => {
    if (!open) {
      resetWizard();
      return;
    }

    // Load task statuses (for Kanban board), task types, priorities, users, and services
    const loadData = async () => {
      try {
        setIsLoadingStatuses(true);
        const [statuses, types, priorities, allUsers, servicesResponse] = await Promise.all([
          getTenantProjectStatuses(), // Project task statuses for Kanban board
          getTaskTypes(),
          getAllPriorities('project_task'),
          getAllUsers(true, 'internal'), // Load internal users only
          loadServiceOptions(), // Service picker options (empty when the catalog is refused)
        ]);
        console.log('[TemplateCreationWizard] Loaded statuses:', statuses);
        if (isReturnedActionError(statuses)) {
          setErrors((prev) => ({
            ...prev,
            [1]: getErrorMessage(statuses),
          }));
          setAvailableStatuses([]);
        } else {
          setAvailableStatuses(
            statuses.map((s) => ({
              status_id: s.status_id,
              name: s.name,
              color: s.color || undefined,
              is_closed: s.is_closed,
            }))
          );
        }
        if (isReturnedActionError(types)) {
          setErrors((prev) => ({
            ...prev,
            [0]: getErrorMessage(types),
          }));
        } else {
          setTaskTypes(
            types.map((t) => ({
              type_key: t.type_key,
              type_name: t.type_name,
              color: t.color,
            }))
          );
        }
        const mappedPriorities = priorities.map((p) => ({
          priority_id: p.priority_id,
          priority_name: p.priority_name,
        }));
        console.log('Loaded priorities for project_task:', mappedPriorities);
        setPriorities(mappedPriorities);
        setUsers(allUsers);
        setServices(servicesResponse);
      } catch (error) {
        console.error('Failed to load wizard data', error);
        setErrors((prev) => ({
          ...prev,
          [0]: t('templates.wizard.errors.loadRequiredData', 'Failed to load required data'),
        }));
      } finally {
        setIsLoadingStatuses(false);
      }
    };

    loadData();
  }, [open, t]);

  const resetWizard = () => {
    setWizardData({
      template_name: '',
      description: '',
      category: '',
      status_mappings: [],
      phases: [],
      tasks: [],
      checklist_items: [],
      client_portal_config: DEFAULT_CLIENT_PORTAL_CONFIG,
    });
    setErrors({});
    setCompletedSteps(new Set());
    setCurrentStep(0);
    setIsDirty(false);
  };

  const guard = useUnsavedChangesGuard({
    isDirty,
    isSubmitting: isLoading,
    isOpen: open,
    onClose: () => onOpenChange(false),
    onDiscard: resetWizard,
  });

  const updateData = (data: Partial<TemplateWizardData>) => {
    setWizardData((prev) => ({ ...prev, ...data }));
    setIsDirty(true);
    // Clear error for current step when data changes
    setErrors((prev) => ({ ...prev, [currentStep]: '' }));
  };

  // Handle when a new status is created in the Status Columns step
  const handleStatusCreated = (newStatus: IStatus) => {
    setAvailableStatuses((prev) => [
      ...prev,
      {
        status_id: newStatus.status_id,
        name: newStatus.name,
        color: newStatus.color || undefined,
        is_closed: newStatus.is_closed,
      },
    ]);
  };

  const validateStep = (stepIndex: number): boolean => {
    setErrors((prev) => ({ ...prev, [stepIndex]: '' }));

    switch (stepIndex) {
      case 0: // Basics
        if (!wizardData.template_name?.trim()) {
          setErrors((prev) => ({
            ...prev,
            [stepIndex]: t('templates.wizard.errors.templateNameRequired', 'Template name is required'),
          }));
          return false;
        }
        return true;

      case 1: // Status Columns
        // Optional step, always valid
        return true;

      case 2: // Phases
        // Optional step - validation happens at save time (Done button)
        return true;

      case 3: // Tasks
        // Optional step - validation happens at save time (Done button)
        return true;

      case 4: // Client Portal
        // Optional step, always valid
        return true;

      case 5: // Review
        // Final validation
        if (!wizardData.template_name?.trim()) {
          setErrors((prev) => ({
            ...prev,
            [stepIndex]: t('templates.wizard.errors.templateNameRequired', 'Template name is required'),
          }));
          return false;
        }
        return true;

      default:
        return true;
    }
  };

  const handleNext = () => {
    if (!validateStep(currentStep)) {
      return;
    }
    if (currentStep < steps.length - 1) {
      setCompletedSteps((prev) => new Set([...prev, currentStep]));
      setCurrentStep((prev) => prev + 1);
    }
  };

  const handleBack = () => {
    if (currentStep > 0) {
      setCurrentStep((prev) => prev - 1);
    }
  };

  const handleSkip = () => {
    if (currentStep < steps.length - 1 && !REQUIRED_STEPS.includes(currentStep)) {
      setCurrentStep((prev) => prev + 1);
    }
  };

  const handleStepClick = (stepIndex: number) => {
    if (
      stepIndex === 0 ||
      stepIndex === currentStep ||
      completedSteps.has(stepIndex) ||
      (stepIndex > 0 && completedSteps.has(stepIndex - 1))
    ) {
      setCurrentStep(stepIndex);
    }
  };

  const handleFinish = async () => {
    if (!validateStep(currentStep)) {
      return;
    }

    setIsLoading(true);
    try {
      const templateId = await createTemplateFromWizard(wizardData);
      if (isReturnedActionError(templateId)) {
        setErrors((prev) => ({
          ...prev,
          [currentStep]: getErrorMessage(templateId),
        }));
        return;
      }
      onComplete?.(templateId);
      onOpenChange(false);
    } catch (error) {
      console.error('Error creating template', error);
      setErrors((prev) => ({
        ...prev,
        [currentStep]: error instanceof Error
          ? error.message
          : t('templates.wizard.errors.createFailed', 'Failed to create template'),
      }));
    } finally {
      setIsLoading(false);
    }
  };

  const renderStep = () => {
    switch (currentStep) {
      case 0:
        return <TemplateBasicsStep data={wizardData} updateData={updateData} />;
      case 1:
        return (
          <TemplateStatusColumnsStep
            data={wizardData}
            updateData={updateData}
            availableStatuses={availableStatuses}
            isLoadingStatuses={isLoadingStatuses}
            onStatusCreated={handleStatusCreated}
          />
        );
      case 2:
        return <TemplatePhasesStep data={wizardData} updateData={updateData} />;
      case 3:
        return (
          <TemplateTasksStep
            data={wizardData}
            updateData={updateData}
            taskTypes={taskTypes}
            priorities={priorities}
            availableStatuses={availableStatuses}
            users={users}
            services={services}
          />
        );
      case 4:
        return <TemplateClientPortalStep data={wizardData} updateData={updateData} />;
      case 5:
        return <TemplateReviewStep data={wizardData} availableStatuses={availableStatuses} />;
      default:
        return null;
    }
  };

  const footer = (
    <WizardNavigation
      currentStep={currentStep}
      totalSteps={steps.length}
      onBack={handleBack}
      onNext={handleNext}
      onSkip={handleSkip}
      onFinish={handleFinish}
      isNextDisabled={isLoading}
      isSkipDisabled={REQUIRED_STEPS.includes(currentStep)}
      isLoading={isLoading}
      finishLabel={t('templates.wizard.create', 'Create template')}
      backLabel={t('templates.wizard.back', 'Back')}
      skipLabel={t('templates.wizard.skip', 'Skip')}
      nextLabel={t('templates.wizard.next', 'Next')}
      completingLabel={t('templates.wizard.creating', 'Creating...')}
    />
  );

  return (
    <Dialog
      isOpen={open}
      onClose={guard.requestClose}
      title={t('templates.wizard.title', 'Create new project template')}
      className="max-w-4xl max-h-[90vh]"
      footer={footer}
    >
      <div className="flex flex-col h-full">
        <div className="flex-shrink-0 px-6 pt-6">
          <WizardProgress
            steps={steps}
            currentStep={currentStep}
            completedSteps={completedSteps}
            onStepClick={handleStepClick}
          />
        </div>

        <div className="flex-1 overflow-y-auto px-6 py-6">
          <div className="mb-4">{renderStep()}</div>

          {errors[currentStep] && (
            <Alert variant="destructive" className="mb-4">
              <AlertDescription>{errors[currentStep]}</AlertDescription>
            </Alert>
          )}
        </div>
      </div>
      {/* Rendered inside the Dialog so it uses the nested-dialog overlay; its
          own Escape/X/overlay dismissal maps to "keep editing" and can never
          cascade into closing the wizard itself. */}
      <ConfirmationDialog
        id="template-wizard-discard-confirmation"
        isOpen={guard.isConfirmingClose}
        onClose={guard.keepEditing}
        onConfirm={guard.confirmDiscard}
        title={t('templates.discardConfirmation.title', 'Discard unsaved template?')}
        message={t(
          'templates.discardConfirmation.message',
          'Your template has unsaved changes. If you leave now, those changes will be lost.'
        )}
        cancelLabel={t('templates.discardConfirmation.keepEditing', 'Keep editing')}
        confirmLabel={t('templates.discardConfirmation.discard', 'Discard template')}
      />
    </Dialog>
  );
}
