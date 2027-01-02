'use client';

import { MigrationRecordTypePicker } from './MigrationRecordTypePicker';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Badge } from '@alga-psa/ui/components/Badge';
import { Button } from '@alga-psa/ui/components/Button';
import { Checkbox } from '@alga-psa/ui/components/Checkbox';
import { SettingsField, SettingsPart, SettingsRow, SettingsSection } from '@alga-psa/ui/components/SettingsSection';
import Spinner from '@alga-psa/ui/components/Spinner';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@alga-psa/ui/components/Table';
import { DatePicker } from '@alga-psa/ui/components/DatePicker';
import { dateFromString, dateToString } from '@alga-psa/ui/lib/dateInput';
import type {
  MigrationJobDetails,
  MigrationPullFeedStatus,
  MigrationPullProgress,
} from '@/lib/migrations/types';
import { storedFeedPartGaps } from '@alga-psa/jobs/lib/migrations/pullPartLedger';
import { pullBlockingBreaches } from '@alga-psa/jobs/lib/migrations/pullReview';
import {
  recordTypeLabel,
  formatMigrationSince,
  formatMigrationTimestamp,
  isMigrationPullStage,
  migrationFailureMessage,
  migrationUploadErrorCopy,
  type MigrationDisplayError,
  migrationDisplayErrorMessage,
} from './migrationUi';

/**
 * The pull section of a job page: what the source holds, what the operator
 * chose, what has been copied, and the four things they can do about it.
 *
 * It stays after the pull as the record of what was copied, with which options
 * and when (FR12/FR27) — the counts are not a progress bar that disappears.
 *
 * Every action goes to `/api/migrations/<jobId>/pull`, which answers with a
 * *code*; the copy for it comes from the same map the upload dialog uses, so no
 * server sentence is ever rendered and a production build cannot turn a
 * refusal into a blank line.
 */

interface MigrationPullPanelProps {
  details: MigrationJobDetails;
  onStateChanged: () => void | Promise<void>;
}

type PullAction = 'recount' | 'start' | 'cancel' | 'retry';

const MigrationPullPanel = ({ details, onStateChanged }: MigrationPullPanelProps): React.JSX.Element => {
  const { t, i18n } = useTranslation('msp/settings');
  const progress: MigrationPullProgress | null = details.pullProgress;
  const reviewing = details.state === 'pull_review';
  // Only the date input needs a calendar date. Preserve a saved API timestamp
  // when the operator edits other filters.
  const [since, setSince] = useState<string>(details.pullOptions?.since ?? '');
  const [excluded, setExcluded] = useState<string[]>(details.pullOptions?.excludeBoards ?? []);
  const [excludeRecordTypes, setExcludeRecordTypes] = useState<string[]>(details.pullOptions?.excludeRecordTypes ?? []);
  const [busy, setBusy] = useState<PullAction | null>(null);
  const [error, setError] = useState<MigrationDisplayError | null>(null);

  // The job's own options are the truth; a poll that brings new ones in (after
  // a recount, say) replaces what is on screen.
  useEffect(() => {
    setSince(details.pullOptions?.since ?? '');
    setExcluded(details.pullOptions?.excludeBoards ?? []);
    setExcludeRecordTypes(details.pullOptions?.excludeRecordTypes ?? []);
  }, [details.pullOptions?.since, details.pullOptions?.excludeBoards, details.pullOptions?.excludeRecordTypes]);

  /**
   * Whether this panel is the pull in progress or the record of one that
   * finished (FR12). A job whose pull is over and whose *conversion* then
   * failed is the record: the failure belongs to the conversion, which has its
   * own panel and its own retry above, so restating it here printed the same
   * sentence twice and offered a Try again the API refuses — copying every
   * record again is not the answer to a package that would not convert.
   */
  const pullStage = isMigrationPullStage(details);
  const terminal = details.state === 'failed' || details.state === 'cancelled';
  /**
   * The one exception: a finished copy the row can no longer name every part
   * of. There is nothing left to convert, so copying it again is the only way
   * forward, and `retryPull` allows exactly this case.
   */
  const copyIncomplete = !pullStage && terminal && storedFeedPartGaps(progress).length > 0;
  const pullFailed = pullStage && details.state === 'failed';
  const canRetry = (pullStage && terminal) || copyIncomplete;
  const breaches = progress?.limits?.breaches ?? [];
  /**
   * Two kinds of breach, and only one of them stops the pull (FR26).
   *
   * A breach on a count the source itself made is a refusal: the selection
   * cannot be converted, and narrowing it is the way under. A breach on an
   * upper bound — a feed whose selection follows another feed, so its own
   * number is only "everything the source holds" — is a warning: no date and
   * no board choice can move that number, so refusing on it left the operator
   * with a disabled button, advice that could not work, and no way to import
   * the account at all.
   */
  // The same rule the API refuses a start by, read from one place.
  const blocking = useMemo(() => pullBlockingBreaches(progress), [progress]);
  const bounded = useMemo(
    () => breaches.filter((breach) => !blocking.includes(breach)),
    [blocking, breaches],
  );
  const overLimit = blocking.length > 0;
  const boards = progress?.boards ?? [];
  /**
   * The advice names the controls that are on this page *and* can reduce what
   * is over the limit. When nothing can, it says that instead of sending the
   * operator round the form again.
   */
  const advice = useMemo(() => {
    // A row written before breaches carried their narrowing: say what the
    // options generally do rather than claim nothing can be done.
    if (blocking.some((breach) => breach.narrowedBy === undefined)) return 'advice';
    const narrowing = new Set(blocking.flatMap((breach) => breach.narrowedBy ?? []));
    const byDate = narrowing.has('since');
    const byBoards = narrowing.has('excludeBoards') && boards.length > 0;
    if (narrowing.has('excludeRecordTypes')) return 'adviceTypes';
    if (byDate && byBoards) return 'advice';
    if (byDate) return 'adviceSince';
    if (byBoards) return 'adviceBoards';
    return 'adviceFixed';
  }, [blocking, boards.length]);
  const optionsChanged = useMemo(() => {
    const storedSince = details.pullOptions?.since ?? '';
    const storedBoards = [...(details.pullOptions?.excludeBoards ?? [])].sort().join(',');
    const storedTypes = [...(details.pullOptions?.excludeRecordTypes ?? [])].sort().join(',');
    return [...excludeRecordTypes].sort().join(',') !== storedTypes
      || since !== storedSince || [...excluded].sort().join(',') !== storedBoards;
  }, [details.pullOptions, excludeRecordTypes, excluded, since]);

  const act = useCallback(async (action: PullAction) => {
    setBusy(action);
    setError(null);
    try {
      const response = await fetch(`/api/migrations/${details.migrationJobId}/pull`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          action,
          ...(action === 'recount' || action === 'start'
            ? { pullOptions: { since: since || null, excludeBoards: excluded, excludeRecordTypes } }
            : {}),
        }),
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) {
        setError(migrationUploadErrorCopy(typeof result.error === 'string' ? result.error : ''));
        return;
      }
      await onStateChanged();
    } catch {
      setError(migrationUploadErrorCopy('AMP_UPLOAD_FAILED'));
    } finally {
      setBusy(null);
    }
  }, [details.migrationJobId, excludeRecordTypes, excluded, onStateChanged, since]);

  const source = details.sourceSystem ?? details.sourceFileName;

  return (
    <div data-testid="amp-pull-panel">
      <SettingsSection
        title={t('importExport.migration.pull.section.title', { defaultValue: 'Copying from {{source}}', source })}
        description={details.state === 'connecting'
          ? t('importExport.migration.pull.section.connecting', { defaultValue: 'Connecting to the source and counting what it holds. This view refreshes automatically.' })
          : details.state === 'pulling'
            ? t('importExport.migration.pull.section.pulling', { defaultValue: 'Copying records from the source. This view refreshes automatically, and the copy continues if you close this page.' })
            : reviewing
              ? t('importExport.migration.pull.section.reviewBody', { defaultValue: 'Choose what to bring across, then start the copy. Nothing is copied from the source until you do.' })
              : t('importExport.migration.pull.section.recordBody', { defaultValue: 'What this import copied from the source.' })}
        actions={details.state === 'connecting' || details.state === 'pulling' ? <Spinner size="sm" /> : undefined}
      >
        {error && (
          <Alert variant="destructive">
            <AlertDescription>{migrationDisplayErrorMessage(error, t)}</AlertDescription>
          </Alert>
        )}

        {copyIncomplete && (
          <Alert variant="destructive" data-testid="amp-pull-incomplete">
            <AlertDescription>
              {migrationFailureMessage('source_pull_incomplete', t)}
            </AlertDescription>
          </Alert>
        )}

        {pullFailed && details.failureCode && (
          <Alert variant="destructive" data-testid="amp-pull-failure">
            <AlertDescription className="space-y-head">
              <p>{migrationFailureMessage(details.failureCode, t) ?? details.failureCode}</p>
              {progress?.failedFromAddress && (
                <p>
                  {t('importExport.migration.pull.failedFrom', {
                    defaultValue: 'The attempt connected from {{address}}. Allow that address at the source, then try again.',
                    address: progress.failedFromAddress,
                  })}
                </p>
              )}
            </AlertDescription>
          </Alert>
        )}

        {progress?.trustServerCertificate && (
          <Alert variant="warning" data-testid="amp-pull-trusted-certificate">
            <AlertDescription>
              {t('importExport.migration.pull.trustedCertificate', {
                defaultValue: 'This connection accepts a certificate the source cannot prove is its own. The data is still encrypted in transit, but nothing confirms which server answered.',
              })}
            </AlertDescription>
          </Alert>
        )}

        {progress?.unreadable && progress.unreadable.length > 0 && (
          <Alert variant="warning">
            <AlertDescription>
              {t('importExport.migration.pull.unreadable', {
                defaultValue: 'These could not be read with this connection: {{feeds}}',
                feeds: progress.unreadable.join(', '),
              })}
            </AlertDescription>
          </Alert>
        )}

        <FeedTable feeds={progress?.feeds ?? []} />

        <OptionsRecord details={details} />

        {reviewing && (
          <SettingsPart title={t('importExport.migration.pull.options.title', { defaultValue: 'What to copy' })}>
            <MigrationRecordTypePicker roster={details.recordTypes} pullSourceType={details.sourceType} excluded={excludeRecordTypes}
              onChange={setExcludeRecordTypes} disabled={busy !== null} />
            <SettingsField
              label={t('importExport.migration.pull.options.sinceLabel', { defaultValue: 'Only records changed on or after' })}
              htmlFor="amp-pull-since"
              help={t('importExport.migration.pull.options.sinceHelp', {
                defaultValue: 'The date only filters tickets and their comments, time entries and attachments.',
              })}
            >
              <DatePicker
                id="amp-pull-since"
                clearable
                value={dateFromString(since.slice(0, 10))}
                disabled={busy !== null}
                onChange={(date) => setSince(dateToString(date))}
              />
            </SettingsField>

            {boards.length > 0 && (
              <fieldset className="space-y-line" data-testid="amp-pull-boards">
                <legend className="text-sm font-medium text-foreground">
                  {t('importExport.migration.pull.options.boardsLabel', { defaultValue: 'Boards to leave out' })}
                </legend>
                {boards.map((board) => (
                  <Checkbox
                    key={board.id}
                    id={`amp-pull-board-${board.id}`}
                    checked={excluded.includes(board.id)}
                    disabled={busy !== null}
                    onChange={(event) => setExcluded((current) => (
                      event.target.checked
                        ? [...current, board.id]
                        : current.filter((id) => id !== board.id)
                    ))}
                    label={t('importExport.migration.pull.options.boardOption', {
                      defaultValue: '{{board}} ({{count}} tickets)',
                      board: board.name,
                      count: board.tickets,
                    })}
                  />
                ))}
              </fieldset>
            )}

            {overLimit && (
              <Alert variant="destructive" data-testid="amp-pull-over-limit">
                <AlertDescription className="space-y-fact">
                  {blocking.map((breach, index) => (
                    <p key={`${breach.scope}-${breach.feed ?? index}`}>
                      {breach.scope === 'entity'
                        ? t('importExport.migration.pull.limit.entity', {
                          defaultValue: '{{feed}}: {{selected}} records selected, and one import can convert {{limit}}.',
                          feed: breach.feed ?? '',
                          selected: breach.selected,
                          limit: breach.limit,
                        })
                        : t('importExport.migration.pull.limit.package', {
                          defaultValue: '{{selected}} records selected in total, and one import can convert {{limit}}.',
                          selected: breach.selected,
                          limit: breach.limit,
                        })}
                    </p>
                  ))}
                  <p>
                    {advice === 'adviceTypes' ? t('importExport.migration.selection.limit')
                      : advice === 'adviceSince'
                      ? t('importExport.migration.pull.limit.adviceSince', {
                        defaultValue: 'Choose a later date to bring the selection under the limit.',
                      })
                      : advice === 'adviceBoards'
                        ? t('importExport.migration.pull.limit.adviceBoards', {
                          defaultValue: 'Leave more boards out to bring the selection under the limit.',
                        })
                        : advice === 'adviceFixed'
                          ? t('importExport.migration.pull.limit.adviceFixed', {
                            defaultValue: 'These records always come across in full, so no option here can reduce them. This source cannot be imported in one go yet: cancel this import, and ask Alga support about bringing it across in stages.',
                          })
                          : t('importExport.migration.pull.limit.advice', {
                            defaultValue: 'Choose a later date, or leave more boards out, to bring the selection under the limit.',
                          })}
                  </p>
                </AlertDescription>
              </Alert>
            )}

            {bounded.length > 0 && (
              <Alert variant="warning" data-testid="amp-pull-limit-unknown">
                <AlertDescription className="space-y-fact">
                  {bounded.map((breach, index) => (
                    <p key={`${breach.scope}-${breach.feed ?? index}`}>
                      {breach.scope === 'entity'
                        ? t('importExport.migration.pull.limit.unknown', {
                          defaultValue: '{{feed}}: the source holds {{selected}} records in total, and one import can convert {{limit}}. How many of them these options select is only known once the copy runs.',
                          feed: breach.feed ?? '',
                          selected: breach.selected,
                          limit: breach.limit,
                        })
                        : t('importExport.migration.pull.limit.unknownPackage', {
                          defaultValue: 'The selected feeds could produce {{selected}} rows. The import limit is {{limit}} rows. The exact count depends on the records copied.',
                          selected: breach.selected,
                          limit: breach.limit,
                        })}
                    </p>
                  ))}
                  <p>
                    {t('importExport.migration.pull.limit.unknownAdvice', {
                      defaultValue: 'You can start the copy. If more than the limit arrives, the conversion refuses it and nothing is imported, so a narrower selection is the safer choice.',
                    })}
                  </p>
                </AlertDescription>
              </Alert>
            )}

            <SettingsRow>
              <Button
                id="amp-pull-start-button"
                onClick={() => void act('start')}
                disabled={busy !== null || overLimit}
              >
                {busy === 'start'
                  ? t('importExport.migration.pull.actions.starting', { defaultValue: 'Starting…' })
                  : t('importExport.migration.pull.actions.start', { defaultValue: 'Start copying' })}
              </Button>
              <Button
                id="amp-pull-recount-button"
                variant="outline"
                onClick={() => void act('recount')}
                disabled={busy !== null}
              >
                {busy === 'recount'
                  ? t('importExport.migration.pull.actions.recounting', { defaultValue: 'Counting…' })
                  : t('importExport.migration.pull.actions.recount', { defaultValue: 'Update counts' })}
              </Button>
              <Button
                id="amp-pull-cancel-button"
                variant="outline"
                onClick={() => void act('cancel')}
                disabled={busy !== null}
              >
                {t('importExport.migration.pull.actions.cancel', { defaultValue: 'Cancel this import' })}
              </Button>
            </SettingsRow>
            {optionsChanged && (
              <p className="text-xs text-muted-foreground">
                {t('importExport.migration.pull.options.changed', {
                  defaultValue: 'The counts above are for the previous selection. Update them to see what this one would bring across.',
                })}
              </p>
            )}
          </SettingsPart>
        )}

        {(details.state === 'connecting' || details.state === 'pulling') && (
          <SettingsRow>
            <Button
              id="amp-pull-cancel-running-button"
              variant="outline"
              onClick={() => void act('cancel')}
              disabled={busy !== null}
            >
              {t('importExport.migration.pull.actions.cancel', { defaultValue: 'Cancel this import' })}
            </Button>
          </SettingsRow>
        )}

        {canRetry && (
          <SettingsRow>
            <Button id="amp-pull-retry-button" onClick={() => void act('retry')} disabled={busy !== null}>
              {busy === 'retry'
                ? t('importExport.migration.pull.actions.retrying', { defaultValue: 'Starting…' })
                : t('importExport.migration.pull.actions.retry', { defaultValue: 'Try again' })}
            </Button>
          </SettingsRow>
        )}

        {progress?.finishedAt && (
          <p className="text-xs text-muted-foreground">
            {t('importExport.migration.pull.section.finishedAt', {
              defaultValue: 'Finished {{timestamp}}',
              timestamp: formatMigrationTimestamp(progress.finishedAt, i18n.language),
            })}
          </p>
        )}

        <SourceFiles details={details} />
      </SettingsSection>
    </div>
  );
};

/** Per feed: what the source holds, what was selected, what arrived (FR27). */
const FeedTable = ({ feeds }: { feeds: readonly MigrationPullFeedStatus[] }): React.JSX.Element | null => {
  const { t } = useTranslation('msp/settings');
  if (feeds.length === 0) return null;
  const unknown = t('importExport.migration.pull.columns.unknown', { defaultValue: '—' });
  return (
    <div className="overflow-x-auto">
      <Table data-testid="amp-pull-feeds">
        <TableHeader>
          <TableRow>
            <TableHead>{t('importExport.migration.pull.columns.feed', { defaultValue: 'Data' })}</TableHead>
            <TableHead className="text-right">{t('importExport.migration.pull.columns.atSource', { defaultValue: 'At source' })}</TableHead>
            <TableHead className="text-right">{t('importExport.migration.pull.columns.selected', { defaultValue: 'Selected' })}</TableHead>
            <TableHead className="text-right">{t('importExport.migration.pull.columns.received', { defaultValue: 'Received' })}</TableHead>
            <TableHead>{t('importExport.migration.pull.columns.state', { defaultValue: 'State' })}</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {feeds.map((feed) => (
            <TableRow key={feed.feed}>
              <TableCell className="font-medium text-foreground">{feed.feed}</TableCell>
              <TableCell className="text-right tabular-nums">{feed.atSource ?? unknown}</TableCell>
              <TableCell className="text-right tabular-nums">{feed.selected ?? unknown}</TableCell>
              <TableCell className="text-right tabular-nums">{feed.state === 'excluded' ? unknown : feed.received}</TableCell>
              <TableCell>
                <Badge variant={feed.state === 'stored' ? 'success' : feed.state === 'failed' ? 'error' : feed.state === 'pulling' ? 'info' : 'default-muted'}>
                  {t(`importExport.migration.pull.feedState.${feed.state}`, { defaultValue: feed.state })}
                </Badge>
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
};

/** The options the pull ran with, kept with the job (FR12). */
const OptionsRecord = ({ details }: { details: MigrationJobDetails }): React.JSX.Element | null => {
  const { t, i18n } = useTranslation('msp/settings');
  const options = details.pullOptions;
  if (!options) return null;
  return (
    <p className="text-xs text-muted-foreground" data-testid="amp-pull-options-used">
      {options.since
        ? t('importExport.migration.pull.options.since', {
          defaultValue: 'Records changed on or after {{date}}',
          date: formatMigrationSince(options.since, i18n.language),
        })
        : t('importExport.migration.pull.options.sinceNone', { defaultValue: 'All dates' })}
      {options.excludeRecordTypes?.length > 0 && ` · ${t('importExport.migration.selection.leftOut', {
        names: options.excludeRecordTypes.map(type => recordTypeLabel(type, t)).join(', '),
      })}`}
      {options.excludeBoards.length > 0 && ` · ${t('importExport.migration.pull.options.excluded', {
        defaultValue: 'Boards left out: {{count}}',
        count: options.excludeBoards.length,
      })}`}
    </p>
  );
};

/**
 * The files this job's conversion reads, downloadable (F051). For a pull they
 * are the evidence of what the source actually returned — on the same retention
 * as an uploaded export, so they are listed while they exist and the list is
 * empty once `cleanupMigrationSources` has taken them (the package is what
 * every later step reads).
 */
const SourceFiles = ({ details }: { details: MigrationJobDetails }): React.JSX.Element | null => {
  const { t } = useTranslation('msp/settings');
  const files = details.sourceFiles ?? [];
  if (files.length === 0) return null;
  return (
    <div data-testid="amp-pull-files">
      <SettingsPart title={t('importExport.migration.pull.files.title', { defaultValue: 'Files this import reads' })}>
        <ul className="space-y-line text-sm">
          {files.map((file) => (
            <li key={file.fileId} className="flex items-center justify-between gap-toolbar">
              <span className="truncate font-identifier text-xs">{file.name}</span>
              <span className="flex shrink-0 items-center gap-toolbar">
                <span className="text-xs text-muted-foreground tabular-nums">
                  {t('importExport.migration.pull.files.size', {
                    defaultValue: '{{kilobytes}} KB',
                    kilobytes: Math.max(1, Math.round(file.size / 1024)),
                  })}
                </span>
                <a
                  id={`amp-pull-file-${file.fileId}`}
                  className="text-primary-500 underline-offset-4 hover:underline"
                  href={`/api/migrations/${details.migrationJobId}/sources/${file.fileId}`}
                >
                  {t('importExport.migration.pull.files.download', { defaultValue: 'Download' })}
                </a>
              </span>
            </li>
          ))}
        </ul>
      </SettingsPart>
    </div>
  );
};

export default MigrationPullPanel;
