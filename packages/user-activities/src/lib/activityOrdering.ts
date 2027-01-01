import { ActivityPriority, type Activity, type ActivitySortBy } from '@alga-psa/types';

/** Shared stable ordering for both server aggregation and client-side resumed pages. */
export function sortActivityResults(
  activities: Activity[],
  sortBy?: ActivitySortBy,
  sortDirection: 'asc' | 'desc' = 'asc'
): Activity[] {
  const ordered = [...activities];
  if (!sortBy) {
    const priorityOrder = { [ActivityPriority.HIGH]: 0, [ActivityPriority.MEDIUM]: 1, [ActivityPriority.LOW]: 2 };
    ordered.sort((a, b) => {
      const priorityDelta = priorityOrder[a.priority] - priorityOrder[b.priority];
      if (priorityDelta !== 0) return priorityDelta;
      if (a.dueDate && b.dueDate) return new Date(a.dueDate).getTime() - new Date(b.dueDate).getTime();
      if (a.dueDate) return -1;
      if (b.dueDate) return 1;
      return (b.createdAt ? Date.parse(b.createdAt) : -Infinity) - (a.createdAt ? Date.parse(a.createdAt) : -Infinity);
    });
    return ordered;
  }

  const direction = sortDirection === 'desc' ? -1 : 1;
  const compareStrings = (a: string, b: string) => a.localeCompare(b, undefined, { sensitivity: 'base' });
  ordered.sort((a, b) => {
    switch (sortBy) {
      case 'type': return compareStrings(a.type, b.type) * direction;
      case 'title': return compareStrings(a.title || '', b.title || '') * direction;
      case 'status': return compareStrings(a.status || '', b.status || '') * direction;
      case 'priority': {
        const aNone = !a.priorityName, bNone = !b.priorityName;
        if (aNone && bNone) return 0;
        if (aNone) return 1;
        if (bNone) return -1;
        return compareStrings(a.priorityName!, b.priorityName!) * direction;
      }
      case 'dueDate': {
        const aHas = !!a.dueDate, bHas = !!b.dueDate;
        if (!aHas && !bHas) return 0;
        if (!aHas) return 1;
        if (!bHas) return -1;
        return (new Date(a.dueDate!).getTime() - new Date(b.dueDate!).getTime()) * direction;
      }
      case 'createdAt': return ((a.createdAt ? Date.parse(a.createdAt) : -Infinity) - (b.createdAt ? Date.parse(b.createdAt) : -Infinity)) * direction;
      case 'clientName': {
        if (!a.clientName || !b.clientName) return Number(!a.clientName) - Number(!b.clientName);
        return compareStrings(a.clientName, b.clientName) * direction;
      }
      default: return 0;
    }
  });
  return ordered;
}
