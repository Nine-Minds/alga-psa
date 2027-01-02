"use client";

import { useEffect, useState, useRef } from "react";
import { useSearchParams } from "next/navigation";
import { SSO_PROFILE_TAB_URL } from "@alga-psa/auth/lib/sso/linkStateCookie";
import ConnectSsoClient from "./ConnectSsoClient";
import { getSsoProviderOptionsAction } from "@ee/lib/actions/auth/getSsoProviderOptions";
import { canConfigureSsoProvidersAction, getLinkedSsoAccountsAction, type LinkedSsoAccount } from "@ee/lib/actions/auth/ssoPreferences";
import Spinner from "@alga-psa/ui/components/Spinner";
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

interface ProviderOption {
  id: string;
  name: string;
  description: string;
  configured: boolean;
}

function getErrorMessage(err: unknown, fallback: string): string {
  if (err instanceof Error) {
    return err.message;
  }
  if (typeof err === "string") {
    return err;
  }
  return fallback;
}

export default function ConnectSsoWrapper() {
  const { t } = useTranslation('common');
  const searchParams = useSearchParams();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [email, setEmail] = useState("");
  const [twoFactorEnabled, setTwoFactorEnabled] = useState(false);
  const [linkedAccounts, setLinkedAccounts] = useState<LinkedSsoAccount[]>([]);
  const [canConfigureProviders, setCanConfigureProviders] = useState(false);
  const [providerOptions, setProviderOptions] = useState<ProviderOption[]>([]);
  const isMountedRef = useRef(true);
  // Captured once: the params are stripped below so a refresh does not replay
  // a stale outcome from a previous link attempt.
  const [linkOutcome] = useState(() => ({
    linked: searchParams?.get("linked") === "1",
    linkError: searchParams?.get("linkError") ?? undefined,
    providerEmail: searchParams?.get("providerEmail") ?? undefined,
  }));

  // Strip the params through the History API rather than the router: a router
  // navigation re-reads `tab` and would unmount this tab (and the banner) with
  // it, which is exactly what the outcome needs to outlive.
  useEffect(() => {
    if (!linkOutcome.linked && !linkOutcome.linkError) {
      return;
    }
    if (typeof window === "undefined") {
      return;
    }
    window.history.replaceState({}, "", SSO_PROFILE_TAB_URL);
  }, [linkOutcome]);

  useEffect(() => {
    isMountedRef.current = true;

    async function loadSsoData() {
      try {
        setLoading(true);
        setError(null);

        const [providersResult, accountsResult, canConfigure] = await Promise.all([
          getSsoProviderOptionsAction(),
          getLinkedSsoAccountsAction(),
          canConfigureSsoProvidersAction().catch(() => false),
        ]);

        // Prevent setState on unmounted component
        if (!isMountedRef.current) {
          return;
        }

        if (!accountsResult.success) {
          setError(accountsResult.error ?? t('pages.errors.ssoAccountsLoadFailed', {
            defaultValue: 'Unable to load your linked SSO accounts. Please try again.',
          }));
          return;
        }

        // Map SsoProviderOption to ProviderOption format
        const options = providersResult.options ?? [];
        const mappedProviders: ProviderOption[] = options.map((opt) => ({
          id: opt.id,
          name: opt.name,
          description: opt.description ?? "",
          configured: opt.configured,
        }));

        setProviderOptions(mappedProviders);
        setCanConfigureProviders(canConfigure === true);
        setLinkedAccounts(accountsResult.accounts ?? []);
        setEmail(accountsResult.email ?? "");
        setTwoFactorEnabled(accountsResult.twoFactorEnabled ?? false);
      } catch (err: unknown) {
        if (!isMountedRef.current) {
          return;
        }
        setError(getErrorMessage(err, t('pages.errors.ssoSettingsLoadFailed', {
          defaultValue: 'An unexpected error occurred while loading SSO settings',
        })));
      } finally {
        if (isMountedRef.current) {
          setLoading(false);
        }
      }
    }

    loadSsoData();

    return () => {
      isMountedRef.current = false;
    };
  }, []);

  if (loading) {
    return (
      <div className="flex flex-col items-center justify-center py-empty">
        <Spinner size="sm" />
        <p className="mt-block text-sm text-muted-foreground">{t('pages.loading.ssoSettings', { defaultValue: 'Loading SSO settings...' })}</p>
      </div>
    );
  }

  if (error) {
    return (
      <div className="text-center py-empty">
        <p className="text-destructive">{error}</p>
      </div>
    );
  }

  return (
    <ConnectSsoClient
      email={email}
      twoFactorEnabled={twoFactorEnabled}
      linkedAccounts={linkedAccounts}
      providerOptions={providerOptions}
      canConfigureProviders={canConfigureProviders}
      linkStatus={linkOutcome.linkError ? "error" : linkOutcome.linked ? "linked" : undefined}
      linkErrorCode={linkOutcome.linkError}
      linkErrorProviderEmail={linkOutcome.providerEmail}
    />
  );
}
