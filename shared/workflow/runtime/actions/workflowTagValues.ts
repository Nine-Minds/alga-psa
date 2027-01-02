import { z } from 'zod';
import type { Knex } from 'knex';
import { TagModel } from '../../../models/tagModel';
import type { TagDefinition } from '../../../interfaces/tag.interfaces';

export const crmTagTextSchema = z.string().trim().min(1, 'Tag text is required')
  .max(50, 'Tag text too long (max 50 characters)')
  .regex(/^[a-zA-Z0-9\-_\s!@#$%^&*()+=\][{};':",./<>?]+$/, 'Tag text contains invalid characters');

export const workflowTagReferenceSchema = z.object({
  tag_ids: z.record(z.string(), z.string().guid()).refine((ids) => Object.keys(ids).length > 0),
}).strict();

export const workflowTagSchema = z.union([z.string(), workflowTagReferenceSchema]);
export const workflowRequiredTagSchema = z.union([z.string().min(1), workflowTagReferenceSchema]);
export type WorkflowTagValue = z.infer<typeof workflowTagSchema>;

export async function resolveWorkflowTags(
  trx: Knex.Transaction,
  tenant: string,
  type: TagDefinition['tagged_type'],
  tags: readonly WorkflowTagValue[],
  lock = false,
): Promise<{ texts: string[]; definitions: TagDefinition[] }> {
  const texts = new Set<string>();
  const ids = new Set<string>();
  for (const tag of tags) {
    if (typeof tag === 'string') {
      texts.add(tag);
    } else {
      const id = tag.tag_ids[type];
      if (!id) throw new Error(`Tag selection has no definition for ${type}`);
      ids.add(id);
    }
  }
  return {
    texts: [...texts],
    definitions: await TagModel.findDefinitionsByIds(trx, tenant, type, [...ids], lock),
  };
}
