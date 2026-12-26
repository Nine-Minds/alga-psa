import { serializeRecordsImportFile } from '@alga-psa/shared/lib/recordsImport/file';
import { RECORDS_IMPORT_MAX_ROW_BYTES } from '@alga-psa/shared/lib/recordsImport/types';
import type { IClientResolution, IProcessedTicketData, ITicketImportRow } from '@alga-psa/types';
import {
  TICKET_RECORDS_IMPORT_FIELDS,
  distinctTicketImportNames,
  ticketImportNameKey,
  type TicketImportCreateKind,
  type TicketImportFileRow,
} from './fields';

/** `processTicketRows` marks a value the user chose to create with this prefix, followed by its name. */
const CREATE_PREFIX = '__create__:';

const nameToCreate = (value: string | null): string | undefined =>
  (value?.startsWith(CREATE_PREFIX) ? value.slice(CREATE_PREFIX.length) : undefined);
const existingId = (value: string | null): string | undefined =>
  (value && !value.startsWith(CREATE_PREFIX) ? value : undefined);

export interface TicketImportFile {
  rows: TicketImportFileRow[];
  /** Numbered as in the user's file, where row 1 holds the headers. */
  rowNumbers: number[];
  create: Record<TicketImportCreateKind, string[]>;
}

/** The import file for the resolved tickets. `sourceRows` are the rows of the user's file, the first one being row 2. */
export function buildTicketImportFile(
  tickets: readonly IProcessedTicketData[],
  sourceRows: readonly ITicketImportRow[],
  clientResolutions: readonly IClientResolution[],
): TicketImportFile {
  const clientTypes = new Map(clientResolutions.map((resolution) => [ticketImportNameKey(resolution.originalClientName), resolution.clientType]));
  const rows = tickets.map((ticket): TicketImportFileRow => {
    const newClient = nameToCreate(ticket.client_id);
    return {
      title: ticket.title,
      description: ticket.description ?? undefined,
      client: sourceRows[ticket.rowNumber - 2]?.client?.trim(),
      client_id: existingId(ticket.client_id),
      new_client: newClient,
      new_client_type: newClient ? clientTypes.get(ticketImportNameKey(newClient)) : undefined,
      contact_id: existingId(ticket.contact_id),
      new_contact: nameToCreate(ticket.contact_id),
      status_id: existingId(ticket.status_id),
      new_status: nameToCreate(ticket.status_id),
      priority_id: existingId(ticket.priority_id),
      new_priority: nameToCreate(ticket.priority_id),
      category_id: existingId(ticket.category_id),
      new_category: nameToCreate(ticket.category_id),
      assigned_to: ticket.assigned_to ?? undefined,
      assigned_team_id: ticket.assigned_team_id ?? undefined,
      due_date: ticket.due_date ?? undefined,
      entered_at: ticket.entered_at ?? undefined,
      closed_at: ticket.closed_at ?? undefined,
      is_closed: ticket.is_closed || undefined,
      tags: ticket.tags.length > 0 ? ticket.tags : undefined,
    };
  });
  const names = (field: 'new_status' | 'new_priority' | 'new_category') =>
    distinctTicketImportNames(rows.flatMap((row) => row[field] ?? []));
  return {
    rows,
    rowNumbers: tickets.map((ticket) => ticket.rowNumber),
    create: { statuses: names('new_status'), priorities: names('new_priority'), categories: names('new_category') },
  };
}

/** Room for what replaces the row's names: ids, dates and the row number. */
const RESOLVED_VALUES_LENGTH = 1024;

/** One row over the engine's limit refuses the whole file, so the preview has to find it first. */
export function isTicketImportRowTooLarge(row: ITicketImportRow): boolean {
  const typed = Object.values(row).reduce((length: number, value?: string) => length + (value?.length ?? 0), 0);
  if (typed < RECORDS_IMPORT_MAX_ROW_BYTES / 8) return false; // far from the limit, however much is quoted
  const text = serializeRecordsImportFile(TICKET_RECORDS_IMPORT_FIELDS, [{
    title: row.title, description: row.description, client: row.client, new_client: row.client, new_contact: row.contact,
    new_status: row.status, new_priority: row.priority, new_category: row.category,
    tags: row.tags?.split(',').map((tag) => tag.trim()).filter(Boolean),
  } satisfies TicketImportFileRow]);
  // The reader allows two characters for each byte, because quotes are doubled in the file.
  return text.length + RESOLVED_VALUES_LENGTH > RECORDS_IMPORT_MAX_ROW_BYTES * 2;
}
