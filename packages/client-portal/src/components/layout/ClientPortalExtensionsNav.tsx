'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import * as Tooltip from '@radix-ui/react-tooltip';
import { Blocks } from 'lucide-react';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { sideMenu } from '@alga-psa/ui/components/sideMenu';
import {
  listClientPortalMenuItemsForTenant,
  type ClientPortalMenuItem,
} from '../../lib/actions/clientPortalExtActions';

interface Props {
  sidebarOpen: boolean;
  isFirstSection?: boolean;
}

export function ClientPortalExtensionsNav({ sidebarOpen, isFirstSection = false }: Props) {
  const { t } = useTranslation('client-portal');
  const pathname = usePathname();
  const [items, setItems] = useState<ClientPortalMenuItem[]>([]);
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    let mounted = true;
    (async () => {
      try {
        const data = await listClientPortalMenuItemsForTenant();
        if (mounted) setItems(Array.isArray(data) ? data : []);
      } catch (err) {
        console.error('Failed to load extension menu items', err);
        if (mounted) setItems([]);
      } finally {
        if (mounted) setLoaded(true);
      }
    })();
    return () => {
      mounted = false;
    };
  }, []);

  if (!loaded || items.length === 0) return null;

  const sectionTitle = t('nav.sections.apps', 'Apps');

  const renderItem = (item: ClientPortalMenuItem) => {
    const href = `/client-portal/extensions/${encodeURIComponent(item.id)}`;
    const active = pathname === href || pathname.startsWith(`${href}/`);

    const link = (
      <Link
        prefetch={false}
        href={href}
        className={[
          sideMenu.entry(sidebarOpen),
          active ? 'bg-[rgb(var(--color-primary-500)/0.2)]' : '',
        ].join(' ')}
        data-automation-id={`client-sidebar-extension-${item.id}`}
        aria-current={active ? 'page' : undefined}
      >
        <Blocks className={`h-5 w-5 flex-shrink-0 ${sideMenu.iconGap(sidebarOpen)}`} />
        {sidebarOpen && <span className="truncate">{item.label}</span>}
      </Link>
    );

    if (sidebarOpen) {
      return <li key={item.id}>{link}</li>;
    }

    return (
      <Tooltip.Root key={item.id}>
        <Tooltip.Trigger asChild>
          <li>{link}</li>
        </Tooltip.Trigger>
        <Tooltip.Portal>
          <Tooltip.Content
            className="bg-subMenu-bg text-subMenu-text px-inset-x py-fact rounded-md text-sm z-50"
            side="right"
            sideOffset={5}
          >
            {item.label}
            <Tooltip.Arrow style={{ fill: 'rgb(var(--color-submenu-bg))' }} />
          </Tooltip.Content>
        </Tooltip.Portal>
      </Tooltip.Root>
    );
  };

  return (
    <div className={sideMenu.section}>
      {sidebarOpen ? (
        <p
          className={sideMenu.sectionLabel(isFirstSection)}
          aria-label={sectionTitle}
        >
          {sectionTitle}
        </p>
      ) : (
        <div
          className={sideMenu.sectionDivider(isFirstSection)}
          aria-hidden
        />
      )}
      <ul className={sideMenu.list}>{items.map(renderItem)}</ul>
    </div>
  );
}

export default ClientPortalExtensionsNav;
