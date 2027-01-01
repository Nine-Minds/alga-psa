'use client';

import type { PortalTicketExternalLink } from '@alga-psa/types';
import { Card } from '@alga-psa/ui/components/Card';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

export function PortalTicketExternalLinks({ links }: { links: PortalTicketExternalLink[] }) {
  const { t } = useTranslation('features/tickets');
  if (links.length === 0) return null;

  return (
    <Card className="!rounded-3xl border-[rgb(var(--color-border-200))] p-card space-y-block">
      <h2 className="text-sm font-semibold">{t('externalLinks.title', 'External links')}</h2>
      <p className="text-sm text-[rgb(var(--color-text-600))]">
        {t('externalLinks.visibility.help', 'Customers with access to this ticket can see this link. Sharing the link does not grant access to the external system.')}
      </p>
      <ul className="space-y-block">
        {links.map((link, index) => {
          const label = link.labelKey && link.externalId ? `${t(link.labelKey)} · ${link.externalId}` : link.label;
          return (
            <li key={`${link.url}-${index}`} className="flex flex-wrap items-center justify-between gap-toolbar">
              <span className="text-sm break-all">{label}</span>
              {link.url && <a
                id={`portal-external-record-${index}`}
                href={link.url}
                target="_blank"
                rel="noopener noreferrer"
                aria-label={`${t('externalLinks.actions.openRecord', 'Open external record')}: ${label}`}
                className="text-sm text-primary-600 hover:underline dark:text-primary-400"
              >
                {t('externalLinks.actions.openRecord', 'Open external record')}
              </a>}
            </li>
          );
        })}
      </ul>
    </Card>
  );
}
