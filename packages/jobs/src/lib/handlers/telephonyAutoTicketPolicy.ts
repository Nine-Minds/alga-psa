import type { TelephonyAutoTicketTailDeps } from './telephonyPostIngest';

type ProviderPolicyState = {
  autoCreateTickets: boolean;
  /** null: every matched call, as the toggle alone has always meant. */
  autoTicketDirections?: readonly string[] | null;
};

type EeThreecxModule = {
  getThreecxProviderState: (tenantId: string) => Promise<ProviderPolicyState>;
};

type EeYeastarModule = {
  getYeastarProviderState: (tenantId: string) => Promise<ProviderPolicyState>;
};

type EeTeamsPsaModule = {
  getTeamsTicketCreationDefaults: (params: { tenantId: string }) => Promise<{ boardId: string | null; statusId: string | null }>;
  resolveDefaultPriorityIdForBoard: (tenantId: string, boardId: string) => Promise<string | null>;
  getTeamsPhoneProviderState: (tenantId: string) => Promise<ProviderPolicyState>;
};

/** The canonical provider id Teams Phone journals its calls under. */
const TEAMS_PHONE_PROVIDER = 'teams-phone';

/**
 * The auto-ticket policy and ticket defaults for one provider, shared by the
 * ingest tail and the deferred re-check so both answer the same question the
 * same way. The policy lives on each provider's own row.
 */
export function telephonyAutoTicketDeps(tenantId: string, provider: string): TelephonyAutoTicketTailDeps {
  const teamsPsa = async () => (await import('@alga-psa/ee-microsoft-teams/lib')) as EeTeamsPsaModule;

  const providerState = async (): Promise<ProviderPolicyState> => {
    if (provider === 'zoom-phone') {
      const active = await (await import('./zoomPhoneArtifacts')).activeZoomProvider(tenantId);
      return { autoCreateTickets: Boolean(active?.row.auto_create_tickets), autoTicketDirections: active?.row.auto_ticket_directions };
    }
    if (provider === 'yeastar') {
      const yeastar = (await import('@alga-psa/ee-yeastar/lib')) as EeYeastarModule;
      return yeastar.getYeastarProviderState(tenantId);
    }
    // Each provider's policy lives on its own row, so the deferred re-check of
    // a Teams Phone call must read the Teams row — not 3CX's, which would
    // answer for a provider the tenant may not even have connected.
    if (provider === TEAMS_PHONE_PROVIDER) {
      return (await teamsPsa()).getTeamsPhoneProviderState(tenantId);
    }
    const threecx = (await import('@alga-psa/ee-threecx/lib')) as EeThreecxModule;
    return threecx.getThreecxProviderState(tenantId);
  };

  return {
    retryMatched: provider === 'zoom-phone',
    getAutoCreateTickets: async () => (await providerState()).autoCreateTickets,
    getAutoTicketCallKinds: async () => (await providerState()).autoTicketDirections ?? null,
    getTicketDefaults: async () => (await teamsPsa()).getTeamsTicketCreationDefaults({ tenantId }),
    getPriorityForBoard: async (boardId) => (await teamsPsa()).resolveDefaultPriorityIdForBoard(tenantId, boardId),
  };
}
