'use client';

/**
 * Hudu knowledge-base sync settings card (Phase 3).
 *
 * Direction selector, the central-KB / drafts / push-unmapped scope toggles, a
 * run-now button with the run summary, and the article↔document link table
 * with stale/conflict indicators.
 *
 * A two-way conflict is NOT resolved by a setting: when both sides changed the
 * same article the sync writes nothing, and this card is where an operator
 * picks the side to keep, per link.
 */

import React, { useCallback, useEffect, useState, useTransition } from 'react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@alga-psa/ui/components/Card';
import { Button } from '@alga-psa/ui/components/Button';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Badge } from '@alga-psa/ui/components/Badge';
import { Switch } from '@alga-psa/ui/components/Switch';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { BookOpen, ExternalLink, RefreshCw, Save } from 'lucide-react';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
  clearHuduKbMapping,
  getHuduKbSync,
  listHuduKbMappings,
  resolveHuduKbConflict,
  setHuduKbSync,
  syncAllHuduKb,
} from '../../../../lib/actions/integrations/huduKbSyncActions';
import type {
  HuduKbMappingView,
  HuduKbSyncActionResult,
} from '../../../../lib/actions/integrations/huduKbSyncActions';
// Pure constants from the client-safe module (never ./syncSettings, which pulls
// huduIntegrationRepository -> @alga-psa/db into the browser bundle).
import { DEFAULT_HUDU_KB_SYNC } from '../../../../lib/integrations/hudu/kbSyncConfig';
import type { HuduKbSyncSettings } from '../../../../lib/integrations/hudu/kbSyncConfig';
import type { HuduConflictResolution } from '../../../../lib/integrations/hudu/contactFieldMap';

/** One page of links; "Show more" asks for another page. */
const MAPPING_PAGE_SIZE = 50;
/**
 * The most links one request returns (listHuduKbMappings clamps to this). Past
 * it there is no further page to ask for, so the card says how many are not
 * shown instead of offering a button that does nothing.
 */
const MAPPING_LIMIT_CAP = 500;

// The EE tsconfig is non-strict, so `!result.success` alone does not narrow.
function isFailure<T>(
  result: HuduKbSyncActionResult<T>
): result is Extract<HuduKbSyncActionResult<T>, { success: false }> {
  return !result.success;
}

export default function HuduKbSyncManager() {
  const { t } = useTranslation('msp/integrations');

  const [settings, setSettings] = useState<HuduKbSyncSettings>(DEFAULT_HUDU_KB_SYNC);
  const [mappings, setMappings] = useState<HuduKbMappingView[]>([]);
  const [mappingTotal, setMappingTotal] = useState(0);
  const [mappingLimit, setMappingLimit] = useState(MAPPING_PAGE_SIZE);
  /** Per-record failures from the last run — a count alone is not a diagnosis. */
  const [runIssues, setRunIssues] = useState<string[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);
  const [isSaving, startSaving] = useTransition();
  const [isRunning, startRunning] = useTransition();
  const busy = isSaving || isRunning;

  const directionOptions = [
    {
      value: 'pull',
      label: t('integrations.hudu.kbSync.direction.pull', { defaultValue: 'Hudu to AlgaPSA' }),
    },
    {
      value: 'push',
      label: t('integrations.hudu.kbSync.direction.push', { defaultValue: 'AlgaPSA to Hudu' }),
    },
    {
      value: 'two_way',
      label: t('integrations.hudu.kbSync.direction.twoWay', { defaultValue: 'Two-way' }),
    },
  ];

  const load = useCallback(async () => {
    setIsLoading(true);
    setError(null);
    try {
      const result = await getHuduKbSync();
      if (isFailure(result)) {
        setError(
          result.error ||
            t('integrations.hudu.kbSync.errors.load', {
              defaultValue: 'Failed to load the Hudu knowledge base settings.',
            })
        );
      } else {
        setSettings(result.data.settings);
      }
      const mappingResult = await listHuduKbMappings({ limit: mappingLimit });
      if (!isFailure(mappingResult)) {
        setMappings(mappingResult.data.mappings);
        setMappingTotal(mappingResult.data.total);
      }
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : t('integrations.hudu.kbSync.errors.load', {
              defaultValue: 'Failed to load the Hudu knowledge base settings.',
            })
      );
    } finally {
      setIsLoading(false);
    }
  }, [mappingLimit, t]);

  useEffect(() => {
    void load();
  }, [load]);

  const handleSave = () => {
    startSaving(async () => {
      setError(null);
      setSuccessMessage(null);
      const result = await setHuduKbSync(settings);
      if (isFailure(result)) {
        setError(
          result.error ||
            t('integrations.hudu.kbSync.errors.save', {
              defaultValue: 'Failed to save the Hudu knowledge base settings.',
            })
        );
        return;
      }
      setSettings(result.data.settings);
      setSuccessMessage(
        t('integrations.hudu.kbSync.success.saved', { defaultValue: 'Knowledge base settings saved.' })
      );
    });
  };

  const handleRun = () => {
    startRunning(async () => {
      setError(null);
      setSuccessMessage(null);
      setRunIssues([]);
      const result = await syncAllHuduKb();
      if (isFailure(result)) {
        setError(
          result.error ||
            t('integrations.hudu.kbSync.errors.run', {
              defaultValue: 'Failed to run the Hudu knowledge base sync.',
            })
        );
        return;
      }
      const counts = result.data.kb;
      setSuccessMessage(
        counts
          ? t('integrations.hudu.kbSync.success.ran', {
              defaultValue:
                '{{created}} articles created · {{updated}} updated · {{converted}} earlier imports turned into articles · {{pushed}} sent to Hudu · {{conflicts}} conflicts · {{failed}} failed',
              created: counts.created,
              updated: counts.updated,
              converted: counts.converted ?? 0,
              pushed: counts.pushedCreated + counts.pushedUpdated,
              conflicts: counts.conflicts,
              failed: counts.failed,
            })
          : t('integrations.hudu.kbSync.success.ranDisabled', {
              defaultValue: 'Nothing to sync: enable the knowledge base sync first.',
            })
      );
      // A count of failures is not a diagnosis: the run reports which article
      // or document it could not sync and why.
      setRunIssues(result.data.errors ?? []);
      await load();
    });
  };

  /**
   * Pick the side to keep for a parked conflict. The sync writes nothing while
   * both sides disagree, so the chosen side lands on the next run ("Sync
   * knowledge base now" right here applies it immediately).
   */
  const handleResolve = (mappingId: string, winner: HuduConflictResolution) => {
    startSaving(async () => {
      setError(null);
      setSuccessMessage(null);
      const result = await resolveHuduKbConflict({ mappingId, winner });
      if (isFailure(result)) {
        setError(
          result.error ||
            t('integrations.hudu.kbSync.errors.resolve', {
              defaultValue: 'Failed to resolve the Hudu article conflict.',
            })
        );
        return;
      }
      setMappings((prev) =>
        prev.map((mapping) =>
          mapping.mapping_id === mappingId ? { ...mapping, conflict: false } : mapping
        )
      );
      setSuccessMessage(
        winner === 'alga'
          ? t('integrations.hudu.kbSync.success.resolvedAlga', {
              defaultValue:
                'Keeping the AlgaPSA article. It is written to Hudu on the next sync — use "Sync knowledge base now" to apply it immediately.',
            })
          : t('integrations.hudu.kbSync.success.resolvedHudu', {
              defaultValue:
                'Keeping the Hudu article. It is applied to the AlgaPSA article on the next sync — use "Sync knowledge base now" to apply it immediately.',
            })
      );
    });
  };

  const handleClear = (mappingId: string) => {
    startSaving(async () => {
      setError(null);
      const result = await clearHuduKbMapping({ mappingId });
      if (isFailure(result)) {
        setError(
          result.error ||
            t('integrations.hudu.kbSync.errors.clear', {
              defaultValue: 'Failed to clear the Hudu article link.',
            })
        );
        return;
      }
      setMappings((prev) => prev.filter((mapping) => mapping.mapping_id !== mappingId));
    });
  };

  if (isLoading) {
    return (
      <Card id="hudu-kb-sync-manager">
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <BookOpen className="h-5 w-5" />
            {t('integrations.hudu.kbSync.title', { defaultValue: 'Knowledge base sync' })}
          </CardTitle>
        </CardHeader>
        <CardContent>
          <div className="flex items-center justify-center py-8 text-muted-foreground">
            {t('integrations.hudu.kbSync.loading', { defaultValue: 'Loading knowledge base settings...' })}
          </div>
        </CardContent>
      </Card>
    );
  }

  const newStatusOptions = [
    { value: 'draft', label: t('integrations.hudu.kbSync.newStatusDraft', { defaultValue: 'Draft' }) },
    { value: 'published', label: t('integrations.hudu.kbSync.newStatusPublished', { defaultValue: 'Published' }) },
  ];
  const newAudienceOptions = [
    { value: 'internal', label: t('integrations.hudu.kbSync.newAudienceInternal', { defaultValue: 'Internal' }) },
    { value: 'client', label: t('integrations.hudu.kbSync.newAudienceClient', { defaultValue: 'Client' }) },
  ];

  const toggleRows: Array<{ id: string; key: keyof HuduKbSyncSettings; label: string; hint: string }> = [
    {
      id: 'hudu-kb-include-central',
      key: 'include_central',
      label: t('integrations.hudu.kbSync.includeCentralLabel', { defaultValue: 'Include the central KB' }),
      hint: t('integrations.hudu.kbSync.includeCentralHint', {
        defaultValue:
          'Also sync Hudu articles that belong to no company. They arrive with no client restriction.',
      }),
    },
    {
      id: 'hudu-kb-include-drafts',
      key: 'include_drafts',
      label: t('integrations.hudu.kbSync.includeDraftsLabel', { defaultValue: 'Include drafts' }),
      hint: t('integrations.hudu.kbSync.includeDraftsHint', {
        defaultValue:
          'Pull Hudu draft articles too (they always arrive as drafts), and allow AlgaPSA drafts to be pushed.',
      }),
    },
    {
      id: 'hudu-kb-push-unmapped',
      key: 'push_unmapped',
      label: t('integrations.hudu.kbSync.pushUnmappedLabel', { defaultValue: 'Push new articles' }),
      hint: t('integrations.hudu.kbSync.pushUnmappedHint', {
        defaultValue:
          "Create Hudu articles for knowledge base articles restricted to exactly this client — or, for the central KB, unrestricted articles that belong to no client. An article shared by several clients is never pushed into one company's KB.",
      }),
    },
  ];

  return (
    <Card id="hudu-kb-sync-manager">
      <CardHeader>
        <div className="flex items-start justify-between gap-4">
          <div>
            <CardTitle className="flex items-center gap-2">
              <BookOpen className="h-5 w-5" />
              {t('integrations.hudu.kbSync.title', { defaultValue: 'Knowledge base sync' })}
            </CardTitle>
            <CardDescription>
              {t('integrations.hudu.kbSync.description', {
                defaultValue:
                  'Sync Hudu articles with AlgaPSA knowledge base articles. Hudu-hosted images stay as links, and blocks Hudu cannot represent are flattened to text when pushing.',
              })}
            </CardDescription>
          </div>
          <Switch
            id="hudu-kb-sync-enabled"
            checked={settings.enabled}
            onCheckedChange={(enabled) => setSettings((prev) => ({ ...prev, enabled }))}
            disabled={busy}
          />
        </div>
      </CardHeader>
      <CardContent className="space-y-4">
        {successMessage && (
          <Alert id="hudu-kb-sync-success" variant="success">
            <AlertDescription>{successMessage}</AlertDescription>
          </Alert>
        )}
        {error && (
          <Alert id="hudu-kb-sync-error" variant="destructive">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}
        {runIssues.length > 0 && (
          <Alert id="hudu-kb-sync-issues" variant="warning">
            <AlertDescription>
              <p className="font-medium">
                {t('integrations.hudu.kbSync.issuesTitle', {
                  defaultValue: 'Some articles could not be synced:',
                })}
              </p>
              <ul className="mt-1 list-disc space-y-1 pl-5">
                {runIssues.map((issue, index) => (
                  <li key={issue} id={`hudu-kb-sync-issue-${index}`} className="text-xs">
                    {issue}
                  </li>
                ))}
              </ul>
            </AlertDescription>
          </Alert>
        )}

        <div className="grid gap-4 sm:grid-cols-2">
          <div className="space-y-1">
            <p className="text-sm font-medium">
              {t('integrations.hudu.kbSync.directionLabel', { defaultValue: 'Direction' })}
            </p>
            <CustomSelect
              id="hudu-kb-sync-direction"
              options={directionOptions}
              value={settings.direction}
              onValueChange={(value) =>
                setSettings((prev) => ({ ...prev, direction: value as HuduKbSyncSettings['direction'] }))
              }
              disabled={busy}
              className="w-full"
            />
          </div>
          <div className="space-y-1">
            <p className="text-sm font-medium">
              {t('integrations.hudu.kbSync.newStatusLabel', { defaultValue: 'New articles arrive as' })}
            </p>
            <CustomSelect
              id="hudu-kb-sync-new-status"
              options={newStatusOptions}
              value={settings.new_article_status}
              onValueChange={(value) =>
                setSettings((prev) => ({
                  ...prev,
                  new_article_status: value as HuduKbSyncSettings['new_article_status'],
                }))
              }
              disabled={busy}
              className="w-full"
            />
          </div>
          <div className="space-y-1">
            <p className="text-sm font-medium">
              {t('integrations.hudu.kbSync.newAudienceLabel', { defaultValue: 'New article audience' })}
            </p>
            <CustomSelect
              id="hudu-kb-sync-new-audience"
              options={newAudienceOptions}
              value={settings.new_article_audience}
              onValueChange={(value) =>
                setSettings((prev) => ({
                  ...prev,
                  new_article_audience: value as HuduKbSyncSettings['new_article_audience'],
                }))
              }
              disabled={busy}
              className="w-full"
            />
          </div>
        </div>

        <Alert id="hudu-kb-sync-new-article-hint" variant="info">
          <AlertDescription>
            {settings.new_article_status === 'published' && settings.new_article_audience === 'client'
              ? t('integrations.hudu.kbSync.newArticlePublishedClientHint', {
                  defaultValue:
                    'Imported articles go live in the client portal straight away, for the one client whose Hudu company they came from — nobody reviews them first. Central-KB articles carry no client restriction, so every portal user would see those.',
                })
              : t('integrations.hudu.kbSync.newArticleHint', {
                  defaultValue:
                    "An imported article is restricted to the AlgaPSA client its Hudu company is mapped to, so switching it to the client audience later shows it to that client only. These settings apply to NEW imports; a later sync updates the title and body and never changes an article's status, audience, restriction, category or slug.",
                })}
          </AlertDescription>
        </Alert>

        {settings.direction === 'two_way' && (
          <Alert id="hudu-kb-sync-conflict-hint" variant="info">
            <AlertDescription>
              {t('integrations.hudu.kbSync.conflictHint', {
                defaultValue:
                  'When both sides change the same article, nothing is written. The link is flagged below and waits for you to choose which side to keep.',
              })}
            </AlertDescription>
          </Alert>
        )}

        {toggleRows.map((row) => (
          <div key={row.id} className="flex items-center justify-between gap-4 rounded-md border p-3">
            <div>
              <p className="text-sm font-medium">{row.label}</p>
              <p className="text-xs text-muted-foreground">{row.hint}</p>
            </div>
            <Switch
              id={row.id}
              checked={settings[row.key] === true}
              onCheckedChange={(checked) => setSettings((prev) => ({ ...prev, [row.key]: checked }))}
              disabled={busy}
            />
          </div>
        ))}

        <div className="flex flex-wrap items-center justify-end gap-2 border-t pt-4">
          <Button id="hudu-kb-sync-run-btn" size="sm" variant="outline" onClick={handleRun} disabled={busy}>
            <RefreshCw className={`mr-2 h-4 w-4 ${isRunning ? 'animate-spin' : ''}`} />
            {isRunning
              ? t('integrations.hudu.kbSync.buttons.running', { defaultValue: 'Syncing...' })
              : t('integrations.hudu.kbSync.buttons.run', { defaultValue: 'Sync knowledge base now' })}
          </Button>
          <Button id="hudu-kb-sync-save-btn" size="sm" onClick={handleSave} disabled={busy}>
            <Save className="mr-2 h-4 w-4" />
            {isSaving
              ? t('integrations.hudu.kbSync.buttons.saving', { defaultValue: 'Saving...' })
              : t('integrations.hudu.kbSync.buttons.save', { defaultValue: 'Save knowledge base sync' })}
          </Button>
        </div>

        {mappings.length > 0 && (
          <div className="rounded-lg border">
            <table id="hudu-kb-mappings-table" className="w-full text-sm">
              <thead>
                <tr className="border-b bg-muted/50 text-left">
                  <th className="px-4 py-2 font-medium">
                    {t('integrations.hudu.kbSync.table.document', { defaultValue: 'Article' })}
                  </th>
                  <th className="px-4 py-2 font-medium">
                    {t('integrations.hudu.kbSync.table.article', { defaultValue: 'Hudu article' })}
                  </th>
                  <th className="px-4 py-2 font-medium">
                    {t('integrations.hudu.kbSync.table.status', { defaultValue: 'Status' })}
                  </th>
                  <th className="px-4 py-2" />
                </tr>
              </thead>
              <tbody className="divide-y">
                {mappings.map((mapping) => (
                  <tr key={mapping.mapping_id} id={`hudu-kb-mapping-${mapping.mapping_id}`}>
                    <td className="px-4 py-2 font-medium">
                      {mapping.document_name ?? mapping.document_id}
                    </td>
                    <td className="px-4 py-2">
                      {mapping.url ? (
                        <a
                          id={`hudu-kb-mapping-link-${mapping.mapping_id}`}
                          href={mapping.url}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1 text-[rgb(var(--color-primary-600))] hover:underline"
                        >
                          {mapping.hudu_article_name ?? mapping.hudu_article_id}
                          <ExternalLink className="h-3.5 w-3.5 shrink-0" />
                        </a>
                      ) : (
                        <span>{mapping.hudu_article_name ?? mapping.hudu_article_id}</span>
                      )}
                    </td>
                    <td className="px-4 py-2">
                      <div className="flex flex-wrap gap-1">
                        {mapping.conflict && (
                          <Badge id={`hudu-kb-conflict-${mapping.mapping_id}`} variant="warning">
                            {t('integrations.hudu.kbSync.conflictBadge', { defaultValue: 'Conflict' })}
                          </Badge>
                        )}
                        {mapping.stale && (
                          <Badge id={`hudu-kb-stale-${mapping.mapping_id}`} variant="secondary">
                            {t('integrations.hudu.kbSync.staleBadge', { defaultValue: 'Stale' })}
                          </Badge>
                        )}
                        {!mapping.conflict && !mapping.stale && (
                          <Badge id={`hudu-kb-synced-${mapping.mapping_id}`} variant="success">
                            {t('integrations.hudu.kbSync.syncedBadge', { defaultValue: 'Synced' })}
                          </Badge>
                        )}
                      </div>
                    </td>
                    <td className="px-4 py-2 text-right">
                      <div className="flex justify-end gap-2">
                        {mapping.conflict && (
                          <>
                            <Button
                              id={`hudu-kb-keep-alga-${mapping.mapping_id}`}
                              size="sm"
                              onClick={() => handleResolve(mapping.mapping_id, 'alga')}
                              disabled={busy}
                            >
                              {t('integrations.hudu.kbSync.buttons.keepAlga', {
                                defaultValue: 'Keep AlgaPSA',
                              })}
                            </Button>
                            <Button
                              id={`hudu-kb-keep-hudu-${mapping.mapping_id}`}
                              size="sm"
                              onClick={() => handleResolve(mapping.mapping_id, 'hudu')}
                              disabled={busy}
                            >
                              {t('integrations.hudu.kbSync.buttons.keepHudu', {
                                defaultValue: 'Keep Hudu',
                              })}
                            </Button>
                          </>
                        )}
                        <Button
                          id={`hudu-kb-clear-${mapping.mapping_id}`}
                          size="sm"
                          variant="outline"
                          onClick={() => handleClear(mapping.mapping_id)}
                          disabled={busy}
                        >
                          {t('integrations.hudu.kbSync.buttons.clear', { defaultValue: 'Unlink' })}
                        </Button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <div className="flex items-center justify-between gap-2 border-t px-4 py-2">
              <p className="text-xs text-muted-foreground">
                {t('integrations.hudu.kbSync.mappingCount', {
                  defaultValue: 'Showing {{shown}} of {{total}} links',
                  shown: mappings.length,
                  total: mappingTotal,
                })}
              </p>
              {mappingTotal > mappings.length &&
                (mappings.length < MAPPING_LIMIT_CAP ? (
                  <Button
                    id="hudu-kb-mappings-more-btn"
                    size="sm"
                    variant="outline"
                    onClick={() => setMappingLimit((limit) => limit + MAPPING_PAGE_SIZE)}
                    disabled={busy}
                  >
                    {t('integrations.hudu.kbSync.buttons.showMore', { defaultValue: 'Show more' })}
                  </Button>
                ) : (
                  <p id="hudu-kb-mappings-cap-note" className="text-xs text-muted-foreground">
                    {t('integrations.hudu.kbSync.mappingCapNote', {
                      defaultValue: '{{hidden}} more links are not shown here.',
                      hidden: mappingTotal - mappings.length,
                    })}
                  </p>
                ))}
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
