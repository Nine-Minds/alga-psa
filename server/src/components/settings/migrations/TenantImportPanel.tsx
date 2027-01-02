'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Button } from '@alga-psa/ui/components/Button';
import { Checkbox } from '@alga-psa/ui/components/Checkbox';
import { ConfirmationDialog } from '@alga-psa/ui/components/ConfirmationDialog';
import { SettingsPart, SettingsRow, SettingsSection } from '@alga-psa/ui/components/SettingsSection';
import Spinner from '@alga-psa/ui/components/Spinner';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@alga-psa/ui/components/Table';
import { formatCurrencyFromMinorUnits } from '@alga-psa/core/formatters';
import { cancelMigrationJob } from '@/lib/migrations/migrationActions';
import {
  confirmTenantImport, getTenantImport, recheckTenantImport, resumeTenantImport, startTenantImport,
  type TenantImportResult, type TenantImportView,
} from '@/lib/migrations/tenantImportActions';
import { MIGRATION_PHASE_ORDER, type MigrationJobDetails, type NamedRecords, type TenantImportReplacements, type TenantImportReport, type TenantImportReview, type TenantImportStop, type TransferGap } from '@/lib/migrations/types';
import { TENANT_IMPORT_CHANGED } from './TenantImportBanner';
import {
  exportExclusionDetailMessage, formatMigrationCount, formatMigrationTimestamp, migrationFailureMessage,
  tenantImportAreaLabel, tenantImportBlockerMessage, tenantImportErrorMessage, tenantImportFailureMessage, tenantImportStopMessage,
} from './migrationUi';

const FAILED = { ok: false, code: 'FAILED' } as const;

interface TenantImportPanelProps {
  details: MigrationJobDetails;
  onStateChanged: () => Promise<void> | void;
}

/**
 * A full import of another workspace into this one, from its review to the admin's
 * confirmation. Every state says what is true now and what to do next; the parent polls.
 */
const TenantImportPanel = ({ details, onStateChanged }: TenantImportPanelProps): React.JSX.Element => {
  const { t, i18n } = useTranslation('msp/settings');
  const [view, setView] = useState<TenantImportView | null>(null);
  const [error, setError] = useState<Extract<TenantImportResult, { ok: false }> | null>(null);
  const [busy, setBusy] = useState(false);
  // The review fingerprint each agreement was given for.
  const [acceptedFor, setAcceptedFor] = useState<string | null>(null);
  const [replacingFor, setReplacingFor] = useState<string | null>(null);
  const [asking, setAsking] = useState<'start' | 'pause' | null>(null);
  const { migrationJobId, updatedAt } = details;
  const stage = details.tenantImport;

  useEffect(() => {
    let current = true;
    getTenantImport(migrationJobId).then(next => { if (current) setView(next); }, () => { if (current) setError(FAILED); });
    return () => { current = false; };
  }, [migrationJobId, updatedAt, stage]);

  // What was agreed to is the review that was on the screen, not the next one.
  // Derived rather than reset in an effect, which left one render where a changed
  // list was shown with Start still enabled.
  const fingerprint = view?.review?.fingerprint ?? null;
  const accepted = fingerprint !== null && acceptedFor === fingerprint;
  const replacing = fingerprint !== null && replacingFor === fingerprint;

  const run = useCallback(async (action: () => Promise<TenantImportResult>) => {
    setBusy(true);
    setError(null);
    try {
      const result = await action();
      if (!result.ok) setError(result);
    } catch {
      setError(FAILED);
    } finally {
      setBusy(false);
      setAsking(null);
      window.dispatchEvent(new Event(TENANT_IMPORT_CHANGED));
      await onStateChanged();
    }
  }, [onStateChanged]);

  const group = {
    title: t('importExport.tenantImport.title', { defaultValue: 'Workspace import' }),
    description: t('importExport.tenantImport.description', { defaultValue: 'Read what comes across and what stays behind, start the import, then confirm the result.' }),
  };

  if (!view) {
    return (
      <SettingsSection {...group}>
        {error
          ? <Alert variant="destructive"><AlertDescription>{tenantImportErrorMessage(error, t)}</AlertDescription></Alert>
          : <Spinner size="sm" />}
      </SettingsSection>
    );
  }
  const { review, report, canManage } = view;
  const count = (value: number) => formatMigrationCount(value, i18n.language);
  const when = (value: string | null | undefined) => formatMigrationTimestamp(value, i18n.language);
  const roleName = (role: TenantImportReview['rolesChanging'][number]) => typeof role === 'string' ? role
    : role.side === 'client_portal' ? t('importExport.tenantImport.review.portalRole', { defaultValue: '{{name}} (client portal)', name: role.name })
      : role.name;
  const onHold = review?.blockers.length === 1 && review.blockers[0].code === 'TENANT_SUSPENDED';
  const recheck = canManage && (
    <Button id="tenant-import-recheck-button" variant="outline" disabled={busy} onClick={() => void run(() => recheckTenantImport(migrationJobId))}>
      {t('importExport.tenantImport.actions.recheck', { defaultValue: 'Check again' })}
    </Button>
  );

  return (
    <SettingsSection {...group}>
      <div className="space-y-field" data-testid="tenant-import-panel" data-stage={stage}>
        {error && <Alert variant="destructive"><AlertDescription>{tenantImportErrorMessage(error, t)}</AlertDescription></Alert>}

        {stage === 'checking' && (
          <Progress text={t('importExport.tenantImport.checking', { defaultValue: 'The package is being checked against this workspace. Nothing is imported yet.' })} />
        )}

        {stage === 'failed' && (
          <>
            <Alert variant="destructive">
              <AlertDescription>
                {migrationFailureMessage(details.failureCode, t) ?? t('importExport.migration.failures.unknown', { defaultValue: 'This import could not be prepared.' })}
              </AlertDescription>
            </Alert>
            {recheck && <SettingsRow>{recheck}</SettingsRow>}
          </>
        )}

        {stage === 'blocked' && review && (
          <>
            {onHold ? (
              // Nothing is wrong with the package: it waits for the tenant.
              <Alert variant="warning"><AlertDescription>{tenantImportBlockerMessage(review.blockers[0], t)}</AlertDescription></Alert>
            ) : (
              <Section title={t('importExport.tenantImport.blocked.title', { defaultValue: 'This package cannot be imported' })}
                text={t('importExport.tenantImport.blocked.description', { defaultValue: 'Nothing was imported and this workspace is unchanged.' })}>
                <ul className="list-disc space-y-fact pl-indent text-sm">
                  {[...new Set(review.blockers.map(blocker => tenantImportBlockerMessage(blocker, t)))].map(message => <li key={message}>{message}</li>)}
                </ul>
              </Section>
            )}
            {recheck && <SettingsRow>{recheck}</SettingsRow>}
          </>
        )}

        {stage === 'not_fresh' && review && (
          <>
            <Section title={t('importExport.tenantImport.notFresh.title', { defaultValue: 'This workspace already has work of its own' })}
              text={t('importExport.tenantImport.notFresh.description', { defaultValue: 'A full import goes into a new workspace. Users, teams, clients, contacts and services made during setup may stay. Remove what is listed here and check again, or use another new workspace.' })}>
              <RecordsList records={review.found} />
            </Section>
            {recheck && <SettingsRow>{recheck}</SettingsRow>}
          </>
        )}

        {stage === 'review' && review && (
          <>
            {review.replacesChanged && (
              <Alert variant="warning"><AlertDescription>{t('importExport.tenantImport.review.replaces.changed', { defaultValue: 'The import did not start, and nothing was imported. It would now replace other records here than the ones you agreed to. Read the list again.' })}</AlertDescription></Alert>
            )}
            <p className="text-sm text-muted-foreground">
              {t('importExport.tenantImport.review.intro', { defaultValue: 'This package holds a whole workspace, exported {{date}}. Read what it contains and what stays behind, then start the import.', date: when(review.exportedAt) })}
            </p>
            <GapList gaps={review.gaps} title={t('importExport.tenantImport.review.gaps', { defaultValue: 'What will not come across as it was' })} />
            <Counts title={t('importExport.tenantImport.review.counts', { defaultValue: 'What will be imported' })} counts={review.counts} />
            <Section title={t('importExport.tenantImport.review.people', { defaultValue: 'People and access' })}>
              <ul className="list-disc space-y-fact pl-indent text-sm">
                <li>{t('importExport.tenantImport.review.arriving', { defaultValue: 'People who arrive inactive, until you activate them: {{number}}.', number: count(review.people.arriving) })}</li>
                {review.people.matched.length > 0 && (
                  <li>{t('importExport.tenantImport.review.matched', { defaultValue: 'Already have an account here, which stays as it is and takes over their imported work: {{names}}.', names: review.people.matched.join(', ') })}</li>
                )}
                {review.people.activeElsewhere.length > 0 && (
                  <li>{t('importExport.tenantImport.review.activeElsewhere', { defaultValue: 'Still active in another workspace. Deactivate them there before you activate them here: {{names}}.', names: review.people.activeElsewhere.join(', ') })}</li>
                )}
                {review.rolesChanging.length > 0 && (
                  <li>{t('importExport.tenantImport.review.roles', { defaultValue: 'These roles take the permissions they had in the exported workspace, so the access of people who hold them here can change: {{names}}. The Admin role and your own roles only gain permissions.', names: review.rolesChanging.map(roleName).join(', ') })}</li>
                )}
              </ul>
            </Section>
            {review.duplicates.length > 0 && (
              <Section title={t('importExport.tenantImport.review.duplicates', { defaultValue: 'Possible duplicates' })}
                text={t('importExport.tenantImport.review.duplicatesText', { defaultValue: 'These names exist here already. Both records are kept, and nothing is merged.' })}>
                <RecordsList records={review.duplicates} />
              </Section>
            )}
            {review.replaces && <Replacements replaces={review.replaces} />}
            <Section title={t('importExport.tenantImport.review.before', { defaultValue: 'Before you start' })}>
              <ul className="list-disc space-y-fact pl-indent text-sm">
                <li>{t('importExport.tenantImport.review.noUndo', { defaultValue: 'An import cannot be undone. If it stops, you resume it and nothing is imported twice.' })}</li>
                <li>{t('importExport.tenantImport.review.hold', { defaultValue: 'From the start until you confirm the result, this workspace sends no emails and runs no scheduled jobs, API keys or webhooks. Everyone signed in sees a notice.' })}</li>
                <li>{t('importExport.tenantImport.review.ownCompany', { defaultValue: 'The company that owns the exported workspace arrives as an ordinary client. Your own company record stays.' })}</li>
                <li>{t('importExport.export.restore.switchedOff', { defaultValue: 'After an import, people are inactive, workflows are paused and automatic invoicing is off until an administrator turns them on.' })}</li>
                {(review.reminders ?? []).length > 0 && (
                  <li>{t('importExport.tenantImport.review.reminders', { defaultValue: 'Once you confirm the import, these active workflows of this workspace can act on imported records, for example on the day a ticket is due: {{names}}. Pause them first if you do not want that.', names: review.reminders!.join(', ') })}</li>
                )}
              </ul>
            </Section>
            {canManage && (
              <div className="space-y-field">
                {review.gaps.length > 0 && (
                  <Checkbox id="tenant-import-accept-checkbox" checked={accepted} onChange={event => setAcceptedFor((event.target as HTMLInputElement).checked ? fingerprint : null)}
                    label={t('importExport.tenantImport.review.accept', { defaultValue: 'I have read what will not come across as it was, and I accept it. The import will stay marked as partial.' })} />
                )}
                {review.replaces && (
                  <Checkbox id="tenant-import-replace-checkbox" checked={replacing} onChange={event => setReplacingFor((event.target as HTMLInputElement).checked ? fingerprint : null)}
                    label={t('importExport.tenantImport.review.replaces.accept', { defaultValue: 'I agree that the import changes the records listed above. What they hold now cannot be restored.' })} />
                )}
                <SettingsRow>
                  <Button id="tenant-import-start-button" disabled={busy || (review.gaps.length > 0 && !accepted) || (Boolean(review.replaces) && !replacing)} onClick={() => setAsking('start')}>
                    {t('importExport.tenantImport.actions.start', { defaultValue: 'Start the import' })}
                  </Button>
                  {review.replaces && recheck}
                </SettingsRow>
              </div>
            )}
          </>
        )}

        {stage === 'running' && (
          <>
            <Progress text={t('importExport.tenantImport.running', { defaultValue: 'The records are being imported. You can leave this page; the import goes on. Please do not create or change records until it is confirmed.' })} />
            <EntityProgress details={details} />
            {canManage && ['queued', 'applying'].includes(details.state) && (
              <SettingsRow>
                <Button id="tenant-import-pause-button" variant="outline" disabled={busy} onClick={() => setAsking('pause')}>
                  {t('importExport.tenantImport.actions.pause', { defaultValue: 'Pause' })}
                </Button>
              </SettingsRow>
            )}
          </>
        )}

        {stage === 'stopped' && (
          <>
            <Alert variant="warning">
              <AlertDescription>
                {t('importExport.tenantImport.stopped', { defaultValue: 'The import stopped before it was finished. What was imported so far is kept. Resume it: it goes on where it stopped, and nothing is imported twice.' })}
              </AlertDescription>
            </Alert>
            {view.stop && <StopFindings stop={view.stop} />}
            <EntityProgress details={details} />
            {canManage && (
              <SettingsRow>
                <Button id="tenant-import-resume-button" disabled={busy} onClick={() => void run(() => resumeTenantImport(migrationJobId))}>
                  {t('importExport.tenantImport.actions.resume', { defaultValue: 'Resume the import' })}
                </Button>
              </SettingsRow>
            )}
          </>
        )}

        {(stage === 'confirm' || stage === 'partial' || stage === 'complete') && report && (
          <>
            <Alert variant={stage === 'complete' ? 'success' : 'warning'}>
              <AlertDescription>
                {stage === 'confirm'
                  ? t('importExport.tenantImport.confirm.intro', { defaultValue: 'The records in the package were compared with this workspace, and their counts, amounts and links match. Look through the result, then confirm it to open the workspace for normal use.' })
                  : stage === 'partial'
                    ? t('importExport.tenantImport.finished.partial', { defaultValue: 'This workspace was imported in part. What stayed behind or arrived changed is listed below.' })
                    : t('importExport.tenantImport.finished.complete', { defaultValue: 'Everything in the exported workspace was imported. What is still switched off is listed under “What to do next”.' })}
              </AlertDescription>
            </Alert>
            {view.confirmed && (
              <p className="text-sm text-muted-foreground">
                {t('importExport.tenantImport.finished.confirmedBy', { defaultValue: 'Confirmed by {{name}} on {{date}}.', name: view.confirmed.by, date: when(view.confirmed.at) })}
              </p>
            )}
            {stage === 'confirm' && canManage && (
              <SettingsRow>
                <Button id="tenant-import-confirm-button" disabled={busy} onClick={() => void run(() => confirmTenantImport(migrationJobId))}>
                  {t('importExport.tenantImport.actions.confirm', { defaultValue: 'Confirm the import' })}
                </Button>
              </SettingsRow>
            )}
            {stage !== 'confirm' && <NextSteps activeElsewhere={review?.people.activeElsewhere ?? []} arriving={review?.people.arriving ?? 0} gaps={report.gaps} />}
            {report.made.length > 0 && (
              <Section title={t('importExport.tenantImport.confirm.made', { defaultValue: 'Made here while the import ran' })}
                text={t('importExport.tenantImport.confirm.madeText', { defaultValue: 'These records did not come from the package. They are kept.' })}>
                <RecordsList records={report.made} />
              </Section>
            )}
            <Money report={report} />
            <Commerce report={report} />
            <ContractUsage report={report} />
            <ContractTemplates report={report} />
            <MarketplacePricing report={report} />
            <GapList gaps={report.gaps} title={t('importExport.tenantImport.confirm.gaps', { defaultValue: 'What did not come across as it was' })}
              text={view.started ? t('importExport.tenantImport.confirm.acceptedBy', { defaultValue: 'Accepted by {{name}} on {{date}}.', name: view.started.by, date: when(view.started.at) }) : undefined} />
            <Adjustments report={report} />
            <Counts title={t('importExport.tenantImport.confirm.counts', { defaultValue: 'What was imported' })} counts={report.counts} />
            {report.kept.length > 0 && (
              <Section title={t('importExport.tenantImport.confirm.kept', { defaultValue: 'Kept from before the import' })}>
                <RecordsList records={report.kept} />
              </Section>
            )}
          </>
        )}

        <ConfirmationDialog
          id="tenant-import-start-dialog"
          isOpen={asking === 'start'}
          onClose={() => setAsking(null)}
          onConfirm={() => run(() => startTenantImport(migrationJobId, { fingerprint: review?.fingerprint ?? '', acceptGaps: accepted, acceptReplacements: replacing }))}
          isConfirming={busy}
          title={t('importExport.tenantImport.startDialog.title', { defaultValue: 'Import this workspace?' })}
          message={t('importExport.tenantImport.startDialog.message', { defaultValue: 'The records are added to the workspace you are signed in to. This cannot be undone.' })}
          confirmLabel={t('importExport.tenantImport.actions.start', { defaultValue: 'Start the import' })}
          cancelLabel={t('common:actions.cancel', { defaultValue: 'Cancel' })}
        />
        <ConfirmationDialog
          id="tenant-import-pause-dialog"
          isOpen={asking === 'pause'}
          onClose={() => setAsking(null)}
          onConfirm={() => run(async () => { await cancelMigrationJob(migrationJobId); return { ok: true }; })}
          isConfirming={busy}
          title={t('importExport.tenantImport.pauseDialog.title', { defaultValue: 'Pause the import?' })}
          message={t('importExport.tenantImport.pauseDialog.message', { defaultValue: 'It stops after the records it is working on. The workspace stays on hold until you resume and confirm the import.' })}
          confirmLabel={t('importExport.tenantImport.actions.pause', { defaultValue: 'Pause' })}
          cancelLabel={t('common:actions.cancel', { defaultValue: 'Cancel' })}
        />
      </div>
    </SettingsSection>
  );
};

const Progress = ({ text }: { text: string }): React.JSX.Element => (
  <div className="flex items-center gap-toolbar">
    <Spinner size="sm" />
    <p className="text-sm text-muted-foreground">{text}</p>
  </div>
);

const Section = ({ title, text, children }: { title: string; text?: string; children?: React.ReactNode }): React.JSX.Element => (
  <SettingsPart title={title} help={text}>{children}</SettingsPart>
);

const RecordsList = ({ records }: { records: NamedRecords[] }): React.JSX.Element => {
  const { t, i18n } = useTranslation('msp/settings');
  return (
    <ul className="list-disc space-y-fact pl-indent text-sm">
      {records.map(({ area, count, names }) => (
        <li key={area}>
          <span className="font-medium">{tenantImportAreaLabel(area, t)}: {formatMigrationCount(count, i18n.language)}</span>
          {names.length > 0 && <span className="text-muted-foreground"> ({names.join(', ')}{names.length < count ? ', …' : ''})</span>}
        </li>
      ))}
    </ul>
  );
};

/** Every record here that the import writes over, by both names. A product that only gives up a code stands apart. */
const Replacements = ({ replaces: { records, codes } }: { replaces: TenantImportReplacements }): React.JSX.Element => {
  const { t, i18n } = useTranslation('msp/settings');
  const count = (list: readonly unknown[]) => formatMigrationCount(list.length, i18n.language);
  const of = (entity: TenantImportReplacements['records'][number]['entity']) => records.filter(record => record.entity === entity);
  const [products, vendors, locations, offers] = [of('services'), of('suppliers'), of('inventory_locations'), of('marketplace_supplier_offers')];
  const priced = products.filter(product => product.pricing);
  const becomes = ({ name: here, incoming, code, value }: TenantImportReplacements['records'][number]) =>
    code === 'sku' ? t('importExport.tenantImport.review.replaces.bySku', { defaultValue: '“{{here}}” becomes “{{incoming}}” (same SKU: {{value}})', here, incoming, value })
      : code === 'barcode' ? t('importExport.tenantImport.review.replaces.byBarcode', { defaultValue: '“{{here}}” becomes “{{incoming}}” (same barcode: {{value}})', here, incoming, value })
        : t('importExport.tenantImport.review.replaces.byName', { defaultValue: '“{{here}}” becomes “{{incoming}}”', here, incoming });
  const groups: Array<[string, string[]]> = [
    [t('importExport.tenantImport.review.replaces.products', { defaultValue: 'Products: {{number}}. Their prices, vendor prices, stock settings and kit components are replaced too.', number: count(products) }), products.map(becomes)],
    [t('importExport.tenantImport.review.replaces.pricing', { defaultValue: 'Products that also take the marketplace pricing of the package: {{number}}. Their own pricing rules are switched off and their own supplier offers unlinked.', number: count(priced) }), priced.map(({ name }) => name)],
    [t('importExport.tenantImport.review.replaces.vendors', { defaultValue: 'Vendors: {{number}}. Their contact details, payment terms, account number and notes are replaced.', number: count(vendors) }), vendors.map(becomes)],
    [t('importExport.tenantImport.review.replaces.locations', { defaultValue: 'Stock locations: {{number}}. Their type, address and assignment are replaced, and whether they are active or the default.', number: count(locations) }), locations.map(becomes)],
    [t('importExport.tenantImport.review.replaces.offers', { defaultValue: 'Marketplace supplier offers: {{number}}. The package has the same ones, so these take over its values, product and costs. Other costs entered here no longer count. An offer from a price list cannot be kept as it is.', number: count(offers) }), offers.map(becomes)],
    [t('importExport.tenantImport.review.replaces.codes', { defaultValue: 'Products that only lose a SKU or barcode: {{number}}. A product in the package has the same one. Nothing else about them changes.', number: count(codes) }), codes.map(({ name: here, incoming, code, value }) => code === 'sku'
      ? t('importExport.tenantImport.review.replaces.losesSku', { defaultValue: '“{{here}}” loses the SKU {{value}} to “{{incoming}}”', here, incoming, value })
      : t('importExport.tenantImport.review.replaces.losesBarcode', { defaultValue: '“{{here}}” loses the barcode {{value}} to “{{incoming}}”', here, incoming, value }))],
  ];
  return (
    <Section title={t('importExport.tenantImport.review.replaces.title', { defaultValue: 'Records here that the import replaces or changes' })}
      text={t('importExport.tenantImport.review.replaces.text', { defaultValue: 'A workspace can have only one product with a SKU or barcode, and one vendor or stock location with a name. A record that becomes the one in the package takes over all its fields, also the empty ones.' })}>
      <Alert variant="warning">
        <AlertDescription>
          <div className="space-y-field" data-testid="tenant-import-replaces">
            {groups.filter(([, lines]) => lines.length > 0).map(([label, lines]) => (
              <div key={label}>
                <p className="font-medium">{label}</p>
                <ul className="mt-help max-h-64 list-disc space-y-fact overflow-y-auto break-words pl-indent">
                  {lines.map((line, index) => <li key={index}>{line}</li>)}
                </ul>
              </div>
            ))}
          </div>
        </AlertDescription>
      </Alert>
      {(records.length > offers.length || codes.length > 0) && <p className="text-sm text-muted-foreground">{t('importExport.tenantImport.review.replaces.keep', { defaultValue: 'To keep a record as it is, rename the vendor or stock location, or change the SKU and barcode of the product or delete it. Then select “Check again”. Deactivating a record is not enough.' })}</p>}
    </Section>
  );
};

const Counts = ({ title, counts }: { title: string; counts: Record<string, number> }): React.JSX.Element => {
  const { t, i18n } = useTranslation('msp/settings');
  const entries = Object.entries(counts).filter(([entity, count]) => count > 0 && entity !== 'attachment_links').sort(([, left], [, right]) => right - left);
  return (
    <Section title={title}>
      <ul className="grid grid-cols-1 gap-x-block gap-y-fact text-sm sm:grid-cols-2">
        {entries.map(([entity, count]) => (
          <li key={entity} className="flex justify-between gap-toolbar">
            <span className="text-muted-foreground">{tenantImportAreaLabel(entity, t)}</span>
            <span className="font-medium text-foreground">{formatMigrationCount(count, i18n.language)}</span>
          </li>
        ))}
      </ul>
    </Section>
  );
};

/** Every omission, never a sample. Money stands apart, because it decides what is billed later. */
const GapList = ({ gaps, title, text }: { gaps: TransferGap[]; title: string; text?: string }): React.JSX.Element | null => {
  const { t } = useTranslation('msp/settings');
  if (!gaps.length) return null;
  const groups = [
    ['money', t('importExport.tenantImport.gaps.money', { defaultValue: 'Billing and money: check these before you send the next invoice' })],
    ['changed', t('importExport.tenantImport.gaps.changed', { defaultValue: 'Arrives cancelled, paused or switched off: set these up again before anyone relies on them' })],
    ['files', t('importExport.tenantImport.gaps.files', { defaultValue: 'Files' })],
    ['records', t('importExport.tenantImport.gaps.records', { defaultValue: 'Other records and details' })],
    ['unknown', t('importExport.tenantImport.gaps.unknown', { defaultValue: 'Also stated by the package, in its own words' })],
  ] as const;
  return (
    <Section title={title} text={text}>
      {groups.map(([category, label]) => {
        const items = gaps.filter(gap => gap.category === category);
        if (!items.length) return null;
        const list = (
          <>
            <p className="font-medium">{label}</p>
            <ul className="mt-help list-disc space-y-fact pl-indent">
              {items.map((gap, index) => (
                <li key={index}>
                  {category === 'unknown' ? gap.detail : exportExclusionDetailMessage(gap, t)}
                  {gap.names && gap.names.length > 0 && (
                    <div className="mt-help max-h-48 overflow-y-auto break-words text-muted-foreground">{gap.names.join(', ')}</div>
                  )}
                </li>
              ))}
            </ul>
          </>
        );
        return category === 'money'
          ? <Alert key={category} variant="warning"><AlertDescription>{list}</AlertDescription></Alert>
          : <div key={category} className="text-sm">{list}</div>;
      })}
    </Section>
  );
};

const EntityProgress = ({ details }: { details: MigrationJobDetails }): React.JSX.Element | null => {
  const { t, i18n } = useTranslation('msp/settings');
  const rows = MIGRATION_PHASE_ORDER.flatMap(entity => {
    const progress = details.entityCounts[entity];
    return progress && progress.plannedCount > 0 ? [{ entity, progress }] : [];
  });
  if (!rows.length) return null;
  return (
    <div className="max-h-96 overflow-auto rounded-md border border-border">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>{t('importExport.tenantImport.progress.records', { defaultValue: 'Records' })}</TableHead>
            <TableHead className="text-right">{t('importExport.tenantImport.progress.done', { defaultValue: 'Done' })}</TableHead>
            <TableHead className="text-right">{t('importExport.tenantImport.progress.total', { defaultValue: 'In the package' })}</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map(({ entity, progress }) => (
            <TableRow key={entity}>
              <TableCell>{tenantImportAreaLabel(entity, t)}</TableCell>
              {/* A record that was there from the attempt before counts as done. */}
              <TableCell className="text-right tabular-nums">{formatMigrationCount(progress.appliedCount + progress.skippedCount, i18n.language)}</TableCell>
              <TableCell className="text-right tabular-nums">{formatMigrationCount(progress.plannedCount, i18n.language)}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
};

/** Why it stopped, how many records of each type are still missing, and the first of them by name. */
const StopFindings = ({ stop }: { stop: TenantImportStop }): React.JSX.Element => {
  const { t, i18n } = useTranslation('msp/settings');
  const message = tenantImportStopMessage(stop, t);
  // The types whose records are named come first: those hold the cause.
  const types = [...new Set([...stop.records.map(record => record.entity), ...Object.keys(stop.failed)])];
  const technical = [stop.detail, ...stop.records.map(record => `${tenantImportAreaLabel(record.entity, t)} – ${record.name}: ${record.detail}`)].filter(Boolean);
  return (
    <>
      {message && <p className="text-sm text-foreground">{message}</p>}
      {stop.blockers.length > 0 && (
        <ul className="list-disc space-y-fact pl-indent text-sm">
          {[...new Set(stop.blockers.map(blocker => tenantImportBlockerMessage(blocker, t)))].map(text => <li key={text}>{text}</li>)}
        </ul>
      )}
      {types.length > 0 && (
        <Section title={t('importExport.tenantImport.failures.title', { defaultValue: 'Records not imported yet' })}>
          <ul className="list-disc space-y-fact pl-indent text-sm" data-testid="tenant-import-failures">
            {types.map(entity => {
              const named = stop.records.filter(record => record.entity === entity);
              const more = (stop.failed[entity] ?? named.length) - named.length;
              return (
                <li key={entity}>
                  <span className="font-medium">{tenantImportAreaLabel(entity, t)}: {formatMigrationCount(stop.failed[entity] ?? named.length, i18n.language)}</span>
                  {named.length > 0 && (
                    <ul className="mt-help list-disc space-y-fact break-words pl-indent text-muted-foreground">
                      {named.map((record, index) => <li key={index}>{record.name}: {tenantImportFailureMessage(record, t)}</li>)}
                      {more > 0 && <li>{t('importExport.tenantImport.failures.more', { defaultValue: 'Not named here: {{number}}', number: formatMigrationCount(more, i18n.language) })}</li>}
                    </ul>
                  )}
                </li>
              );
            })}
          </ul>
        </Section>
      )}
      {technical.length > 0 && (
        <details className="text-sm text-muted-foreground">
          <summary className="cursor-pointer">{t('importExport.tenantImport.stop.technical', { defaultValue: 'Technical details for support' })}</summary>
          <ul className="mt-help space-y-fact break-words" lang="en">
            {technical.map((line, index) => <li key={index}>{line}</li>)}
          </ul>
        </details>
      )}
    </>
  );
};

const AmountsByCurrency = ({ amounts, columns }: { amounts: Record<string, Record<string, string>>; columns: ReadonlyArray<readonly [string, string]> }): React.JSX.Element => {
  const { t, i18n } = useTranslation('msp/settings');
  return (
    <div className="overflow-x-auto rounded-md border border-border">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>{t('importExport.tenantImport.money.currency', { defaultValue: 'Currency' })}</TableHead>
            {columns.map(([column, label]) => <TableHead key={column} className="text-right">{label}</TableHead>)}
          </TableRow>
        </TableHeader>
        <TableBody>
          {Object.entries(amounts).map(([currency, totals]) => (
            <TableRow key={currency}>
              <TableCell>{currency}</TableCell>
              {columns.map(([column]) => (
                <TableCell key={column} className="text-right tabular-nums">{formatCurrencyFromMinorUnits(Number(totals[column]), i18n.language, currency)}</TableCell>
              ))}
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
};

const Money = ({ report }: { report: TenantImportReport }): React.JSX.Element | null => {
  const { t } = useTranslation('msp/settings');
  if (!Object.keys(report.currencies).length) return null;
  return (
    <Section title={t('importExport.tenantImport.money.title', { defaultValue: 'Invoice totals, equal to the package' })}>
      <AmountsByCurrency amounts={report.currencies} columns={[
        ['total', t('importExport.tenantImport.money.total', { defaultValue: 'Invoiced' })],
        ['tax', t('importExport.tenantImport.money.tax', { defaultValue: 'Of which tax' })],
        ['paid', t('importExport.tenantImport.money.paid', { defaultValue: 'Paid' })],
        ['appliedCredit', t('importExport.tenantImport.money.credit', { defaultValue: 'Credit applied' })],
        ['outstanding', t('importExport.tenantImport.money.outstanding', { defaultValue: 'Outstanding' })],
      ]} />
    </Section>
  );
};

/** What stock, orders, vendor bills and materials add up to. A level its own history does not explain is copied and said. */
const Commerce = ({ report }: { report: TenantImportReport }): React.JSX.Element | null => {
  const { t, i18n } = useTranslation('msp/settings');
  if (!report.commerce) return null;
  const { stock, money } = report.commerce, off = stock.levelsOffLedger.restored;
  const quantity = (value: string) => formatMigrationCount(Number(value), i18n.language);
  const stocked = [stock.onHand, stock.reserved, stock.held].some(value => value !== '0');
  if (!stocked && !off && !Object.keys(money).length) return null;
  return (
    <Section title={t('importExport.tenantImport.commerce.title', { defaultValue: 'Stock, orders and materials, equal to the package' })}>
      {stocked && (
        <p className="text-sm">{t('importExport.tenantImport.commerce.stock', { defaultValue: 'Items in stock: {{onHand}}. Reserved for orders: {{reserved}}. Set aside: {{held}}.',
          onHand: quantity(stock.onHand), reserved: quantity(stock.reserved), held: quantity(stock.held) })}</p>
      )}
      {off > 0 && (
        <p className="text-sm">{t('importExport.tenantImport.commerce.levelsOff', {
          defaultValue: 'Stock quantities that did not match their movement history in the exported workspace: {{number}}. They were copied as they were. To correct them, open Inventory > Stock and select “Rebuild stock caches”.',
          number: formatMigrationCount(off, i18n.language) })}</p>
      )}
      {Object.keys(money).length > 0 && (
        <AmountsByCurrency amounts={money} columns={[
          ['ordered', t('importExport.tenantImport.commerce.ordered', { defaultValue: 'Purchase orders' })],
          ['received', t('importExport.tenantImport.commerce.received', { defaultValue: 'Of which received' })],
          ['landedCosts', t('importExport.tenantImport.commerce.landedCosts', { defaultValue: 'Freight and other costs' })],
          ['billed', t('importExport.tenantImport.commerce.billed', { defaultValue: 'Vendor bills' })],
          ['sold', t('importExport.tenantImport.commerce.sold', { defaultValue: 'Sales orders' })],
          ['soldInvoiced', t('importExport.tenantImport.commerce.soldInvoiced', { defaultValue: 'Of which invoiced' })],
          ['materialsBilled', t('importExport.tenantImport.commerce.materialsBilled', { defaultValue: 'Materials billed' })],
          ['materialsUnbilled', t('importExport.tenantImport.commerce.materialsUnbilled', { defaultValue: 'Materials not billed' })],
        ]} />
      )}
    </Section>
  );
};

/** Hours, usage and discounts of contracts. A bucket period its own entries do not explain is copied and said. */
const ContractUsage = ({ report }: { report: TenantImportReport }): React.JSX.Element | null => {
  const { t, i18n } = useTranslation('msp/settings');
  if (!report.contractUsage) return null;
  const { buckets, prepaid, usage, discounts } = report.contractUsage;
  const count = (value: string | number) => formatMigrationCount(Number(value), i18n.language);
  const hours = (minutes: string) => formatMigrationCount(Math.round(Number(minutes) / 0.6) / 100, i18n.language);
  const some = (...values: Array<string | number>) => values.some(value => Number(value) !== 0);
  const lines = [
    some(buckets.used, buckets.overage, buckets.rolledOver) && t('importExport.tenantImport.contractUsage.buckets', { defaultValue: 'Bucket hours in all periods: {{used}} used, {{overage}} overage, {{rolledOver}} rolled over.',
      used: hours(buckets.used), overage: hours(buckets.overage), rolledOver: hours(buckets.rolledOver) }),
    some(buckets.periodsOffHistory) && t('importExport.tenantImport.contractUsage.bucketsOff', {
      defaultValue: 'Bucket periods that did not match their time and usage entries in the exported workspace: {{number}}. Past periods stay as they were copied. The current period is recalculated from its entries every night.',
      number: count(buckets.periodsOffHistory) }),
    some(prepaid.purchased, prepaid.remaining, prepaid.scheduled) && t('importExport.tenantImport.contractUsage.prepaid', { defaultValue: 'Prepaid hours: {{purchased}} purchased, {{remaining}} left. Blocks waiting to be purchased: {{scheduled}}.',
      purchased: hours(prepaid.purchased), remaining: hours(prepaid.remaining), scheduled: count(prepaid.scheduled) }),
    some(usage.recorded, usage.billed) && t('importExport.tenantImport.contractUsage.usage', { defaultValue: 'Usage totals: {{recorded}} not billed yet, {{billed}} billed.',
      recorded: count(usage.recorded), billed: count(usage.billed) }),
    some(discounts) && t('importExport.tenantImport.contractUsage.discounts', { defaultValue: 'Discounts: {{number}}.', number: count(discounts) }),
  ].filter(line => line !== false);
  if (!lines.length) return null;
  return (
    <Section title={t('importExport.tenantImport.contractUsage.title', { defaultValue: 'Included and prepaid hours, usage and discounts, equal to the package' })}>
      {lines.map(line => <p key={line} className="text-sm">{line}</p>)}
    </Section>
  );
};

/** What new contracts can be made from. What is incomplete came that way, and is said because it stops a new contract. */
const ContractTemplates = ({ report }: { report: TenantImportReport }): React.JSX.Element | null => {
  const { t, i18n } = useTranslation('msp/settings');
  if (!report.contractTemplates) return null;
  const { templates, presets, contracts, incompleteCurrencies, brokenDiscounts } = report.contractTemplates;
  const count = (value = 0) => formatMigrationCount(value, i18n.language);
  const total = Object.values(templates).reduce((sum, number) => sum + number, 0);
  return (
    <Section title={t('importExport.tenantImport.contractTemplates.title', { defaultValue: 'Contract templates and presets' })}>
      {total > 0 && (
        <p className="text-sm">{t('importExport.tenantImport.contractTemplates.templates', { defaultValue: 'Contract templates: {{total}} ({{published}} published, {{draft}} draft, {{archived}} archived).',
          total: count(total), published: count(templates.published), draft: count(templates.draft), archived: count(templates.archived) })}</p>
      )}
      {presets > 0 && <p className="text-sm">{t('importExport.tenantImport.contractTemplates.presets', { defaultValue: 'Contract line presets: {{number}}.', number: count(presets) })}</p>}
      {contracts > 0 && (
        <p className="text-sm">{t('importExport.tenantImport.contractTemplates.contracts', { defaultValue: 'Client contracts linked to the template they were made from: {{number}}.', number: count(contracts) })}</p>
      )}
      {incompleteCurrencies > 0 && (
        <p className="text-sm">{t('importExport.tenantImport.contractTemplates.currencies', {
          defaultValue: 'Further currencies of templates that lack an amount a new contract needs, as in the exported workspace: {{number}}. Complete the prices in the template before you use that currency.',
          number: count(incompleteCurrencies) })}</p>
      )}
      {brokenDiscounts > 0 && (
        <p className="text-sm">{t('importExport.tenantImport.contractTemplates.discounts', {
          defaultValue: 'Default discounts for a line or service that was deleted in the exported workspace: {{number}}. Correct them in the template before you make a contract from it.',
          number: count(brokenDiscounts) })}</p>
      )}
    </Section>
  );
};

/** Pricing rules of the marketplace. The ones that need a provider wait for it, and are named so that an admin can set them again. */
const MarketplacePricing = ({ report }: { report: TenantImportReport }): React.JSX.Element | null => {
  const { t, i18n } = useTranslation('msp/settings');
  if (!report.marketplacePricing) return null;
  const { policies, assignments, quantityLinks, waitsFor, calculations, publications, invoices, disagreements } = report.marketplacePricing;
  const count = (value = 0) => formatMigrationCount(value, i18n.language);
  const lines = [
    (policies.active || policies.archived) && t('importExport.tenantImport.marketplacePricing.policies', { defaultValue: 'Pricing policies: {{active}} active, {{archived}} archived.', active: count(policies.active), archived: count(policies.archived) }),
    (assignments.on || assignments.held) && t('importExport.tenantImport.marketplacePricing.assignments', { defaultValue: 'Pricing rules of products and contracts: {{on}} active, {{held}} waiting for a provider.', on: count(assignments.on), held: count(assignments.held) }),
    (quantityLinks.on || quantityLinks.held) && t('importExport.tenantImport.marketplacePricing.quantityLinks', { defaultValue: 'Quantity links of contracts: {{on}} active, {{held}} waiting for a provider.', on: count(quantityLinks.on), held: count(quantityLinks.held) }),
    waitsFor.count && t('importExport.tenantImport.marketplacePricing.waitsFor', {
      defaultValue: 'Rules that wait for a provider arrived switched off, because they need its offers or subscriptions: {{names}}. After you connect the provider here, set the offer or subscription again on the product or contract item.',
      names: `${waitsFor.names.join(', ')}${waitsFor.names.length < waitsFor.count ? ', …' : ''}` }),
    (calculations || publications || invoices) && t('importExport.tenantImport.marketplacePricing.history', { defaultValue: 'Price calculations: {{calculations}}. Published prices: {{publications}}. Invoices with their costs and margins: {{invoices}}.',
      calculations: count(calculations), publications: count(publications), invoices: count(invoices) }),
    disagreements && t('importExport.tenantImport.marketplacePricing.disagreements', { defaultValue: 'Marketplace records that contradicted each other in the exported workspace: {{number}}. They were copied as they were.', number: count(disagreements) }),
  ].filter((line): line is string => typeof line === 'string');
  if (!lines.length) return null;
  return (
    <Section title={t('importExport.tenantImport.marketplacePricing.title', { defaultValue: 'Marketplace pricing' })}>
      {lines.map(line => <p key={line} className="text-sm">{line}</p>)}
    </Section>
  );
};

/** What the import had to change to fit beside what was here. */
const Adjustments = ({ report }: { report: TenantImportReport }): React.JSX.Element | null => {
  const { t } = useTranslation('msp/settings');
  const { CLIENT_RENAMED = [], CONTACT_EMAIL_TAKEN = [], TICKET_RENUMBERED = [], PROJECT_RENUMBERED = [], ASSET_PREFIX_TAKEN = [], FOLDER_LEFT_OUT = [], TIME_SHEET_KEPT = [], PRODUCT_PRICING_REPLACED = [], OFFER_COSTS_REPLACED = [], SET_ASIDE = [] } = report.adjustments;
  if (![CLIENT_RENAMED, CONTACT_EMAIL_TAKEN, TICKET_RENUMBERED, PROJECT_RENUMBERED, ASSET_PREFIX_TAKEN, FOLDER_LEFT_OUT, TIME_SHEET_KEPT, PRODUCT_PRICING_REPLACED, OFFER_COSTS_REPLACED, SET_ASIDE].some(list => list.length)) return null;
  const versions = SET_ASIDE.filter(subject => subject === 'workflow_versions').length, rates = SET_ASIDE.filter(subject => subject === 'labor_cost_rates').length;
  const access = SET_ASIDE.length - versions - rates;
  return (
    <Section title={t('importExport.tenantImport.adjustments.title', { defaultValue: 'Changed to fit this workspace' })}>
      <ul className="list-disc space-y-fact pl-indent text-sm">
        {CLIENT_RENAMED.length > 0 && (
          <li>{t('importExport.tenantImport.adjustments.clients', { defaultValue: 'Clients whose name is taken here were imported with “(imported)” after it: {{names}}.', names: CLIENT_RENAMED.join(', ') })}</li>
        )}
        {CONTACT_EMAIL_TAKEN.length > 0 && (
          <li>{t('importExport.tenantImport.adjustments.emails', { defaultValue: 'Contact emails that another contact here already uses were left off the imported contact: {{names}}.', names: CONTACT_EMAIL_TAKEN.join(', ') })}</li>
        )}
        {TICKET_RENUMBERED.length > 0 && (
          <li>{t('importExport.tenantImport.adjustments.tickets', { defaultValue: 'Tickets whose number is taken here got a free one: {{names}}.', names: TICKET_RENUMBERED.join(', ') })}</li>
        )}
        {PROJECT_RENUMBERED.length > 0 && (
          <li>{t('importExport.tenantImport.adjustments.projects', { defaultValue: 'Projects whose number is taken here got a free one: {{names}}.', names: PROJECT_RENUMBERED.join(', ') })}</li>
        )}
        {ASSET_PREFIX_TAKEN.length > 0 && (
          <li>{t('importExport.tenantImport.adjustments.assetPrefixes', { defaultValue: 'Asset prefixes that another client here already uses were left off the imported client: {{names}}.', names: ASSET_PREFIX_TAKEN.join(', ') })}</li>
        )}
        {FOLDER_LEFT_OUT.length > 0 && (
          <li>{t('importExport.tenantImport.adjustments.folders', { defaultValue: 'Document folders whose record is not in the package were left out ({{number}}): {{names}}.', number: FOLDER_LEFT_OUT.length, names: [...new Set(FOLDER_LEFT_OUT)].join(', ') })}</li>
        )}
        {TIME_SHEET_KEPT.length > 0 && (
          <li>{t('importExport.tenantImport.adjustments.timeSheets', { defaultValue: 'Time sheets that were here already keep their own status, which differs from the one in the package: {{names}}.', names: TIME_SHEET_KEPT.join(', ') })}</li>
        )}
        {PRODUCT_PRICING_REPLACED.length > 0 && (
          <li>{t('importExport.tenantImport.adjustments.productPricing', { defaultValue: 'Products that were here already take the marketplace pricing of the package. Their own pricing rules were switched off and their own supplier offers unlinked: {{names}}.', names: [...new Set(PRODUCT_PRICING_REPLACED)].join(', ') })}</li>
        )}
        {OFFER_COSTS_REPLACED.length > 0 && (
          <li>{t('importExport.tenantImport.adjustments.offerCosts', { defaultValue: 'Supplier offers that were here already take the costs of the package. Other costs entered here no longer count: {{names}}.', names: [...new Set(OFFER_COSTS_REPLACED)].join(', ') })}</li>
        )}
        {access > 0 && (
          <li>{t('importExport.tenantImport.adjustments.access', { defaultValue: 'Permissions and role assignments that do not apply here, or would have changed an existing account, were not taken over: {{number}}.', number: access })}</li>
        )}
        {versions > 0 && (
          <li>{t('importExport.tenantImport.adjustments.workflowVersions', { defaultValue: 'Versions of workflows that are already here were left out, because the workflows here keep their own: {{number}}.', number: versions })}</li>
        )}
        {rates > 0 && (
          <li>{t('importExport.tenantImport.adjustments.costRates', { defaultValue: 'Labor cost rates of people who already have their own here were left out: {{number}}.', number: rates })}</li>
        )}
      </ul>
    </Section>
  );
};

const NextSteps = ({ arriving, activeElsewhere, gaps }: { arriving: number; activeElsewhere: string[]; gaps: TransferGap[] }): React.JSX.Element => {
  const { t, i18n } = useTranslation('msp/settings');
  const pausedClocks = gaps.reduce((sum, gap) => sum + (gap.code === 'ARRIVES_PAUSED' ? gap.count ?? 0 : 0), 0);
  const link = (id: string, href: string, label: string) => (
    <Link id={id} href={href} className="font-medium text-primary-500 underline-offset-4 hover:underline">{label}</Link>
  );
  return (
    <Section title={t('importExport.tenantImport.next.title', { defaultValue: 'What to do next' })}>
      <ul className="list-disc space-y-fact pl-indent text-sm">
        {arriving > 0 && (
          <li>
            {link('tenant-import-next-users-link', '/msp/settings/users', t('importExport.tenantImport.next.users', { defaultValue: 'Activate the people you need' }))}
            {' '}{t('importExport.tenantImport.next.usersText', { defaultValue: '({{number}} arrived inactive; an active user takes a license)', number: formatMigrationCount(arriving, i18n.language) })}
            {activeElsewhere.length > 0 && ` ${t('importExport.tenantImport.next.usersElsewhere', { defaultValue: 'First deactivate these in their other workspace: {{names}}.', names: activeElsewhere.join(', ') })}`}
          </li>
        )}
        <li>{link('tenant-import-next-integrations-link', '/msp/settings/integrations', t('importExport.tenantImport.next.integrations', { defaultValue: 'Connect email, calendar and other integrations again' }))}</li>
        <li>{link('tenant-import-next-workflows-link', '/msp/workflow-control', t('importExport.tenantImport.next.workflows', { defaultValue: 'Review the imported workflows and resume the ones you need' }))}</li>
        <li>{link('tenant-import-next-billing-link', '/msp/billing', t('importExport.tenantImport.next.billing', { defaultValue: 'Check billing, then turn automatic invoicing back on for each client' }))}</li>
        {gaps.some(gap => ['ARRIVES_UNSCHEDULED', 'ARRIVES_CANCELLED', 'ARRIVES_ENDED'].includes(gap.code ?? '')) && (
          <li>{link('tenant-import-next-schedule-link', '/msp/schedule', t('importExport.tenantImport.next.schedule', { defaultValue: 'Plan upcoming calendar entries, appointments and meetings again' }))}</li>
        )}
        {gaps.some(gap => gap.code === 'ARRIVES_OFF') && (
          <li>{t('importExport.tenantImport.next.rules', { defaultValue: 'Switch on the checklist, asset maintenance and time period rules you need' })}</li>
        )}
        {pausedClocks > 0 && (
          <li>{t('importExport.tenantImport.next.clocks', {
            defaultValue: 'Check the tickets whose SLA clock arrived paused ({{number}}). A clock runs again when its ticket is moved to a status that does not pause the SLA, or when the ticket stops waiting for the client, as long as nothing else keeps it paused',
            number: formatMigrationCount(pausedClocks, i18n.language) })}</li>
        )}
      </ul>
    </Section>
  );
};

export default TenantImportPanel;
