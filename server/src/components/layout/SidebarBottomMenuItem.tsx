import React from 'react';
import { sideMenu } from '@alga-psa/ui/components/sideMenu';
import { ButtonComponent } from '@alga-psa/ui/ui-reflection/types';
import type { MenuItem } from '@/config/menuConfig';
import { useAutomationIdAndRegister } from '@alga-psa/ui/ui-reflection/useAutomationIdAndRegister';

interface SidebarBottomMenuItemProps {
  id: string;
  item: MenuItem;
  isActive: (path: string) => boolean;
  sidebarOpen: boolean;
}

const SidebarBottomMenuItem: React.FC<SidebarBottomMenuItemProps> = ({
  id,
  item,
  isActive,
  sidebarOpen,
}) => {
  const { automationIdProps, updateMetadata } = useAutomationIdAndRegister<ButtonComponent>({
    id: id,
    type: 'button',
    label: item.name,
    variant: isActive(item.href || '#') ? 'active' : 'default'
  });

  return (
    <a 
      href={item.href || '#'} 
      className={`${sideMenu.entry(true)} ${isActive(item.href || '#') ? 'bg-[rgb(var(--color-primary-500)/0.15)]' : ''}`}
      {...automationIdProps}
    >
      <item.icon className={`h-5 w-5 flex-shrink-0 ${sideMenu.iconGap(true)}`} />
      {sidebarOpen && <span className="truncate">{item.name}</span>}
    </a>
  );
};

export default SidebarBottomMenuItem;
