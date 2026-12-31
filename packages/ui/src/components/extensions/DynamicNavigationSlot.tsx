// @ts-nocheck
// TODO: @alga-psa/product-extension-actions is resolved via webpack alias at build time
'use client';
import React, { useEffect, useState } from 'react';
import Link from 'next/link';
import { listAppMenuItemsForTenant, type AppMenuItem } from '@alga-psa/product-extension-actions';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { sideMenu } from '@alga-psa/ui/components/sideMenu';

interface DynamicNavigationSlotProps {
  collapsed?: boolean;
}

/**
 * CE placeholder for navigation slot - renders nothing
 * EE version will be loaded by module aliasing in next.config.mjs
 */
export const DynamicNavigationSlot: React.FC<DynamicNavigationSlotProps> = ({ collapsed }) => {
  const [items, setItems] = useState<AppMenuItem[]>([]);
  const [loaded, setLoaded] = useState(false);
  const { t } = useTranslation('msp/extensions');

  useEffect(() => {
    let mounted = true;
    (async () => {
      try {
        const data = await listAppMenuItemsForTenant();
        if (mounted) setItems(Array.isArray(data) ? data : []);
      } catch {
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

  return (
    <div>
      {!collapsed && (
        <div className={sideMenu.sectionLabel(true)}>
          {t('navigation.heading', { defaultValue: 'Extensions' })}
        </div>
      )}
      <ul className={sideMenu.list}>
        {items.map((it) => (
          <li key={it.id}>
            <Link
              prefetch={false}
              href={'/msp/extensions/' + encodeURIComponent(it.id) + '/'}
              className={sideMenu.entry(!collapsed)}
              data-automation-id={'ext-menu-' + it.id}
            >
              <span className="truncate">{it.label}</span>
            </Link>
          </li>
        ))}
      </ul>
    </div>
  );
};
