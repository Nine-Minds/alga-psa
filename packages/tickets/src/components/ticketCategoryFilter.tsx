import type { ITicketCategory } from '@alga-psa/types';
import { customFilter } from '@alga-psa/ui/components/ListFilters';
import { textListParam } from '@alga-psa/ui/lib/listAddress';
import CategoryPicker from './CategoryPicker';

/** In the value, and so in the address, a category that is left out has this before its id. */
const EXCLUDED = '-';

/** Ticket categories to show and to leave out, for the filter row of a list. */
export function ticketCategoryFilter<const K extends string>({ key, name, noCategory, categories }: {
  key: K;
  name: string;
  /** What the picker calls tickets without a category. */
  noCategory: string;
  categories: ITicketCategory[];
}) {
  return customFilter({
    ...textListParam,
    key,
    name,
    defaultValue: [] as string[],
    valueText: (value) => value.map((chosen) => {
      const excluded = chosen.startsWith(EXCLUDED);
      const id = chosen.slice(excluded ? 1 : 0);
      const category = id === 'no-category' ? noCategory : categories.find((candidate) => candidate.category_id === id)?.category_name ?? '…';
      return excluded ? `− ${category}` : category;
    }).join(', '),
    texts: ['0000000000000000'],
    render: ({ id, name: placeholder, value, onChange }) => {
      const { included, excluded } = splitTicketCategories(value);
      return (
        <CategoryPicker
          id={id}
          categories={categories}
          selectedCategories={included}
          excludedCategories={excluded}
          onSelect={(selected, left) => onChange([...selected, ...left.map((category) => `${EXCLUDED}${category}`)])}
          placeholder={placeholder}
          multiSelect
          showExclude
          showReset
          allowEmpty
          className="text-sm"
        />
      );
    },
  });
}

/** The value of `ticketCategoryFilter` as the ids to show and the ids to leave out. */
export function splitTicketCategories(value: readonly string[] = []) {
  return {
    included: value.filter((chosen) => !chosen.startsWith(EXCLUDED)),
    excluded: value.filter((chosen) => chosen.startsWith(EXCLUDED)).map((chosen) => chosen.slice(1)),
  };
}
