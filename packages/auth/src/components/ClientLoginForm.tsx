'use client'

import { signIn } from 'next-auth/react';
import { Button, Input, Label, Alert, AlertDescription } from '@alga-psa/ui/components';
import { Eye, EyeOff } from 'lucide-react';
import { useState, useEffect } from 'react';
import Link from 'next/link';
import { useRegisterUIComponent, withDataAutomationId } from '@alga-psa/ui/ui-reflection';
import type { FormComponent, FormFieldComponent, ButtonComponent } from '@alga-psa/ui/ui-reflection';
import { useTranslation } from '@alga-psa/ui/lib';
import SsoProviderButtons from '@alga-psa/auth/sso/entry';
import type { SsoProviderId } from '../lib/sso/types';
import CaptchaChallenge from './CaptchaChallenge';
import { useLoginCaptcha } from './useLoginCaptcha';
import { appendPortalDomain } from '../lib/portalDomain';
import PolicyTwoFactorFlow, { type PolicyTwoFactorStep } from './PolicyTwoFactorFlow';

interface ClientLoginFormProps {
  callbackUrl: string;
  onError: (error: string) => void;
  onTwoFactorRequired: () => void;
  tenantSlug?: string;
  portalDomain?: string;
  /** SSO providers the tenant offers, from the server-rendered sign-in page. */
  offeredProviders?: readonly SsoProviderId[];
}

export default function ClientLoginForm({ callbackUrl, onError, onTwoFactorRequired, tenantSlug, portalDomain, offeredProviders }: ClientLoginFormProps) {
  const { t } = useTranslation('client-portal');
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [isLoading, setIsLoading] = useState(false)
  const [showPassword, setShowPassword] = useState(false);
  const [lookupError, setLookupError] = useState<string | null>(null);
  const [twoFactorStep, setTwoFactorStep] = useState<PolicyTwoFactorStep>(null);
  const [tenantRequired, setTenantRequired] = useState(false);
  const captcha = useLoginCaptcha();

  // Register the form component
  const updateForm = useRegisterUIComponent<FormComponent>({
    id: 'client-login-form',
    type: 'form',
    label: 'Client login'
  });

  // Register email field as child of form
  const updateEmailField = useRegisterUIComponent<FormFieldComponent>({
    id: 'client-email-field',
    type: 'formField',
    fieldType: 'textField',
    label: t('auth.email', 'Email'),
    value: email,
    required: true,
    parentId: 'client-login-form'
  });

  // Register password field as child of form
  const updatePasswordField = useRegisterUIComponent<FormFieldComponent>({
    id: 'client-password-field',
    type: 'formField',
    fieldType: 'textField',
    label: t('auth.password', 'Password'),
    value: password,
    required: true,
    parentId: 'client-login-form'
  });

  // Register sign in button as child of form
  const updateSignInButton = useRegisterUIComponent<ButtonComponent>({
    id: 'client-sign-in-button',
    type: 'button',
    label: isLoading ? t('auth.signingIn', 'Signing in...') : t('auth.signIn', 'Sign in'),
    disabled: isLoading,
    parentId: 'client-login-form'
  });



  // Update field values when they change
  useEffect(() => {
    updateEmailField({ value: email });
    updatePasswordField({ value: password });
    updateSignInButton({ 
      label: isLoading ? t('auth.signingIn', 'Signing in...') : t('auth.signIn', 'Sign in'),
      disabled: isLoading 
    });
  }, [email, password, isLoading, updateEmailField, updatePasswordField, updateSignInButton]);

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    await attemptSignIn();
  }

  async function attemptSignIn(twoFactorCode?: string) {
    setIsLoading(true)
    setTenantRequired(false)

    try {
      const signInPayload: Record<string, unknown> = {
        email,
        password,
        userType: 'client',
        redirect: false,
        callbackUrl,
      };

      if (tenantSlug) {
        signInPayload.tenant = tenantSlug;
      }

      // Belt and braces for the handoff round-trip, where the form knows the
      // vanity host but no slug: the server resolves the tenant from the active
      // portal_domains row rather than searching every tenant for the email.
      if (portalDomain) {
        signInPayload.portalDomain = portalDomain;
      }

      if (captcha.token) {
        signInPayload.captchaToken = captcha.token;
      }

      if (twoFactorCode) {
        signInPayload.twoFactorCode = twoFactorCode;
      }

      const result = (await signIn('credentials', signInPayload)) as unknown as { error?: string; code?: string; url?: string } | null

      if (result?.error) {
        if (result.error === '2FA_REQUIRED') {
          onTwoFactorRequired();
        } else if (result.code === 'TWO_FACTOR_REQUIRED') {
          setTwoFactorStep('code');
        } else if (result.code === 'TWO_FACTOR_ENROLLMENT_REQUIRED') {
          setTwoFactorStep('enroll');
        } else if (result.code === 'CAPTCHA_REQUIRED') {
          await captcha.requireCaptcha();
          onError(t('auth.captchaRequired', 'Please complete the verification below, then sign in again.'))
        } else if (result.code === 'RATE_LIMITED') {
          onError(t('auth.tooManyAttempts', 'Too many failed sign-in attempts. Please wait a few minutes before trying again.'))
        } else if (result.code === 'TENANT_REQUIRED') {
          // The credentials were right, but the email belongs to client users in
          // more than one tenant and nothing named which one. Not a failed
          // attempt, so leave the captcha challenge alone.
          setTenantRequired(true)
        } else {
          if (captcha.required) {
            captcha.refreshChallenge();
          }
          onError(t('auth.invalidCredentials', 'Invalid email or password'))
        }
      } else if (result?.url) {
        if (process.env.NODE_ENV !== 'production') {
          console.log('[client-login-form] navigating to', result.url);
        }
        window.location.href = result.url
      }
    } catch (error) {
      onError(t('auth.loginError', 'An error occurred during login'))
      console.error('Login error:', error)
    } finally {
      setIsLoading(false)
    }
  }

  return (
    <>
    <form 
      onSubmit={onSubmit}
      method="POST"
      className="space-y-field" 
      {...withDataAutomationId({ id: 'client-login-form' })}
    >
      <div className="space-y-label">
        <Label htmlFor="client-email-field">{t('auth.email', 'Email')}</Label>
        {tenantSlug ? (
          <input type="hidden" id="client-tenant-slug" name="tenant" value={tenantSlug} />
        ) : null}
        <Input
          id="client-email-field"
          name="email"
          type="email"
          placeholder={t('auth.emailPlaceholder', 'Enter your email')}
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          disabled={isLoading}
          required
          className="w-full"
          autoComplete="email"
        />
      </div>

      <div className="space-y-label relative">
        <Label htmlFor="client-password-field">{t('auth.password', 'Password')}</Label>
        <div className="relative">
          <Input
            id="client-password-field"
            name="password"
            type={showPassword ? "text" : "password"}
            placeholder={t('auth.passwordPlaceholder', 'Enter your password')}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            disabled={isLoading}
            required
            className="w-full"
            autoComplete="current-password"
            trailingAdornment={
              <Button
                type="button"
                variant="ghost"
                size="icon-bare"
                className="hover:bg-transparent"
                onClick={() => setShowPassword(!showPassword)}
                id="msp-toggle-password-visibility"
              >
                {showPassword ? (
                  <Eye className="h-4 w-4 text-[rgb(var(--color-text-400))]" />
                ) : (
                  <EyeOff className="h-4 w-4 text-[rgb(var(--color-text-400))]" />
                )}
              </Button>
            }
          />
        </div>
      </div>

      <div className="text-right">
        <Link
          href={appendPortalDomain('/auth/client-portal/forgot-password', portalDomain)}
          className="text-sm text-[rgb(var(--color-primary-500))] hover:text-[rgb(var(--color-primary-600))] transition-colors"
          {...withDataAutomationId({ id: 'client-forgot-password-link' })}
        >
          {t('auth.forgotPasswordLink', 'Forgot your password?')}
        </Link>
      </div>

      {lookupError && (
        <Alert variant="destructive">
          <AlertDescription>{lookupError}</AlertDescription>
        </Alert>
      )}

      {tenantRequired && (
        <Alert variant="warning">
          <AlertDescription>
            {t('auth.tenantRequiredMessage', 'Your email is linked to more than one organization — choose your organization to continue.')}{' '}
            <Link
              href="/auth/client-portal/signin"
              className="underline font-medium"
              {...withDataAutomationId({ id: 'client-tenant-required-link' })}
            >
              {t('auth.tenantRequiredLink', 'Choose your organization')}
            </Link>
          </AlertDescription>
        </Alert>
      )}

      {captcha.required && captcha.config?.siteKey && (
        <CaptchaChallenge
          siteKey={captcha.config.siteKey}
          onToken={captcha.setToken}
          resetSignal={captcha.resetSignal}
          id="client-login-captcha"
        />
      )}

      <Button
        id="client-sign-in-button"
        type="submit"
        className="w-full"
        disabled={isLoading || (captcha.required && !!captcha.config?.siteKey && !captcha.token)}
      >
        {isLoading ? t('auth.signingIn', 'Signing in...') : t('auth.signIn', 'Sign in')}
      </Button>

      {(tenantSlug || portalDomain) ? (
        <SsoProviderButtons
          callbackUrl={callbackUrl}
          tenantHint={tenantSlug}
          portalDomainHint={portalDomain}
          email={email}
          onError={onError}
          authSurface="client_portal"
          offeredProviders={offeredProviders}
        />
      ) : null}
    </form>
    <PolicyTwoFactorFlow
      idPrefix="client-login"
      step={twoFactorStep}
      credentials={{
        email,
        password,
        userType: 'client',
        tenant: tenantSlug,
        portalDomain,
        captchaToken: captcha.token || undefined,
      }}
      onCancel={() => setTwoFactorStep(null)}
      onCode={(code) => {
        setTwoFactorStep(null);
        void attemptSignIn(code);
      }}
    />
    </>
  )
}
