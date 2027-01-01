"use client";
import { useState, useEffect } from 'react';
import { useSearchParams } from 'next/navigation';
import Image from 'next/image';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@alga-psa/ui/components';
import MspLoginForm, { type RequestSignInLinks } from './MspLoginForm';
import TwoFactorInput from './TwoFA';
import Alert from './Alert';
import type { AlertProps } from '@alga-psa/types';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { Ticket, Mail, Calendar, Clock, Users, FileText, Layers } from 'lucide-react';
import { oauthMappingFailureFallbackMessage, parseOAuthMappingFailureCode } from '../lib/sso/types';

interface MspSignInProps {
  /** Server action that emails per-organization sign-in links; bound by the page. */
  requestSignInLinks: RequestSignInLinks;
  initialEmail?: string;
  /** Organization the page is scoped to by a validated `?tenant=<slug>`. */
  scopedTenant?: { slug: string; name?: string };
  /** Canonical origin for SSO; set when the page is served on a tenant's custom domain. */
  canonicalSsoOrigin?: string;
}

// Marketing panel. Kept as data so each entry carries its own key rather than
// seven copies of the same markup differing only by icon and heading.
const FEATURES = [
  { key: 'ticketing', icon: Ticket, defaultValue: 'Comprehensive ticketing' },
  { key: 'inboundEmails', icon: Mail, defaultValue: 'Inbound emails' },
  { key: 'dispatch', icon: Calendar, defaultValue: 'Technician dispatch and scheduling' },
  { key: 'timeTracking', icon: Clock, defaultValue: 'Time entry/tracking' },
  { key: 'projects', icon: Layers, defaultValue: 'Project management tools' },
  { key: 'clients', icon: Users, defaultValue: 'Client and contact management' },
  { key: 'documents', icon: FileText, defaultValue: 'Centralized document uploads and storage' },
] as const;

export default function MspSignIn({ requestSignInLinks, initialEmail, scopedTenant, canonicalSsoOrigin }: MspSignInProps) {
  const [isAlertOpen, setIsAlertOpen] = useState(false);
  const [alertInfo, setAlertInfo] = useState<AlertProps>({ type: 'success', title: '', message: '' });
  const [isOpen2FA, setIsOpen2FA] = useState(false);
  const searchParams = useSearchParams();
  const { t } = useTranslation('msp/auth', { useSuspense: false });

  const callbackUrl = searchParams?.get('callbackUrl') || '/msp/dashboard';
  const error = searchParams?.get('error');
  // SSO mapping failures carry why they failed and which email the provider
  // presented, so the page can say more than "Access Denied".
  const reason = parseOAuthMappingFailureCode(searchParams?.get('reason'));
  const providerEmail = searchParams?.get('providerEmail') ?? '';
  // The IdP proved the mailbox, but the email spans organizations: hand off to
  // the same "email me sign-in links" offer the password form shows.
  const ssoTenantRequired = error === 'AccessDenied' && reason === 'tenant_required';
  const unscopedSignInHref = searchParams?.get('callbackUrl')
    ? `/auth/msp/signin?callbackUrl=${encodeURIComponent(callbackUrl)}`
    : '/auth/msp/signin';

  // Handle error messages from URL parameters
  useEffect(() => {
    if (error === 'AccessDenied') {
      setAlertInfo({
        type: 'error',
        title: reason
          ? t('signIn.alerts.ssoNoMatchTitle', 'SSO sign-in failed')
          : t('signIn.alerts.accessDeniedTitle', 'Access denied'),
        message: reason
          ? t(`signIn.alerts.ssoNoMatch.${reason}`, {
              providerEmail,
              defaultValue: oauthMappingFailureFallbackMessage(reason, 'internal', providerEmail),
            })
          : t('signIn.alerts.accessDeniedMessage', 'You do not have permission to access the MSP dashboard.')
      });
      setIsAlertOpen(true);
    } else if (error === 'Configuration') {
      setAlertInfo({
        type: 'error',
        title: t('signIn.alerts.configurationTitle', 'Sign-in failed'),
        message: t('signIn.alerts.configurationMessage', 'Sign-in failed. Please try again or contact support.')
      });
      setIsAlertOpen(true);
    } else if (error === 'SessionRevoked') {
      setAlertInfo({
        type: 'warning',
        title: t('signIn.alerts.sessionEndedTitle', 'Session ended'),
        message: t('signIn.alerts.sessionEndedMessage', 'Your session has been signed out. Please sign in again.')
      });
      setIsAlertOpen(true);
    }
  }, [error, reason, providerEmail, t]);

  const handle2FA = (twoFactorCode: string) => {
    setIsOpen2FA(false);
  };

  const handleError = (error: AlertProps | string) => {
    if (typeof error === 'string') {
      // SsoProviderButtons signals "clear previous error" with an empty string.
      if (!error.trim()) {
        setIsAlertOpen(false);
        return;
      }
      setAlertInfo({
        type: 'error',
        title: t('signIn.alerts.errorTitle', 'Error'),
        message: error
      });
    } else {
      setAlertInfo(error);
    }
    setIsAlertOpen(true);
  };

  return (
    <div className="flex min-h-screen flex-col auth-page-surface">
      <TwoFactorInput
        isOpen={isOpen2FA}
        onClose={() => setIsOpen2FA(false)}
        onComplete={handle2FA}
      />

      <Alert
        type={alertInfo.type}
        title={alertInfo.title}
        message={alertInfo.message}
        isOpen={isAlertOpen}
        onClose={() => setIsAlertOpen(false)}
      />

      {/* Header: over the page beside the features, in a row of its own where the card takes the whole width */}
      <div className="flex items-center justify-between p-page-edge lg:absolute lg:inset-x-0 lg:top-0">
        <a
          href="https://www.nineminds.com"
          target="_blank"
          rel="noopener noreferrer"
          className="flex items-center hover:opacity-80 transition-opacity"
        >
          <Image
            src="/images/avatar-purple-background.png"
            alt="Nine Minds"
            width={50}
            height={50}
            className="rounded-full mr-toolbar"
          />
          <div>
            <span className="text-2xl font-bold text-[rgb(var(--color-text-800))]">Nine Minds</span>
          </div>
        </a>
      </div>

      <div className="flex flex-1">
        {/* Left side with features */}
        <div className="hidden lg:flex lg:w-1/2 p-page-edge flex-col justify-center items-center">
          <div className="max-w-lg">
            <a
              href="https://www.nineminds.com/alga-psa"
              target="_blank"
              rel="noopener noreferrer"
              className="block hover:opacity-80 transition-opacity"
            >
              <Image
                src="/images/avatar-purple-big.png"
                alt="AlgaPSA"
                width={200}
                height={200}
                className="rounded-full mb-block mx-auto"
              />
            </a>
            <a
              href="https://www.nineminds.com/alga-psa"
              target="_blank"
              rel="noopener noreferrer"
              className="block hover:opacity-80 transition-opacity"
            >
              <h1 className="text-4xl font-bold text-[rgb(var(--color-text-800))] mb-head text-center">
                {t('signIn.hero.title', 'Professional services automation')}
              </h1>
            </a>
            <a
              href="https://www.nineminds.com/alga-psa"
              target="_blank"
              rel="noopener noreferrer"
              className="block hover:opacity-80 transition-opacity"
            >
              <p className="text-lg text-[rgb(var(--color-text-600))] mb-head text-center">
                {t('signIn.hero.subtitle', 'Open source PSA platform for managed service providers')}
              </p>
            </a>
            <div className="space-y-block">
              {FEATURES.map(({ key, icon: Icon, defaultValue }) => (
                <a
                  key={key}
                  href="https://www.nineminds.com/alga-psa"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="flex items-start space-x-toolbar hover:opacity-80 transition-opacity"
                >
                  <Icon className="w-5 h-5 text-[rgb(var(--color-primary-500))] mt-1 flex-shrink-0" />
                  <div>
                    <h3 className="text-[rgb(var(--color-text-800))] font-semibold text-sm">
                      {t(`signIn.features.${key}`, defaultValue)}
                    </h3>
                  </div>
                </a>
              ))}
            </div>
          </div>
        </div>

        {/* Right side with login form */}
        <div className="w-full lg:w-1/2 flex items-center justify-center p-page-edge">
          <Card className="max-w-md w-full bg-card/95 backdrop-blur dark:bg-card dark:backdrop-blur-none dark:border dark:border-border-200">
            <CardHeader className="space-y-title">
              <CardTitle className="text-2xl font-bold text-center">
                {t('signIn.title', 'MSP dashboard login')}
              </CardTitle>
              <CardDescription className="text-center">
                {t('signIn.subtitle', 'Access your managed services platform')}
              </CardDescription>
              {scopedTenant && (
                <div className="text-center space-y-fact pt-2" id="msp-scoped-tenant-banner">
                  <p className="text-sm font-medium text-[rgb(var(--color-text-800))]">
                    {scopedTenant.name
                      ? t('signIn.scopedTenant.signingInTo', {
                          name: scopedTenant.name,
                          defaultValue: 'Signing in to {{name}}',
                        })
                      : t('signIn.scopedTenant.signingInToUnnamed', 'Signing in to the organization from your link')}
                  </p>
                  <a
                    id="msp-scoped-tenant-back-link"
                    href={unscopedSignInHref}
                    className="text-sm text-[rgb(var(--color-primary-500))] hover:text-[rgb(var(--color-primary-400))]"
                  >
                    {t('signIn.scopedTenant.notYourOrganization', 'Not your organization? Sign in without choosing one')}
                  </a>
                </div>
              )}
            </CardHeader>
            <CardContent>
              <MspLoginForm
                requestSignInLinks={requestSignInLinks}
                callbackUrl={callbackUrl}
                initialEmail={ssoTenantRequired && providerEmail ? providerEmail : initialEmail}
                tenantSlug={scopedTenant?.slug}
                initialTenantRequired={ssoTenantRequired}
                canonicalSsoOrigin={canonicalSsoOrigin}
                onError={handleError}
                onTwoFactorRequired={() => setIsOpen2FA(true)}
              />
              <div className="mt-block text-center">
                <a href="/auth/client-portal/signin" className="block text-sm text-[rgb(var(--color-text-600))] hover:text-[rgb(var(--color-primary-500))]">
                  {t('signIn.clientPortalLink', 'Looking for the Client portal? Click here →')}
                </a>
              </div>
            </CardContent>
          </Card>
        </div>
      </div>
    </div>
  );
}
