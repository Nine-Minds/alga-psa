'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import BackNav from '@alga-psa/ui/components/BackNav';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Badge } from '@alga-psa/ui/components/Badge';
import { SettingsPageFrame } from '@alga-psa/ui/components/SettingsPageFrame';
import { SettingsPart, SettingsSection, SettingsSections } from '@alga-psa/ui/components/SettingsSection';
import Spinner from '@alga-psa/ui/components/Spinner';
import { getMigrationJobDetails } from '@/lib/migrations/migrationActions';
import type { MigrationJobDetails } from '@/lib/migrations/types';
import MigrationConfigurePanel from './MigrationConfigurePanel';
import MigrationPreflightPanel from './MigrationPreflightPanel';
import MigrationRunPanel from './MigrationRunPanel';
import MigrationResultsPanel from './MigrationResultsPanel';
import MigrationPullPanel from './MigrationPullPanel';
import TenantImportPanel from './TenantImportPanel';
import { translateConversionDiagnostic } from './migrationConversionMessages';
import { translateMigrationMessage } from './migrationMessages';
import {
  MIGRATION_STEPS,
  migrationStepLabel,
  formatMigrationTimestamp,
  isMigrationPullStage,
  isMigrationStateTransient,
  migrationDiagnosticMessage,
  migrationDisplayErrorMessage,
  type MigrationDisplayError,
  csvReadFinding,
  hasSpreadsheetFormatFailure,
  migrationFailureMessage,
  migrationJobBadge,
  migrationStepForState,
  migrationStepsAvailable,
  type MigrationStep,
} from './migrationUi';

const POLL_INTERVAL_MS = 3000;

interface MigrationJobDetailProps {
  migrationJobId: string;
  onBack: () => void;
}

const MigrationJobDetail = ({ migrationJobId, onBack }: MigrationJobDetailProps): React.JSX.Element => {
  const { t, i18n } = useTranslation('msp/settings');
  const [details, setDetails] = useState<MigrationJobDetails | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [loadError, setLoadError] = useState<MigrationDisplayError | null>(null);
  // Operator-chosen step within the steps the state allows; null follows the state.
  const [stepOverride, setStepOverride] = useState<MigrationStep | null>(null);
  const isMountedRef = useRef(true);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const refresh = useCallback(async (): Promise<MigrationJobDetails | null> => {
    try {
      const next = await getMigrationJobDetails(migrationJobId);
      if (isMountedRef.current) {
        setDetails(next);
        setLoadError(null);
      }
      return next;
    } catch (error) {
      if (isMountedRef.current) {
        setLoadError({ error, key: 'importExport.migration.errors.loadJob', defaultValue: 'Failed to load the migration job.' });
      }
      return null;
    } finally {
      if (isMountedRef.current) {
        setIsLoading(false);
      }
    }
  }, [migrationJobId]);

  useEffect(() => {
    setDetails(null);
    setIsLoading(true);
    setLoadError(null);
    setStepOverride(null);
    void refresh();
  }, [refresh]);

  // Poll while the job is in a state that changes on its own (inspecting,
  // preflighting, queued, applying).
  useEffect(() => {
    const moving = details?.tenantImport
      ? ['checking', 'running'].includes(details.tenantImport)
      : Boolean(details && isMigrationStateTransient(details.state));
    if (!moving) {
      return;
    }
    const interval = setInterval(() => {
      void refresh();
    }, POLL_INTERVAL_MS);
    return () => clearInterval(interval);
  }, [details, refresh]);

  const availableSteps = useMemo(
    () => (details ? migrationStepsAvailable(details.state) : []),
    [details]
  );

  const stateStep = details ? migrationStepForState(details.state) : null;
  const activeStep: MigrationStep | null =
    stepOverride && availableSteps.includes(stepOverride) ? stepOverride : stateStep;

  const handleStateChanged = useCallback(async () => {
    setStepOverride(null);
    await refresh();
  }, [refresh]);

  // Saving does not change the job's state, so move on to preflight by hand.
  const handleConfigurationSaved = useCallback(async () => {
    await refresh();
    setStepOverride('preflight');
  }, [refresh]);

  // A failed preflight drops the job back to needs_configuration; stay on the
  // step so its error stays on screen.
  const handlePreflightChanged = useCallback(async () => {
    const next = await refresh();
    setStepOverride(next?.state === 'needs_configuration' ? 'preflight' : null);
  }, [refresh]);

  if (isLoading) {
    return (
      <SettingsPageFrame crumb={false} title={t('importExport.heading', { defaultValue: 'Import and export settings' })}>
        <div className="flex h-48 items-center justify-center">
          <Spinner size="md" />
        </div>
      </SettingsPageFrame>
    );
  }

  // A failed refresh must not take a loaded job off the screen; the next poll retries.
  if (!details) {
    return (
      <SettingsPageFrame
        crumb={false}
        back={<BackNav id="amp-job-error-back-button" onBack={onBack} backTo="migrations" />}
        title={t('importExport.heading', { defaultValue: 'Import and export settings' })}
      >
        <Alert variant="destructive">
          <AlertDescription>{loadError ? migrationDisplayErrorMessage(loadError, t) : t('importExport.migration.errors.jobNotFound', { defaultValue: 'Migration job not found.' })}</AlertDescription>
        </Alert>
      </SettingsPageFrame>
    );
  }

  const badge = migrationJobBadge(details, t);
  const isPullStage = isMigrationPullStage(details);
  const showPullRecord = details.sourceOrigin === 'pull' && !isPullStage && Boolean(details.pullProgress);

  return (
    <SettingsPageFrame
      crumb={false}
      back={<BackNav id="amp-back-to-jobs-button" onBack={onBack} backTo="migrations" />}
      title={details.sourceFileName}
      badges={<Badge variant={badge.variant}>{badge.label}</Badge>}
      subtitle={(
        <>
          {details.sourceSystem
            ? t('importExport.migration.detail.source', { defaultValue: 'Source: {{system}}', system: details.sourceSystem })
            : t('importExport.migration.detail.sourceNotDeclared', { defaultValue: 'Source system not declared' })}
          {details.producer ? ` · ${t('importExport.migration.detail.producer', { defaultValue: 'Producer: {{producer}}', producer: details.producer })}` : ''}
          {/* Nothing was uploaded to a job that pulls: it began when the
              operator connected to the source. */}
          {` · ${details.sourceOrigin === 'pull'
            ? t('importExport.migration.detail.started', { defaultValue: 'Started {{timestamp}}', timestamp: formatMigrationTimestamp(details.createdAt, i18n.language) })
            : t('importExport.migration.detail.uploaded', { defaultValue: 'Uploaded {{timestamp}}', timestamp: formatMigrationTimestamp(details.createdAt, i18n.language) })}`}
        </>
      )}
    >
      <SettingsSections>
        {loadError && (
          <Alert variant="destructive">
            <AlertDescription>{migrationDisplayErrorMessage(loadError, t)}</AlertDescription>
          </Alert>
        )}
        {/*
          A pull precedes the package the stepper describes: while the job is
          connecting, waiting for the operator or copying there is nothing to
          inspect, configure or run. The same section stays visible after a
          failure, because the cause and Try again are what the operator came
          for, and it reappears below a converted job as the record of what
          was copied.
        */}
        {isPullStage && <MigrationPullPanel details={details} onStateChanged={handleStateChanged} />}
        {isPullStage ? null : details.state === 'rejected' ? (
          <RejectionPanel details={details} />
        ) : details.tenantImport ? (
          <TenantImportPanel details={details} onStateChanged={handleStateChanged} />
        ) : details.state === 'failed' && details.failureCode ? (
          // A preparation failure is not a run that went wrong: there is no
          // staged data to configure or report on, only a reason.
          <PreparationFailurePanel details={details} />
        ) : (
          <>
            <SettingsSection
              title={t('importExport.migration.detail.steps', { defaultValue: 'Migration steps' })}
              description={t('importExport.migration.detail.stepsDescription', { defaultValue: 'Each step opens when the one before it is done. Select an open step to go to it.' })}
            >
              <MigrationStepper
                activeStep={activeStep}
                availableSteps={availableSteps}
                onSelectStep={(step) => setStepOverride(step)}
              />

              {details.error && details.state !== 'failed' && (
                <Alert variant="destructive">
                  <AlertDescription>{translateMigrationMessage(details.error, t)}</AlertDescription>
                </Alert>
              )}

              {activeStep === 'inspect' && <InspectPanel details={details} />}

              <ConversionNotes details={details} />
            </SettingsSection>

            {activeStep === 'configure' && (
              <MigrationConfigurePanel details={details} onSaved={handleConfigurationSaved} />
            )}
            {activeStep === 'preflight' && (
              <MigrationPreflightPanel details={details} onStateChanged={handlePreflightChanged} />
            )}
            {activeStep === 'run' && (
              <MigrationRunPanel details={details} onStateChanged={handleStateChanged} />
            )}
            {activeStep === 'results' && <MigrationResultsPanel details={details} />}
          </>
        )}
        {showPullRecord && <MigrationPullPanel details={details} onStateChanged={handleStateChanged} />}
      </SettingsSections>
    </SettingsPageFrame>
  );
};

const MigrationStepper = ({
  activeStep,
  availableSteps,
  onSelectStep,
}: {
  activeStep: MigrationStep | null;
  availableSteps: MigrationStep[];
  onSelectStep: (step: MigrationStep) => void;
}): React.JSX.Element => {
  const { t } = useTranslation('msp/settings');
  const activeIndex = activeStep ? MIGRATION_STEPS.indexOf(activeStep) : -1;

  return (
    <ol className="flex flex-wrap items-center gap-toolbar" aria-label={t('importExport.migration.detail.lifecycleAria', { defaultValue: 'Migration lifecycle' })}>
      {MIGRATION_STEPS.map((step, index) => {
        const isActive = step === activeStep;
        const isPast = activeIndex >= 0 && index < activeIndex;
        const isSelectable = availableSteps.includes(step) && !isActive;

        const stateClasses = isActive
          ? 'border-[rgb(var(--color-primary-500))] bg-[rgb(var(--color-primary-500)/0.12)] text-foreground font-medium'
          : isPast
            ? 'border-border text-muted-foreground'
            : 'border-border/60 text-muted-foreground/70';

        return (
          <li key={step} className="flex items-center gap-toolbar">
            {index > 0 && <span aria-hidden className="text-muted-foreground/60">→</span>}
            <button
              type="button"
              id={`amp-step-${step}-button`}
              onClick={() => isSelectable && onSelectStep(step)}
              disabled={!isSelectable && !isActive}
              aria-current={isActive ? 'step' : undefined}
              className={`inline-flex min-h-control items-center gap-toolbar rounded-full border px-control-x text-sm transition-colors ${stateClasses} ${
                isSelectable ? 'cursor-pointer hover:bg-muted/60' : 'cursor-default'
              }`}
            >
              <span className="text-xs tabular-nums">{index + 1}</span>
              {migrationStepLabel(step, t)}
            </button>
          </li>
        );
      })}
    </ol>
  );
};

const InspectPanel = ({ details }: { details: MigrationJobDetails }): React.JSX.Element => {
  const { t } = useTranslation('msp/settings');
  // Conversion and staging are separate waits now, and they take different
  // lengths of time: say which one the operator is looking at.
  const converting = details.state === 'uploaded' || details.state === 'converting';
  return (
    <div className="flex items-center gap-toolbar">
      <Spinner size="sm" />
      <p className="text-sm text-muted-foreground">
        {converting
          ? details.sourceOrigin === 'pull'
            ? t('importExport.migration.detail.convertingPulled', { defaultValue: 'The copied records are being converted and validated in the background' })
            : t('importExport.migration.detail.converting', { defaultValue: 'The uploaded files are being converted and validated in the background' })
          : t('importExport.migration.detail.inspecting', { defaultValue: 'The package is being inspected and staged' })}
        {details.packageId ? ` ${t('importExport.migration.detail.packageSuffix', { defaultValue: '(package {{packageId}})', packageId: details.packageId })}` : ''}
        {t('importExport.migration.detail.inspectingRefresh', { defaultValue: '. This view refreshes automatically.' })}
      </p>
    </div>
  );
};

/**
 * What the converter noticed about the source, as persisted by the prepare job.
 *
 * Not a refusal: this package is valid and about to be configured. The dialog
 * used to show exactly this list after a successful stage, so an ignored client
 * or name column was visible before apply; the conversion now outlives the
 * dialog, so the list belongs on the job.
 */
const ConversionNotes = ({ details }: { details: MigrationJobDetails }): React.JSX.Element | null => {
  const { t } = useTranslation('msp/settings');
  // Optional in practice as well as in type: a job prepared before this field
  // existed, or a response from a server that predates it, has no notes.
  const notes = details.conversionNotes ?? [];
  if (notes.length === 0) return null;
  const hidden = (details.conversionNoteCount ?? notes.length) - notes.length;
  return (
    <div data-testid="amp-job-conversion-notes">
      <SettingsPart title={t('importExport.migration.detail.conversionNotes', { defaultValue: 'What the conversion skipped or changed' })}>
        <ul className="max-h-56 space-y-fact overflow-y-auto text-sm">
          {notes.map((note, index) => (
            <li key={`${note.code}-${index}`} className="flex items-start gap-toolbar">
              <Badge variant="outline" size="sm" className="shrink-0 font-identifier">{note.code}</Badge>
              <span className="break-words text-muted-foreground">{translateConversionDiagnostic(note, t)}</span>
            </li>
          ))}
        </ul>
        {hidden > 0 && (
          <p className="text-sm text-muted-foreground">
            {t('importExport.migration.detail.conversionNotesMore', { defaultValue: '{{notes}} more are not shown.', notes: hidden })}
          </p>
        )}
      </SettingsPart>
    </div>
  );
};

/**
 * The validator's findings, as persisted on the job. Same list the upload
 * dialog used to show while it waited for a conversion; it lives here now
 * because the conversion outlives the dialog.
 */
const DiagnosticsList = ({ details }: { details: MigrationJobDetails }): React.JSX.Element | null => {
  const { t } = useTranslation('msp/settings');
  if (details.failureDiagnostics.length === 0) return null;
  return (
    <div data-testid="amp-job-findings">
      <SettingsPart title={t('importExport.migration.detail.findings', { defaultValue: 'What the validator found' })}>
        <ul className="max-h-56 space-y-fact overflow-y-auto text-sm">
          {details.failureDiagnostics.map((diagnostic, index) => (
            <li key={`${diagnostic.code}-${index}`} className="flex items-start gap-toolbar">
              <Badge variant="outline" size="sm" className="shrink-0 font-identifier">{diagnostic.code}</Badge>
              <span className="break-words text-muted-foreground">
                {migrationDiagnosticMessage(diagnostic, t)}
                {diagnostic.table ? ` ${t('importExport.migration.upload.tableCaption', { defaultValue: '(table: {{table}})', table: diagnostic.table })}` : ''}
                {diagnostic.recordId ? ` ${t('importExport.migration.upload.recordCaption', { defaultValue: '(record: {{recordId}})', recordId: diagnostic.recordId })}` : ''}
              </span>
            </li>
          ))}
        </ul>
      </SettingsPart>
    </div>
  );
};

const PreparationFailurePanel = ({ details }: { details: MigrationJobDetails }): React.JSX.Element => {
  const { t } = useTranslation('msp/settings');
  const finding = csvReadFinding(details);
  const showFailureDetails = details.sourceType !== 'generic' && !finding && !hasSpreadsheetFormatFailure(details.failureCode);
  const reason = migrationFailureMessage(details.failureCode, t, finding ?? undefined);
  return (
    <SettingsSection
      title={t('importExport.migration.detail.failed', { defaultValue: 'Preparation failed' })}
      description={t('importExport.migration.detail.failedDescription', { defaultValue: 'The source could not be prepared for import. Nothing was imported.' })}
    >
      <Alert variant="destructive">
        <AlertDescription>
          {/* A single spreadsheet is stored under a name the user never saw; the page's title already names it. */}
          {finding?.file && details.sourceType !== 'generic' ? `${finding.file}: ` : ''}
          {reason ?? t('importExport.migration.failures.unknown', { defaultValue: 'This import could not be prepared.' })}
        </AlertDescription>
      </Alert>
      {showFailureDetails && <DiagnosticsList details={details} />}
      <ConversionNotes details={details} />
      {showFailureDetails && details.error && (
        <SettingsPart title={t('importExport.migration.detail.failureDetails', { defaultValue: 'Failure details' })}>
          <p className="whitespace-pre-wrap break-words text-sm text-muted-foreground">{details.error}</p>
        </SettingsPart>
      )}
    </SettingsSection>
  );
};

const RejectionPanel = ({ details }: { details: MigrationJobDetails }): React.JSX.Element => {
  const { t } = useTranslation('msp/settings');
  return (
    <SettingsSection
      title={t('importExport.migration.detail.rejected', { defaultValue: 'Package rejected' })}
      description={t('importExport.migration.detail.rejectedDescription', { defaultValue: 'The inspection found problems in this package.' })}
    >
      <Alert variant="destructive">
        <AlertDescription>
          {t('importExport.migration.detail.rejectedBody', { defaultValue: 'This package was rejected during inspection; nothing was staged and nothing will be imported from it. Fix the package in the source system and upload a new one.' })}
        </AlertDescription>
      </Alert>
      <DiagnosticsList details={details} />
      <ConversionNotes details={details} />
      {/* The persisted summary repeats the diagnostics in the validator’s language. */}
      {details.failureDiagnostics.length === 0 && details.error && (
        <SettingsPart title={t('importExport.migration.detail.rejectionDetails', { defaultValue: 'Rejection details' })}>
          <p className="whitespace-pre-wrap break-words text-sm text-muted-foreground">{details.error}</p>
        </SettingsPart>
      )}
    </SettingsSection>
  );
};

export default MigrationJobDetail;
