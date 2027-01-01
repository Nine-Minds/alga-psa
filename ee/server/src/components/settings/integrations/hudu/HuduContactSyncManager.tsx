'use client';

/**
 * Hudu contact-sync settings card (Phase 3).
 *
 * Direction selector, People-layout picker, the AlgaPSA-field → Hudu-label
 * field-map editor (prefilled from the layout's live fields), the deactivation
 * policy, a run-now button with the run summary, and the mapping table with
 * stale/review/conflict indicators.
 *
 * A two-way conflict is NOT resolved by a setting: when both sides changed the
 * same person the sync writes nothing, and this card is where an operator picks
 * the side to keep, per link.
 */

import React, { useCallback, useEffect, useState, useTransition } from 'react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@alga-psa/ui/components/Card';
import { Button } from '@alga-psa/ui/components/Button';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Badge } from '@alga-psa/ui/components/Badge';
import { Input } from '@alga-psa/ui/components/Input';
import { Switch } from '@alga-psa/ui/components/Switch';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { ExternalLink, RefreshCw, Save, Users, Wand2 } from 'lucide-react';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
  clearHuduContactMapping,
  confirmHuduContactMapping,
  getHuduContactSync,
  listHuduContactMappings,
  resolveHuduContactConflict,
  setHuduContactSync,
  suggestHuduContactFields,
  syncAllHuduContacts,
} from '../../../../lib/actions/integrations/huduContactSyncActions';
import type {
  HuduContactMappingView,
  HuduContactSyncActionResult,
  HuduContactSyncSettingsData,
} from '../../../../lib/actions/integrations/huduContactSyncActions';
// Pure constants from the client-safe module (never ./syncSettings, which pulls
// huduIntegrationRepository -> @alga-psa/db into the browser bundle).
import {
  DEFAULT_HUDU_CONTACT_SYNC,
  HUDU_CONTACT_FIELDS,
} from '../../../../lib/integrations/hudu/contactFieldMap';
import type {
  HuduConflictResolution,
  HuduContactField,
  HuduContactSyncSettings,
} from '../../../../lib/integrations/hudu/contactFieldMap';

/** One page of links; "Show more" asks for another page. */
const MAPPING_PAGE_SIZE = 50;
/**
 * The most links one request returns (listHuduContactMappings clamps to this).
 * Past it there is no further page to ask for, so the card says how many are
 * not shown instead of offering a button that does nothing.
 */
const MAPPING_LIMIT_CAP = 500;

// The EE tsconfig is non-strict, so `!result.success` alone does not narrow.
function isFailure<T>(
  result: HuduContactSyncActionResult<T>
): result is Extract<HuduContactSyncActionResult<T>, { success: false }> {
  return !result.success;
}

export default function HuduContactSyncManager({ connectedAt }: { connectedAt?: string | null }) {
  const { t } = useTranslation('msp/integrations');

  const [settings, setSettings] = useState<HuduContactSyncSettings>(DEFAULT_HUDU_CONTACT_SYNC);
  const [data, setData] = useState<HuduContactSyncSettingsData | null>(null);
  const [mappings, setMappings] = useState<HuduContactMappingView[]>([]);
  const [mappingTotal, setMappingTotal] = useState(0);
  const [mappingLimit, setMappingLimit] = useState(MAPPING_PAGE_SIZE);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);
  /** Per-record problems from the last run: which person, and why. */
  const [runIssues, setRunIssues] = useState<string[]>([]);
  const [isSaving, startSaving] = useTransition();
  const [isSuggesting, startSuggesting] = useTransition();
  const [isRunning, startRunning] = useTransition();
  const busy = isSaving || isSuggesting || isRunning;

  const fieldLabel = (field: HuduContactField): string => {
    switch (field) {
      case 'email':
        return t('integrations.hudu.contactSync.fields.email', { defaultValue: 'Email' });
      case 'phone':
        return t('integrations.hudu.contactSync.fields.phone', { defaultValue: 'Phone' });
      case 'role':
        return t('integrations.hudu.contactSync.fields.role', { defaultValue: 'Role' });
      default:
        return t('integrations.hudu.contactSync.fields.notes', { defaultValue: 'Notes' });
    }
  };

  const directionOptions = [
    {
      value: 'pull',
      label: t('integrations.hudu.contactSync.direction.pull', { defaultValue: 'Hudu to AlgaPSA' }),
    },
    {
      value: 'push',
      label: t('integrations.hudu.contactSync.direction.push', { defaultValue: 'AlgaPSA to Hudu' }),
    },
    {
      value: 'two_way',
      label: t('integrations.hudu.contactSync.direction.twoWay', { defaultValue: 'Two-way' }),
    },
  ];

  const deactivationOptions = [
    {
      value: 'mirror',
      label: t('integrations.hudu.contactSync.deactivation.mirror', {
        defaultValue: 'Mirror deactivations',
      }),
    },
    {
      value: 'ignore',
      label: t('integrations.hudu.contactSync.deactivation.ignore', {
        defaultValue: 'Leave records active',
      }),
    },
  ];

  const load = useCallback(async () => {
    setIsLoading(true);
    setError(null);
    try {
      const result = await getHuduContactSync();
      if (isFailure(result)) {
        setError(
          result.error ||
            t('integrations.hudu.contactSync.errors.load', {
              defaultValue: 'Failed to load the Hudu contact sync settings.',
            })
        );
      } else {
        setData(result.data);
        setSettings(result.data.settings);
      }
      const mappingResult = await listHuduContactMappings({ limit: mappingLimit });
      if (!isFailure(mappingResult)) {
        setMappings(mappingResult.data.mappings);
        setMappingTotal(mappingResult.data.total);
      }
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : t('integrations.hudu.contactSync.errors.load', {
              defaultValue: 'Failed to load the Hudu contact sync settings.',
            })
      );
    } finally {
      setIsLoading(false);
    }
  }, [mappingLimit, t]);

  useEffect(() => {
    void load();
  }, [load]);

  const layoutOptions = [
    {
      value: '',
      label: t('integrations.hudu.contactSync.layoutDefault', {
        defaultValue: 'Use layouts marked "Import as contacts"',
      }),
    },
    ...(data?.layouts ?? []).map((layout) => ({ value: String(layout.id), label: layout.name })),
  ];

  const selectedLayoutId = settings.layout_ids[0] ?? data?.designatedLayoutIds[0] ?? null;

  /**
   * An explicitly picked layout that is NOT marked "Import as contacts". The
   * sync reads it as People either way, and the asset import now leaves it
   * alone while the sync is on — say so, instead of letting one person quietly
   * become both a contact and an asset.
   */
  const undesignatedPick = settings.layout_ids.filter(
    (layoutId) => !(data?.designatedLayoutIds ?? []).includes(layoutId)
  );

  const handleSuggest = () => {
    if (!selectedLayoutId) {
      setError(
        t('integrations.hudu.contactSync.errors.noLayout', {
          defaultValue: 'Choose a Hudu People layout first.',
        })
      );
      return;
    }
    startSuggesting(async () => {
      setError(null);
      setSuccessMessage(null);
      const result = await suggestHuduContactFields({ layoutId: selectedLayoutId });
      if (isFailure(result)) {
        setError(
          result.error ||
            t('integrations.hudu.contactSync.errors.suggest', {
              defaultValue: 'Failed to read the Hudu layout fields.',
            })
        );
        return;
      }
      setSettings((prev) => ({ ...prev, field_map: { ...result.data.fieldMap, ...prev.field_map } }));
      setSuccessMessage(
        t('integrations.hudu.contactSync.success.suggested', {
          defaultValue: 'Field map suggested from the Hudu layout.',
        })
      );
    });
  };

  const handleSave = () => {
    startSaving(async () => {
      setError(null);
      setSuccessMessage(null);
      const result = await setHuduContactSync(settings, connectedAt);
      if (isFailure(result)) {
        setError(
          result.error ||
            t('integrations.hudu.contactSync.errors.save', {
              defaultValue: 'Failed to save the Hudu contact sync settings.',
            })
        );
        return;
      }
      setSettings(result.data.settings);
      setSuccessMessage(
        t('integrations.hudu.contactSync.success.saved', { defaultValue: 'Contact sync settings saved.' })
      );
    });
  };

  const handleRun = () => {
    startRunning(async () => {
      setError(null);
      setSuccessMessage(null);
      setRunIssues([]);
      const result = await syncAllHuduContacts();
      if (isFailure(result)) {
        setError(
          result.error ||
            t('integrations.hudu.contactSync.errors.run', {
              defaultValue: 'Failed to run the Hudu contact sync.',
            })
        );
        return;
      }
      const counts = result.data.contacts;
      setSuccessMessage(
        counts
          ? t('integrations.hudu.contactSync.success.ran', {
              defaultValue:
                '{{created}} contacts created · {{updated}} updated · {{pushed}} sent to Hudu · {{conflicts}} conflicts · {{review}} to review · {{failed}} failed',
              created: counts.created,
              updated: counts.updated,
              pushed: counts.pushedCreated + counts.pushedUpdated,
              conflicts: counts.conflicts,
              review: counts.needsReview ?? 0,
              failed: counts.failed,
            })
          : t('integrations.hudu.contactSync.success.ranDisabled', {
              defaultValue: 'Nothing to sync: enable contact sync and designate a People layout first.',
            })
      );
      // A count of failures is not a diagnosis: the run reports which record it
      // could not sync and why (a cross-client email clash, a rejected field).
      setRunIssues(result.data.errors ?? []);
      await load();
    });
  };

  const handleConfirm = (mappingId: string) => {
    startSaving(async () => {
      setError(null);
      const result = await confirmHuduContactMapping({ mappingId });
      if (isFailure(result)) {
        setError(
          result.error ||
            t('integrations.hudu.contactSync.errors.confirm', {
              defaultValue: 'Failed to confirm the Hudu contact link.',
            })
        );
        return;
      }
      setMappings((prev) =>
        prev.map((mapping) =>
          mapping.mapping_id === mappingId ? { ...mapping, pending: false } : mapping
        )
      );
    });
  };

  /**
   * Pick the side to keep for a parked conflict. The sync deliberately writes
   * nothing while both sides disagree, so the chosen side lands on the next run
   * ("Sync contacts now" right here applies it immediately).
   */
  const handleResolve = (mappingId: string, winner: HuduConflictResolution) => {
    startSaving(async () => {
      setError(null);
      setSuccessMessage(null);
      const result = await resolveHuduContactConflict({ mappingId, winner });
      if (isFailure(result)) {
        setError(
          result.error ||
            t('integrations.hudu.contactSync.errors.resolve', {
              defaultValue: 'Failed to resolve the Hudu contact conflict.',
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
          ? t('integrations.hudu.contactSync.success.resolvedAlga', {
              defaultValue:
                'Keeping the AlgaPSA values. They are written to Hudu on the next sync — use "Sync contacts now" to apply them immediately.',
            })
          : t('integrations.hudu.contactSync.success.resolvedHudu', {
              defaultValue:
                'Keeping the Hudu values. They are applied to the contact on the next sync — use "Sync contacts now" to apply them immediately.',
            })
      );
    });
  };

  const handleClear = (mappingId: string) => {
    startSaving(async () => {
      setError(null);
      const result = await clearHuduContactMapping({ mappingId });
      if (isFailure(result)) {
        setError(
          result.error ||
            t('integrations.hudu.contactSync.errors.clear', {
              defaultValue: 'Failed to clear the Hudu contact link.',
            })
        );
        return;
      }
      setMappings((prev) => prev.filter((mapping) => mapping.mapping_id !== mappingId));
    });
  };

  if (isLoading) {
    return (
      <Card id="hudu-contact-sync-manager">
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Users className="h-5 w-5" />
            {t('integrations.hudu.contactSync.title', { defaultValue: 'Contact sync' })}
          </CardTitle>
        </CardHeader>
        <CardContent>
          <div className="flex items-center justify-center py-8 text-muted-foreground">
            {t('integrations.hudu.contactSync.loading', { defaultValue: 'Loading contact sync settings...' })}
          </div>
        </CardContent>
      </Card>
    );
  }

  return (
    <Card id="hudu-contact-sync-manager">
      <CardHeader>
        <div className="flex items-start justify-between gap-4">
          <div>
            <CardTitle className="flex items-center gap-2">
              <Users className="h-5 w-5" />
              {t('integrations.hudu.contactSync.title', { defaultValue: 'Contact sync' })}
            </CardTitle>
            <CardDescription>
              {t('integrations.hudu.contactSync.description', {
                defaultValue:
                  'Sync Hudu People assets with AlgaPSA contacts. Contacts owned by the Entra sync never take field changes from Hudu.',
              })}
            </CardDescription>
          </div>
          <Switch
            id="hudu-contact-sync-enabled"
            checked={settings.enabled}
            onCheckedChange={(enabled) => setSettings((prev) => ({ ...prev, enabled }))}
            disabled={busy}
          />
        </div>
      </CardHeader>
      <CardContent className="space-y-4">
        {successMessage && (
          <Alert id="hudu-contact-sync-success" variant="success">
            <AlertDescription>{successMessage}</AlertDescription>
          </Alert>
        )}
        {error && (
          <Alert id="hudu-contact-sync-error" variant="destructive">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}
        {runIssues.length > 0 && (
          <Alert id="hudu-contact-sync-issues" variant="warning">
            <AlertDescription>
              <p className="font-medium">
                {t('integrations.hudu.contactSync.issuesTitle', {
                  defaultValue: 'Some records could not be synced:',
                })}
              </p>
              <ul className="mt-1 list-disc space-y-1 pl-5">
                {runIssues.map((issue, index) => (
                  <li key={issue} id={`hudu-contact-sync-issue-${index}`} className="text-xs">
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
              {t('integrations.hudu.contactSync.directionLabel', { defaultValue: 'Direction' })}
            </p>
            <CustomSelect
              id="hudu-contact-sync-direction"
              options={directionOptions}
              value={settings.direction}
              onValueChange={(value) =>
                setSettings((prev) => ({ ...prev, direction: value as HuduContactSyncSettings['direction'] }))
              }
              disabled={busy}
              className="w-full"
            />
          </div>

          <div className="space-y-1">
            <p className="text-sm font-medium">
              {t('integrations.hudu.contactSync.layoutLabel', { defaultValue: 'People layout' })}
            </p>
            <CustomSelect
              id="hudu-contact-sync-layout"
              options={layoutOptions}
              value={settings.layout_ids.length > 0 ? String(settings.layout_ids[0]) : ''}
              onValueChange={(value) =>
                setSettings((prev) => ({ ...prev, layout_ids: value ? [Number(value)] : [] }))
              }
              disabled={busy}
              className="w-full"
            />
          </div>

          <div className="space-y-1">
            <p className="text-sm font-medium">
              {t('integrations.hudu.contactSync.deactivationLabel', { defaultValue: 'Deactivations' })}
            </p>
            <CustomSelect
              id="hudu-contact-sync-deactivation"
              options={deactivationOptions}
              value={settings.deactivation}
              onValueChange={(value) =>
                setSettings((prev) => ({
                  ...prev,
                  deactivation: value as HuduContactSyncSettings['deactivation'],
                }))
              }
              disabled={busy}
              className="w-full"
            />
          </div>

        </div>

        {settings.direction === 'two_way' && (
          <Alert id="hudu-contact-sync-conflict-hint" variant="info">
            <AlertDescription>
              {t('integrations.hudu.contactSync.conflictHint', {
                defaultValue:
                  'When both sides change the same contact, nothing is written. The link is flagged below and waits for you to choose which side to keep.',
              })}
            </AlertDescription>
          </Alert>
        )}

        {undesignatedPick.length > 0 && (
          <Alert id="hudu-contact-sync-layout-warning" variant="warning">
            <AlertDescription>
              {t('integrations.hudu.contactSync.layoutWarning', {
                defaultValue:
                  'This layout is not marked "Import as contacts". While contact sync is on, its assets are read as people here and left out of the asset import.',
              })}
            </AlertDescription>
          </Alert>
        )}

        <div className="space-y-2 rounded-md border p-3">
          <div className="flex items-center justify-between gap-2">
            <p className="text-sm font-medium">
              {t('integrations.hudu.contactSync.fieldMapLabel', { defaultValue: 'Field map' })}
            </p>
            <Button
              id="hudu-contact-sync-suggest-btn"
              size="sm"
              variant="outline"
              onClick={handleSuggest}
              disabled={busy}
            >
              <Wand2 className="mr-2 h-4 w-4" />
              {isSuggesting
                ? t('integrations.hudu.contactSync.buttons.suggesting', { defaultValue: 'Suggesting...' })
                : t('integrations.hudu.contactSync.buttons.suggest', { defaultValue: 'Suggest from layout' })}
            </Button>
          </div>
          <p className="text-xs text-muted-foreground">
            {t('integrations.hudu.contactSync.fieldMapHint', {
              defaultValue: 'Enter the Hudu field label exactly as it appears on the layout.',
            })}
          </p>
          <div className="grid gap-3 sm:grid-cols-2">
            {HUDU_CONTACT_FIELDS.map((field) => (
              <Input
                key={field}
                id={`hudu-contact-field-${field}`}
                type="text"
                label={fieldLabel(field)}
                placeholder={t('integrations.hudu.contactSync.fieldPlaceholder', {
                  defaultValue: 'Hudu field label',
                })}
                value={settings.field_map[field] ?? ''}
                onChange={(event) =>
                  setSettings((prev) => ({
                    ...prev,
                    field_map: { ...prev.field_map, [field]: event.target.value },
                  }))
                }
                disabled={busy}
              />
            ))}
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-end gap-2 border-t pt-4">
          <Button
            id="hudu-contact-sync-run-btn"
            size="sm"
            variant="outline"
            onClick={handleRun}
            disabled={busy}
          >
            <RefreshCw className={`mr-2 h-4 w-4 ${isRunning ? 'animate-spin' : ''}`} />
            {isRunning
              ? t('integrations.hudu.contactSync.buttons.running', { defaultValue: 'Syncing...' })
              : t('integrations.hudu.contactSync.buttons.run', { defaultValue: 'Sync contacts now' })}
          </Button>
          <Button id="hudu-contact-sync-save-btn" size="sm" onClick={handleSave} disabled={busy}>
            <Save className="mr-2 h-4 w-4" />
            {isSaving
              ? t('common:actions.saving')
              : t('integrations.hudu.contactSync.buttons.save', { defaultValue: 'Save contact sync' })}
          </Button>
        </div>

        {mappings.length > 0 && (
          <div className="rounded-lg border">
            <table id="hudu-contact-mappings-table" className="w-full text-sm">
              <thead>
                <tr className="border-b bg-muted/50 text-left">
                  <th className="px-4 py-2 font-medium">
                    {t('integrations.hudu.contactSync.table.contact', { defaultValue: 'Contact' })}
                  </th>
                  <th className="px-4 py-2 font-medium">
                    {t('integrations.hudu.contactSync.table.huduPerson', { defaultValue: 'Hudu person' })}
                  </th>
                  <th className="px-4 py-2 font-medium">
                    {t('integrations.hudu.contactSync.table.status', { defaultValue: 'Status' })}
                  </th>
                  <th className="px-4 py-2" />
                </tr>
              </thead>
              <tbody className="divide-y">
                {mappings.map((mapping) => (
                  <tr key={mapping.mapping_id} id={`hudu-contact-mapping-${mapping.mapping_id}`}>
                    <td className="px-4 py-2">
                      <div className="font-medium">{mapping.contact_name ?? mapping.contact_id}</div>
                      {mapping.contact_email && (
                        <div className="text-xs text-muted-foreground">{mapping.contact_email}</div>
                      )}
                    </td>
                    <td className="px-4 py-2">
                      {mapping.url ? (
                        <a
                          id={`hudu-contact-mapping-link-${mapping.mapping_id}`}
                          href={mapping.url}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1 text-[rgb(var(--color-primary-600))] hover:underline"
                        >
                          {mapping.hudu_name ?? mapping.hudu_asset_id}
                          <ExternalLink className="h-3.5 w-3.5 shrink-0" />
                        </a>
                      ) : (
                        <span>{mapping.hudu_name ?? mapping.hudu_asset_id}</span>
                      )}
                    </td>
                    <td className="px-4 py-2">
                      <div className="flex flex-wrap gap-1">
                        {mapping.pending && (
                          <Badge id={`hudu-contact-review-${mapping.mapping_id}`} variant="warning">
                            {t('integrations.hudu.contactSync.reviewBadge', {
                              defaultValue: 'Needs review',
                            })}
                          </Badge>
                        )}
                        {mapping.conflict && (
                          <Badge id={`hudu-contact-conflict-${mapping.mapping_id}`} variant="warning">
                            {t('integrations.hudu.contactSync.conflictBadge', { defaultValue: 'Conflict' })}
                          </Badge>
                        )}
                        {mapping.stale && (
                          <Badge id={`hudu-contact-stale-${mapping.mapping_id}`} variant="secondary">
                            {t('integrations.hudu.contactSync.staleBadge', { defaultValue: 'Stale' })}
                          </Badge>
                        )}
                        {!mapping.conflict && !mapping.stale && !mapping.pending && (
                          <Badge id={`hudu-contact-synced-${mapping.mapping_id}`} variant="success">
                            {t('integrations.hudu.contactSync.syncedBadge', { defaultValue: 'Synced' })}
                          </Badge>
                        )}
                      </div>
                    </td>
                    <td className="px-4 py-2 text-right">
                      <div className="flex justify-end gap-2">
                        {mapping.pending && (
                          <Button
                            id={`hudu-contact-confirm-${mapping.mapping_id}`}
                            size="sm"
                            onClick={() => handleConfirm(mapping.mapping_id)}
                            disabled={busy}
                          >
                            {t('integrations.hudu.contactSync.buttons.confirm', {
                              defaultValue: 'Confirm link',
                            })}
                          </Button>
                        )}
                        {mapping.conflict && (
                          <>
                            <Button
                              id={`hudu-contact-keep-alga-${mapping.mapping_id}`}
                              size="sm"
                              onClick={() => handleResolve(mapping.mapping_id, 'alga')}
                              disabled={busy}
                            >
                              {t('integrations.hudu.contactSync.buttons.keepAlga', {
                                defaultValue: 'Keep AlgaPSA',
                              })}
                            </Button>
                            <Button
                              id={`hudu-contact-keep-hudu-${mapping.mapping_id}`}
                              size="sm"
                              onClick={() => handleResolve(mapping.mapping_id, 'hudu')}
                              disabled={busy}
                            >
                              {t('integrations.hudu.contactSync.buttons.keepHudu', {
                                defaultValue: 'Keep Hudu',
                              })}
                            </Button>
                          </>
                        )}
                        <Button
                          id={`hudu-contact-clear-${mapping.mapping_id}`}
                          size="sm"
                          variant="outline"
                          onClick={() => handleClear(mapping.mapping_id)}
                          disabled={busy}
                        >
                          {t('integrations.hudu.contactSync.buttons.clear', { defaultValue: 'Unlink' })}
                        </Button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <div className="flex items-center justify-between gap-2 border-t px-4 py-2">
              <p className="text-xs text-muted-foreground">
                {t('integrations.hudu.contactSync.mappingCount', {
                  defaultValue: 'Showing {{shown}} of {{total}} links',
                  shown: mappings.length,
                  total: mappingTotal,
                })}
              </p>
              {mappingTotal > mappings.length &&
                (mappings.length < MAPPING_LIMIT_CAP ? (
                  <Button
                    id="hudu-contact-mappings-more-btn"
                    size="sm"
                    variant="outline"
                    onClick={() => setMappingLimit((limit) => limit + MAPPING_PAGE_SIZE)}
                    disabled={busy}
                  >
                    {t('integrations.hudu.contactSync.buttons.showMore', { defaultValue: 'Show more' })}
                  </Button>
                ) : (
                  <p id="hudu-contact-mappings-cap-note" className="text-xs text-muted-foreground">
                    {t('integrations.hudu.contactSync.mappingCapNote', {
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
