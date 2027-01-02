'use client';

import { useEffect, useState } from 'react';
import { findAllTagsByType, isTagActionError } from '@alga-psa/tags/actions';
import { QuickAddTagPicker } from '@alga-psa/tags/components/QuickAddTagPicker';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import type { ITag, PendingTag } from '@alga-psa/types';
import {
  WORKFLOW_TAG_TARGET_MISMATCH, workflowTagSelectionMatchesTypes, type MappingValue, type WorkflowTagType,
} from '@alga-psa/workflows/runtime/client';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

type Reference = { tag_ids: Record<string, string> };

export function isWorkflowTagReference(value: unknown): value is Reference {
  return value !== null && typeof value === 'object' && 'tag_ids' in value
    && value.tag_ids !== null && typeof value.tag_ids === 'object'
    && Object.values(value.tag_ids).every((id) => typeof id === 'string');
}

export function WorkflowTagSelectionEditor({ id, types, values, onChange, disabled }: {
  id: string;
  types: readonly WorkflowTagType[];
  values: Array<string | Reference>;
  onChange: (value: MappingValue) => void;
  disabled?: boolean;
}) {
  const { t } = useTranslation('msp/workflows');
  const [tags, setTags] = useState<ITag[]>();
  const [loadFailed, setLoadFailed] = useState(false);
  const selectionKey = values.filter(isWorkflowTagReference)
    .flatMap((tag) => Object.values(tag.tag_ids)).sort().join(',');
  useEffect(() => {
    let active = true;
    setLoadFailed(false);
    Promise.all(types.map(async (type) => {
      const result = await findAllTagsByType(type);
      if (isTagActionError(result)) throw new Error('Unable to load tag definitions');
      return result;
    })).then((lists) => {
      if (active) setTags(lists.flat());
    }).catch(() => {
      if (active) setLoadFailed(true);
    });
    return () => { active = false; };
  }, [types, selectionKey]);

  const remembered = new Map<string, Reference>();
  const pending: PendingTag[] = values.map((value) => {
    if (typeof value === 'string') return { tag_text: value, isNew: true };
    const ids = Object.values(value.tag_ids);
    const tag = tags?.find((candidate) => ids.includes(candidate.tag_id));
    remembered.set(ids[0], value);
    return {
      ...tag,
      tag_id: ids[0],
      tag_text: tag?.tag_text ?? t('inputMappingEditor.unavailableTag', { defaultValue: 'Unavailable tag' }),
      isNew: false,
    };
  });

  if (loadFailed) {
    return <p role="alert">{t('inputMappingEditor.tagLoadFailed', { defaultValue: 'Could not load tags.' })}</p>;
  }

  const targetMismatch = values.some((tag) => isWorkflowTagReference(tag)
    && !workflowTagSelectionMatchesTypes(tag.tag_ids, types));

  return <>
    {targetMismatch && (
      <Alert variant="destructive">
        <AlertDescription>
          {t('inputMappingEditor.tagTargetMismatch', { defaultValue: WORKFLOW_TAG_TARGET_MISMATCH })}
        </AlertDescription>
      </Alert>
    )}
    <QuickAddTagPicker
      id={id}
      entityType={types[0]}
      label=""
      initialTags={tags ?? []}
      disabled={disabled || !tags}
      pendingTags={pending}
      useDefinitionIds
      onPendingTagsChange={(next) => onChange(next.map((tag) => {
        const saved = tag.tag_id && remembered.get(tag.tag_id);
        if (saved) return saved;
        if (!tag.tag_id) return tag.tag_text;
        // CRM activity can resolve to any of three record types. Match the same
        // label for each type when possible, otherwise let the save create it.
        const definitions = tags.filter((option) =>
          types.some((type) => type === option.tagged_type) && option.tag_text === tag.tag_text);
        return definitions.length === types.length
          ? { tag_ids: Object.fromEntries(definitions.map((definition) => [definition.tagged_type, definition.tag_id])) }
          : tag.tag_text;
      }))}
    />
  </>;
}
