import { z } from 'zod';

export const xcitiumId = z.number().int().positive().safe();
export const xcitiumUuid = z.string().trim()
  .transform(value => (value.startsWith('{') && value.endsWith('}') ? value.slice(1, -1) : value).toLowerCase())
  .pipe(z.string().uuid());

/** The preview imports one explicitly identified device, never a whole company. */
export const xcitiumDeviceSelectionSchema = z.object({ id: xcitiumId, uuid: xcitiumUuid }).strict();
export type XcitiumDeviceSelection = z.infer<typeof xcitiumDeviceSelectionSchema>;
