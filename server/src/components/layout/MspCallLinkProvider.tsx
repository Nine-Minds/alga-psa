'use client';

import React from 'react';
import { CallLinkProvider, TELEPHONY_CONNECTION_CHANGED } from '@alga-psa/ui/components/CallLink';
import {
  createTelephonyCallIntent,
  getTelephonyCallLinkState,
  placeThreecxCall as placeThreecxCallAction,
} from '@alga-psa/integrations/actions/integrations/telephonyActions';
import { isEnterprise } from '@alga-psa/core/features';
import { useToast } from '@alga-psa/ui/hooks/use-toast';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

/**
 * Supplies click-to-call affordances with the tenant's live integration state.
 * The Teams deep link is hidden unless Teams is active; ticket call actions
 * additionally require the Teams Phone provider, while `tel:` always remains.
 * Teams/telephony are Enterprise-only, so CE never probes the server.
 */
export function MspCallLinkProvider({
  children,
}: {
  children: React.ReactNode;
}) {
  const { toast } = useToast();
  const { t } = useTranslation('common');
  const [state, setState] = React.useState({
    teamsIntegrationActive: false,
    teamsPhoneConnected: false, zoomPhoneConnected: false,
    threecx: { connected: false, extension: null as string | null },
  });

  React.useEffect(() => {
    if (!isEnterprise) return;
    let version = 0;
    const refresh = async () => {
      const request = ++version;
      const result = await getTelephonyCallLinkState().catch(() => null);
      if (version !== request) return;
      setState({
        teamsIntegrationActive: Boolean(result?.success && result.teamsIntegrationActive),
        zoomPhoneConnected: Boolean(result?.success && result.zoomPhoneConnected),
        teamsPhoneConnected: Boolean(result?.success && result.teamsPhoneConnected),
        threecx: (result?.success && result.threecx) || { connected: false, extension: null },
      });
    };
    void refresh();
    window.addEventListener(TELEPHONY_CONNECTION_CHANGED, refresh);
    return () => {
      ++version;
      window.removeEventListener(TELEPHONY_CONNECTION_CHANGED, refresh);
    };
  }, []);

  const placeThreecxCall = React.useCallback(async (input: { phoneNumber: string; ticketId?: string | null }) => {
    try {
      const result = await placeThreecxCallAction(input);
      if (result.success) {
        toast({
          title: t('callLink.threecxDialing', { defaultValue: 'Dialing from your 3CX extension' }),
          description: input.phoneNumber,
        });
      } else {
        toast({
          variant: 'destructive',
          title: t('callLink.threecxFailed', { defaultValue: 'The PBX could not place the call' }),
          description: result.message,
        });
      }
    } catch (error) {
      toast({
        variant: 'destructive',
        title: t('callLink.threecxFailed', { defaultValue: 'The PBX could not place the call' }),
        description: error instanceof Error ? error.message : String(error),
      });
    }
  }, [t, toast]);

  const recordCallIntent = React.useCallback(async (input: { ticketId: string; phoneNumber: string; provider?: 'zoom-phone' }) => {
    // A failed intent must never prevent the dialer from opening. The
    // server action re-checks provider state, permissions, and ticket scope.
    try {
      await createTelephonyCallIntent(input);
    } catch {
      // The dialer already opened. Ingestion will use
      // the normal phone-number matcher if no intent was persisted.
    }
  }, []);

  return (
    <CallLinkProvider
      teamsCallEnabled={state.teamsIntegrationActive}
      zoomPhoneConnected={state.zoomPhoneConnected}
      teamsPhoneConnected={state.teamsPhoneConnected}
      recordCallIntent={recordCallIntent}
      threecx={state.threecx}
      placeThreecxCall={placeThreecxCall}
    >
      {children}
    </CallLinkProvider>
  );
}

export default MspCallLinkProvider;
