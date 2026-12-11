/**
 * Appliance Console API — /api/v1/appliance-installs/:tenantId/resume-billing. Delegates to the EE route; 403 edition gate in CE.
 */

import { createEeRouteDelegate } from '@/lib/api/eeRouteDelegate';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const delegate = createEeRouteDelegate(
  'appliance-installs',
  'v1/appliance-installs/:tenantId/resume-billing',
  () => import('@enterprise/app/api/v1/appliance-installs/[tenantId]/resume-billing/route'),
);

export const POST = delegate('POST');
