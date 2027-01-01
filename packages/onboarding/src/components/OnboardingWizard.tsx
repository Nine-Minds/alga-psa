'use client';

import { useCatalogRateNotifier } from '@alga-psa/ui/lib/catalogRateNotifications';

import React, { useState, useEffect, useRef } from 'react';
import { Dialog } from '@alga-psa/ui/components/Dialog';
import { WizardProgress } from '@alga-psa/ui/components/onboarding/WizardProgress';
import { WizardNavigation } from '@alga-psa/ui/components/onboarding/WizardNavigation';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { ClientInfoStep } from './steps/ClientInfoStep';
import { TeamMembersStep } from './steps/TeamMembersStep';
import { AddClientStep } from './steps/AddClientStep';
import { ClientContactStep } from './steps/ClientContactStep';
import { BillingSetupStep } from './steps/BillingSetupStep';
import { TicketingConfigStep } from './steps/TicketingConfigStep';
import {
  type ProductCode,
  type WizardData,
} from '@alga-psa/types';
import {
  saveClientInfo,
  addTeamMembers,
  createClient,
  addClientContact,
  setupBilling,
  configureTicketing,
  completeOnboarding,
  validateOnboardingDefaults,
  saveOnboardingStepPosition,
  type TeamMemberNotCreated,
} from '../actions';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { CodeBlock } from '@alga-psa/ui/components/Code';
import { updateTenantDefaultLocaleAction } from '@alga-psa/tenancy/actions';
import { isSupportedLocale, type SupportedLocale } from '@alga-psa/core/i18n/config';
import {
  getOnboardingWizardRequiredStepPositions,
  getOnboardingWizardStepIndexes,
} from '../lib/onboardingWizardSteps';
import { hasTeamMemberEmail, uniqueTeamMemberEmails } from '../lib/teamMemberEmails';

interface OnboardingWizardProps {
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  testMode?: boolean;
  debugMode?: boolean;
  initialData?: Partial<WizardData>;
  onComplete?: (data: WizardData) => void;
  fullPage?: boolean;
  isRevisit?: boolean;
  productCode?: ProductCode;
}

export function OnboardingWizard({
  open = true,
  onOpenChange,
  testMode = false,
  debugMode = false,
  initialData = {},
  onComplete,
  fullPage = false,
  isRevisit = false,
  productCode = 'psa',
}: OnboardingWizardProps) {
  const notifyRates = useCatalogRateNotifier();
  const { t } = useTranslation('msp/onboarding');
  const activeStepIndexes = getOnboardingWizardStepIndexes(productCode);
  const requiredStepPositions = getOnboardingWizardRequiredStepPositions(productCode);

  // Resume where the user left off: the last persisted step is restored (clamped to
  // the valid range) and every step before it is treated as completed so the progress
  // bar and step-click navigation reflect the restored position.
  const restoredStep = (() => {
    const saved = initialData.currentStep;
    if (typeof saved !== 'number' || !Number.isInteger(saved)) return 0;
    return Math.min(Math.max(saved, 0), activeStepIndexes.length - 1);
  })();

  const [currentStep, setCurrentStep] = useState(restoredStep);
  const [isLoading, setIsLoading] = useState(false);
  const [errors, setErrors] = useState<Record<number, string>>({});
  const [completedSteps, setCompletedSteps] = useState<Set<number>>(
    () => new Set(Array.from({ length: restoredStep }, (_, i) => i))
  );
  const [attemptedSteps, setAttemptedSteps] = useState<Set<number>>(new Set());
  const [hasExplicitCurrencyChoice, setHasExplicitCurrencyChoice] = useState(false);
  const stepPositionSaveQueue = useRef<Promise<void>>(Promise.resolve());
  const currentOriginalStepIndex = activeStepIndexes[currentStep] ?? activeStepIndexes[0] ?? 0;
  const isAlgaDesk = productCode === 'algadesk';

  const [wizardData, setWizardData] = useState<WizardData>({
    // MSP Company Info
    firstName: '',
    lastName: '',
    tenantName: '',
    email: '',
    newPassword: '',
    confirmPassword: '',

    // Team Members
    teamMembers: [{ firstName: '', lastName: '', email: '', role: 'technician' }],

    // Client Info
    clientName: '',
    clientEmail: '',
    clientPhone: '',
    clientUrl: '',

    // Client Contact
    contactName: '',
    contactEmail: '',
    contactRole: '',

    // Billing
    serviceName: '',
    serviceDescription: '',
    servicePrice: '',
    serviceBillingMode: 'hourly',
    contractLineName: 'hourly',

    // Ticketing
    boardName: '',
    boardId: undefined,
    supportEmail: '',
    categories: [],
    priorities: [],

    ...initialData,
    currencyCode: initialData.currencyCode?.trim() || 'USD',
  });

  useEffect(() => {
    if (debugMode) {
      console.log('Wizard State:', { currentStep, wizardData });
    }
  }, [currentStep, wizardData, debugMode]);

  // Persist positions in order. Each rejection is contained so navigation and later
  // saves remain non-blocking, while Finish can still drain the full queue.
  useEffect(() => {
    if (testMode) return;

    stepPositionSaveQueue.current = stepPositionSaveQueue.current.then(async () => {
      try {
        await saveOnboardingStepPosition(currentStep);
      } catch (error) {
        console.error('Failed to persist onboarding step position:', error);
      }
    });
  }, [currentStep, testMode]);

  const updateData = (data: Partial<WizardData>) => {
    // A member saved or invited from the team step supersedes any stale
    // team-step error (e.g. "These team members were not created").
    const listGrew =
      (data.createdTeamMemberEmails?.length ?? 0) > (wizardData.createdTeamMemberEmails?.length ?? 0) ||
      (data.invitedTeamMemberEmails?.length ?? 0) > (wizardData.invitedTeamMemberEmails?.length ?? 0);
    if (listGrew) setErrors((prev) => ({ ...prev, [1]: '' }));
    if (typeof data.currencyCode === 'string' && data.currencyCode.trim().length > 0) {
      setHasExplicitCurrencyChoice(true);
    }
    setWizardData((prev) => ({ ...prev, ...data }));
  };

  const translatedStepLabelsByOriginalIndex = [
    t(isAlgaDesk ? 'onboardingWizard.steps.algadeskWorkspace' : 'onboardingWizard.steps.clientInfo', {
      defaultValue: isAlgaDesk ? 'Workspace' : 'Your company'
    }),
    t('onboardingWizard.steps.teamMembers', {
      defaultValue: 'Team members'
    }),
    t('onboardingWizard.steps.addClient', {
      defaultValue: 'Add client'
    }),
    t('onboardingWizard.steps.clientContact', {
      defaultValue: 'Client contact'
    }),
    t('onboardingWizard.steps.billing', {
      defaultValue: 'Billing'
    }),
    t('onboardingWizard.steps.ticketing', {
      defaultValue: 'Ticketing'
    })
  ];
  const translatedSteps = activeStepIndexes.map(
    (stepIndex) => translatedStepLabelsByOriginalIndex[stepIndex] ?? translatedStepLabelsByOriginalIndex[0]
  );

  const saveStepData = async (stepIndex: number): Promise<boolean> => {
    if (testMode) return true;
    
    setIsLoading(true);
    setErrors(prev => ({ ...prev, [stepIndex]: '' }));
    
    try {
      switch (stepIndex) {
        case 0: // Client Info
          const clientResult = await saveClientInfo({
            firstName: wizardData.firstName,
            lastName: wizardData.lastName,
            tenantName: wizardData.tenantName,
            email: wizardData.email,
            newPassword: wizardData.newPassword,
            companyAddressLine1: wizardData.companyAddressLine1,
            companyAddressLine2: wizardData.companyAddressLine2,
            companyCity: wizardData.companyCity,
            companyStateProvince: wizardData.companyStateProvince,
            companyPostalCode: wizardData.companyPostalCode,
            companyCountryCode: wizardData.companyCountryCode
          });
          if (!clientResult.success) {
            setErrors(prev => ({ ...prev, [stepIndex]: clientResult.error || t('onboardingWizard.errors.saveClientInfo', {
              defaultValue: 'Failed to save client info'
            }) }));
            return false;
          }
          // The saved address is now the user's own. saveClientInfo records that
          // server-side for later visits; clear it here so going Back in this
          // session does not call it a billing prefill either.
          if (wizardData.companyAddressPrefilled) {
            setWizardData(prev => ({ ...prev, companyAddressPrefilled: false }));
          }
          if (wizardData.locale && isSupportedLocale(wizardData.locale)) {
            const chosenLocale = wizardData.locale as SupportedLocale;
            const enabledLocales: SupportedLocale[] = chosenLocale === 'en'
              ? ['en']
              : [chosenLocale, 'en'];
            try {
              await updateTenantDefaultLocaleAction(chosenLocale, enabledLocales);
            } catch (localeError) {
              console.error('Failed to persist organization default locale:', localeError);
            }
          }
          break;
          
        case 1: // Team Members
          const validMembers = wizardData.teamMembers.filter(m => m.firstName && m.lastName && m.email?.trim());

          // Members already created or invited are done. An invited member gets
          // their account when they accept; creating one here would give them a
          // login they never chose and break their invitation.
          const existingEmails = wizardData.createdTeamMemberEmails || [];
          const invitedEmails = wizardData.invitedTeamMemberEmails || [];
          const newMembers = validMembers.filter(m => !hasTeamMemberEmail(existingEmails, m.email) && !hasTeamMemberEmail(invitedEmails, m.email));

          // An unsent email invite has no password to create an account with.
          if (newMembers.some(m => (m.inviteMode || 'email') === 'email')) {
            setErrors(prev => ({ ...prev, [stepIndex]: t('onboardingWizard.errors.unsentInvites', {
              defaultValue: 'Send the invitation for each team member you added, or remove them, before continuing.'
            }) }));
            return false;
          }

          if (newMembers.length > 0) {
            const teamResult = await addTeamMembers(newMembers);

            // Members created in a partial batch are done even when others
            // failed, so a retry after fixing the rest does not recreate them.
            const createdNow: string[] = teamResult.data?.created ?? [];
            if (createdNow.length > 0) {
              const allCreated = uniqueTeamMemberEmails([...existingEmails, ...createdNow]);
              setWizardData(prev => ({ ...prev, createdTeamMemberEmails: allCreated }));
            }

            // The members exist but the saved progress does not name them, so
            // a resumed wizard would not know them. Say so before moving on:
            // the step stays put once, and Next then continues (they are
            // already marked created and are not sent again).
            const progressNotSaved = teamResult.data?.progressError && createdNow.length > 0
              ? t('onboardingWizard.errors.teamProgressNotSaved', {
                  defaultValue: 'These team members were created, but setup could not save its progress: {{users}}. If you leave setup and come back they may not show as added; their accounts already exist, so do not add them again. Select Next to continue.',
                  users: createdNow.join(', ')
                })
              : undefined;

            if (!teamResult.success) {
              // Name every member that was not created and why; the step
              // stays put until each one is fixed or removed.
              const notCreated: TeamMemberNotCreated[] = teamResult.data?.notCreated ?? [];
              const message = notCreated.length > 0
                ? [
                    t('onboardingWizard.errors.teamMembersNotCreated', {
                      defaultValue: 'These team members were not created. Fix or remove each one before continuing:'
                    }),
                    ...notCreated.map(entry => `• ${entry.email}: ${entry.error}`),
                  ].join('\n')
                : teamResult.error || t('onboardingWizard.errors.addTeamMembers', {
                    defaultValue: 'Failed to add team members'
                  });
              setErrors(prev => ({ ...prev, [stepIndex]: progressNotSaved ? `${message}\n\n${progressNotSaved}` : message }));
              return false;
            }

            if (progressNotSaved) {
              setErrors(prev => ({ ...prev, [stepIndex]: progressNotSaved }));
              return false;
            }
          }
          break;
          
        case 2: // Client
          if (wizardData.clientName) {
            const clientResult = await createClient({
              clientName: wizardData.clientName,
              clientEmail: wizardData.clientEmail,
              clientPhone: wizardData.clientPhone,
              clientUrl: wizardData.clientUrl,
              clientId: wizardData.clientId // Pass existing ID if available for updates
            });
            if (!clientResult.success) {
              setErrors(prev => ({ ...prev, [stepIndex]: clientResult.error || t('onboardingWizard.errors.saveClient', {
                defaultValue: 'Failed to save client'
              }) }));
              return false;
            }
            // Store client ID for contact step (if it's a new client)
            if (clientResult.data?.clientId && !wizardData.clientId) {
              setWizardData(prev => ({ ...prev, clientId: clientResult.data.clientId }));
            }
          }
          break;
          
        case 3: // Client Contact
          if (wizardData.contactName && wizardData.clientId) {
            // Check if we already have a contactId (contact was already created)
            if (!wizardData.contactId) {
              const contactResult = await addClientContact({
                contactName: wizardData.contactName,
                contactEmail: wizardData.contactEmail,
                contactRole: wizardData.contactRole,
                clientId: wizardData.clientId
              });
              if (!contactResult.success) {
                setErrors(prev => ({ ...prev, [stepIndex]: contactResult.error || t('onboardingWizard.errors.addContact', {
                  defaultValue: 'Failed to add contact'
                }) }));
                return false;
              }
              // Store contact ID
              if (contactResult.data?.contactId) {
                setWizardData(prev => ({ ...prev, contactId: contactResult.data.contactId }));
              }
            }
            // If contactId exists, we've already created this contact, just proceed
          }
          break;
          
        case 4: // Billing
          if (wizardData.serviceName) {
            // Check if we already have a serviceId (service was already created)
            if (!wizardData.serviceId) {
              const billingResult = await setupBilling({
                serviceName: wizardData.serviceName,
                serviceDescription: wizardData.serviceDescription,
                servicePrice: wizardData.servicePrice,
                serviceBillingMode: wizardData.serviceBillingMode,
                contractLineName: wizardData.contractLineName,
                serviceTypeId: wizardData.serviceTypeId,
                ...(hasExplicitCurrencyChoice ? { currencyCode: wizardData.currencyCode } : {}),
              });
              if (!billingResult.success) {
                setErrors(prev => ({ ...prev, [stepIndex]: billingResult.error || t('onboardingWizard.errors.setupBilling', {
                  defaultValue: 'Failed to setup billing'
                }) }));
                return false;
              }
              // Store service ID
              if (billingResult.data?.serviceId) {
                notifyRates(billingResult.data.serviceId);
                setWizardData(prev => ({ ...prev, serviceId: billingResult.data.serviceId }));
              }
            }
            // If serviceId exists, we've already created this service, just proceed
          }
          break;
      }
      return true;
    } catch (error) {
      setErrors(prev => ({ ...prev, [stepIndex]: error instanceof Error ? error.message : t('onboardingWizard.errors.unknown', {
        defaultValue: 'Unknown error'
      }) }));
      return false;
    } finally {
      setIsLoading(false);
    }
  };

  const handleNext = async () => {
    // Mark the current step as attempted
    setAttemptedSteps(prev => new Set([...prev, currentStep]));
    
    if (currentStep < activeStepIndexes.length - 1) {
      const saved = await saveStepData(currentOriginalStepIndex);
      if (saved) {
        setCompletedSteps(prev => new Set([...prev, currentStep]));
        setCurrentStep(currentStep + 1);
      }
    }
  };

  const handleBack = () => {
    if (currentStep > 0) {
      setCurrentStep(currentStep - 1);
    }
  };

  const handleSkip = () => {
    if (currentStep < activeStepIndexes.length - 1 && !requiredStepPositions.includes(currentStep)) {
      // Don't mark as completed when skipping
      setCurrentStep(currentStep + 1);
    }
  };

  const handleStepClick = (stepIndex: number) => {
    // Allow navigation to:
    // 1. First step (always)
    // 2. Any completed step
    // 3. The step immediately after the last completed step
    if (stepIndex === 0 || completedSteps.has(stepIndex) || 
        (stepIndex > 0 && completedSteps.has(stepIndex - 1))) {
      setCurrentStep(stepIndex);
    }
  };

  const handleFinish = async () => {
    if (testMode) {
      console.log('Onboarding completed (test mode):', wizardData);
      onComplete?.(wizardData);
      return;
    }
    
    setIsLoading(true);
    try {
      // No position write started before completion may remain in flight after
      // completeOnboarding clears onboarding_data.
      await stepPositionSaveQueue.current;

      // Validate we have required defaults before finishing
      if (wizardData.boardName || wizardData.boardId) {
        const validationResult = await validateOnboardingDefaults();
        
        if (!validationResult.success) {
          setErrors(prev => ({ ...prev, [5]: validationResult.error || t('onboardingWizard.errors.validationFailed', {
            defaultValue: 'Validation failed'
          }) }));
          setIsLoading(false);
          return;
        }
      }
      
      // Save final step (ticketing)
      if (wizardData.boardName || wizardData.boardId) {
        const ticketingResult = await configureTicketing({
          boardName: wizardData.boardName,
          supportEmail: wizardData.supportEmail,
          categories: wizardData.categories,
          priorities: wizardData.priorities,
          ticketPrefix: wizardData.ticketPrefix,
          ticketPaddingLength: wizardData.ticketPaddingLength,
          ticketStartNumber: wizardData.ticketStartNumber,
          boardId: wizardData.boardId,
          statuses: wizardData.statuses
        });
        
        if (!ticketingResult.success) {
          setErrors(prev => ({ ...prev, [5]: ticketingResult.error || t('onboardingWizard.errors.configureTicketing', {
            defaultValue: 'Failed to configure ticketing'
          }) }));
          return;
        }
      }
      
      // Complete onboarding
      const completionResult = await completeOnboarding();
      if (!completionResult.success) {
        setErrors(prev => ({ ...prev, [5]: completionResult.error || t('onboardingWizard.errors.completeOnboarding', {
          defaultValue: 'Failed to complete onboarding'
        }) }));
        return;
      }
      
      onComplete?.(wizardData);
      if (!fullPage && onOpenChange) {
        onOpenChange(false);
      }
    } catch (error) {
      console.error('Error completing onboarding:', error);
      setErrors(prev => ({ ...prev, [5]: error instanceof Error ? error.message : t('onboardingWizard.errors.unknown', {
        defaultValue: 'Unknown error'
      }) }));
    } finally {
      setIsLoading(false);
    }
  };

  const isFirstStepValid = () => {
    const { firstName, lastName, tenantName, email, newPassword, confirmPassword } = wizardData;

    // For returning users, only validate company name
    if (isRevisit) {
      return !!tenantName;
    }

    // For first-time users, validate all fields including password
    // Basic field validation
    if (!firstName || !lastName || !tenantName || !email || !newPassword || !confirmPassword) {
      return false;
    }

    // Password validation
    if (newPassword.length < 8) {
      return false;
    }

    if (newPassword !== confirmPassword) {
      return false;
    }

    return true;
  };

  const isTicketingStepValid = () => {
    const { boardName, boardId, priorities } = wizardData;
    // Check if we have either a board name or board ID (from import)
    const hasBoard = (boardName && boardName.trim()) || boardId;
    // Categories are optional, but we need at least one priority
    return !!(hasBoard && priorities.length > 0);
  };

  const hasAtLeastOneFieldFilled = () => {
    switch (currentOriginalStepIndex) {
      case 1: // Team members
        return wizardData.teamMembers.some((member) => 
          member.firstName || member.lastName || member.email || member.role
        );
      case 2: // Client
        return !!(wizardData.clientName || wizardData.clientEmail || 
                 wizardData.clientPhone || wizardData.clientUrl);
      case 3: // Contact
        // If we have a clientId (from saved data or previous step), validate normally
        if (wizardData.clientId) {
          return !!(wizardData.contactName || wizardData.contactEmail || wizardData.contactRole);
        }
        // If no clientId, check if client info was provided in the previous step
        const hasClientInfo = !!(wizardData.clientName || wizardData.clientEmail || 
                               wizardData.clientPhone || wizardData.clientUrl);
        if (!hasClientInfo) {
          // If client step was skipped, allow skipping this step too
          return true;
        }
        return !!(wizardData.contactName || wizardData.contactEmail || wizardData.contactRole);
      case 4: // Billing
        return !!(wizardData.serviceTypeId && wizardData.serviceName);
      default:
        return true;
    }
  };

  const isStepValid = () => {
    if (currentOriginalStepIndex === 0) return isFirstStepValid();
    if (currentOriginalStepIndex === 5) return isTicketingStepValid();
    
    // For optional steps with dependencies, check if the dependency was skipped
    if (currentOriginalStepIndex === 3) { // Contact step
      // If client step was skipped (no client data), this step is valid to proceed
      const hasClientInfo = !!(wizardData.clientName || wizardData.clientEmail || 
                             wizardData.clientPhone || wizardData.clientUrl || wizardData.clientId);
      if (!hasClientInfo) return true;
    }
    
    return hasAtLeastOneFieldFilled();
  };

  const renderStep = () => {
    switch (currentOriginalStepIndex) {
      case 0:
        return <ClientInfoStep data={wizardData} updateData={updateData} isRevisit={isRevisit} />;
      case 1:
        return <TeamMembersStep data={wizardData} updateData={updateData} />;
      case 2:
        return <AddClientStep data={wizardData} updateData={updateData} />;
      case 3:
        return <ClientContactStep data={wizardData} updateData={updateData} />;
      case 4:
        return <BillingSetupStep data={wizardData} updateData={updateData} attemptedToProceed={attemptedSteps.has(4)} />;
      case 5:
        return <TicketingConfigStep data={wizardData} updateData={updateData} />;
      default:
        return null;
    }
  };

  const wizardNavigation = (
    <WizardNavigation
      currentStep={currentStep}
      totalSteps={activeStepIndexes.length}
      onBack={handleBack}
      onNext={handleNext}
      onSkip={handleSkip}
      onFinish={handleFinish}
      isNextDisabled={!isStepValid() || isLoading}
      isSkipDisabled={requiredStepPositions.includes(currentStep)}
      isLoading={isLoading}
      backLabel={t('common.actions.back', {
        defaultValue: 'Back'
      })}
      skipLabel={t('common.actions.skip', {
        defaultValue: 'Skip'
      })}
      nextLabel={t('common.actions.next', {
        defaultValue: 'Next'
      })}
      finishLabel={t('onboardingWizard.actions.finish', {
        defaultValue: 'Finish setup'
      })}
      savingLabel={t('common:actions.saving')}
      completingLabel={t('onboardingWizard.actions.completing', {
        defaultValue: 'Completing...'
      })}
    />
  );

  const wizardBody = (
    <>
      <WizardProgress
        steps={translatedSteps}
        currentStep={currentStep}
        completedSteps={completedSteps}
        onStepClick={handleStepClick}
      />

      <div className="mt-block mb-block">
        {renderStep()}
      </div>

      {debugMode && (
        <div className="mt-block p-tile bg-gray-100 rounded text-xs">
          <p className="font-bold mb-head">
            {t('onboardingWizard.debug.title', {
              defaultValue: 'Debug info:'
            })}
          </p>
          <p>
            {t('onboardingWizard.debug.currentStep', {
              defaultValue: 'Current step: {{stepIndex}} ({{stepName}})',
              stepIndex: currentStep,
              stepName: translatedSteps[currentStep]
            })}
          </p>
          <p>
            {t('onboardingWizard.debug.isValid', {
              defaultValue: 'Is valid: {{value}}',
              value: isStepValid()
                ? t('common.yes', { defaultValue: 'Yes' })
                : t('common.no', { defaultValue: 'No' })
            })}
          </p>
          <p>
            {t('onboardingWizard.debug.isRequired', {
              defaultValue: 'Is required: {{value}}',
              value: requiredStepPositions.includes(currentStep)
                ? t('common.yes', { defaultValue: 'Yes' })
                : t('common.no', { defaultValue: 'No' })
            })}
          </p>
          <details className="mt-head">
            <summary className="cursor-pointer">
              {t('onboardingWizard.debug.viewData', {
                defaultValue: 'View data'
              })}
            </summary>
            <CodeBlock className="mt-fact">
              {JSON.stringify(wizardData, null, 2)}
            </CodeBlock>
          </details>
        </div>
      )}

      {errors[currentOriginalStepIndex] && (
        <Alert variant="destructive" className="mb-block">
          <AlertDescription className="whitespace-pre-line">{errors[currentOriginalStepIndex]}</AlertDescription>
        </Alert>
      )}
    </>
  );

  if (fullPage) {
    return (
      <div className="min-h-screen bg-white p-page-edge">
        <div className="mx-auto max-w-5xl">
          <div className="mb-page-head">
            <h1 className="text-3xl font-bold text-gray-900">
              {t(isAlgaDesk ? 'onboardingWizard.shell.algadeskTitle' : 'onboardingWizard.shell.title', {
                defaultValue: isAlgaDesk ? 'Set up AlgaDesk' : 'Setup your system'
              })}
            </h1>
            <p className="mt-title text-lg text-gray-600">
              {t(isAlgaDesk ? 'onboardingWizard.shell.algadeskDescription' : 'onboardingWizard.shell.description', {
                defaultValue: isAlgaDesk
                  ? 'Configure your help desk workspace, clients, and ticketing defaults.'
                  : 'Let\'s get your workspace configured and ready to use.'
              })}
            </p>
          </div>
          <div className="bg-[rgb(var(--color-card))] rounded-lg card-elevated border border-gray-200 p-card">
            {wizardBody}
            <div className="mt-block border-t pt-block">{wizardNavigation}</div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <Dialog
      isOpen={open}
      onClose={() => onOpenChange?.(false)}
      title={t(isAlgaDesk ? 'onboardingWizard.shell.algadeskTitle' : 'onboardingWizard.shell.title', {
        defaultValue: isAlgaDesk ? 'Set up AlgaDesk' : 'Setup your system'
      })}
      className="max-w-4xl"
      footer={wizardNavigation}
    >
      <div>
        {wizardBody}
      </div>
    </Dialog>
  );
}
