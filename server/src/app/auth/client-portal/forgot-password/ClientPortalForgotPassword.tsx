"use client";
import React, { useState, FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import Image from 'next/image';
import Link from 'next/link';
import * as Label from '@radix-ui/react-label';
import * as Form from '@radix-ui/react-form';
import { recoverPassword } from '@alga-psa/auth/actions';
import { Input } from '@alga-psa/ui/components/Input';
import { Button } from '@alga-psa/ui/components/Button';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import toast from 'react-hot-toast';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { appendPortalDomain } from '@alga-psa/auth/client';
import type { TenantBranding } from '@alga-psa/tenancy/actions';
import { PublicPage } from '@alga-psa/ui/components/PublicPage';

type FormData = {
  email: string;
};

interface ClientPortalForgotPasswordProps {
  branding: TenantBranding | null;
  portalDomain?: string;
}

const ClientPortalForgotPassword: React.FC<ClientPortalForgotPasswordProps> = ({ branding, portalDomain }) => {
  const { t } = useTranslation('client-portal');
  const [formData, setFormData] = useState<FormData>({
    email: '',
  });

  const [retryAfterMinutes, setRetryAfterMinutes] = useState<number | null>(null);

  const router = useRouter();

  const handleSubmit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    console.log('Password reset requested for client portal user:', formData.email);

    // Every outcome is the generic "link sent" message except a spent per-address
    // budget, which does not depend on whether an account exists.
    const result = await recoverPassword(formData.email, 'client', { portalDomain });
    if (result.status === 'rate_limited') {
      setRetryAfterMinutes(result.retryAfterMinutes);
      return;
    }
    setRetryAfterMinutes(null);
    toast.success(t('auth.forgotPasswordPage.resetLinkSent', 'If an account exists with this email, a password reset link has been sent.'));
    const checkEmailHref = `/auth/check-email?email=${encodeURIComponent(formData.email)}&type=forgot_password&portal=client`;
    router.push(appendPortalDomain(checkEmailHref, portalDomain));
  };

  const handleInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const { name, value } = e.target;
    setFormData((prevData) => ({
      ...prevData,
      [name]: value,
    }));
  };

  return (
    <PublicPage align="top" className="auth-page-surface">
      <div className="p-card space-y-block bg-card rounded-lg shadow-lg">
        <div className="text-center">
          <div className="inline-block align-middle content-center">
            {branding?.logoUrl && branding?.logoDarkUrl ? (
              <>
                <img
                  src={branding.logoUrl}
                  alt={branding.clientName || t('auth.forgotPasswordPage.logoAlt', 'Client portal logo')}
                  width={60}
                  height={60}
                  className="h-[60px] w-[60px] rounded-full object-contain dark:hidden"
                />
                <img
                  src={branding.logoDarkUrl}
                  alt={branding.clientName || t('auth.forgotPasswordPage.logoAlt', 'Client portal logo')}
                  width={60}
                  height={60}
                  className="h-[60px] w-[60px] rounded-full object-contain hidden dark:block"
                />
              </>
            ) : branding?.logoUrl ? (
              <img
                src={branding.logoUrl}
                alt={branding.clientName || t('auth.forgotPasswordPage.logoAlt', 'Client portal logo')}
                width={60}
                height={60}
                className="h-[60px] w-[60px] rounded-full object-contain"
              />
            ) : (
              <Image
                src="/images/avatar-purple-background.png"
                alt={t('auth.forgotPasswordPage.logoAlt', 'Client portal logo')}
                width={60}
                height={60}
                className="rounded-full"
              />
            )}
          </div>
          <h2 className="mt-block text-2xl font-bold text-[rgb(var(--color-text-900))]">{t('auth.forgotPasswordPage.title', 'Forgot password?')}</h2>
          <p className="mt-title text-sm text-[rgb(var(--color-text-600))]">{t('auth.forgotPasswordPage.subtitle', "No worries, we'll send you reset instructions.")}</p>
        </div>
        <Form.Root className="mt-block space-y-field" onSubmit={handleSubmit}>
          <Form.Field name="email">
            <div className="flex flex-col gap-head">
              <Label.Root className="text-sm font-medium text-[rgb(var(--color-text-700))]" htmlFor="email">
                {t('auth.forgotPasswordPage.emailLabel', 'Email')}
              </Label.Root>
              <Form.Control asChild>
                <Input
                  id="email"
                  name="email"
                  type="email"
                  required
                  className="w-full px-3 py-2 placeholder-[rgb(var(--color-text-400))] border border-[rgb(var(--color-border-300))] rounded-md shadow-sm appearance-none focus:outline-none focus:ring-[rgb(var(--color-primary-500))] focus:border-[rgb(var(--color-primary-500))] sm:text-sm"
                  placeholder={t('auth.forgotPasswordPage.emailPlaceholder', 'Enter your email')}
                  value={formData.email}
                  onChange={handleInputChange}
                />
              </Form.Control>
            </div>
          </Form.Field>
          {retryAfterMinutes !== null && (
            <Alert variant="destructive" id="client-forgot-password-rate-limited">
              <AlertDescription>
                {t('auth.forgotPasswordPage.rateLimited', {
                  count: retryAfterMinutes,
                  defaultValue_one: 'Too many reset requests for this address. Nothing was sent this time. Please wait {{count}} minute and try again.',
                  defaultValue_other: 'Too many reset requests for this address. Nothing was sent this time. Please wait {{count}} minutes and try again.',
                })}
              </AlertDescription>
            </Alert>
          )}
          <div className="flex justify-center">
            <Form.Submit asChild>
              <Button
                id="send-password-reset-button"
                variant="default"
                type="submit"
                className="w-full"
              >
                {t('auth.forgotPasswordPage.sendResetButton', 'Send reset link')}
              </Button>
            </Form.Submit>
          </div>
        </Form.Root>
        <div className="text-center">
          <Link id="forgot-password-back-to-login-link" href={appendPortalDomain('/auth/client-portal/signin', portalDomain)} className="text-sm font-medium text-[rgb(var(--color-primary-500))] hover:text-[rgb(var(--color-primary-400))]">
            {t('auth.forgotPasswordPage.backToLogin', '← Back to log in')}
          </Link>
        </div>
      </div>
    </PublicPage>
  );
};

export default ClientPortalForgotPassword;
