'use client';

import { tagsFilter, type ListFilter } from '@alga-psa/ui/components/ListFilters';
import type { ITag } from '@alga-psa/types';
import { projectTagId, projectTagsParam } from '../lib/projectListAddress';

/**
 * Project tags by definition id. The picker works on texts, and a link from before tags had ids
 * gives a text, so a chosen value that is no known id is shown as it is.
 */
export function projectTagsFilter<const K extends string>({ key, name, tags }: {
  key: K;
  name: string;
  tags: ITag[];
}): ListFilter<K, string[]> {
  const byText = tagsFilter({ key, name, tags });
  const textOf = (chosen: string) => tags.find((tag) => tag.tag_id === chosen)?.tag_text ?? chosen;
  return {
    ...byText,
    ...projectTagsParam,
    // An id with no tag to name it: deleted, or on no project.
    valueText: (value) => value.map((chosen) => (projectTagId(chosen, []) && textOf(chosen) === chosen ? '…' : textOf(chosen))).join(', '),
    render: ({ value, onChange, ...control }) => byText.render({
      ...control,
      value: value.map(textOf),
      onChange: (texts) => onChange(texts.map((text) =>
        value.find((chosen) => textOf(chosen) === text) ?? tags.find((tag) => tag.tag_text === text)?.tag_id ?? text)),
    }),
  };
}
