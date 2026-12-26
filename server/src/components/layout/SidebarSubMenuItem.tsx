import React from 'react';
import Link from 'next/link';
import { sideMenu } from '@alga-psa/ui/components/sideMenu';
import { ButtonComponent } from '@alga-psa/ui/ui-reflection/types';
import type { MenuItem } from '@/config/menuConfig';
import { useAutomationIdAndRegister } from '@alga-psa/ui/ui-reflection/useAutomationIdAndRegister';

interface SidebarSubMenuItemProps {
  item: MenuItem;
  parentId: string;
  isActive: (path: string) => boolean;
  onMenuItemClick?: (href?: string) => void;
}

const SidebarSubMenuItem: React.FC<SidebarSubMenuItemProps> = ({
  item,
  parentId,
  isActive,
  onMenuItemClick,
}) => {
  const { automationIdProps, updateMetadata } = useAutomationIdAndRegister<ButtonComponent>({
    type: 'button',
    label: item.name,
    variant: isActive(item.href || '#') ? 'active' : 'default',
    parentId
  });

  return (
    <Link prefetch={false}
      href={item.href || '#'}
      className={`${sideMenu.entry(true)} ${isActive(item.href || '#') ? 'bg-[rgb(var(--color-primary-500)/0.2)]' : ''}`}
      onClick={() => onMenuItemClick?.(item.href)}
      {...automationIdProps}
    >
      <item.icon className={`h-4 w-4 flex-shrink-0 ${sideMenu.iconGap(true)}`} />
      <span className="truncate">{item.name}</span>
    </Link>
  );
};

export default SidebarSubMenuItem;
