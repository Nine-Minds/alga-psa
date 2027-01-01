import { z } from 'zod';

/** What a named Contacts view stores. Search text is not view state. */
export interface ContactListViewFilters {
  status?: 'all' | 'active' | 'inactive';
  /** Tag texts. */
  tags?: string[];
  /** Clients whose contacts are listed; any of them matches. */
  clientIds?: string[];
}

const shape: { [K in keyof Required<ContactListViewFilters>]: z.ZodTypeAny } = {
  status: z.enum(['all', 'active', 'inactive']),
  tags: z.array(z.string()),
  clientIds: z.array(z.string().min(1)).max(100),
};

export const contactListViewFiltersSchema = z.object(shape).partial().strict();
