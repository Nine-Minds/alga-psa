import { z } from 'zod';

/** Both toolbar and column filters belong to the view. Free search remains transient. */
export const assetListViewFiltersSchema = z.object({
  statuses: z.array(z.string()),
  types: z.array(z.string()),
  clientIds: z.array(z.string()),
  agentStatuses: z.array(z.string()),
  rmmManaged: z.array(z.string()),
  sourceId: z.string(),
  groupId: z.string().guid(),
  ownership: z.enum(['client', 'msp']),
  custody: z.enum(['yes', 'no']),
  held_by: z.string(),
  holderKind: z.enum(['contact', 'user', 'location', 'asset', 'client']),
  overdue: z.boolean(),
  acceptance: z.enum(['pending', 'accepted', 'declined', 'not_required']),
  audit: z.enum(['present', 'missing', 'never', 'stale90']),
  name: z.string(),
  asset_tag: z.string(),
  serial_number: z.string(),
  manufacturer: z.string(),
  model: z.string(),
  location: z.string(),
  contact_name: z.string(),
  group: z.string(),
  details: z.string(),
  os: z.string(),
  coverage: z.enum(['covered', 'expired', 'missing']),
  patching: z.enum(['failed', 'pending', 'current', 'missing']),
}).partial().strict();

export type AssetListViewFilters = z.infer<typeof assetListViewFiltersSchema>;
