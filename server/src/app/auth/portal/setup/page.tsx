'use client';

import React, { useEffect, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { Button } from '@alga-psa/ui/components/Button';
import { Input } from '@alga-psa/ui/components/Input';
import { Label } from '@alga-psa/ui/components/Label';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@alga-psa/ui/components/Card';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Eye, EyeOff, Lock, User, Building } from 'lucide-react';
import toast from 'react-hot-toast';
import {
  verifyPortalToken,
  completePortalSetup
} from '@alga-psa/client-portal/actions';
import type { PortalInvitationErrorCode } from '@alga-psa/portal-shared/types';
import { signIn } from 'next-auth/react';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { I18nWrapper } from '@alga-psa/tenancy/components';
import { validatePassword as validatePasswordPolicy, getPasswordRequirements } from '@alga-psa/validation';

const PORTAL_ERROR_CODE_KEYS: Record<PortalInvitationErrorCode, string> = {
  TOKEN_REQUIRED: 'auth.portalSetup.errors.tokenRequired',
  TOKEN_AND_PASSWORD_REQUIRED: 'auth.portalSetup.errors.tokenAndPasswordRequired',
  PASSWORD_TOO_SHORT: 'auth.portalSetup.errors.passwordTooShort',
  INVALID_OR_EXPIRED_TOKEN: 'auth.portalSetup.errors.invalidOrExpiredToken',
  TENANT_CONTEXT_REQUIRED: 'auth.portalSetup.errors.tenantContextRequired',
  RESET_PASSWORD_FAILED: 'auth.portalSetup.errors.resetPasswordFailed',
  CREATE_USER_FAILED: 'auth.portalSetup.errors.createUserFailed',
  PORTAL_ROLE_NOT_CONFIGURED: 'auth.portalSetup.errors.createUserFailed',
  SETUP_FAILED: 'auth.portalSetup.errors.setupFailed',
  VERIFICATION_FAILED: 'auth.portalSetup.errors.verificationFailed',
  INVITATION_FAILED: 'auth.portalSetup.errors.invitationFailed',
  PERMISSION_DENIED_INVITE: 'auth.portalSetup.errors.permissionDeniedInvite',
  PERMISSION_DENIED_CREATE: 'auth.portalSetup.errors.permissionDeniedCreate',
  EMAIL_NOT_CONFIGURED: 'auth.portalSetup.errors.emailNotConfigured',
  CONTACT_NOT_FOUND: 'auth.portalSetup.errors.contactNotFound',
  CONTACT_MISSING_EMAIL: 'auth.portalSetup.errors.contactMissingEmail',
  CONTACT_INVALID_EMAIL: 'auth.portalSetup.errors.contactInvalidEmail',
  CONTACT_INACTIVE: 'auth.portalSetup.errors.contactInactive',
  USER_EXISTS_FOR_CONTACT: 'auth.portalSetup.errors.userExistsForContact',
  PORTAL_USER_ALREADY_EXISTS: 'auth.portalSetup.errors.portalUserAlreadyExists',
  NO_DEFAULT_CLIENT: 'auth.portalSetup.errors.noDefaultClient',
  NO_DEFAULT_LOCATION: 'auth.portalSetup.errors.noDefaultLocation',
  NO_LOCATION_EMAIL: 'auth.portalSetup.errors.noLocationEmail',
  BASE_URL_NOT_CONFIGURED: 'auth.portalSetup.errors.baseUrlNotConfigured',
  INVITATION_NOT_FOUND: 'auth.portalSetup.errors.invitationNotFound',
  REVOKE_FAILED: 'auth.portalSetup.errors.revokeFailed',
  BATCH_LIMIT_EXCEEDED: 'auth.portalSetup.errors.batchLimitExceeded',
  NO_TARGETS_SELECTED: 'auth.portalSetup.errors.noTargetsSelected',
  INVITATION_STATE_MISMATCH: 'auth.portalSetup.errors.invitationStateMismatch',
  RATE_LIMITED: 'auth.portalSetup.errors.rateLimited'
};

interface ContactInfo {
  contact_name_id: string;
  full_name: string;
  email: string;
  client_name: string;
}

function PortalSetupContent() {
  const { t } = useTranslation('client-portal');

  const translatePortalError = (
    errorCode: PortalInvitationErrorCode | undefined,
    fallback: string | undefined,
    defaultKey: string,
    defaultValue: string
  ): string => {
    if (errorCode) {
      const key = PORTAL_ERROR_CODE_KEYS[errorCode];
      if (key) {
        return t(key, { defaultValue: fallback ?? defaultValue });
      }
    }
    return fallback || t(defaultKey, defaultValue);
  };

  const router = useRouter();
  const searchParams = useSearchParams();
  const token = searchParams?.get('token') || '';
  const tenantSlug = searchParams?.get('tenant') || '';

  const [isLoading, setIsLoading] = useState(true);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [showPassword, setShowPassword] = useState(false);
  const [showConfirmPassword, setShowConfirmPassword] = useState(false);
  const [contactInfo, setContactInfo] = useState<ContactInfo | null>(null);
  const [error, setError] = useState<string>('');

  const [formData, setFormData] = useState({
    password: '',
    confirmPassword: ''
  });

  const [passwordRequirements, setPasswordRequirements] = useState({
    minLength: false,
    hasUppercase: false,
    hasLowercase: false,
    hasNumber: false,
    hasSpecialChar: false,
    passwordsMatch: false
  });

  useEffect(() => {
    if (!token) {
      setError(t('auth.portalSetup.noTokenProvided', 'No invitation token provided'));
      setIsLoading(false);
      return;
    }

    verifyToken();
  }, [token, t]);

  useEffect(() => {
    validatePassword();
  }, [formData.password, formData.confirmPassword]);

  const verifyToken = async () => {
    try {
      const result = await verifyPortalToken(token);

      if (result.success && result.contact) {
        setContactInfo(result.contact);
      } else {
        setError(translatePortalError(
          result.errorCode,
          result.error,
          'auth.portalSetup.invalidOrExpiredToken',
          'Invalid or expired invitation token'
        ));
      }
    } catch (error) {
      console.error('Token verification error:', error);
      setError(t('auth.portalSetup.verificationFailed', 'Failed to verify invitation token'));
    } finally {
      setIsLoading(false);
    }
  };

  const validatePassword = () => {
    const { password, confirmPassword } = formData;
    const reqs = getPasswordRequirements(password);

    setPasswordRequirements({
      minLength: reqs.minLength,
      hasUppercase: reqs.hasUpper,
      hasLowercase: reqs.hasLower,
      hasNumber: reqs.hasNumber,
      hasSpecialChar: reqs.hasSpecial,
      passwordsMatch: password === confirmPassword && password.length > 0
    });
  };

  const isPasswordValid = () => {
    // Checklist items are necessary but not sufficient — the shared policy also
    // enforces the common-word blocklist and long-sequence rejection.
    return passwordRequirements.passwordsMatch && validatePasswordPolicy(formData.password) === null;
  };

  const handleInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const { name, value } = e.target;
    setFormData(prev => ({
      ...prev,
      [name]: value
    }));
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();

    if (!isPasswordValid()) {
      // Surface the specific policy error (e.g. too common / sequential) when present,
      // otherwise fall back to the generic requirements message (e.g. passwords mismatch).
      const policyError = validatePasswordPolicy(formData.password, t);
      toast.error(policyError ?? t('auth.portalSetup.requirementsNotMet', 'Please ensure all password requirements are met'));
      return;
    }

    setIsSubmitting(true);
    try {
      const result = await completePortalSetup(token, formData.password);

      if (result.success) {
        // Attempt auto sign-in with the new credentials
        try {
          const signinRes = await signIn('credentials', {
            email: result.username,
            password: formData.password,
            userType: 'client',
            ...(tenantSlug ? { tenant: tenantSlug } : {}),
            redirect: false
          });
          if (signinRes && (signinRes as any).error) {
            // Fallback to manual sign-in if auto sign-in fails
            toast.success(t('auth.portalSetup.accountReady', 'Account ready. Please sign in.'));
            const signinUrl = tenantSlug
              ? `/auth/client-portal/signin?tenant=${encodeURIComponent(tenantSlug)}&message=${encodeURIComponent(t('auth.portalSetup.accountCreatedSuccess', 'Account created successfully. Please sign in.'))}`
              : `/auth/client-portal/signin?message=${encodeURIComponent(t('auth.portalSetup.accountCreatedSuccess', 'Account created successfully. Please sign in.'))}`;
            router.push(signinUrl);
          } else {
            toast.success(t('auth.portalSetup.welcome', 'Welcome to the client portal!'));
            router.push('/client-portal/dashboard');
          }
        } catch (e) {
          toast.success(t('auth.portalSetup.accountReady', 'Account ready. Please sign in.'));
          const signinUrl = tenantSlug
            ? `/auth/client-portal/signin?tenant=${encodeURIComponent(tenantSlug)}&message=${encodeURIComponent(t('auth.portalSetup.accountCreatedSuccess', 'Account created successfully. Please sign in.'))}`
            : `/auth/client-portal/signin?message=${encodeURIComponent(t('auth.portalSetup.accountCreatedSuccess', 'Account created successfully. Please sign in.'))}`;
          router.push(signinUrl);
        }
      } else {
        const message = translatePortalError(
          result.errorCode,
          result.error,
          'auth.portalSetup.createFailed',
          'Failed to create account'
        );
        if (result.errorCode === 'PORTAL_USER_ALREADY_EXISTS') {
          // "You already have an account" is a dead end for this form: show the
          // persistent card with the sign-in button, not a toast that scrolls away.
          setError(message);
        }
        toast.error(message);
      }
    } catch (error) {
      console.error('Setup completion error:', error);
      toast.error(t('auth.portalSetup.createFailed', 'Failed to create account'));
    } finally {
      setIsSubmitting(false);
    }
  };

  if (isLoading) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-[rgb(var(--color-border-50))]">
        <Card className="w-full max-w-md">
          <CardContent className="p-6">
            <div className="animate-pulse space-y-4">
              <div className="h-8 bg-[rgb(var(--color-border-200))] rounded"></div>
              <div className="h-4 bg-[rgb(var(--color-border-200))] rounded w-3/4"></div>
              <div className="h-32 bg-[rgb(var(--color-border-200))] rounded"></div>
            </div>
          </CardContent>
        </Card>
      </div>
    );
  }

  if (error || !contactInfo) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-[rgb(var(--color-border-50))]">
        <Card className="w-full max-w-md">
          <CardHeader>
            <CardTitle className="text-destructive">{t('auth.portalSetup.invalidInvitation', 'Invalid Invitation')}</CardTitle>
            <CardDescription>
              {t('auth.portalSetup.invalidInvitationDescription', 'There was a problem with your portal invitation')}
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <Alert>
              <AlertDescription>
                {error || t('auth.portalSetup.invalidTokenMessage', 'The invitation token is invalid or has expired. Please contact your service provider for a new invitation.')}
              </AlertDescription>
            </Alert>
            <Button
              onClick={() => {
                const signinUrl = tenantSlug
                  ? `/auth/client-portal/signin?tenant=${encodeURIComponent(tenantSlug)}`
                  : '/auth/client-portal/signin';
                router.push(signinUrl);
              }}
              id="btn-signin"
              className="w-full"
            >
              {t('auth.portalSetup.goToPortalSignIn', 'Go to Portal Sign In')}
            </Button>
          </CardContent>
        </Card>
      </div>
    );
  }

  return (
    <div className="min-h-screen flex items-center justify-center bg-[rgb(var(--color-border-50))] p-4">
      <Card className="w-full max-w-md">
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Lock className="h-5 w-5" />
            {t('auth.portalSetup.title', 'Set Up Portal Access')}
          </CardTitle>
          <CardDescription>
            {t('auth.portalSetup.subtitle', 'Complete your client portal account setup')}
          </CardDescription>
        </CardHeader>

        <CardContent className="space-y-6">
          {/* Account Information */}
          <div className="space-y-4 p-4 bg-[rgb(var(--color-border-50))] rounded-lg">
            <div className="flex items-center gap-2 text-sm font-medium">
              <User className="h-4 w-4" />
              {t('auth.portalSetup.accountInformation', 'Account Information')}
            </div>

            <div className="space-y-2 text-sm">
              <div>
                <span className="text-muted-foreground">{t('auth.portalSetup.name', 'Name:')}</span> {contactInfo.full_name}
              </div>
              <div>
                <span className="text-muted-foreground">{t('auth.portalSetup.email', 'Email:')}</span> {contactInfo.email}
              </div>
              <div className="flex items-center gap-1">
                <Building className="h-3 w-3" />
                <span className="text-muted-foreground">{t('auth.portalSetup.client', 'Client:')}</span> {contactInfo.client_name}
              </div>
            </div>
          </div>

          {/* Password Setup Form */}
          <form onSubmit={handleSubmit} className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="password">{t('auth.portalSetup.password', 'Password')}</Label>
              <div className="relative">
                <Input
                  id="password"
                  name="password"
                  type={showPassword ? 'text' : 'password'}
                  value={formData.password}
                  onChange={handleInputChange}
                  placeholder={t('auth.portalSetup.passwordPlaceholder', 'Enter your password')}
                  className="pr-10"
                  required
                />
                <button
                  type="button"
                  id={showPassword ? 'hide-password-button' : 'show-password-button'}
                  onClick={() => setShowPassword(!showPassword)}
                  className="absolute inset-y-0 right-0 flex items-center pr-3"
                >
                  {showPassword ? (
                    <EyeOff className="h-4 w-4 text-[rgb(var(--color-text-400))]" />
                  ) : (
                    <Eye className="h-4 w-4 text-[rgb(var(--color-text-400))]" />
                  )}
                </button>
              </div>
            </div>

            <div className="space-y-2">
              <Label htmlFor="confirmPassword">{t('auth.portalSetup.confirmPassword', 'Confirm Password')}</Label>
              <div className="relative">
                <Input
                  id="confirmPassword"
                  name="confirmPassword"
                  type={showConfirmPassword ? 'text' : 'password'}
                  value={formData.confirmPassword}
                  onChange={handleInputChange}
                  placeholder={t('auth.portalSetup.confirmPasswordPlaceholder', 'Confirm your password')}
                  className="pr-10"
                  required
                />
                <button
                  type="button"
                  id={showConfirmPassword ? 'hide-confirm-password-button' : 'show-confirm-password-button'}
                  onClick={() => setShowConfirmPassword(!showConfirmPassword)}
                  className="absolute inset-y-0 right-0 flex items-center pr-3"
                >
                  {showConfirmPassword ? (
                    <EyeOff className="h-4 w-4 text-[rgb(var(--color-text-400))]" />
                  ) : (
                    <Eye className="h-4 w-4 text-[rgb(var(--color-text-400))]" />
                  )}
                </button>
              </div>
            </div>

            {/* Password Requirements */}
            <div className="space-y-2">
              <Label className="text-sm font-medium">{t('auth.portalSetup.passwordRequirements', 'Password Requirements')}</Label>
              <div className="space-y-1 text-xs">
                <div className={`flex items-center gap-2 ${passwordRequirements.minLength ? 'text-success' : 'text-[rgb(var(--color-text-500))]'}`}>
                  <div className={`w-2 h-2 rounded-full ${passwordRequirements.minLength ? 'bg-success' : 'bg-[rgb(var(--color-border-300))]'}`}></div>
                  {t('auth.portalSetup.requirements.minLength', 'At least 8 characters')}
                </div>
                <div className={`flex items-center gap-2 ${passwordRequirements.hasUppercase ? 'text-success' : 'text-[rgb(var(--color-text-500))]'}`}>
                  <div className={`w-2 h-2 rounded-full ${passwordRequirements.hasUppercase ? 'bg-success' : 'bg-[rgb(var(--color-border-300))]'}`}></div>
                  {t('auth.portalSetup.requirements.hasUppercase', 'One uppercase letter')}
                </div>
                <div className={`flex items-center gap-2 ${passwordRequirements.hasLowercase ? 'text-success' : 'text-[rgb(var(--color-text-500))]'}`}>
                  <div className={`w-2 h-2 rounded-full ${passwordRequirements.hasLowercase ? 'bg-success' : 'bg-[rgb(var(--color-border-300))]'}`}></div>
                  {t('auth.portalSetup.requirements.hasLowercase', 'One lowercase letter')}
                </div>
                <div className={`flex items-center gap-2 ${passwordRequirements.hasNumber ? 'text-success' : 'text-[rgb(var(--color-text-500))]'}`}>
                  <div className={`w-2 h-2 rounded-full ${passwordRequirements.hasNumber ? 'bg-success' : 'bg-[rgb(var(--color-border-300))]'}`}></div>
                  {t('auth.portalSetup.requirements.hasNumber', 'One number')}
                </div>
                <div className={`flex items-center gap-2 ${passwordRequirements.hasSpecialChar ? 'text-success' : 'text-[rgb(var(--color-text-500))]'}`}>
                  <div className={`w-2 h-2 rounded-full ${passwordRequirements.hasSpecialChar ? 'bg-success' : 'bg-[rgb(var(--color-border-300))]'}`}></div>
                  {t('auth.portalSetup.requirements.hasSpecialChar', 'One special character')}
                </div>
                <div className={`flex items-center gap-2 ${passwordRequirements.passwordsMatch ? 'text-success' : 'text-[rgb(var(--color-text-500))]'}`}>
                  <div className={`w-2 h-2 rounded-full ${passwordRequirements.passwordsMatch ? 'bg-success' : 'bg-[rgb(var(--color-border-300))]'}`}></div>
                  {t('auth.portalSetup.requirements.passwordsMatch', 'Passwords match')}
                </div>
              </div>
            </div>

            <Button
              id="create-portal-account-button"
              type="submit"
              className="w-full"
              disabled={!isPasswordValid() || isSubmitting}
            >
              {isSubmitting ? t('auth.portalSetup.creatingAccount', 'Creating Account...') : t('auth.portalSetup.createAccount', 'Create Portal Account')}
            </Button>
          </form>

          <div className="text-center text-xs text-muted-foreground">
            {t('auth.portalSetup.alreadyHaveAccount', 'Already have an account?')}{' '}
            <button
              onClick={() => {
                const signinUrl = tenantSlug
                  ? `/auth/client-portal/signin?tenant=${encodeURIComponent(tenantSlug)}`
                  : '/auth/client-portal/signin';
                router.push(signinUrl);
              }}
              className="text-[rgb(var(--color-primary-500))] hover:underline"
            >
              {t('auth.portalSetup.signInToPortal', 'Sign in to portal')}
            </button>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}

export default function PortalSetupPage() {
  return (
    <I18nWrapper portal="client">
      <PortalSetupContent />
    </I18nWrapper>
  );
}
