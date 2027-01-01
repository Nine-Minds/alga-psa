"use client";

import { useState } from 'react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@alga-psa/ui/components/Card';
import { Button } from '@alga-psa/ui/components/Button';
import { Input } from '@alga-psa/ui/components/Input';
import { Label } from '@alga-psa/ui/components/Label';
import { Mail } from 'lucide-react';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import toast from 'react-hot-toast';
import { PublicPage } from '@alga-psa/ui/components/PublicPage';

interface ClientPortalTenantDiscoveryProps {
  /** Server action that emails per-organization login links; bound by the page (it needs @alga-psa/email). */
  requestLoginLinks: (
    email: string,
    callbackUrl?: string
  ) => Promise<{ success: boolean; message?: string; error?: string; status?: 'rate_limited'; retryAfterMinutes?: number }>;
  callbackUrl?: string;
  /** Rendered above the card — used to explain a sign-in failure that redirected here. */
  notice?: React.ReactNode;
}

export default function ClientPortalTenantDiscovery({ requestLoginLinks, callbackUrl, notice }: ClientPortalTenantDiscoveryProps) {
  const { t } = useTranslation('client-portal');
  const [email, setEmail] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isSubmitted, setIsSubmitted] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();

    if (!email || !email.includes('@')) {
      toast.error(t('auth.tenantDiscovery.invalidEmail', 'Please enter a valid email address'));
      return;
    }

    setIsSubmitting(true);
    try {
      const result = await requestLoginLinks(email.trim().toLowerCase(), callbackUrl);

      if (result.status === 'rate_limited' && typeof result.retryAfterMinutes === 'number') {
        // Only a spent per-address budget is reported; it does not depend on whether an account exists.
        // Stay on the form, no "sent" screen or toast.
        toast.error(t('auth.tenantDiscovery.rateLimited', {
          count: result.retryAfterMinutes,
          defaultValue_one: 'Too many requests for this address. Nothing was sent this time. Please wait {{count}} minute and try again.',
          defaultValue_other: 'Too many requests for this address. Nothing was sent this time. Please wait {{count}} minutes and try again.',
        }));
      } else if (result.success) {
        setIsSubmitted(true);
        toast.success(result.message || t('auth.tenantDiscovery.linksSent', 'Check your email for login links'));
      } else {
        // Always show generic success message to prevent account enumeration
        setIsSubmitted(true);
      }
    } catch (error) {
      console.error('Error requesting tenant login links:', error);
      // Show generic success message even on error to prevent enumeration
      setIsSubmitted(true);
    } finally {
      setIsSubmitting(false);
    }
  };

  if (isSubmitted) {
    return (
      <PublicPage className="auth-page-surface">
        <Card className="bg-white shadow-xl">
          <CardHeader className="space-y-fact">
            <div className="flex justify-center mb-head">
              <div className="bg-success/10 rounded-full p-3">
                <Mail className="w-8 h-8 text-success" />
              </div>
            </div>
            <CardTitle className="text-2xl font-bold text-center">
              {t('auth.tenantDiscovery.sent.title', 'Check your email')}
            </CardTitle>
            <CardDescription className="text-center">
              {t('auth.tenantDiscovery.sent.description', "If an account exists with that email address, we've sent you login links for each organization you have access to.")}
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-field">
            <div className="text-sm text-gray-600 text-center">
              <p className="mb-head">{t('auth.tenantDiscovery.sent.noEmailReceived', "Didn't receive an email?")}</p>
              <ul className="list-disc list-inside text-left space-y-fact">
                <li>{t('auth.tenantDiscovery.sent.checkSpam', 'Check your spam folder')}</li>
                <li>{t('auth.tenantDiscovery.sent.verifyAddress', 'Verify the email address is correct')}</li>
                <li>{t('auth.tenantDiscovery.sent.contactSupport', "Contact your organization's support team")}</li>
              </ul>
            </div>
            <Button
              id="tenant-discovery-back-button"
              variant="outline"
              className="w-full"
              onClick={() => {
                setIsSubmitted(false);
                setEmail('');
              }}
            >
              {t('auth.tenantDiscovery.sent.tryAnother', 'Try another email')}
            </Button>
          </CardContent>
        </Card>
      </PublicPage>
    );
  }

  return (
    <PublicPage className="auth-page-surface">
      {notice}
      <Card className="bg-white shadow-xl">
        <CardHeader className="space-y-title">
          <CardTitle className="text-2xl font-bold text-center">
            {t('auth.tenantDiscovery.title', 'Find your organization')}
          </CardTitle>
          <CardDescription className="text-center">
            {t('auth.tenantDiscovery.description', "Enter your email address and we'll send you login links for all organizations you have access to.")}
          </CardDescription>
        </CardHeader>
        <CardContent>
          <form id="tenant-discovery-form" onSubmit={handleSubmit} className="space-y-field">
            <div className="space-y-label">
              <Label htmlFor="tenant-discovery-email">{t('auth.tenantDiscovery.emailLabel', 'Email address')}</Label>
              <Input
                id="tenant-discovery-email"
                type="email"
                placeholder={t('auth.tenantDiscovery.emailPlaceholder', 'your.email@company.com')}
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                required
                disabled={isSubmitting}
                autoFocus
              />
            </div>

            <Button
              id="tenant-discovery-submit-button"
              type="submit"
              className="w-full"
              disabled={isSubmitting || !email}
            >
              {isSubmitting ? (
                <>
                  <Mail className="w-4 h-4 mr-toolbar animate-pulse" />
                  {t('auth.tenantDiscovery.submitting', 'Sending...')}
                </>
              ) : (
                <>
                  <Mail className="w-4 h-4 mr-toolbar" />
                  {t('auth.tenantDiscovery.submit', 'Send login links')}
                </>
              )}
            </Button>
          </form>

          <div className="mt-block pt-block border-t text-center">
            <a href="/auth/msp/signin" className="text-sm text-gray-600 hover:text-indigo-600">
              {t('auth.mspStaffLogin', 'MSP staff? Login here →')}
            </a>
          </div>
        </CardContent>
      </Card>
    </PublicPage>
  );
}
