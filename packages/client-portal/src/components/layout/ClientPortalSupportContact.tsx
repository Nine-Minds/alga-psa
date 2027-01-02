'use client';

import { LifeBuoy } from 'lucide-react';
import { useBranding } from '@alga-psa/tenancy/components';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { buildTelHref } from '@alga-psa/ui/components/CallLink';
import { sideMenu } from '@alga-psa/ui/components/sideMenu';
import { Popover, PopoverTrigger, PopoverContent } from '@alga-psa/ui/components/Popover';

/**
 * How to reach the MSP, in the panel footer on every portal page.
 *
 * The values are resolved server-side (Settings -> Client Portal -> Branding
 * first, then the tenant's own company location) and ride along with branding,
 * so this only decides what to print. Nothing resolved means no footer at all.
 */
export function ClientPortalSupportContact({ sidebarOpen }: { sidebarOpen: boolean }) {
  const { t } = useTranslation('client-portal');
  const { branding } = useBranding();

  const contact = branding?.supportContact;
  const phone = contact?.phone?.trim() || null;
  const email = contact?.email?.trim() || null;
  const address = contact?.address?.trim() || null;

  if (!phone && !email && !address) {
    return null;
  }

  const telHref = buildTelHref(phone);
  const title = t('sidebar.needHelp.title', 'Need help?');

  const lines = (idPrefix: string, linkClassName: string, addressClassName: string) => (
    <div className="space-y-fact text-sm">
      {phone && (
        telHref ? (
          <a
            id={`${idPrefix}-phone-link`}
            href={telHref}
            className={linkClassName}
          >
            {phone}
          </a>
        ) : (
          <p className="break-words">{phone}</p>
        )
      )}
      {email && (
        <a
          id={`${idPrefix}-email-link`}
          href={`mailto:${email}`}
          className={linkClassName}
        >
          {email}
        </a>
      )}
      {address && <p className={addressClassName}>{address}</p>}
    </div>
  );

  if (sidebarOpen) {
    return (
      <div id="client-portal-support-contact" className={`${sideMenu.footerText} ${sideMenu.footer}`}>
        <p className="text-xs uppercase tracking-wide text-sidebar-text/60 mb-head">{title}</p>
        {lines(
          'client-portal-support',
          'block break-words hover:underline',
          'whitespace-pre-line break-words text-sidebar-text/80',
        )}
      </div>
    );
  }

  // The rail (collapsed, or any phone-sized viewport) has room for one icon.
  return (
    <div id="client-portal-support-contact" className={sideMenu.footer}>
      <Popover>
        <PopoverTrigger asChild>
          <button
            type="button"
            id="client-portal-support-help-button"
            aria-label={t('sidebar.needHelp.trigger', 'Show support contact')}
            className={sideMenu.entry(false)}
          >
            <LifeBuoy className="h-5 w-5 flex-shrink-0" />
          </button>
        </PopoverTrigger>
        <PopoverContent side="right" align="end" className="w-64">
          <p className="text-xs uppercase tracking-wide text-[rgb(var(--color-text-500))] mb-head">
            {title}
          </p>
          {lines(
            'client-portal-support-popover',
            'block break-words text-[rgb(var(--color-text-700))] hover:underline',
            'whitespace-pre-line break-words text-[rgb(var(--color-text-700))]',
          )}
        </PopoverContent>
      </Popover>
    </div>
  );
}

export default ClientPortalSupportContact;
