'use client';

import type { IBoard, ITag, ITicketCategory, ITicketListFilters, IUser } from '@alga-psa/types';
import { splitTicketCategories, ticketCategoryFilter } from '@alga-psa/tickets/components/ticketCategoryFilter';
import { isTicketStatusOpenFilter, TICKET_STATUS_FILTER_OPEN } from '@alga-psa/tickets/lib';
import type { SelectOption } from '@alga-psa/ui/components/CustomSelect';
import { assigneeFilter, customFilter, selectFilter, splitAssignees, tagsFilter } from '@alga-psa/ui/components/ListFilters';
import { BoardPicker } from '@alga-psa/ui/components/settings/general/BoardPicker';
import { useListController } from '@alga-psa/ui/hooks/useListController';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { useMemo } from 'react';

type BoardState = ITicketListFilters['boardFilterState'];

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
  const boardStates: Record<BoardState, string> = {
    active: tCommon('pickers.activeBoards', { defaultValue: 'Active boards' }),
    inactive: tCommon('pickers.inactiveBoards', { defaultValue: 'Inactive boards' }),
    all: tCommon('pickers.allBoards', { defaultValue: 'All boards' }),
  };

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
      ...(users.length > 0 ? [assigneeFilter({
        key: 'assignedToIds',
        name: t('fields.assignedTo', { defaultValue: 'Assigned to' }),
        unassigned: tCommon('pickers.unassigned', { defaultValue: 'Unassigned' }),
        users,
        showSearch: true,
      })] : []),
      ...(categories.length > 0 ? [ticketCategoryFilter({
        key: 'categoryId',
        name: t('fields.category', { defaultValue: 'Category' }),
        noCategory: t('categoryPicker.noCategory', { defaultValue: 'No category' }),
        categories,
      })] : []),
      ...(tags.length > 0 ? [tagsFilter({ key: 'tags', name: t('fields.tags', { defaultValue: 'Tags' }), tags })] : []),
    ],
  });

  const { search, values } = list.query;
  const ticketFilters = useMemo<ITicketListFilters>(() => {
    const board = values.boardId;
    const assignees = splitAssignees(values.assignedToIds ?? []);
    const { included, excluded } = splitTicketCategories(values.categoryId);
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
      assignedToIds: some(assignees.userIds),
      includeUnassigned: assignees.unassigned,
    };
  }, [search, values]);

  return { list, ticketFilters };
}
