'use client';

import React, { useMemo, useRef } from 'react';
import {
  externalLinkUrlTemplate,
  externalRealmFromUrl,
  renderExternalLinkUrl,
  type ExternalEntityLinkEntityType,
  type ExternalSystemOption,
} from '@alga-psa/types';
import { FormField } from '../FormField';
import { Input } from '../Input';
import { Label } from '../Label';
import CustomSelect from '../CustomSelect';
import { useTranslation } from '../../lib/i18n/client';
import { useExternalSystemLabel } from './useExternalSystemLabel';

/**
 * The identity fields of an external link (system, external id, realm, URL, title) with the
 * resolved-URL preview. Shared by the "External links" dialog of tickets, tasks and projects and by the
 * ticket template editor's "Documentation links" dialog so the forms cannot drift.
 */

export interface ExternalLinkFieldsValue {
  system: string;
  externalId: string;
  realm: string;
  url: string;
  title: string;
}

export const EMPTY_EXTERNAL_LINK_FIELDS: ExternalLinkFieldsValue = {
  system: '',
  externalId: '',
  realm: '',
  url: '',
  title: '',
};

/**
 * The URL a link would open: an explicit URL, else the system's template filled in. Null if neither resolves.
 * A project has its own address in a system, so its entity type has to be given; without one the link is on an item.
 */
export function resolveExternalLinkPreview(
  system: ExternalSystemOption | null | undefined,
  value: Pick<ExternalLinkFieldsValue, 'externalId' | 'realm' | 'url'>,
  entityType?: ExternalEntityLinkEntityType,
): string | null {
  if (!system) return null;
  return renderExternalLinkUrl(system, {
    entity_type: entityType,
    external_id: value.externalId.trim(),
    realm: value.realm.trim() || null,
    url: value.url.trim() || null,
  });
}

interface ExternalLinkFieldsProps {
  id: string;
  systems: ExternalSystemOption[];
  systemsLoading?: boolean;
  /** What the link is on; see `resolveExternalLinkPreview`. */
  entityType?: ExternalEntityLinkEntityType;
  value: ExternalLinkFieldsValue;
  onChange: (patch: Partial<ExternalLinkFieldsValue>) => void;
  /** What is wrong with a value now. The surrounding `Form` decides when it shows. */
  errors?: Partial<Record<'system' | 'externalId' | 'url', string | null>>;
  /** System, external id and realm are immutable once a link exists. */
  lockIdentity?: boolean;
  /** Show the optional title input (the ticket dialog and the template editor both do). */
  showTitle?: boolean;
  disabled?: boolean;
}

export function ExternalLinkFields({
  id,
  systems,
  systemsLoading = false,
  entityType,
  value,
  onChange,
  errors,
  lockIdentity = false,
  showTitle = true,
  disabled = false,
}: ExternalLinkFieldsProps) {
  const { t } = useTranslation('features/tickets');
  const systemLabel = useExternalSystemLabel();

  const systemOptions = useMemo(() => {
    const optionFor = (system: ExternalSystemOption) => ({ value: system.key, label: systemLabel(system.key, system.label) });
    const builtIns = systems.filter((system) => !system.isCustom).map(optionFor);
    const customs = systems.filter((system) => system.isCustom).map(optionFor);
    const options: { value: string; label: string; disabled?: boolean }[] = [];
    if (builtIns.length > 0) {
      options.push({
        value: '__group-builtin',
        label: t('externalLinks.fields.builtInGroup', 'Built-in systems'),
        disabled: true,
      });
      options.push(...builtIns);
    }
    if (customs.length > 0) {
      options.push({
        value: '__group-custom',
        label: t('externalLinks.fields.customGroup', 'Custom systems'),
        disabled: true,
      });
      options.push(...customs);
    }
    return options;
  }, [systems, systemLabel, t]);

  const selectedSystem = useMemo(
    () => systems.find((system) => system.key === value.system) ?? null,
    [systems, value.system],
  );

  const urlTemplate = externalLinkUrlTemplate(selectedSystem, { entity_type: entityType });

  // A realm input is shown when the definition names one, or when its template consumes `{realm}`
  // even though no human label was declared (custom systems). Otherwise a `custom:<slug>` template
  // with `{realm}` could never be completed here and would demand an explicit URL override.
  const realmField = useMemo(() => {
    if (!selectedSystem) return null;
    const needsRealm = urlTemplate?.includes('{realm}') ?? false;
    if (!selectedSystem.realmLabel && !needsRealm) return null;
    return { label: selectedSystem.realmLabelKey
      ? t(selectedSystem.realmLabelKey, selectedSystem.realmLabel ?? 'Realm')
      : selectedSystem.realmLabel ?? t('externalLinks.fields.realm', 'Realm') };
  }, [selectedSystem, urlTemplate, t]);

  const previewHref = useMemo(
    () => resolveExternalLinkPreview(selectedSystem, value, entityType),
    [selectedSystem, value, entityType],
  );

  // Fills the site from the URL while the user has not typed one. A value filled here keeps following
  // the URL, so replacing the URL cannot leave the previous record's site behind.
  const filledRealm = useRef<string | null>(null);
  const changeIdentity = (patch: Partial<ExternalLinkFieldsValue>) => {
    const next = { ...value, ...patch };
    const typed = next.realm.trim() !== '' && next.realm !== filledRealm.current;
    if (lockIdentity || typed) return onChange(patch);
    const system = systems.find((candidate) => candidate.key === next.system) ?? null;
    const fromUrl = externalRealmFromUrl(system, {
      entity_type: entityType,
      external_id: next.externalId,
      url: next.url,
    });
    const realm = fromUrl ?? (next.url.trim() ? '' : next.realm);
    filledRealm.current = realm || null;
    onChange(realm === next.realm ? patch : { ...patch, realm });
  };

  return (
    <>
      <FormField label={t('externalLinks.fields.system', 'System')} error={errors?.system}>
        <CustomSelect
          id={`${id}-system`}
          options={systemOptions}
          value={value.system}
          onValueChange={(next) => changeIdentity({ system: next })}
          placeholder={
            systemsLoading
              ? t('externalLinks.fields.loadingSystems', 'Loading systems...')
              : t('externalLinks.fields.selectSystem', 'Select a system')
          }
          disabled={disabled || lockIdentity || systemsLoading}
          required
        />
      </FormField>

      <FormField label={t('externalLinks.fields.externalId', 'External ID')} error={errors?.externalId}>
        <Input
          id={`${id}-external-id`}
          value={value.externalId}
          onChange={(event) => changeIdentity({ externalId: event.target.value })}
          disabled={disabled || lockIdentity}
          placeholder={t('externalLinks.fields.externalIdPlaceholder', 'e.g. 42 or 1234567890')}
        />
      </FormField>

      {realmField ? (
        <div className="space-y-label">
          <Label htmlFor={`${id}-realm`}>{realmField.label}</Label>
          <Input
            id={`${id}-realm`}
            value={value.realm}
            onChange={(event) => {
              filledRealm.current = null;
              onChange({ realm: event.target.value });
            }}
            disabled={disabled || lockIdentity}
          />
        </div>
      ) : null}

      <FormField label={t('externalLinks.fields.url', 'URL')} error={errors?.url}>
        <div className="space-y-label">
          <Input
            id={`${id}-url`}
            type="url"
            value={value.url}
            onChange={(event) => changeIdentity({ url: event.target.value })}
            disabled={disabled}
            placeholder={
              (urlTemplate || selectedSystem?.allowTextIdentity)
                ? t('externalLinks.fields.urlOptional', 'Optional override')
                : t('externalLinks.fields.urlRequired', 'https://...')
            }
          />
          {previewHref ? (
            <p className="break-all text-xs text-[rgb(var(--color-text-500))]">
              {t('externalLinks.fields.urlPreview', 'Opens:')}{' '}
              <span className="text-[rgb(var(--color-text-600))]">{previewHref}</span>
            </p>
          ) : urlTemplate ? (
            <p className="text-xs text-[rgb(var(--color-text-500))]">
              {t('externalLinks.fields.urlPreviewIncomplete', 'Fill in the fields above to preview the link.')}
            </p>
          ) : null}
        </div>
      </FormField>

      {showTitle ? (
        <div className="space-y-label">
          <Label htmlFor={`${id}-title`}>{t('externalLinks.fields.title', 'Title')}</Label>
          <Input
            id={`${id}-title`}
            value={value.title}
            maxLength={500}
            onChange={(event) => onChange({ title: event.target.value })}
            disabled={disabled}
            placeholder={t('externalLinks.fields.titlePlaceholder', 'Optional, e.g. the article name')}
          />
        </div>
      ) : null}
    </>
  );
}
