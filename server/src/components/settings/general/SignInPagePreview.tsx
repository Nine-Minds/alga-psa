'use client';


import React from 'react';
import { Ticket, FileText, Eye, History, EyeOff } from 'lucide-react';
import Image from 'next/image';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

interface SignInPagePreviewProps {
  branding: {
    logoUrl: string;
    logoDarkUrl?: string;
    primaryColor: string;
    secondaryColor: string;
    clientName: string;
  };
}

export default function SignInPagePreview({ branding }: SignInPagePreviewProps) {
  const { t } = useTranslation('msp/settings');
  const { logoUrl, logoDarkUrl, primaryColor, secondaryColor, clientName } = branding;

  // Convert hex to RGB
  const hexToRgb = (hex: string): { r: number; g: number; b: number } | null => {
    const result = /^#?([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i.exec(hex);
    return result ? {
      r: parseInt(result[1], 16),
      g: parseInt(result[2], 16),
      b: parseInt(result[3], 16)
    } : null;
  };

  // Generate gradient style
  const getGradientStyle = () => {
    const primaryRgb = hexToRgb(primaryColor);
    const secondaryRgb = hexToRgb(secondaryColor);

    if (primaryRgb && secondaryRgb) {
      return {
        background: `linear-gradient(to bottom right,
          rgba(${primaryRgb.r}, ${primaryRgb.g}, ${primaryRgb.b}, 0.05),
          rgba(${primaryRgb.r}, ${primaryRgb.g}, ${primaryRgb.b}, 0.1),
          rgba(${secondaryRgb.r}, ${secondaryRgb.g}, ${secondaryRgb.b}, 0.1))`
      };
    }

    return {};
  };

  return (
    <div className="relative rounded-lg overflow-hidden border border-gray-200 shadow-lg">
      {/* Preview container with custom gradient */}
      <div className="min-h-[31.25rem]" style={getGradientStyle()}>
        {/* Header */}
        <div className="p-card flex items-center">
          <div className="flex items-center">
            {logoUrl && logoDarkUrl ? (
              <>
                <img
                  src={logoUrl}
                  alt={clientName || t('clientPortal.signInPreview.clientLogoAlt', 'Client logo')}
                  width={40}
                  height={40}
                  className="rounded-full mr-toolbar object-contain dark:hidden"
                />
                <img
                  src={logoDarkUrl}
                  alt={clientName || t('clientPortal.signInPreview.clientLogoAlt', 'Client logo')}
                  width={40}
                  height={40}
                  className="rounded-full mr-toolbar object-contain hidden dark:block"
                />
              </>
            ) : logoUrl ? (
              <img
                src={logoUrl}
                alt={clientName || t('clientPortal.signInPreview.clientLogoAlt', 'Client logo')}
                width={40}
                height={40}
                className="rounded-full mr-toolbar object-contain"
              />
            ) : (
              <Image
                src="/images/avatar-purple-background.png"
                alt={t('clientPortal.signInPreview.logoAlt', 'Logo')}
                width={40}
                height={40}
                className="rounded-full mr-toolbar"
              />
            )}
            <span className="text-xl font-bold text-gray-800">
              {clientName ? `${clientName} ${t('clientPortal.signInPreview.portalTitle')}` : t('clientPortal.signInPreview.portalTitle')}
            </span>
          </div>
        </div>

        <div className="flex px-tile-x pb-block">
          {/* Left side - features */}
          <div className="w-1/2 pr-block">
            <div className="bg-white rounded-full p-empty mb-block mx-auto w-32 h-32 flex items-center justify-center shadow-lg">
              {logoUrl && logoDarkUrl ? (
                <>
                  <img
                    src={logoUrl}
                    alt={clientName || t('clientPortal.signInPreview.clientLogoAlt', 'Client logo')}
                    className="w-20 h-20 object-contain dark:hidden"
                  />
                  <img
                    src={logoDarkUrl}
                    alt={clientName || t('clientPortal.signInPreview.clientLogoAlt', 'Client logo')}
                    className="w-20 h-20 object-contain hidden dark:block"
                  />
                </>
              ) : logoUrl ? (
                <img
                  src={logoUrl}
                  alt={clientName || t('clientPortal.signInPreview.clientLogoAlt', 'Client logo')}
                  className="w-20 h-20 object-contain"
                />
              ) : (
                <Ticket className="w-20 h-20" style={{ color: primaryColor }} />
              )}
            </div>
            <p className="text-lg font-bold text-center text-gray-800 mb-title">{t('clientPortal.signInPreview.welcome')}</p>
            <p className="text-xs text-center text-gray-600 mb-block">{t('clientPortal.signInPreview.subtitle')}</p>
            <div className="space-y-head">
              <div className="flex items-start space-x-toolbar">
                <Ticket className="w-4 h-4 mt-title flex-shrink-0" style={{ color: primaryColor }} />
                <div>
                  <p className="text-xs font-semibold text-gray-700">{t('clientPortal.signInPreview.features.submitTickets.title')}</p>
                  <p className="text-xs text-gray-500">{t('clientPortal.signInPreview.features.submitTickets.description')}</p>
                </div>
              </div>
              <div className="flex items-start space-x-toolbar">
                <Eye className="w-4 h-4 mt-title flex-shrink-0" style={{ color: primaryColor }} />
                <div>
                  <p className="text-xs font-semibold text-gray-700">{t('clientPortal.signInPreview.features.trackStatus.title')}</p>
                  <p className="text-xs text-gray-500">{t('clientPortal.signInPreview.features.trackStatus.description')}</p>
                </div>
              </div>
              <div className="flex items-start space-x-toolbar">
                <History className="w-4 h-4 mt-title flex-shrink-0" style={{ color: primaryColor }} />
                <div>
                  <p className="text-xs font-semibold text-gray-700">{t('clientPortal.signInPreview.features.ticketHistory.title')}</p>
                  <p className="text-xs text-gray-500">{t('clientPortal.signInPreview.features.ticketHistory.description')}</p>
                </div>
              </div>
              <div className="flex items-start space-x-toolbar">
                <FileText className="w-4 h-4 mt-title flex-shrink-0" style={{ color: primaryColor }} />
                <div>
                  <p className="text-xs font-semibold text-gray-700">{t('clientPortal.signInPreview.features.documentation.title')}</p>
                  <p className="text-xs text-gray-500">{t('clientPortal.signInPreview.features.documentation.description')}</p>
                </div>
              </div>
            </div>
          </div>

          {/* Right side - sign in form */}
          <div className="w-1/2 flex items-center justify-center">
            <div className="bg-white rounded-lg shadow-xl p-card w-full max-w-sm">
              <h3 className="text-lg font-bold mb-title text-center">{t('clientPortal.signInPreview.signIn.title')}</h3>
              <p className="text-xs text-gray-600 text-center mb-block">{t('clientPortal.signInPreview.signIn.description')}</p>

              <div className="space-y-field">
                {/* Email field */}
                <div>
                  <label className="block text-xs font-medium text-gray-700 mb-label">{t('clientPortal.signInPreview.signIn.email')}</label>
                  <div className="w-full p-inset text-xs border border-gray-300 rounded-md bg-gray-50 text-gray-400">
                    {t('clientPortal.signInPreview.signIn.emailPlaceholder')}
                  </div>
                </div>

                {/* Password field */}
                <div>
                  <label className="block text-xs font-medium text-gray-700 mb-label">{t('clientPortal.signInPreview.signIn.password')}</label>
                  <div className="flex w-full items-center justify-between p-inset text-xs border border-gray-300 rounded-md bg-gray-50 text-gray-400">
                    {t('clientPortal.signInPreview.signIn.passwordPlaceholder')}
                    <EyeOff className="h-3 w-3" />
                  </div>
                </div>

                {/* Forgot password link */}
                <div className="text-right">
                  <span
                    className="text-xs"
                    style={{ color: secondaryColor }}
                  >
                    {t('clientPortal.signInPreview.signIn.forgotPassword')}
                  </span>
                </div>

                {/* Sign in button */}
                <div
                  className="w-full py-list-row px-inset-x text-xs font-medium text-white rounded-md text-center"
                  style={{ backgroundColor: secondaryColor }}
                >
                  {t('clientPortal.signInPreview.signIn.title')}
                </div>

                {/* MSP Staff link */}
                <div className="mt-block pt-block border-t text-center">
                  <span className="text-xs text-gray-600">
                    {t('clientPortal.signInPreview.signIn.mspStaffLogin')}
                  </span>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
