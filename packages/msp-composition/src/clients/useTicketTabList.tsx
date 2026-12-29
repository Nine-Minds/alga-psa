'use client';

import type { IBoard, ITag, ITicketCategory, ITicketListFilters, IUser } from '@alga-psa/types';
import CategoryPicker from '@alga-psa/tickets/components/CategoryPicker';
import { isTicketStatusOpenFilter, TICKET_STATUS_FILTER_OPEN } from '@alga-psa/tickets/lib';
import type { SelectOption } from '@alga-psa/ui/components/CustomSelect';
import { customFilter, selectFilter, tagsFilter } from '@alga-psa/ui/components/ListFilters';
import MultiUserPicker from '@alga-psa/ui/components/MultiUserPicker';
import { BoardPicker } from '@alga-psa/ui/components/settings/general/BoardPicker';
import { useListController } from '@alga-psa/ui/hooks/useListController';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { textListParam } from '@alga-psa/ui/lib/listAddress';
import { useMemo } from 'react';

type BoardState = ITicketListFilters['boardFilterState'];

const UNASSIGNED = 'unassigned';
/** In the address a category that is left out has this before its id. */
const EXCLUDED = '-';

interface TicketTabListOptions {
  id: string;
  searchPlaceholder: string;
  boards: IBoard[];
  statuses: SelectOption[];
  priorities: SelectOption[];
  categories: ITicketCategory[];
  tags: ITag[];
  users: IUser[];
}

/** The ticket tab of a client and of a contact: the same filters over the tickets of one record. */
export function useTicketTabList({ id, searchPlaceholder, boards, statuses, priorities, categories, tags, users }: TicketTabListOptions) {
  const { t } = useTranslation('features/tickets');
  const { t: tCommon } = useTranslation('common');
  const unassigned = tCommon('pickers.unassigned', { defaultValue: 'Unassigned' });
  const boardStates: Record<BoardState, string> = {
    active: tCommon('pickers.activeBoards', { defaultValue: 'Active boards' }),
    inactive: tCommon('pickers.inactiveBoards', { defaultValue: 'Inactive boards' }),
    all: tCommon('pickers.allBoards', { defaultValue: 'All boards' }),
  };
  const texts = (value: string[], one: (chosen: string) => string | undefined) => value.map((chosen) => one(chosen) ?? '…').join(', ');

  const list = useListController({
    id,
    search: { placeholder: searchPlaceholder },
    address: { prefix: 'tickets.' },
    filters: [
      ...(boards.length > 0 ? [customFilter({
        key: 'boardId',
        name: t('fields.board', { defaultValue: 'Board' }),
        defaultValue: { boardId: '', state: 'active' as BoardState },
        parse: ([boardId, state = 'active']) => (state in boardStates ? { boardId, state: state as BoardState } : undefined),
        serialize: ({ boardId, state }) => (state === 'active' ? [boardId] : [boardId, state]),
        valueText: ({ boardId, state }) =>
          boards.find((board) => board.board_id === boardId)?.board_name ?? (boardId ? '…' : boardStates[state]),
        texts: ['0000000000000000'],
        render: ({ id: controlId, name, value, onChange }) => (
          <BoardPicker
            id={controlId}
            boards={boards}
            selectedBoardId={value.boardId || null}
            onSelect={(boardId) => onChange({ ...value, boardId })}
            filterState={value.state}
            onFilterStateChange={(state) => onChange({ ...value, state })}
            placeholder={value.state === 'active' ? name : boardStates[value.state]}
          />
        ),
      })] : []),
      selectFilter({
        key: 'statusId',
        name: t('fields.status', { defaultValue: 'Status' }),
        options: statuses as Array<{ value: string; label: string }>,
        optionsLoadLater: true,
        defaultValue: TICKET_STATUS_FILTER_OPEN,
      }),
      selectFilter({
        key: 'priorityId',
        name: t('fields.priority', { defaultValue: 'Priority' }),
        options: priorities as Array<{ value: string; label: string }>,
        optionsLoadLater: true,
        all: 'all',
      }),
      ...(users.length > 0 ? [customFilter({
        ...textListParam,
        key: 'assignedToIds',
        name: t('fields.assignedTo', { defaultValue: 'Assigned to' }),
        defaultValue: [] as string[],
        valueText: (value) => texts(value, (chosen) => {
          if (chosen === UNASSIGNED) return unassigned;
          const user = users.find((candidate) => candidate.user_id === chosen);
          return user && `${user.first_name ?? ''} ${user.last_name ?? ''}`.trim();
        }),
        texts: ['00000000000000000000'],
        render: ({ id: controlId, name, value, onChange }) => (
          <MultiUserPicker
            id={controlId}
            users={users}
            values={value.filter((chosen) => chosen !== UNASSIGNED)}
            onValuesChange={(chosen) => onChange([...(value.includes(UNASSIGNED) ? [UNASSIGNED] : []), ...chosen])}
            filterMode
            includeUnassigned={value.includes(UNASSIGNED)}
            onUnassignedChange={(on) => onChange([...(on ? [UNASSIGNED] : []), ...value.filter((chosen) => chosen !== UNASSIGNED)])}
            placeholder={name}
            showSearch
            compactDisplay
          />
        ),
      })] : []),
      ...(categories.length > 0 ? [customFilter({
        ...textListParam,
        key: 'categoryId',
        name: t('fields.category', { defaultValue: 'Category' }),
        defaultValue: [] as string[],
        valueText: (value) => texts(value, (chosen) => {
          const excluded = chosen.startsWith(EXCLUDED);
          const name = categories.find((category) => category.category_id === chosen.slice(excluded ? 1 : 0))?.category_name;
          return name && (excluded ? `− ${name}` : name);
        }),
        texts: ['0000000000000000'],
        render: ({ id: controlId, name, value, onChange }) => (
          <CategoryPicker
            id={controlId}
            categories={categories}
            selectedCategories={value.filter((chosen) => !chosen.startsWith(EXCLUDED))}
            excludedCategories={value.filter((chosen) => chosen.startsWith(EXCLUDED)).map((chosen) => chosen.slice(1))}
            onSelect={(selected, excluded) => onChange([...selected, ...excluded.map((category) => `${EXCLUDED}${category}`)])}
            placeholder={name}
            multiSelect
            showExclude
            showReset
            allowEmpty
            className="text-sm"
          />
        ),
      })] : []),
      ...(tags.length > 0 ? [tagsFilter({ key: 'tags', name: t('fields.tags', { defaultValue: 'Tags' }), tags })] : []),
    ],
  });

  const { search, values } = list.query;
  const ticketFilters = useMemo<ITicketListFilters>(() => {
    const board = values.boardId;
    const assignees = values.assignedToIds ?? [];
    const users = assignees.filter((chosen) => chosen !== UNASSIGNED);
    const chosen = values.categoryId ?? [];
    const included = chosen.filter((category) => !category.startsWith(EXCLUDED));
    const excluded = chosen.filter((category) => category.startsWith(EXCLUDED)).map((category) => category.slice(1));
    const some = (ids?: string[]) => (ids && ids.length > 0 ? ids : undefined);
    return {
      boardId: board?.boardId || undefined,
      boardFilterState: board?.state ?? 'active',
      statusId: values.statusId,
      showOpenOnly: isTicketStatusOpenFilter(values.statusId),
      priorityId: values.priorityId,
      categoryIds: some(included),
      excludeCategoryIds: some(excluded),
      searchQuery: search,
      tags: some(values.tags),
      assignedToIds: some(users),
      includeUnassigned: assignees.includes(UNASSIGNED),
    };
  }, [search, values]);

  return { list, ticketFilters };
}
