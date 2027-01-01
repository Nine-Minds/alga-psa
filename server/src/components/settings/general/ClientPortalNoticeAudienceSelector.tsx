'use client';

import React, { useEffect, useMemo, useState } from 'react';
import type { ITag } from '@alga-psa/types';
import type { NoticeAudienceType } from '@alga-psa/client-portal/lib/clientPortalNotices';
import { previewClientPortalNoticeAudience } from '@alga-psa/client-portal/actions/client-portal-actions/clientPortalNoticeActions';
import {
  AsyncClientPicker,
  type PickerClientOption,
} from '@alga-psa/ui/components/AsyncClientPicker';
import { Badge } from '@alga-psa/ui/components/Badge';
import { FieldError } from '@alga-psa/ui/components/FieldParts';
import { RadioGroup } from '@alga-psa/ui/components/RadioGroup';
import { TagFilter } from '@alga-psa/ui/components/tags/TagFilter';
import { isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { searchClientsForPicker } from '@alga-psa/clients/actions/clientPickerActions';
import { findAllTagsByType } from '@alga-psa/tags/actions/tagActions';

interface ClientPortalNoticeAudienceSelectorProps {
  audienceType: NoticeAudienceType;
  clientIds: string[];
  tagIds: string[];
  onAudienceTypeChange: (type: NoticeAudienceType) => void;
  onClientIdsChange: (ids: string[]) => void;
  onTagIdsChange: (ids: string[]) => void;
  /** Clients already on the notice (edit), so the picker can name them without a search. */
  knownClients?: readonly PickerClientOption[];
  /** Tags already on the notice (edit), kept selectable even if the tag list omits them. */
  knownTags?: ReadonlyArray<{ id: string; name: string }>;
  errorFor: (path: string) => string | undefined;
  disabled?: boolean;
}

const PREVIEW_DEBOUNCE_MS = 300;
const PREVIEW_NAME_LIMIT = 8;

/**
 * Audience choice for a notice. Only the picker that matches the selected type renders.
 * Clients use the standard multi-select `AsyncClientPicker` (server-side search, scoped to the
 * caller's client access). Tags use the standard `TagFilter` over the tenant's client tags,
 * the same pairing the client list and the service request audience editor use.
 */
export function ClientPortalNoticeAudienceSelector({
  audienceType,
  clientIds,
  tagIds,
  onAudienceTypeChange,
  onClientIdsChange,
  onTagIdsChange,
  knownClients,
  knownTags,
  errorFor,
  disabled = false,
}: ClientPortalNoticeAudienceSelectorProps) {
  const { t } = useTranslation('msp/settings');
  const [tagOptions, setTagOptions] = useState<ITag[]>([]);
  const [tagsFailed, setTagsFailed] = useState(false);
  const [reach, setReach] = useState<string[] | null>(null);

  useEffect(() => {
    if (audienceType !== 'tags' || tagOptions.length > 0) return;
    let cancelled = false;
    findAllTagsByType('client')
      .then((result) => {
        if (cancelled) return;
        if (Array.isArray(result)) {
          setTagOptions(result);
          setTagsFailed(false);
        } else {
          setTagsFailed(true);
        }
      })
      .catch(() => { if (!cancelled) setTagsFailed(true); });
    return () => { cancelled = true; };
  }, [audienceType, tagOptions.length]);

  // Tags on the notice that the list omits (for instance no longer applied to any client)
  // still show by name and can be deselected.
  const allTags = useMemo<ITag[]>(() => {
    const byId = new Map(tagOptions.map((tag) => [tag.tag_id, tag]));
    for (const known of knownTags ?? []) {
      if (!byId.has(known.id)) {
        byId.set(known.id, { tag_id: known.id, tag_text: known.name, tagged_id: '', tagged_type: 'client' } as ITag);
      }
    }
    return [...byId.values()];
  }, [tagOptions, knownTags]);

  const selectedTags = allTags.filter((tag) => tagIds.includes(tag.tag_id));

  const toggleTag = (text: string) => {
    const tag = allTags.find((item) => item.tag_text === text);
    if (!tag) return;
    onTagIdsChange(tagIds.includes(tag.tag_id) ? tagIds.filter((id) => id !== tag.tag_id) : [...tagIds, tag.tag_id]);
  };

  // Who this audience reaches today, by name (never ids). Failures just hide the line.
  const targetKey = audienceType === 'clients' ? clientIds.join(',') : audienceType === 'tags' ? tagIds.join(',') : '';
  useEffect(() => {
    if (audienceType !== 'all' && targetKey === '') { setReach(null); return; }
    let cancelled = false;
    const timer = setTimeout(() => {
      previewClientPortalNoticeAudience({
        audienceType,
        targetIds: audienceType === 'clients' ? clientIds : audienceType === 'tags' ? tagIds : [],
      })
        .then((result) => {
          if (cancelled) return;
          setReach(Array.isArray(result) && !isActionPermissionError(result) ? result : null);
        })
        .catch(() => { if (!cancelled) setReach(null); });
    }, PREVIEW_DEBOUNCE_MS);
    return () => { cancelled = true; clearTimeout(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [audienceType, targetKey]);

  const clientsError = errorFor('audience_client_ids');
  const tagsError = errorFor('audience_tag_ids');

  return (
    <div className="space-y-field" id="client-portal-notice-audience">
      <RadioGroup
        id="client-portal-notice-audience-type"
        name="client-portal-notice-audience-type"
        label={t('clientPortalNotices.audience.label', { defaultValue: 'Audience' })}
        value={audienceType}
        disabled={disabled}
        onChange={(value) => onAudienceTypeChange(value as NoticeAudienceType)}
        options={[
          { value: 'all', label: t('clientPortalNotices.audience.all', { defaultValue: 'All clients' }) },
          { value: 'clients', label: t('clientPortalNotices.audience.clients', { defaultValue: 'Specific clients' }) },
          { value: 'tags', label: t('clientPortalNotices.audience.tags', { defaultValue: 'Clients with tags' }) },
        ]}
      />

      {audienceType === 'clients' && (
        <div>
          <AsyncClientPicker
            id="client-portal-notice-client-picker"
            searchClients={searchClientsForPicker}
            selectedClientIds={clientIds}
            onSelectedClientIdsChange={onClientIdsChange}
            knownClients={knownClients}
            placeholder={t('clientPortalNotices.audience.clientsPlaceholder', { defaultValue: 'Select clients' })}
            disabled={disabled}
            modal={false}
          />
          {clientsError && <FieldError messages={[clientsError as string]} />}
        </div>
      )}

      {audienceType === 'tags' && (
        <div className="space-y-field">
          <div className="flex flex-wrap items-center gap-toolbar">
            <TagFilter
              id="client-portal-notice-tag-picker"
              tags={allTags}
              selectedTags={selectedTags.map((tag) => tag.tag_text)}
              onToggleTag={toggleTag}
              onClearTags={() => onTagIdsChange([])}
              triggerLabel={t('clientPortalNotices.audience.tagsPlaceholder', { defaultValue: 'Choose client tags' })}
              placeholder={t('clientPortalNotices.audience.tagsSearch', { defaultValue: 'Search tags...' })}
              disabled={disabled}
              modal
            />
            {selectedTags.map((tag) => (
              <Badge key={tag.tag_id} id={`client-portal-notice-tag-${tag.tag_id}`} variant="secondary">
                {tag.tag_text}
              </Badge>
            ))}
          </div>
          {tagsFailed && (
            <FieldError
              id="client-portal-notice-tags-error"
              messages={[t('clientPortalNotices.audience.tagsLoadError', { defaultValue: 'Could not load client tags.' })]}
            />
          )}
          {tagsError && <FieldError messages={[tagsError as string]} />}
        </div>
      )}

      {reach !== null && (
        <p className="text-sm text-muted-foreground" id="client-portal-notice-audience-reach">
          {reach.length === 0
            ? t('clientPortalNotices.audience.reachNone', { defaultValue: 'No clients match yet.' })
            : reach.length > PREVIEW_NAME_LIMIT
              ? t('clientPortalNotices.audience.reachMore', {
                  total: reach.length,
                  names: reach.slice(0, PREVIEW_NAME_LIMIT).join(', '),
                  more: reach.length - PREVIEW_NAME_LIMIT,
                  defaultValue: 'Reaches {{total}} clients: {{names}} and {{more}} more',
                })
              : t('clientPortalNotices.audience.reach', {
                  total: reach.length,
                  names: reach.join(', '),
                  defaultValue: 'Reaches {{total}} clients: {{names}}',
                })}
        </p>
      )}
    </div>
  );
}

export default ClientPortalNoticeAudienceSelector;
