/**
 * Appliance Console API — /api/v1/appliance-installs/:tenantId/appliances/:applianceId/revoke. Delegates to the EE route; 403 edition gate in CE.
 */

import { createEeRouteDelegate } from '@/lib/api/eeRouteDelegate';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const delegate = createEeRouteDelegate(
  'appliance-installs',
  'v1/appliance-installs/:tenantId/appliances/:applianceId/revoke',
  () => import('@enterprise/app/api/v1/appliance-installs/[tenantId]/appliances/[applianceId]/revoke/route'),
);

export const POST = delegate('POST');
