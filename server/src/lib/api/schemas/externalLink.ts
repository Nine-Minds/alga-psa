/**
 * External Link API Schemas
 * The parts of a link that are the same whatever it is on: a ticket, a project or a project task.
 */

import { z } from 'zod';

// `url` is constrained to http(s) so javascript:/data: links can never be persisted; the action layer revalidates.
const httpUrlSchema = z
  .string()
  .url()
  .refine((value) => /^https?:\/\//i.test(value), 'URL must use http or https');

export const EXTERNAL_LINK_REALM_DESCRIPTION = 'Site the record lives on, e.g. the Jira host or owner/repo; part of the record identity. When blank, it is read from url if url is a recognised address of this external_id. A supplied value is kept as sent.';

export const externalLinkRelationshipSchema = z.enum(['origin', 'mirror', 'reference']);

export const externalLinkActorSchema = z.object({
  id: z.string().nullable().optional(),
  handle: z.string().nullable().optional(),
  display_name: z.string().nullable().optional(),
  url: httpUrlSchema.nullable().optional(),
});

export const externalLinkFieldsSchema = z.object({
  system: z.string().trim().min(1, 'System is required').describe('Built-in system key or custom:<slug>.'),
  external_id: z.string().trim().min(1, 'External ID is required'),
  external_parent_id: z.string().nullable().optional(),
  realm: z.string().nullable().optional().describe(EXTERNAL_LINK_REALM_DESCRIPTION),
  url: httpUrlSchema.nullable().optional(),
  title: z.string().trim().max(500).nullable().optional(),
  relationship: externalLinkRelationshipSchema.optional(),
  actor: externalLinkActorSchema.nullable().optional(),
  external_status: z.string().nullable().optional(),
  external_updated_at: z.string().datetime().nullable().optional(),
  metadata: z.record(z.string(), z.unknown()).nullable().optional(),
}).strict();

export const updateExternalLinkFieldsSchema = z.object({
  relationship: externalLinkRelationshipSchema.optional(),
  url: httpUrlSchema.nullable().optional(),
  title: z.string().trim().max(500).nullable().optional(),
  actor: externalLinkActorSchema.nullable().optional(),
  external_status: z.string().nullable().optional(),
  external_updated_at: z.string().datetime().nullable().optional(),
  last_synced_at: z.string().datetime().nullable().optional(),
  metadata: z.record(z.string(), z.unknown()).nullable().optional(),
}).strict();

export const externalLinkLookupQuerySchema = z.object({
  system: z.string().trim().min(1, 'system is required'),
  external_id: z.string().trim().min(1, 'external_id is required'),
  external_parent_id: z.string().optional().describe('External id of the parent record, for links on comments.'),
  realm: z.string().trim().optional()
    .describe('Site the record lives on, compared exactly. Omit to search every site; send it empty to match links without a site. A link stored without a realm is on the site its url names.'),
});
