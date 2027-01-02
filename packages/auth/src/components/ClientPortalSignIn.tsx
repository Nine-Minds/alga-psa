"use client";
import { useState, useEffect, useMemo } from 'react';
import { useSearchParams } from 'next/navigation';
import Image from 'next/image';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@alga-psa/ui/components/Card';
import ClientLoginForm from './ClientLoginForm';
import TwoFactorInput from './TwoFA';
import Alert from './Alert';
import type { AlertProps } from '@alga-psa/types';
import { Ticket, FileText, Eye, History } from 'lucide-react';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { isValidTenantSlug } from '@alga-psa/validation';
import {
  oauthMappingFailureFallbackMessage,
  parseOAuthMappingFailureCode,
  type SsoProviderId,
} from '../lib/sso/types';

type TenantBranding = {
  primaryColor: string;
  secondaryColor: string;
  logoUrl?: string | null;
  logoDarkUrl?: string | null;
  clientName?: string | null;
};

interface ClientPortalSignInProps {
  branding?: TenantBranding | null;
  portalDomain?: string;
  tenantSlug?: string;
  /** SSO providers the tenant offers, computed server-side by the sign-in page. */
  offeredProviders?: readonly SsoProviderId[];
}

export default function ClientPortalSignIn({ branding, portalDomain, tenantSlug: tenantSlugProp, offeredProviders }: ClientPortalSignInProps) {
  const { t } = useTranslation('client-portal');
  const [isAlertOpen, setIsAlertOpen] = useState(false);
  const [alertInfo, setAlertInfo] = useState<AlertProps>({ type: 'success', title: '', message: '' });
  const [isOpen2FA, setIsOpen2FA] = useState(false);
  const searchParams = useSearchParams();

  const callbackUrl = searchParams?.get('callbackUrl') || '/client-portal/dashboard';
  const error = searchParams?.get('error');
  const registered = searchParams?.get('registered');
  // SSO mapping failures carry why they failed and which email the provider
  // presented, so the page can say more than "Access Denied".
  const reason = parseOAuthMappingFailureCode(searchParams?.get('reason'));
  const providerEmail = searchParams?.get('providerEmail') ?? '';
  // Same precedence as portalDomain below: the page resolves the tenant (from the
  // `?tenant=` slug or from the vanity host's portal_domains row) and hands it
  // down, and the query parameter is only the fallback for the handoff
  // round-trip. Without a tenant the credentials call runs unscoped.
  const tenantSlug = (() => {
    const slug = tenantSlugProp || searchParams?.get('tenant') || '';
    return isValidTenantSlug(slug) ? slug.toLowerCase() : undefined;
  })();
  // The page can hand us the tenant's vanity host directly; the OAuth handoff
  // instead round-trips it through the query string. Prefer the server-supplied
  // prop, and fall back to the parameter only when there is no prop.
  const resolvedPortalDomain = portalDomain || searchParams?.get('portalDomain') || undefined;

  // Handle error and success messages from URL parameters
  useEffect(() => {
    if (error === 'AccessDenied') {
      setAlertInfo({
        type: 'error',
        title: reason
          ? t('auth.ssoNoMatchTitle', 'SSO sign-in failed')
          : t('auth.accessDeniedTitle', 'Access denied'),
        message: reason
          ? t(`auth.ssoNoMatch.${reason}`, {
              providerEmail,
              defaultValue: oauthMappingFailureFallbackMessage(reason, 'client', providerEmail),
            })
          : t('auth.accessDeniedMessage', 'You do not have permission to access the client portal.')
      });
      setIsAlertOpen(true);
    } else if (error === 'Configuration') {
      setAlertInfo({
        type: 'error',
        title: t('auth.configurationTitle', 'Sign-in failed'),
        message: t('auth.configurationMessage', 'Sign-in failed. Please try again or contact your service provider.')
      });
      setIsAlertOpen(true);
    } else if (error === 'SessionRevoked') {
      setAlertInfo({
        type: 'warning',
        title: t('auth.sessionEndedTitle', 'Session ended'),
        message: t('auth.sessionEndedMessage', 'Your session has been signed out. Please sign in again.')
      });
      setIsAlertOpen(true);
    } else if (registered === 'true') {
      setAlertInfo({
        type: 'success',
        title: t('auth.registrationSuccessTitle', 'Registration successful'),
        message: t('auth.registrationSuccessMessage', 'Your account has been created. Please sign in.')
      });
      setIsAlertOpen(true);
    }
  }, [error, registered, reason, providerEmail, t]);

  const handle2FA = (_twoFactorCode: string) => {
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
        title: t('auth.errorTitle', 'Error'),
        message: error
      });
    } else {
      setAlertInfo(error);
    }
    setIsAlertOpen(true);
  };

  // Convert hex to RGB
  const hexToRgb = (hex: string): { r: number; g: number; b: number } | null => {
    const result = /^#?([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i.exec(hex);
    return result ? {
      r: parseInt(result[1], 16),
      g: parseInt(result[2], 16),
      b: parseInt(result[3], 16)
    } : null;
  };

  // Helper function to generate color shades
  const generateColorShades = (hex: string): Record<number, string> => {
    const rgb = hexToRgb(hex);
    if (!rgb) return {};

    const shades: Record<number, string> = {};

    // Base color (500)
    shades[500] = `${rgb.r} ${rgb.g} ${rgb.b}`;

    // Generate darker shade for hover (600)
    shades[600] = `${Math.max(0, Math.round(rgb.r * 0.85))} ${Math.max(0, Math.round(rgb.g * 0.85))} ${Math.max(0, Math.round(rgb.b * 0.85))}`;

    return shades;
  };

  // Apply branding colors to buttons
  useEffect(() => {
    // Check if server-side styles already exist
    const serverStyles = document.getElementById('server-tenant-branding-styles');
    if (serverStyles) {
      console.log('ClientPortalSignIn: Server-side styles already present, skipping client-side injection');
      return;
    }

    if (branding?.secondaryColor) {
      // For sign-in page, use secondary color for the primary button
      const secondaryShades = generateColorShades(branding.secondaryColor);

      const style = document.createElement('style');
      style.setAttribute('data-signin-branding', 'true');
      style.textContent = `
        /* Override default button colors to use secondary color on sign-in page */
        #client-sign-in-button {
          background-color: rgb(${secondaryShades[500]}) !important;
        }
        #client-sign-in-button:hover:not(:disabled) {
          background-color: rgb(${secondaryShades[600]}) !important;
        }
      `;

      document.head.appendChild(style);

      // Cleanup function
      return () => {
        if (document.head.contains(style)) {
          document.head.removeChild(style);
        }
      };
    }
  }, [branding?.secondaryColor]);

  // Generate gradient based on branding colors or use defaults
  const gradientStyle = useMemo(() => {
    if (!branding?.primaryColor || !branding?.secondaryColor) {
      return 'auth-page-surface';
    }

    // Create CSS gradient from hex colors with opacity
    const primaryRgb = hexToRgb(branding.primaryColor);
    const secondaryRgb = hexToRgb(branding.secondaryColor);

    if (primaryRgb && secondaryRgb) {
      return {
        background: `linear-gradient(to bottom right,
          rgba(${primaryRgb.r}, ${primaryRgb.g}, ${primaryRgb.b}, 0.05),
          rgba(${primaryRgb.r}, ${primaryRgb.g}, ${primaryRgb.b}, 0.1),
          rgba(${secondaryRgb.r}, ${secondaryRgb.g}, ${secondaryRgb.b}, 0.1))`
      };
    }

    return 'auth-page-surface';
  }, [branding]);

  // Use branded colors for accents
  const accentColor = branding?.primaryColor || '#6366F1';

  return (
    <div className={typeof gradientStyle === 'string' ? `flex min-h-screen flex-col ${gradientStyle}` : 'flex min-h-screen flex-col'}
         style={typeof gradientStyle === 'object' ? gradientStyle : undefined}>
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
        <div className="flex items-center">
          {branding?.logoUrl && branding?.logoDarkUrl ? (
            <>
              <img
                src={branding.logoUrl}
                alt={branding.clientName || t('auth.clientLogoAlt', 'Client logo')}
                width={50}
                height={50}
                className="rounded-full mr-toolbar object-contain dark:hidden"
              />
              <img
                src={branding.logoDarkUrl}
                alt={branding.clientName || t('auth.clientLogoAlt', 'Client logo')}
                width={50}
                height={50}
                className="rounded-full mr-toolbar object-contain hidden dark:block"
              />
            </>
          ) : branding?.logoUrl ? (
            <img
              src={branding.logoUrl}
              alt={branding.clientName || t('auth.clientLogoAlt', 'Client logo')}
              width={50}
              height={50}
              className="rounded-full mr-toolbar object-contain"
            />
          ) : (
            <Image
              src="/images/avatar-purple-background.png"
              alt={t('auth.logoAlt', 'Logo')}
              width={50}
              height={50}
              className="rounded-full mr-toolbar"
            />
          )}
          <div>
            <span className="text-2xl font-bold text-[rgb(var(--color-text-800))]">
              {branding?.clientName ?
                `${branding.clientName} ${t('nav.clientPortal', 'Client portal')}` :
                t('nav.clientPortal', 'Client portal')}
            </span>
          </div>
        </div>
      </div>

      <div className="flex flex-1">
        {/* Left side with features */}
        <div className="hidden lg:flex lg:w-1/2 p-page-edge flex-col justify-center items-center">
          <div className="max-w-lg">
            <div className="bg-card rounded-full p-card mb-head mx-auto w-48 h-48 flex items-center justify-center shadow-lg">
              {branding?.logoUrl && branding?.logoDarkUrl ? (
                <>
                  <img
                    src={branding.logoUrl}
                    alt={branding.clientName || t('auth.clientLogoAlt', 'Client logo')}
                    className="w-24 h-24 object-contain dark:hidden"
                  />
                  <img
                    src={branding.logoDarkUrl}
                    alt={branding.clientName || t('auth.clientLogoAlt', 'Client logo')}
                    className="w-24 h-24 object-contain hidden dark:block"
                  />
                </>
              ) : branding?.logoUrl ? (
                <img
                  src={branding.logoUrl}
                  alt={branding.clientName || t('auth.clientLogoAlt', 'Client logo')}
                  className="w-24 h-24 object-contain"
                />
              ) : (
                <Ticket className="w-24 h-24" style={{ color: accentColor }} />
              )}
            </div>
            <h1 className="text-4xl font-bold text-[rgb(var(--color-text-800))] mb-title text-center">
              {t('auth.welcomeTitle', 'Welcome to your client portal')}
            </h1>
            <p className="text-lg text-[rgb(var(--color-text-600))] mb-block text-center">
              {t('auth.welcomeSubtitle', 'Manage your support tickets and stay connected')}
            </p>
            <div className="space-y-block">
              <div className="flex items-start space-x-toolbar">
                <Ticket className="w-6 h-6 mt-title flex-shrink-0" style={{ color: accentColor }} />
                <div>
                  <h3 className="text-[rgb(var(--color-text-800))] font-semibold">{t('auth.features.submitTickets.title', 'Submit support tickets')}</h3>
                  <p className="text-[rgb(var(--color-text-600))] text-sm">{t('auth.features.submitTickets.description', 'Create and manage your support requests')}</p>
                </div>
              </div>
              <div className="flex items-start space-x-toolbar">
                <Eye className="w-6 h-6 mt-title flex-shrink-0" style={{ color: accentColor }} />
                <div>
                  <h3 className="text-[rgb(var(--color-text-800))] font-semibold">{t('auth.features.trackStatus.title', 'Track ticket status')}</h3>
                  <p className="text-[rgb(var(--color-text-600))] text-sm">{t('auth.features.trackStatus.description', 'Monitor progress in real-time')}</p>
                </div>
              </div>
              <div className="flex items-start space-x-toolbar">
                <History className="w-6 h-6 mt-title flex-shrink-0" style={{ color: accentColor }} />
                <div>
                  <h3 className="text-[rgb(var(--color-text-800))] font-semibold">{t('auth.features.ticketHistory.title', 'Ticket history')}</h3>
                  <p className="text-[rgb(var(--color-text-600))] text-sm">{t('auth.features.ticketHistory.description', 'Access your complete support history')}</p>
                </div>
              </div>
              <div className="flex items-start space-x-toolbar">
                <FileText className="w-6 h-6 mt-title flex-shrink-0" style={{ color: accentColor }} />
                <div>
                  <h3 className="text-[rgb(var(--color-text-800))] font-semibold">{t('auth.features.documentation.title', 'Documentation access')}</h3>
                  <p className="text-[rgb(var(--color-text-600))] text-sm">{t('auth.features.documentation.description', 'View shared documents and resources')}</p>
                </div>
              </div>
            </div>
          </div>
        </div>

        {/* Right side with login form */}
        <div className="w-full lg:w-1/2 flex items-center justify-center p-page-edge">
          <Card className="max-w-md w-full bg-card shadow-xl dark:border dark:border-border-200">
            <CardHeader className="space-y-title">
              <CardTitle className="text-2xl font-bold text-center">
                {t('auth.signIn', 'Sign in')}
              </CardTitle>
              <CardDescription className="text-center">
                {t('auth.signInDescription', 'Please enter your credentials to access your account.')}
              </CardDescription>
            </CardHeader>
            <CardContent>
              <ClientLoginForm
                callbackUrl={callbackUrl}
                onError={handleError}
                onTwoFactorRequired={() => setIsOpen2FA(true)}
                tenantSlug={tenantSlug}
                portalDomain={resolvedPortalDomain}
                offeredProviders={offeredProviders}
              />
              <div className="mt-block pt-block border-t text-center">
                <a href="/auth/msp/signin" className="text-sm text-[rgb(var(--color-text-600))] hover:text-[rgb(var(--color-primary-500))]">
                  {t('auth.mspStaffLogin', 'MSP staff? Login here →')}
                </a>
              </div>
            </CardContent>
          </Card>
        </div>
      </div>
    </div>
  );
}
