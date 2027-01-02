import { cache } from 'react';
import { getClientById, canManageEntraSync, getClientLogoChangeAccess } from '@alga-psa/clients/actions';
import { checkCurrentUserPermission } from '@alga-psa/auth/actions/permissionActions';
import { getClientPulse } from '@alga-psa/clients/actions/clientPulseActions';
import { listClientTimeline } from '@alga-psa/clients/actions/clientTimelineActions';
import { getClientSoftwareSummary } from '@alga-psa/assets/actions/softwareActions';
import { hasInventoryReadAccess } from '@alga-psa/inventory/actions';
import { hasAssetAuditReadAccess } from '@alga-psa/assets/actions/assetAuditActions';
import { notFound } from 'next/navigation';
import ClientDetails from '@alga-psa/clients/components/clients/ClientDetails';
import { getSurveyClientSummary } from '@alga-psa/surveys/actions/survey-actions/surveyDashboardActions';
import { AIChatContextBoundary } from '@product/chat/context';
import { getCurrentProductPrincipal } from '@/lib/productAccess';
import { getServerTranslation } from '@alga-psa/ui/lib/i18n/serverOnly';
import { currentUserCanSubmitOnBehalf } from '@/lib/service-requests/mspSubmitAccess';
import { buildMspSubmitServiceRequestHref } from '@/lib/service-requests/mspSubmitRoute';
import { isEnterprise } from '@alga-psa/core/features';
import { getHuduClientContext } from '@enterprise/lib/actions/integrations/huduDataActions';
import { probeCredentialsVaultTierOk } from '@alga-psa/clients/lib/credentialsVaultProbe';
import { hasSeatTrialRecoveryAction } from '@enterprise/lib/actions/coManagedSeatTrialRecovery';
import type { Metadata } from 'next';

// The landing view is the command center, so this page prefetches only what the
// header, command-center cards and the rail-entry visibility probes need. Data
// for the legacy tabs (users, tags, SLA, inbound email config, locations,
// contacts, documents, ...) loads lazily when the matching focus view opens.
// Optional prefetches: any failure or non-matching shape becomes `undefined`
// so ClientDetails falls back to its own client-side probe for that item.
// Optional single-value prefetch: failure or a non-matching shape becomes `undefined`.
const optionalValue = <T,>(
  promise: Promise<unknown>,
  label: string,
  guard: (value: unknown) => value is T
): Promise<T | undefined> =>
  promise
    .then((value) => (guard(value) ? value : undefined))
    .catch((error) => {
      console.error(`[ClientPage] Failed to prefetch ${label}`, error);
      return undefined;
    });

const isBoolean = (value: unknown): value is boolean => typeof value === 'boolean';
const isPlainObject = (value: unknown): value is Record<string, any> =>
  typeof value === 'object' && value !== null && !Array.isArray(value) && !('error' in value) && !('permissionError' in value);

// Opt-in diagnostics (ALGA_SERVER_TIMING=1). Off by default.
// Uses process.stdout.write so Next's prod removeConsole compiler transform never strips it.
const SERVER_TIMING = process.env.ALGA_SERVER_TIMING === '1';
function emitTiming(label: string, ms: number): void {
  if (!SERVER_TIMING) return;
  process.stdout.write(`[server-timing] client-page ${label}: ${ms.toFixed(1)}ms\n`);
}
const timed = <T,>(label: string, t0: number, promise: Promise<T>): Promise<T> =>
  SERVER_TIMING
    ? promise.finally(() => emitTiming(label, performance.now() - t0))
    : promise;

const getCachedClient = cache((id: string) => getClientById(id));

export async function generateMetadata({ params }: { params: Promise<{ id: string }> }): Promise<Metadata> {
  const metaT0 = performance.now();
  try {
    const { id } = await params;
    const client = await getCachedClient(id);
    if (client && 'client_name' in client) {
      emitTiming('generateMetadata', performance.now() - metaT0);
      return { title: client.client_name };
    }
  } catch (error) {
    console.error('[generateMetadata] Failed to fetch client title:', error);
  }
  const { t } = await getServerTranslation(undefined, 'metadata');
  emitTiming('generateMetadata', performance.now() - metaT0);
  return { title: t('msp.clients.detail.fallbackTitle', { defaultValue: 'Client details' }) };
}

const ClientPage = async ({ params }: { params: Promise<{ id: string }> }) => {
  const { id } = await params;
  const pageT0 = performance.now();
  // Product and client row are independent: start both together. The principal is request-cached
  // (msp/layout.tsx already resolved it), so this adds no query; productCode is the same value
  // getCurrentTenantProduct() returned.
  const productPromise = timed('product', pageT0, getCurrentProductPrincipal().then((principal) => principal.productCode));
  const clientPromise = timed('client', pageT0, getCachedClient(id));
  // Avoid an unhandled rejection if the other await throws first.
  productPromise.catch(() => undefined);
  clientPromise.catch(() => undefined);

  try {
    // Await product + client FIRST before starting streamed tile/probe queries so
    // non-blocking background queries do not contend with critical-path DB reads
    // before first byte (and invalid client IDs short-circuit cleanly to notFound()).
    const [productCode, client] = await Promise.all([productPromise, clientPromise]);
    const isAlgaDesk = productCode === 'algadesk';

    if (!client) {
      return notFound();
    }

    emitTiming('total-before-render', performance.now() - pageT0);

    // Command-center tile data: started now (NOT awaited), so the first byte is not
    // blocked. The tiles resolve these streamed promises via React use(); a failure
    // becomes a returned action error (tile shows its error, no client refetch).
    const tileFailure = (key: string, message: string) => async (): Promise<{ actionError: string }> => {
      const { t } = await getServerTranslation(undefined, 'msp/clients');
      return { actionError: t(key, { defaultValue: message }) };
    };
    const initialPulse = Promise.resolve(getClientPulse(id))
      .catch(tileFailure('clientCommandCenter.pulseError', 'Could not load the client snapshot.'));
    const initialTimeline = Promise.resolve(listClientTimeline(id, {
      cursor: null,
      types: isAlgaDesk ? ['ticket_opened', 'ticket_closed', 'interaction'] : undefined,
      limit: 20,
    })).catch(tileFailure('clientCommandCenter.timeline.error', 'Could not load the timeline.'));
    const initialSoftware = isAlgaDesk
      ? undefined
      : Promise.resolve(getClientSoftwareSummary({ clientId: id, page: 1, sortBy: 'assets', sortDir: 'desc' }))
          .catch(tileFailure('clientCommandCenter.software.loadError', 'Could not load software inventory.'));

    // Landing probes & header permissions: started after critical-path settles and NOT awaited
    // before render. Every promise catches its own errors so stream rejections never crash SSR;
    // `undefined` lets the matching client hook fall back.
    const eeProbes = isEnterprise && !isAlgaDesk;
    const surveySummaryPromise = (isAlgaDesk ? Promise.resolve(null) : getSurveyClientSummary(id)).catch((error) => {
      console.error('[ClientPage] Failed to load survey summary', error);
      return null;
    });
    const canManageEntraPromise = optionalValue<boolean>(canManageEntraSync(), 'entra sync permission', isBoolean);
    const hasInventoryReadPromise = optionalValue<boolean>(hasInventoryReadAccess(), 'inventory access', isBoolean);
    const hasAuditsAccessPromise = isAlgaDesk
      ? Promise.resolve(undefined)
      : optionalValue<boolean>(hasAssetAuditReadAccess(), 'audits access', isBoolean);
    const huduContextPromise = eeProbes
      ? optionalValue<{ connected: boolean; mapped: boolean }>(
          getHuduClientContext(id),
          'hudu client context',
          (v): v is { connected: boolean; mapped: boolean } =>
            isPlainObject(v) && typeof v.connected === 'boolean' && typeof v.mapped === 'boolean'
        )
      : Promise.resolve(undefined);
    const credentialsTierOkPromise = eeProbes
      ? optionalValue<boolean>(
          probeCredentialsVaultTierOk(),
          'credentials context',
          isBoolean
        )
      : Promise.resolve(undefined);
    const canUpdateClientPromise = optionalValue<boolean>(
      checkCurrentUserPermission('client', 'update'),
      'client update permission',
      isBoolean,
    );
    const canChangeLogoPromise = optionalValue<boolean>(
      getClientLogoChangeAccess(id),
      'logo change access',
      isBoolean,
    );
    const seatTrialRecoveryPromise = eeProbes
      ? hasSeatTrialRecoveryAction(id).catch(() => false)
      : Promise.resolve(false);
    const submitServiceRequestHrefPromise = timed(
      'canSubmitServiceRequest',
      pageT0,
      currentUserCanSubmitOnBehalf()
        .then((allowed) => (allowed ? buildMspSubmitServiceRequestHref({ clientId: id }) : undefined))
        .catch(() => undefined),
    );
    if (SERVER_TIMING) {
      void timed(
        'probes',
        pageT0,
        Promise.all([
          surveySummaryPromise,
          canManageEntraPromise,
          hasInventoryReadPromise,
          hasAuditsAccessPromise,
          huduContextPromise,
          credentialsTierOkPromise,
          canUpdateClientPromise,
          canChangeLogoPromise,
          seatTrialRecoveryPromise,
        ]),
      ).catch(() => undefined);
    }

    return (
      <AIChatContextBoundary
        value={{
          pathname: `/msp/clients/${id}`,
          screen: {
            key: 'clients.detail',
            label: 'Client Details',
          },
          record: {
            type: 'client',
            id,
          },
        }}
      >
        <ClientDetails
          client={client}
          isInDrawer={false}
          surveySummary={surveySummaryPromise}
          isAlgaDeskMode={isAlgaDesk}
          submitServiceRequestHref={submitServiceRequestHrefPromise}
          initialCanManageEntraSync={canManageEntraPromise}
          initialHasInventoryRead={hasInventoryReadPromise}
          initialHasClientAuditsAccess={hasAuditsAccessPromise}
          initialHuduContext={huduContextPromise}
          initialCredentialsTierOk={credentialsTierOkPromise}
          initialCanUpdateClient={canUpdateClientPromise}
          initialCanChangeLogo={canChangeLogoPromise}
          initialSeatTrialRecovery={seatTrialRecoveryPromise}
          initialPulse={initialPulse}
          initialTimeline={initialTimeline}
          initialSoftware={initialSoftware}
        />
      </AIChatContextBoundary>
    );
  } catch (error) {
    console.error(`Error fetching data for client with id ${id}:`, error);
    throw error; // Let Next.js error boundary handle it
  }
}

export default ClientPage;
