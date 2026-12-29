import { z } from 'zod';
import { bundleJson, publisherRoute } from '../publisherRoute';
import { finalizeBundle } from '../../../../lib/extensions/bundles/publication';

const schema = z.object({
  stagingId: z.string().uuid(),
  size: z.number().int().positive().optional(),
  declaredHash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  manifestJson: z.string().optional(),
  signature: z.object({ text: z.string().max(1024).optional(), algorithm: z.string().max(32).optional() }).optional(),
});

export const POST = publisherRoute(async (publisher, request) =>
  finalizeBundle(publisher, schema.parse(await bundleJson(request))));
