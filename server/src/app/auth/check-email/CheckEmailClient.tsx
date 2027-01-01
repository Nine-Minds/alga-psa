"use client";

import React, { useState } from 'react';
import { useSearchParams, useRouter } from 'next/navigation';
import { appendPortalDomain } from '@alga-psa/auth/client';
import { recoverPassword } from '@alga-psa/auth/actions';
import { Button } from '@alga-psa/ui/components/Button';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Mail } from 'lucide-react';
import toast from 'react-hot-toast';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import type { TenantBranding } from '@alga-psa/tenancy/actions';
import { PublicPage } from '@alga-psa/ui/components/PublicPage';

interface CheckEmailClientProps {
  branding: TenantBranding | null;
  portalDomain?: string;
}

const CheckEmailClient: React.FC<CheckEmailClientProps> = ({ branding, portalDomain }) => {
  const [isResending, setIsResending] = useState(false);
  const searchParams = useSearchParams();
  const router = useRouter();
  const email = searchParams.get('email');
  const portal = searchParams.get('portal') || 'msp'; // Default to MSP if not specified
  const tenantSlug = searchParams.get('tenant')?.trim() || undefined; // scoped MSP sign-in
  const { t } = useTranslation();

  const handleResend = async () => {
    if (!email) return;

    setIsResending(true);
    try {
      const result = await recoverPassword(
        email,
        portal as 'msp' | 'client',
        portal === 'client' ? { portalDomain } : { tenantSlug }
      );
      if (result.status === 'rate_limited') {
        toast.error(t('auth.checkEmail.rateLimited', {
          count: result.retryAfterMinutes,
          defaultValue_one: 'Too many reset requests for this address. Nothing was sent this time. Please wait {{count}} minute and try again.',
          defaultValue_other: 'Too many reset requests for this address. Nothing was sent this time. Please wait {{count}} minutes and try again.',
        }));
        return;
      }
      toast.success(t('auth.checkEmail.resendSuccess', 'Email sent! Please check your inbox.'));
    } catch {
      toast.error(t('auth.checkEmail.resendFailed', 'Failed to resend email. Please try again.'));
    } finally {
      setIsResending(false);
    }
  };

  const handleBackToSignIn = () => {
    const signinHref = portal === 'client'
      ? '/auth/client-portal/signin'
      : tenantSlug ? `/auth/msp/signin?tenant=${encodeURIComponent(tenantSlug)}` : '/auth/msp/signin';
    router.push(portal === 'client' ? appendPortalDomain(signinHref, portalDomain) : signinHref);
  };

  // The address stands inside the sentence in bold, so split the translated text where it goes.
  const [linkNoteStart, linkNoteEnd = ''] = t('auth.checkEmail.linkNote', {
    email: '\u0000',
    defaultValue: 'If an account exists with the email address {{email}}, you will receive a password reset link shortly.',
  }).split('\u0000');

  return (
    <PublicPage className="auth-page-surface">
      <div>
        <div className="bg-card rounded-lg shadow-lg p-card">
          {branding?.logoUrl && branding?.logoDarkUrl ? (
            <>
              <img
                src={branding.logoUrl}
                alt={branding.clientName || t('auth.checkEmail.logoAlt', 'Client logo')}
                width={60}
                height={60}
                className="mx-auto mb-block h-[60px] w-[60px] rounded-full object-contain dark:hidden"
              />
              <img
                src={branding.logoDarkUrl}
                alt={branding.clientName || t('auth.checkEmail.logoAlt', 'Client logo')}
                width={60}
                height={60}
                className="mx-auto mb-block h-[60px] w-[60px] rounded-full object-contain hidden dark:block"
              />
            </>
          ) : branding?.logoUrl ? (
            <img
              src={branding.logoUrl}
              alt={branding.clientName || t('auth.checkEmail.logoAlt', 'Client logo')}
              width={60}
              height={60}
              className="mx-auto mb-block h-[60px] w-[60px] rounded-full object-contain"
            />
          ) : null}

          {/* Title */}
          <h2 className="text-2xl font-bold text-[rgb(var(--color-text-900))] text-center mb-title flex items-center justify-center gap-toolbar">
            <Mail className="w-6 h-6" />
            {t('auth.checkEmail.title', 'Check your email')}
          </h2>
          <p className="text-[rgb(var(--color-text-600))] text-center mb-block">
            {t('auth.checkEmail.subtitle', "We've sent you a password reset link")}
          </p>

          {/* Info Box */}
          <div className="mb-block">
            <Alert>
              <AlertDescription>
                {linkNoteStart}<strong>{email}</strong>{linkNoteEnd}
              </AlertDescription>
            </Alert>
          </div>

          {/* What's next section */}
          <div className="mb-block">
            <div className="p-tile bg-[rgb(var(--color-primary-50))] rounded-lg">
              <h4 className="font-medium text-sm mb-head text-[rgb(var(--color-primary-900))]">{t('auth.checkEmail.whatsNext')}</h4>
              <ol className="text-sm text-[rgb(var(--color-primary-700))] space-y-fact">
                <li>1. {t('auth.checkEmail.stepInbox', 'Check your email inbox')}</li>
                <li>2. {t('auth.checkEmail.stepLink', 'Click the reset link in the email')}</li>
                <li>3. {t('auth.checkEmail.stepPassword', 'Set your new password')}</li>
              </ol>
            </div>
          </div>

          {/* Didn't receive section */}
          <div className="mb-block">
            <Alert variant="info">
              <AlertDescription>
                <h4 className="font-medium text-sm mb-head">{t('auth.checkEmail.didntReceive')}</h4>
                <ul className="text-sm space-y-fact">
                  <li>• {t('auth.checkEmail.hintSpam', 'Check your spam or junk folder')}</li>
                  <li>• {t('auth.checkEmail.hintAddress', 'Make sure you entered the correct email')}</li>
                  <li>• {t('auth.checkEmail.hintExpiry', 'The link expires in 1 hour')}</li>
                </ul>
              </AlertDescription>
            </Alert>
          </div>

          {/* Buttons */}
          <div className="space-y-field">
            <Button
              id="send-reset-link-button"
              onClick={handleResend}
              disabled={isResending}
              className="w-full"
            >
              {isResending ? t('auth.checkEmail.sending', 'Sending...') : t('auth.checkEmail.requestAnother', 'Request another link')}
            </Button>

            <Button
              id="back-to-signin-button-footer"
              variant="outline"
              onClick={handleBackToSignIn}
              className="w-full"
            >
              {t('auth.checkEmail.backToSignIn', 'Back to sign in')}
            </Button>
          </div>
        </div>
      </div>
    </PublicPage>
  );
};

export default CheckEmailClient;
