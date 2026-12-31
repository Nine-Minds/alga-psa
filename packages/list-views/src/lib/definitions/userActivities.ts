import { z } from 'zod';

/**
 * What a named User activities view stores: the choices of the filter row, as the page address has
 * them. Search text is not view state.
 *
 * In `boards`, `ticketStatuses` and `projects` a "-" before an id leaves it out. `projects` also
 * says what the id names: `project:<id>`, `phase:<id>`, `status:<id>`.
 */
export interface UserActivityListViewFilters {
  /** Activity types. An empty list means every type, so it is stored too. */
  types?: string[];
  clientIds?: string[];
  priorityId?: string;
  dealWork?: 'assigned' | 'owned' | 'all';
  boards?: string[];
  ticketStatuses?: string[];
  ticketTags?: string[];
  projects?: string[];
  taskTags?: string[];
  /** Whole days, `yyyy-MM-dd`, so a shared view means the same days in every time zone. */
  due?: { from: string; to: string };
  created?: { from: string; to: string };
  closed?: boolean;
}

const ids = z.array(z.string().min(1));
const day = z.string().regex(/^(\d{4}-\d{2}-\d{2})?$/);
const days = z.object({ from: day, to: day }).strict();

const shape: { [K in keyof Required<UserActivityListViewFilters>]: z.ZodTypeAny } = {
  types: ids,
  clientIds: ids.max(100),
  priorityId: z.string(),
  dealWork: z.enum(['assigned', 'owned', 'all']),
  boards: ids,
  ticketStatuses: ids,
  ticketTags: ids,
  projects: ids,
  taskTags: ids,
  due: days,
  created: days,
  closed: z.boolean(),
};

export const userActivityListViewFiltersSchema = z.object(shape).partial().strict();
