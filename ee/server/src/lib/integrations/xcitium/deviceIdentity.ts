import { z } from 'zod';

export const xcitiumId = z.number().int().positive().safe();
export const xcitiumUuid = z.string().trim()
  .transform(value => (value.startsWith('{') && value.endsWith('}') ? value.slice(1, -1) : value).toLowerCase())
  .pipe(z.string().uuid());

/** Device identities are verified again against fresh inventory before import. */
export const xcitiumDeviceSelectionSchema = z.object({ id: xcitiumId, uuid: xcitiumUuid }).strict();
export type XcitiumDeviceSelection = z.infer<typeof xcitiumDeviceSelectionSchema>;

export const XCITIUM_IMPORT_BATCH_LIMIT = 200;
export const xcitiumDeviceSelectionsSchema = z.array(xcitiumDeviceSelectionSchema)
  .min(1).max(XCITIUM_IMPORT_BATCH_LIMIT)
  .refine(items => new Set(items.map(item => item.id)).size === items.length, 'Select each device only once.');
