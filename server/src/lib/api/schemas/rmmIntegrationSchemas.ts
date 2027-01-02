import { z } from 'zod';
import {
  DEVICE_SYNC_DEFAULT_MINUTES,
  DEVICE_SYNC_MAX_MINUTES,
  DEVICE_SYNC_MIN_MINUTES,
} from '@alga-psa/integrations/lib/rmm/deviceSyncBounds';

export const rmmDeviceSyncUpdateSchema = z.object({
  enabled: z.boolean().describe('Turn the recurring device sync on or off.'),
  intervalMinutes: z
    .number()
    .int()
    .min(DEVICE_SYNC_MIN_MINUTES)
    .max(DEVICE_SYNC_MAX_MINUTES)
    .optional()
    .describe(`Cadence in minutes. If omitted, the saved cadence is set to ${DEVICE_SYNC_DEFAULT_MINUTES} minutes.`),
});

export const rmmSyncTriggerSchema = z.object({
  syncType: z.enum(['full', 'incremental']).default('incremental').describe(
    'Defaults to incremental. For providers with a cursor, full reads the entire inventory. UniFi scans every mapped site for either value.'
  ),
});
