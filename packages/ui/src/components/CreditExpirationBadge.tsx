'use client'

import React from 'react';
import { useTranslation } from '../lib/i18n/client';
import { Badge } from './Badge';
import { Tooltip } from './Tooltip';
import { format } from 'date-fns';

export type CreditStatus = 'active' | 'expiring-soon' | 'expired' | 'no-expiration';

interface CreditExpirationBadgeProps {
  expirationDate?: string;
  isExpired?: boolean;
  size?: 'sm' | 'md' | 'lg';
  showTooltip?: boolean;
  daysUntilWarning?: number;
}

export const CreditExpirationBadge = ({
  expirationDate,
  isExpired,
  size = 'md',
  showTooltip = true,
  daysUntilWarning = 30
}: CreditExpirationBadgeProps) => {
  const { t } = useTranslation('common');
  const getStatus = (): CreditStatus => {
    if (isExpired) return 'expired';
    if (!expirationDate) return 'no-expiration';
    
    const expDate = new Date(expirationDate);
    const today = new Date();
    
    // Set both dates to midnight for accurate day calculation
    expDate.setHours(0, 0, 0, 0);
    today.setHours(0, 0, 0, 0);
    
    const diffTime = expDate.getTime() - today.getTime();
    const diffDays = Math.ceil(diffTime / (1000 * 60 * 60 * 24));
    
    if (diffDays <= 0) return 'expired';
    if (diffDays <= daysUntilWarning) return 'expiring-soon';
    return 'active';
  };
  
  const status = getStatus();
  
  const getVariant = () => {
    switch (status) {
      case 'active': return 'success';
      case 'expiring-soon': return 'warning';
      case 'expired': return 'error';
      case 'no-expiration': return 'default';
      default: return 'default';
    }
  };
  
  const getLabel = () => {
    switch (status) {
      case 'active': return t('status.active', 'Active');
      case 'expiring-soon': return t('credits.expiringSoon', 'Expiring soon');
      case 'expired': return t('credits.expired', 'Expired');
      case 'no-expiration': return t('credits.noExpiration', 'No expiration');
      default: return t('common.unknown', 'Unknown');
    }
  };
  
  const getTooltipContent = () => {
    if (status === 'no-expiration') return t('credits.noExpirationDate', 'This credit has no expiration date');
    if (status === 'expired') {
      return expirationDate
        ? t('credits.expiredOn', { defaultValue: 'Expired on {{date}}', date: format(new Date(expirationDate), 'yyyy-MM-dd') })
        : t('credits.expiredOnUnknownDate', 'Expired on unknown date');
    }
    if (status === 'expiring-soon') {
      const expDate = new Date(expirationDate!);
      const today = new Date();
      
      expDate.setHours(0, 0, 0, 0);
      today.setHours(0, 0, 0, 0);
      
      const diffTime = expDate.getTime() - today.getTime();
      const diffDays = Math.ceil(diffTime / (1000 * 60 * 60 * 24));
      
      return t('credits.expiresInDaysOn', { defaultValue: 'Expires in {{count}} days on {{date}}', count: diffDays, date: format(expDate, 'yyyy-MM-dd') });
    }
    return t('credits.expiresOn', { defaultValue: 'Expires on {{date}}', date: format(new Date(expirationDate!), 'yyyy-MM-dd') });
  };
  
  const sizeClasses = {
    sm: 'text-xs px-1.5 py-0.5',
    md: 'text-sm px-2 py-1',
    lg: 'text-base px-2.5 py-1.5'
  };
  
  const badge = (
    <Badge 
      variant={getVariant() as any} 
      className={`${sizeClasses[size]} font-medium`}
    >
      {getLabel()}
    </Badge>
  );
  
  if (!showTooltip) return badge;
  
  return (
    <Tooltip content={getTooltipContent()}>
      {badge}
    </Tooltip>
  );
};

export default CreditExpirationBadge;
