import { z } from 'zod';
import type { RecordsImportFields } from '@alga-psa/shared/lib/recordsImport/file';

/**
 * The columns of a tickets import file, and the choices that apply to all of it. Free of server imports: the dialog
 * writes this file. The board is a choice for the whole file, so it is no column.
 */
export const TICKET_RECORDS_IMPORT_FIELDS = {
  title: 'text',
  description: 'text',
  /** As typed in the user's file. Only the results list shows it. */
  client: 'text',
  client_id: 'text',
  new_client: 'text',
  new_client_type: 'text',
  contact_id: 'text',
  new_contact: 'text',
  status_id: 'text',
  new_status: 'text',
  priority_id: 'text',
  new_priority: 'text',
  category_id: 'text',
  new_category: 'text',
  assigned_to: 'text',
  assigned_team_id: 'text',
  due_date: 'text',
  entered_at: 'text',
  closed_at: 'text',
  is_closed: 'json',
  tags: 'json',
} as const satisfies RecordsImportFields;

/** One row of the file. An absent field means the user's file says nothing about it. */
export type TicketImportFileRow = Partial<
  Record<Exclude<keyof typeof TICKET_RECORDS_IMPORT_FIELDS, 'is_closed' | 'tags'>, string>
> & { is_closed?: boolean; tags?: string[] };

/** New statuses, priorities or categories one file may create, of each. */
export const MAX_TICKET_IMPORT_CREATED_NAMES = 200;

export const TICKET_IMPORT_CREATE_KINDS = ['statuses', 'priorities', 'categories'] as const;
export type TicketImportCreateKind = (typeof TICKET_IMPORT_CREATE_KINDS)[number];

/** Names that differ only in case or in the spaces around them are one name. */
export const ticketImportNameKey = (name: string): string => name.trim().toLowerCase();

export function distinctTicketImportNames(names: readonly string[]): string[] {
  const distinct = new Map<string, string>();
  for (const name of names) {
    const key = ticketImportNameKey(name);
    if (key && !distinct.has(key)) distinct.set(key, name.trim());
  }
  return [...distinct.values()];
}

const createdNames = z.array(z.string()).default([]).transform(distinctTicketImportNames)
  .refine((names) => names.length <= MAX_TICKET_IMPORT_CREATED_NAMES, `At most ${MAX_TICKET_IMPORT_CREATED_NAMES} new names of a kind`);

const optionsSchema = z.object({
  boardId: z.guid(),
  /** The names the user confirmed with "Create new". The import creates no others. */
  create: z.object({ statuses: createdNames, priorities: createdNames, categories: createdNames })
    .default({ statuses: [], priorities: [], categories: [] }),
});

export type TicketImportOptions = z.output<typeof optionsSchema>;

export const parseTicketImportOptions = (raw: unknown): TicketImportOptions => optionsSchema.parse(raw);
