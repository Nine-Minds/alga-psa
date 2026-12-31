"use client";

import { useEffect, useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import { toast } from 'react-hot-toast';
import { Spinner, Button } from '@alga-psa/ui/components';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

interface PortalSessionHandoffProps {
  ott: string | null;
  returnPath?: string;
  fallbackLoginUrl: string;
}

type ExchangeState = 'idle' | 'loading' | 'error';
type HandoffError = 'missing_token' | 'network' | 'rejected';

interface ExchangeResponse {
  redirectTo?: string;
  canonicalHost?: string;
}

interface ExchangeOutcome {
  ok: boolean;
  redirectTo?: string;
  canonicalHost?: string;
  networkError?: boolean;
}

// Dedupe the OTT exchange by token at module scope. The OTT is single-use, so it
// must be POSTed at most once even if the handoff component mounts more than once
// (e.g. a Suspense-driven remount). A second POST races the first and fails with
// `already_consumed`, surfacing an error even though the login actually succeeded.
const exchangesByOtt = new Map<string, Promise<ExchangeOutcome>>();

async function performExchange(ott: string, returnPath?: string): Promise<ExchangeOutcome> {
  try {
    const response = await fetch('/api/auth/domain-session', {
      method: 'POST',
      credentials: 'include',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ ott, returnPath }),
    });

    const payload: ExchangeResponse = await response.json().catch(() => ({}));

    if (!response.ok) {
      return { ok: false, canonicalHost: payload?.canonicalHost };
    }

    return {
      ok: true,
      redirectTo: payload?.redirectTo || '/',
      canonicalHost: payload?.canonicalHost,
    };
  } catch {
    return { ok: false, networkError: true };
  }
}

function exchangeOnce(ott: string, returnPath?: string): Promise<ExchangeOutcome> {
  let existing = exchangesByOtt.get(ott);
  if (!existing) {
    existing = performExchange(ott, returnPath);
    exchangesByOtt.set(ott, existing);
  }
  return existing;
}

export default function PortalSessionHandoff({
  ott,
  returnPath,
  fallbackLoginUrl,
}: PortalSessionHandoffProps) {
  const { t } = useTranslation('common');
  const router = useRouter();
  const [state, setState] = useState<ExchangeState>('idle');
  const [error, setError] = useState<HandoffError | null>(null);
  const [canonicalHost, setCanonicalHost] = useState<string | null>(null);

  // The handoff serves both apps; send a failed handoff back to the sign-in page of the app
  // the user was heading for.
  const signInPath = returnPath?.startsWith('/msp') ? '/auth/msp/signin' : '/auth/client-portal/signin';
  const canonicalLoginUrl = useMemo(() => {
    if (canonicalHost) {
      return `https://${canonicalHost}${signInPath}`;
    }

    return fallbackLoginUrl;
  }, [canonicalHost, fallbackLoginUrl, signInPath]);

  useEffect(() => {
    if (!ott || ott.length === 0) {
      setState('error');
      setError('missing_token');
      toast.error(t('auth.messages.handoffMissingToken'));
      return;
    }

    let active = true;
    setState('loading');
    setError(null);

    // Reuse the in-flight/settled exchange for this OTT rather than firing (and
    // aborting) a request per mount. The exchange irreversibly consumes the OTT
    // and mints the session, so aborting it would throw away a successful login.
    exchangeOnce(ott, returnPath).then((outcome) => {
      if (!active) {
        return;
      }

      if (outcome.canonicalHost) {
        setCanonicalHost(outcome.canonicalHost);
      }

      if (outcome.ok) {
        router.replace(outcome.redirectTo || '/');
        return;
      }

      setState('error');
      if (outcome.networkError) {
        setError('network');
        toast.error(t('auth.messages.handoffNetworkIssue'));
      } else {
        setError('rejected');
        toast.error(t('auth.messages.handoffFinalizeFailed'));
      }
    });

    return () => {
      active = false;
    };
  }, [ott, returnPath, router]);

  const handleReturnToSignin = () => {
    window.location.href = canonicalLoginUrl;
  };

  if (state === 'error') {
    const errorMessage = (() => {
      switch (error) {
        case 'missing_token':
          return t('auth.handoff.missingToken', 'Missing or invalid login token. Please try signing in again.');
        case 'network':
          return t('auth.handoff.networkIssue', 'We encountered a network issue while finalizing your login.');
        case 'rejected':
          return t('auth.handoff.sessionFailed', 'We could not create a session on this domain. Please try signing in again.');
        default:
          return t('auth.handoff.tokenExpired', 'The one-time access token is no longer valid. Please return to the sign-in page and try again.');
      }
    })();

    return (
      <div className="flex min-h-screen items-center justify-center bg-[rgb(var(--color-border-50))] px-6 py-24">
        <div className="max-w-md rounded-lg bg-card p-8 shadow-lg">
          <h1 className="text-2xl font-semibold text-[rgb(var(--color-text-900))]">{t('auth.handoff.failedTitle', 'We couldn’t finalize your login')}</h1>
          <p className="mt-4 text-[rgb(var(--color-text-600))]">
            {errorMessage}
          </p>

          <div className="mt-6 space-y-3">
            <Button id="return-to-signin-button" className="w-full" onClick={handleReturnToSignin}>
              {t('auth.verify.returnToSignIn', 'Return to sign in')}
            </Button>
            <p className="text-sm text-[rgb(var(--color-text-500))] text-center">
              {t('auth.handoff.redirectHint', 'You’ll be redirected to our secure sign-in page to restart the process.')}
            </p>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="flex min-h-screen flex-col items-center justify-center bg-[rgb(var(--color-border-50))] px-6 py-24">
      <div className="flex items-center gap-3 rounded-lg bg-card px-6 py-5 shadow-md">
        <Spinner size="sm" className="text-[rgb(var(--color-primary-500))]" />
        <div>
          <p className="text-sm font-medium text-[rgb(var(--color-text-900))]">{t('auth.handoff.preparing', 'Preparing your secure session')}</p>
          <p className="text-sm text-[rgb(var(--color-text-500))]">{t('auth.handoff.preparingHint', 'Hold tight—this usually takes just a second.')}</p>
        </div>
      </div>
    </div>
  );
}
