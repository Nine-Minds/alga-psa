'use client';

import { compileLinearRegex } from '@alga-psa/shared/lib/linearRegex';
import React from 'react';
import { PencilLine } from 'lucide-react';
import { EntraSection } from './EntraSection';
import { Button } from '@alga-psa/ui/components/Button';
import { CreateButton } from '@alga-psa/ui/components/CreateButton';
import { AsyncSearchableSelect } from '@alga-psa/ui/components/AsyncSearchableSelect';
import { SettingsPart, SettingsRow, SettingsSwitchField } from '@alga-psa/ui/components/SettingsSection';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { Code } from '@alga-psa/ui/components/Code';
import { Checkbox } from '@alga-psa/ui/components/Checkbox';
import {
  getEntraConfirmedMappings,
  runEntraPreflight,
  updateEntraFieldSyncConfig,
  getEntraUserFilterDefaults,
  updateEntraUserFilterDefaults,
  type EntraConfirmedMapping,
  type EntraFieldSyncConfig,
  type EntraPreflightResponse,
} from '@alga-psa/integrations/actions';
import { ContactPreflightReport } from './ContactPreflightReport';
import {
  DEFAULT_ENTRA_FIELD_SYNC_CONFIG,
  ENTRA_OVERWRITE_RULES,
  normalizeEntraFieldSyncConfig,
} from './fieldSyncModel';

export { DEFAULT_ENTRA_FIELD_SYNC_CONFIG, normalizeEntraFieldSyncConfig };

/**
 * Overwrite rules default off — a sync that quietly rewrites a technician's
 * carefully corrected contact record is the fastest way to lose trust in it.
 */
const OVERWRITE_RULES = ENTRA_OVERWRITE_RULES;

interface FieldSyncRulesProps {
  config: EntraFieldSyncConfig;
  onConfigChange: (config: EntraFieldSyncConfig) => void;
  onSaved?: () => void | Promise<void>;
  /** Rendered by the setup wizard as well as the console tab. */
  headerSlot?: React.ReactNode;
  /**
   * The pilot step already shows a preview of the client being piloted, and two
   * preview controls on one screen is a question about which one is authoritative.
   */
  showPreview?: boolean;
}

/**
 * The field rules, in one place, used by both the wizard and the console.
 *
 * Two things were missing rather than merely hidden: the rules were behind a
 * default-off flag, and the "mark contacts inactive when the Microsoft account
 * is disabled" behaviour ran unconditionally with no name and no control. Both
 * are now stated and settable, and "preview effect" runs a real preflight with
 * the pending rules applied so the effect of a toggle can be seen before it is
 * saved.
 */
export function FieldSyncRules({
  config,
  onConfigChange,
  onSaved,
  headerSlot,
  showPreview = true,
}: FieldSyncRulesProps): React.JSX.Element {
  const { t } = useTranslation('msp/integrations');
  const [saving, setSaving] = React.useState(false);
  const [message, setMessage] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  /** Which of the two saves the message below belongs to, so it stands under that button. */
  const [feedbackAt, setFeedbackAt] = React.useState<'rules' | 'filter'>('rules');

  const [mappings, setMappings] = React.useState<EntraConfirmedMapping[]>([]);
  const [previewClient, setPreviewClient] = React.useState<string>('');
  const [previewBusy, setPreviewBusy] = React.useState(false);
  const [preview, setPreview] = React.useState<EntraPreflightResponse | null>(null);
  const [userFilter, setUserFilter] = React.useState({ version: 1 as const, memberUsersOnly: false, licensedUsersOnly: false, includeGroupIds: [] as string[], excludeGroupIds: [] as string[], exclusionPatterns: [] as string[], deactivateExcludedContacts: false, importSharedMailboxes: false });
  const [patternDraft, setPatternDraft] = React.useState('');
  const [filterSaving, setFilterSaving] = React.useState(false);

  React.useEffect(() => {
    let cancelled = false;
    void getEntraUserFilterDefaults().then(result => {
      if (!cancelled && !('error' in result) && result.data) {
        const data = 'config' in result.data ? result.data.config : result.data;
        setUserFilter(data);
      }
    });
    return () => { cancelled = true; };
  }, []);

  const saveUserFilter = async () => {
    setFilterSaving(true);
    setFeedbackAt('filter');
    setError(null);
    setMessage(null);
    try {
      const result = await updateEntraUserFilterDefaults(userFilter);
      if ('error' in result) setError(result.error || t('integrations.entra.userImportFilter.saveFailed'));
      else setMessage(t('integrations.entra.userImportFilter.saved'));
    } finally { setFilterSaving(false); }
  };

  React.useEffect(() => {
    let cancelled = false;
    const load = async () => {
      const result = await getEntraConfirmedMappings();
      if (cancelled || 'error' in result) {
        return;
      }
      const rows = result.data?.mappings || [];
      setMappings(rows);
      setPreviewClient((current) => current || rows[0]?.managedTenantId || '');
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, []);

  const setRule = (key: keyof EntraFieldSyncConfig, value: boolean) => {
    setMessage(null);
    setPreview(null);
    onConfigChange({ ...config, [key]: value });
  };

  const handleSave = React.useCallback(async () => {
    setSaving(true);
    setFeedbackAt('rules');
    setError(null);
    setMessage(null);
    try {
      const result = await updateEntraFieldSyncConfig(config);
      if ('error' in result) {
        setError(result.error || t('integrations.entra.settings.fieldSync.saveFailed'));
        return;
      }
      setMessage(t('integrations.entra.settings.fieldSync.saved'));
      await onSaved?.();
    } finally {
      setSaving(false);
    }
  }, [config, onSaved, t]);

  const clientLabelOf = React.useCallback(
    (mapping: EntraConfirmedMapping) =>
      mapping.clientName || mapping.displayName || mapping.entraTenantId,
    []
  );

  const selectedPreviewClientLabel = React.useMemo(() => {
    const match = mappings.find((mapping) => mapping.managedTenantId === previewClient);
    return match ? clientLabelOf(match) : undefined;
  }, [clientLabelOf, mappings, previewClient]);

  /**
   * The whole mapped list is already in state, so the search is local — this
   * exists to satisfy the picker's async contract, not to reach a server.
   */
  const loadPreviewClientOptions = React.useCallback(
    async ({ search, page, limit }: { search: string; page: number; limit: number }) => {
      const needle = search.trim().toLowerCase();
      const matches = mappings
        .filter((mapping) => {
          if (!needle) return true;
          return [clientLabelOf(mapping), mapping.primaryDomain, mapping.entraTenantId]
            .filter((value): value is string => Boolean(value))
            .some((value) => value.toLowerCase().includes(needle));
        })
        .map((mapping) => ({
          value: mapping.managedTenantId,
          label: clientLabelOf(mapping),
        }));

      const start = Math.max(0, (page - 1) * limit);
      return { options: matches.slice(start, start + limit), total: matches.length };
    },
    [clientLabelOf, mappings]
  );

  const handlePreviewRules = React.useCallback(async () => {
    if (!previewClient) {
      return;
    }
    setPreviewBusy(true);
    setFeedbackAt('rules');
    setError(null);
    setMessage(null);
    try {
      // Preview with the rules as edited, not as stored: the question an
      // operator is asking is "what would turning this on do?".
      const result = await runEntraPreflight({
        managedTenantId: previewClient,
        fieldSyncConfig: config,
      });
      if ('error' in result) {
        setError(result.error || t('integrations.entra.pilot.errors.preflightFailed'));
        return;
      }
      setPreview(result.data || null);
    } finally {
      setPreviewBusy(false);
    }
  }, [config, previewClient, t]);

  const feedback = (
    <>
      {message ? (
        <p className="text-sm text-muted-foreground" id="entra-field-sync-message">
          {message}
        </p>
      ) : null}
      {error ? (
        <p className="text-sm text-destructive" id="entra-field-sync-error">
          {error}
        </p>
      ) : null}
    </>
  );

  return (
    <EntraSection
      id="entra-field-sync-controls-panel"
      icon={PencilLine}
      title={t('integrations.entra.settings.fieldSync.title')}
      description={t('integrations.entra.settings.fieldSync.description')}
      action={headerSlot}
    >
      {OVERWRITE_RULES.map((option) => (
        <SettingsSwitchField
          key={option.key}
          id={`entra-field-sync-${option.key}`}
          checked={Boolean(config[option.key])}
          onCheckedChange={(value) => setRule(option.key, value)}
          disabled={saving}
          label={t(option.labelKey)}
          help={t(option.descriptionKey)}
        />
      ))}
      <SettingsSwitchField
        id="entra-field-sync-markInactiveWhenDisabled"
        checked={config.markInactiveWhenDisabled !== false}
        onCheckedChange={(value) => setRule('markInactiveWhenDisabled', value)}
        disabled={saving}
        label={t('integrations.entra.settings.fieldSync.options.markInactiveWhenDisabled.label')}
        help={t('integrations.entra.settings.fieldSync.options.markInactiveWhenDisabled.description')}
      />

      <SettingsRow>
        <Button
          id="entra-field-sync-save"
          type="button"
          size="sm"
          onClick={() => void handleSave()}
          disabled={saving}
        >
          {saving
            ? t('common:actions.saving')
            : t('integrations.entra.settings.fieldSync.save')}
        </Button>
      </SettingsRow>
      {feedbackAt === 'rules' ? feedback : null}

      <div id="entra-who-gets-imported-panel">
        <SettingsPart
          title={t('integrations.entra.userImportFilter.title')}
          help={t('integrations.entra.userImportFilter.defaultsDescription', { defaultValue: 'These settings are the defaults for managed tenants. Managed tenants can override them.' })}
        >
          <div className="space-y-board-card">
            {(['memberUsersOnly', 'licensedUsersOnly', 'deactivateExcludedContacts', 'importSharedMailboxes'] as const).map(key => (
              <label key={key} className="flex items-center gap-toolbar text-sm">
                <Checkbox id={`entra-user-filter-${key}`} checked={userFilter[key]} disabled={filterSaving} onChange={event => setUserFilter(current => ({ ...current, [key]: event.target.checked }))} />
                {t(`integrations.entra.userImportFilter.${key}`, { defaultValue: key === 'memberUsersOnly' ? 'Members only' : key === 'licensedUsersOnly' ? 'Licensed users only' : 'Deactivate excluded contacts' })}
              </label>
            ))}
          </div>
          <SettingsRow>
            <input id="entra-user-filter-pattern-input" className="min-w-0 flex-1 rounded border bg-background px-control-x h-control text-sm" value={patternDraft} onChange={event => setPatternDraft(event.target.value)} placeholder={t('integrations.entra.userImportFilter.patternPlaceholder', { defaultValue: 'Exclusion regular expression' })} />
            <CreateButton
              id="entra-user-filter-add-pattern-button"
              type="button"
              variant="outline"
              onClick={() => { try { compileLinearRegex(patternDraft, { ignoreCase: true }); setUserFilter(current => ({ ...current, exclusionPatterns: [...new Set([...current.exclusionPatterns, patternDraft])] })); setPatternDraft(''); setError(null); } catch { setFeedbackAt('filter'); setMessage(null); setError(t('integrations.entra.userImportFilter.invalidPattern', { defaultValue: 'Invalid regular expression.' })); } }}
              label={t('integrations.entra.userImportFilter.addPattern', { defaultValue: 'Add pattern' })}
            />
          </SettingsRow>
          {userFilter.exclusionPatterns.length > 0 ? <ul className="space-y-fact text-sm">{userFilter.exclusionPatterns.map(pattern => <li key={pattern} className="flex items-center justify-between"><Code>{pattern}</Code><button id={`entra-user-filter-remove-pattern-${userFilter.exclusionPatterns.indexOf(pattern)}`} type="button" className="text-destructive" onClick={() => setUserFilter(current => ({ ...current, exclusionPatterns: current.exclusionPatterns.filter(item => item !== pattern) }))}>{t('integrations.entra.userImportFilter.remove', { defaultValue: 'Remove' })}</button></li>)}</ul> : null}
          <SettingsRow>
            <Button id="entra-user-filter-save-button" type="button" size="sm" disabled={filterSaving} onClick={() => void saveUserFilter()}>{filterSaving ? t('common:actions.saving') : t('integrations.entra.userImportFilter.save', { defaultValue: 'Save filter' })}</Button>
          </SettingsRow>
          {feedbackAt === 'filter' ? feedback : null}
        </SettingsPart>
      </div>

      {showPreview && mappings.length > 0 ? (
        <div id="entra-field-sync-preview-panel">
          <SettingsPart
            title={t('integrations.entra.settings.fieldSync.previewTitle')}
            help={t('integrations.entra.settings.fieldSync.previewDescription')}
          >
            <SettingsRow>
              {/* Searchable, because this list is every mapped client and a
                  plain select stops being usable somewhere around thirty. The
                  options are already in memory, so the search is local. */}
              <AsyncSearchableSelect
                id="entra-field-sync-preview-client"
                label={t('integrations.entra.settings.fieldSync.previewClientLabel')}
                value={previewClient}
                onChange={setPreviewClient}
                loadOptions={loadPreviewClientOptions}
                searchPlaceholder={t('integrations.entra.settings.fieldSync.previewClientSearch')}
                emptyMessage={t('integrations.entra.settings.fieldSync.previewClientEmpty')}
                selectedLabel={selectedPreviewClientLabel}
                disabled={saving || previewBusy}
              />
              {/* size default, not sm: it has the picker's height, so the two
                  controls in this row are the same object, not two objects that
                  happen to share a bottom edge. */}
              <Button
                id="entra-field-sync-preview"
                type="button"
                variant="outline"
                onClick={() => void handlePreviewRules()}
                disabled={saving || previewBusy || !previewClient}
              >
                {previewBusy
                  ? t('integrations.entra.settings.fieldSync.previewing')
                  : t('integrations.entra.settings.fieldSync.preview')}
              </Button>
            </SettingsRow>

            {preview ? (
              <ContactPreflightReport
                report={preview}
                onRecheck={() => void handlePreviewRules()}
                rechecking={previewBusy}
              />
            ) : null}
          </SettingsPart>
        </div>
      ) : null}
    </EntraSection>
  );
}

export default FieldSyncRules;
