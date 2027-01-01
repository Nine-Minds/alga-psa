/**
 * Contact group API schemas: the groups of a client, their members, and the groups of a contact.
 */

import { z } from 'zod';
import { uuidSchema } from './common';

/** Most members or groups one request may name. */
export const MAX_CONTACT_GROUP_IDS = 500;

const scopeSchema = z.enum(['client', 'contact']);
const contactIdsSchema = z.array(uuidSchema).max(MAX_CONTACT_GROUP_IDS);

const contactGroupFields = {
  name: z.string().trim().min(1).max(255),
  description: z.string().nullable().optional(),
  limits_portal_visibility: z.boolean().optional(),
  ticket_scope: scopeSchema.optional(),
  asset_scope: scopeSchema.optional(),
  project_scope: scopeSchema.optional(),
  service_request_scope: z.enum(['client', 'contact', 'group']).optional(),
  is_client_default: z.boolean().optional(),
  board_ids: z.array(uuidSchema).max(MAX_CONTACT_GROUP_IDS).optional(),
};

/** POST /api/v1/clients/{id}/contact-groups */
export const createContactGroupSchema = z.object({
  ...contactGroupFields,
  contact_ids: contactIdsSchema.optional(),
});

/** PUT /api/v1/clients/{id}/contact-groups/{groupId}: an omitted field keeps its stored value. */
export const updateContactGroupSchema = z
  .object({ ...contactGroupFields, name: contactGroupFields.name.optional() })
  .refine((body) => Object.values(body).some((value) => value !== undefined), {
    message: 'Provide at least one field to update',
  });

/** POST …/members adds these contacts. */
export const addContactGroupMembersSchema = z.object({ contact_ids: contactIdsSchema.min(1) });

/** PUT …/members makes these the whole set; an empty array empties the group. */
export const replaceContactGroupMembersSchema = z.object({ contact_ids: contactIdsSchema });

/** PUT /api/v1/contacts/{id}/contact-groups makes these the contact's whole set of groups. */
export const replaceContactGroupsSchema = z.object({
  group_ids: z.array(uuidSchema).max(MAX_CONTACT_GROUP_IDS),
});

export type CreateContactGroupData = z.infer<typeof createContactGroupSchema>;
export type UpdateContactGroupData = z.infer<typeof updateContactGroupSchema>;
