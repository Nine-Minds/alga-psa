/**
 * Appliance Console API — /api/v1/appliance-installs/:tenantId/airgap-key. Delegates to the EE route; 403 edition gate in CE.
 */

import { createEeRouteDelegate } from '@/lib/api/eeRouteDelegate';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const delegate = createEeRouteDelegate(
  'appliance-installs',
  'v1/appliance-installs/:tenantId/airgap-key',
  () => import('@enterprise/app/api/v1/appliance-installs/[tenantId]/airgap-key/route'),
);

export const POST = delegate('POST');
