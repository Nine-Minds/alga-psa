import { z } from 'zod';
import { bundleJson, publisherRoute } from '../publisherRoute';
import { abortBundle } from '../../../../lib/extensions/bundles/publication';

const schema = z.object({ stagingId: z.string().uuid() });

export const POST = publisherRoute(async (publisher, request) =>
  abortBundle(publisher, schema.parse(await bundleJson(request)).stagingId));
