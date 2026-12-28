'use client';

import { useContext } from 'react';
import { ArrowLeft } from 'lucide-react';
import { useRouter, useSearchParams } from 'next/navigation';
import { AutomationProps } from '../ui-reflection/types';
import { Button } from './Button';
import { Tooltip } from './Tooltip';
import { UnsavedChangesContext } from '../context/UnsavedChangesContext';
import { useTranslation } from '../lib/i18n/client';
import { cn } from '../lib/utils';

/** Every destination a back control can name; each is one full string under `common:backTo.*`. */
export const BACK_TO_KEYS = [
  'previous',
  'ticket',
  'tickets',
  'cannedResponses',
  'ticketTemplates',
  'recurringTickets',
  'customerTickets',
  'boards',
  'clients',
  'contacts',
  'assets',
  'siteAudits',
  'licenses',
  'projects',
  'project',
  'sharedTasks',
  'projectTemplates',
  'contracts',
  'contractTemplates',
  'contractLinePresets',
  'invoiceLayouts',
  'quoteLayouts',
  'salesOrderLayouts',
  'packingSlipLayouts',
  'pickListLayouts',
  'workTagLayouts',
  'rmaReturnSlipLayouts',
  'packingManifestLayouts',
  'documentLayouts',
  'quotes',
  'portalQuotes',
  'quoteTemplates',
  'quoteApprovals',
  'taxRates',
  'quickBooksSettings',
  'serviceRequests',
  'myRequests',
  'knowledgeBase',
  'articles',
  'appointments',
  'appointmentRequests',
  'timeEntry',
  'opportunities',
  'opportunity',
  'notification',
  'dashboard',
  'integrations',
  'rmmIntegrations',
  'accountingIntegrations',
  'telephonyProviders',
  'integrationProviders',
  'emailSettings',
  'extensions',
  'extension',
  'credentials',
  'authorizationBundles',
  'slaPolicies',
  'webhooks',
  'inboundWebhooks',
  'migrations',
  'exports',
  'coManaged',
  'archives',
  'workflows',
  'workflow',
  'workflowEvents',
  'deadLetter',
  'tasks',
] as const;

export type BackToKey = (typeof BACK_TO_KEYS)[number];

interface BackNavBaseProps extends AutomationProps {
  /** Stable id for the button; defaults to the shared back-navigation id. */
  id?: string;
  /** Spacing and placement only; the look belongs to the control. */
  className?: string;
  ref?: React.Ref<HTMLButtonElement>;
}

type BackNavTarget =
  | { backTo: BackToKey; href: string; onBack?: never }
  | { backTo: BackToKey; onBack: () => void; href?: never }
  /** Plain "Back" through the browser history, for screens opened from several places. */
  | { backTo: 'previous'; href?: never; onBack?: never };

export type BackNavProps = BackNavBaseProps & BackNavTarget;

/**
 * The one back control: an arrow-only button, the first item of the title row.
 * "Back to <destination>" is its accessible name and its tooltip, never visible text.
 */
export default function BackNav({ backTo, href, onBack, id = 'back-navigation-button', className, ref }: BackNavProps) {
  const { t } = useTranslation('common');
  const router = useRouter();
  const searchParams = useSearchParams();

  // Try to use unsaved changes context if available
  const unsavedChangesContext = useContext(UnsavedChangesContext);

  const handleNavigation = () => {
    // Callers that pass a handler guard unsaved changes themselves; guarding here would prompt twice.
    if (onBack) {
      onBack();
      return;
    }

    const navigateAction = () => {
      if (href) {
        // Check if there are returnFilters in the current URL
        // NOTE: This filter persistence works even when tickets are opened in new tabs,
        // as the returnFilters query param is preserved in the URL
        const returnFilters = searchParams?.get('returnFilters') ?? null;

        if (returnFilters && href === '/msp/tickets') {
          // Decode the filters and append them to the tickets URL
          const filtersQuery = decodeURIComponent(returnFilters);
          const urlWithFilters = filtersQuery ? `${href}?${filtersQuery}` : href;
          router.push(urlWithFilters);
        } else {
          router.push(href);
        }
      } else {
        router.back();
      }
    };

    // If unsaved changes context is available, use it to confirm navigation
    if (unsavedChangesContext) {
      unsavedChangesContext.confirmNavigation(navigateAction);
    } else {
      navigateAction();
    }
  };

  const label = t(`backTo.${backTo}`);

  return (
    <Tooltip content={label}>
      <Button
        id={id}
        ref={ref}
        variant="soft"
        size="sm"
        label={label}
        aria-label={label}
        onClick={handleNavigation}
        // Keyboard focus opens the tooltip; focus moved by a script after a click
        // (an opening drawer, a list row) must not.
        onFocus={(event) => {
          if (!event.currentTarget.matches(':focus-visible')) event.preventDefault();
        }}
        // As tall as the other controls of its row; a title beside it has the same minimum height.
        className={cn('h-control w-control shrink-0 p-0', className)}
        data-back-nav
      >
        <ArrowLeft className="h-4 w-4" aria-hidden="true" />
      </Button>
    </Tooltip>
  );
}
