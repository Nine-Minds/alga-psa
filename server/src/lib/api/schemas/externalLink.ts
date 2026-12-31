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

export const externalLinkRelationshipSchema = z.enum(['origin', 'mirror', 'reference']);

export const externalLinkActorSchema = z.object({
  id: z.string().nullable().optional(),
  handle: z.string().nullable().optional(),
  display_name: z.string().nullable().optional(),
  url: httpUrlSchema.nullable().optional(),
});

export const externalLinkFieldsSchema = z.object({
  system: z.string().trim().min(1, 'System is required'),
  external_id: z.string().trim().min(1, 'External ID is required'),
  external_parent_id: z.string().nullable().optional(),
  realm: z.string().nullable().optional(),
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
  external_parent_id: z.string().optional(),
  // Empty selects links without a site; omitted means any site.
  realm: z.string().trim().optional(),
});
