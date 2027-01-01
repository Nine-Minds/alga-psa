import { z } from 'zod';
import { RECORDS_IMPORT_MAX_ROWS } from '@alga-psa/shared/lib/recordsImport/types';
import type { RecordsImportFields } from '@alga-psa/shared/lib/recordsImport/file';

/**
 * The columns of a project tasks import file, and the choices that apply to all of it. Free of server imports: the
 * dialog writes this file. The project is a choice for the whole file, so it is no column.
 */
export const PROJECT_TASK_RECORDS_IMPORT_FIELDS = {
  task_name: 'text',
  description: 'text',
  phase: 'text',
  status_mapping_id: 'text',
  new_status: 'text',
  assigned_to: 'text',
  additional_agent_ids: 'json',
  /** Hours and dates as typed in the user's file; the importer reads them. */
  estimated_hours: 'text',
  start_date: 'text',
  due_date: 'text',
  priority_id: 'text',
  service_id: 'text',
  task_type: 'text',
  tags: 'json',
} as const satisfies RecordsImportFields;

/** One row of the file. An absent field means the user's file says nothing about it. */
export type ProjectTaskImportFileRow = Partial<
  Record<Exclude<keyof typeof PROJECT_TASK_RECORDS_IMPORT_FIELDS, 'additional_agent_ids' | 'tags'>, string>
> & { additional_agent_ids?: string[]; tags?: string[] };

export const MAX_PROJECT_TASK_IMPORT_ROWS = RECORDS_IMPORT_MAX_ROWS;
/** New phases and new statuses one file may create. */
export const MAX_PROJECT_TASK_IMPORT_CREATED_PHASES = 500;
export const MAX_PROJECT_TASK_IMPORT_CREATED_STATUSES = 200;

/** The status column for tasks whose own status the user chose not to keep. */
export const DEFAULT_UNSPECIFIED_STATUS_NAME = 'No Status Specified';

/** Whether an import tells people about the tasks it assigns to them, unless the user chooses otherwise. */
export const PROJECT_TASK_IMPORT_NOTIFY_DEFAULT = false;

/** Names that differ only in case or in the spaces around them are one name. */
export const projectTaskImportNameKey = (name: string): string => name.trim().toLowerCase();

export function distinctProjectTaskImportNames(names: readonly string[]): string[] {
  const distinct = new Map<string, string>();
  for (const name of names) {
    const key = projectTaskImportNameKey(name);
    if (key && !distinct.has(key)) distinct.set(key, name.trim());
  }
  return [...distinct.values()];
}

const createdNames = (max: number) => z.array(z.string()).default([]).transform(distinctProjectTaskImportNames)
  .refine((names) => names.length <= max, `At most ${max} new names of a kind`);

const optionsSchema = z.object({
  projectId: z.guid(),
  /** The phase of rows that name none. */
  defaultPhaseName: z.string().trim().min(1).max(255),
  /** The status of rows in that phase that name none. */
  defaultStatusMappingId: z.guid().optional(),
  /** The names the user confirmed. The import creates no others. */
  create: z.object({
    phases: createdNames(MAX_PROJECT_TASK_IMPORT_CREATED_PHASES),
    statuses: createdNames(MAX_PROJECT_TASK_IMPORT_CREATED_STATUSES),
  }).default({ phases: [], statuses: [] }),
  /** Without it no `PROJECT_TASK_ASSIGNED` is published: no emails, notifications, webhooks or workflows for it. */
  notifyAssignees: z.boolean().default(PROJECT_TASK_IMPORT_NOTIFY_DEFAULT),
});

export type ProjectTaskImportOptions = z.output<typeof optionsSchema>;

export const parseProjectTaskImportOptions = (raw: unknown): ProjectTaskImportOptions => optionsSchema.parse(raw);
