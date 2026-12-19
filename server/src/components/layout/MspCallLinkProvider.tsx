'use client';

import React from 'react';
import { CallLinkProvider, TELEPHONY_CONNECTION_CHANGED } from '@alga-psa/ui/components/CallLink';
import {
  createTelephonyCallIntent,
  getTelephonyCallLinkState,
  placeThreecxCall as placeThreecxCallAction,
  placeYeastarCall as placeYeastarCallAction,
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
  initialState,
}: {
  children: React.ReactNode;
  /** The shell's own read of the same action; the browser asks only when it is missing or failed. */
  initialState?: PromiseLike<Awaited<ReturnType<typeof getTelephonyCallLinkState>> | null> | null;
}) {
  const { toast } = useToast();
  const { t } = useTranslation('common');
  const [state, setState] = React.useState({
    teamsIntegrationActive: false,
    teamsPhoneConnected: false,
    zoomPhoneConnected: false,
    threecx: { connected: false, extension: null as string | null },
    yeastar: { connected: false, extension: null as string | null },
  });

  const [connectionVersion, refresh] = React.useReducer(version => version + 1, 0);
  React.useEffect(() => {
    if (!isEnterprise) return;
    window.addEventListener(TELEPHONY_CONNECTION_CHANGED, refresh);
    return () => window.removeEventListener(TELEPHONY_CONNECTION_CHANGED, refresh);
  }, []);

  React.useEffect(() => {
    let cancelled = false;
    const none = {
      teamsIntegrationActive: false,
      teamsPhoneConnected: false,
      zoomPhoneConnected: false,
      threecx: { connected: false, extension: null },
      yeastar: { connected: false, extension: null },
    };
    if (!isEnterprise) {
      setState(none);
      return () => { cancelled = true; };
    }

    void Promise.resolve(connectionVersion ? null : initialState)
      .then((seed) => seed ?? getTelephonyCallLinkState())
      .then((result) => {
        if (cancelled) return;
        if (result.success) {
          setState({
            teamsIntegrationActive: result.teamsIntegrationActive,
            teamsPhoneConnected: result.teamsPhoneConnected,
            zoomPhoneConnected: Boolean(result.zoomPhoneConnected),
            threecx: result.threecx ?? none.threecx,
            yeastar: result.yeastar ?? none.yeastar,
          });
        } else {
          setState(none);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setState(none);
        }
      });

    return () => { cancelled = true; };
  }, [initialState, connectionVersion]);

  const warnNotFiled = React.useCallback((otherClient?: boolean) => {
    toast({
      title: t('callLink.notFiled', { defaultValue: 'This call will not be added to the ticket' }),
      description: otherClient
        ? t('callLink.notFiledOtherClient', { defaultValue: 'The number belongs to another client.' })
        : undefined,
    });
  }, [t, toast]);

  const placeThreecxCall = React.useCallback(async (input: { phoneNumber: string; ticketId?: string | null }) => {
    try {
      const result = await placeThreecxCallAction(input);
      if (result.success) {
        toast({
          title: t('callLink.threecxDialing', { defaultValue: 'Dialing from your 3CX extension' }),
          description: input.phoneNumber,
        });
        if (result.notFiled) warnNotFiled(true);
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
  }, [t, toast, warnNotFiled]);

  const placeYeastarCall = React.useCallback(async (input: { phoneNumber: string; ticketId?: string | null }) => {
    try {
      const result = await placeYeastarCallAction(input);
      if (result.success) {
        toast({
          title: t('callLink.yeastarDialing', { defaultValue: 'Dialing from your Yeastar extension' }),
          description: input.phoneNumber,
        });
        if (result.notFiled) warnNotFiled(true);
      } else {
        toast({
          variant: 'destructive',
          title: t('callLink.yeastarFailed', { defaultValue: 'The PBX could not place the call' }),
          description: result.message,
        });
      }
    } catch (error) {
      toast({
        variant: 'destructive',
        title: t('callLink.yeastarFailed', { defaultValue: 'The PBX could not place the call' }),
        description: error instanceof Error ? error.message : String(error),
      });
    }
  }, [t, toast, warnNotFiled]);

  const recordCallIntent = React.useCallback(async (input: { ticketId: string; phoneNumber: string; provider?: 'zoom-phone' }) => {
    // A failed intent must never prevent the dialer from opening. The
    // server action re-checks provider state, permissions, and ticket scope.
    // Teams links also work without Teams Phone, which never files calls.
    const filesCalls = input.provider === 'zoom-phone' || state.teamsPhoneConnected;
    try {
      const result = await createTelephonyCallIntent(input);
      if (!result.success && filesCalls) warnNotFiled(result.otherClient);
    } catch {
      // The dialer already opened. Ingestion will use
      // the normal phone-number matcher if no intent was persisted.
      if (filesCalls) warnNotFiled();
    }
  }, [state.teamsPhoneConnected, warnNotFiled]);

  return (
    <CallLinkProvider
      teamsCallEnabled={state.teamsIntegrationActive}
      zoomPhoneConnected={state.zoomPhoneConnected}
      teamsPhoneConnected={state.teamsPhoneConnected}
      recordCallIntent={recordCallIntent}
      threecx={state.threecx}
      placeThreecxCall={placeThreecxCall}
      yeastar={state.yeastar}
      placeYeastarCall={placeYeastarCall}
    >
      {children}
    </CallLinkProvider>
  );
}

export default MspCallLinkProvider;
