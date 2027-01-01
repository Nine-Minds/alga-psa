import type { ListColumnCatalog } from '@alga-psa/types';

/** The columns of the activities table, for `ListViewMenu`, the saved views and the table. */
export const ACTIVITY_LIST_COLUMNS: ListColumnCatalog = {
  namespace: 'msp/user-activities',
  columns: [
    { id: 'type', labelKey: 'table.columns.type', label: 'Type' },
    { id: 'title', labelKey: 'table.columns.title', label: 'Title', required: true },
    { id: 'status', labelKey: 'table.columns.status', label: 'Status' },
    { id: 'priority', labelKey: 'table.columns.priority', label: 'Priority' },
    { id: 'dueDate', labelKey: 'table.columns.dueDate', label: 'Due date' },
    { id: 'clientName', labelKey: 'table.columns.client', label: 'Client', hiddenByDefault: true },
    { id: 'assignedToNames', labelKey: 'table.columns.assignee', label: 'Assignee', hiddenByDefault: true },
    { id: 'boardOrProject', labelKey: 'table.columns.boardOrProject', label: 'Board / project', hiddenByDefault: true },
    { id: 'createdAt', labelKey: 'table.columns.created', label: 'Created', hiddenByDefault: true },
    { id: 'actions', labelKey: '', label: '', fixed: 'last' },
  ],
};
