"use client";
import React, { Suspense, useState, FormEvent } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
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
import { I18nWrapper } from '@alga-psa/tenancy/components';
import { PublicPage } from '@alga-psa/ui/components/PublicPage';

type FormData = {
  email: string;
};

const MspForgotPassword: React.FC = () => {
  const { t } = useTranslation('msp/auth');
  const [formData, setFormData] = useState<FormData>({
    email: '',
  });

  const [retryAfterMinutes, setRetryAfterMinutes] = useState<number | null>(null);

  const router = useRouter();
  // `?tenant=<slug>` comes from a scoped MSP sign-in. It only narrows the reset
  // to that organization; the server decides whether it names a real tenant.
  const tenantSlug = useSearchParams().get('tenant')?.trim() || undefined;

  const handleSubmit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    console.log('Password reset requested for MSP user:', formData.email);
    
    // Every outcome is the generic "link sent" message except a spent per-address
    // budget, which does not depend on whether an account exists.
    const result = await recoverPassword(formData.email, 'msp', { tenantSlug });
    if (result.status === 'rate_limited') {
      setRetryAfterMinutes(result.retryAfterMinutes);
      return;
    }
    setRetryAfterMinutes(null);
    toast.success(t('forgotPassword.resetLinkSent', 'If an account exists with this email, a password reset link has been sent.'));
    const tenantQuery = tenantSlug ? `&tenant=${encodeURIComponent(tenantSlug)}` : '';
    router.push(`/auth/check-email?email=${formData.email}&type=forgot_password&portal=msp${tenantQuery}`);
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
            <Image
              src="/images/avatar-purple-background.png"
              alt={t('forgotPassword.logoAlt', 'AlgaPSA logo')}
              width={60}
              height={60}
              className="rounded-full"
            />
          </div>
          <h2 className="mt-block text-2xl font-bold text-[rgb(var(--color-text-900))]">{t('forgotPassword.title', 'Forgot password?')}</h2>
          <p className="mt-title text-sm text-[rgb(var(--color-text-600))]">{t('forgotPassword.subtitle', "No worries, we'll send you reset instructions.")}</p>
        </div>
        <Form.Root className="mt-block space-y-field" onSubmit={handleSubmit}>
          <Form.Field name="email">
            <div className="flex flex-col gap-head">
              <Label.Root className="text-sm font-medium text-[rgb(var(--color-text-700))]" htmlFor="email">
                {t('forgotPassword.emailLabel', 'Email')}
              </Label.Root>
              <Form.Control asChild>
                <Input
                  id="email"
                  name="email"
                  type="email"
                  required
                  className="w-full px-3 py-2 placeholder-[rgb(var(--color-text-400))] border border-[rgb(var(--color-border-300))] rounded-md shadow-sm appearance-none focus:outline-none focus:ring-[rgb(var(--color-primary-500))] focus:border-[rgb(var(--color-primary-500))] sm:text-sm"
                  placeholder={t('forgotPassword.emailPlaceholder', 'Enter your email')}
                  value={formData.email}
                  onChange={handleInputChange}
                />
              </Form.Control>
            </div>
          </Form.Field>
          {retryAfterMinutes !== null && (
            <Alert variant="destructive" id="msp-forgot-password-rate-limited">
              <AlertDescription>
                {t('forgotPassword.rateLimited', {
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
                {t('forgotPassword.sendResetButton', 'Send reset link')}
              </Button>
            </Form.Submit>
          </div>
        </Form.Root>
        <div className="text-center">
          <Link href={tenantSlug ? `/auth/msp/signin?tenant=${encodeURIComponent(tenantSlug)}` : '/auth/msp/signin'} className="text-sm font-medium text-[rgb(var(--color-primary-500))] hover:text-[rgb(var(--color-primary-400))]">
            {t('forgotPassword.backToLogin', '← Back to log in')}
          </Link>
        </div>
      </div>
    </PublicPage>
  );
};

// MspForgotPassword calls useTranslation itself, so the provider has to sit in
// a parent — hence this thin wrapper rather than an I18nWrapper inside it.
export default function MspForgotPasswordPage() {
  return (
    <I18nWrapper portal="msp">
      <Suspense fallback={null}>
        <MspForgotPassword />
      </Suspense>
    </I18nWrapper>
  );
}
