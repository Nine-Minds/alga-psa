'use client';

import React from 'react';
import { Copy, Timer } from 'lucide-react';
import { Button } from '@alga-psa/ui/components/Button';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { Code } from '@alga-psa/ui/components/Code';
import { Badge } from '@alga-psa/ui/components/Badge';

export interface TotpCodeProps {
  code: string;
  secondsRemaining: number;
  isRefreshing?: boolean;
  onCopy?: () => void;
  idPrefix?: string;
}

export function TotpCode({ code, secondsRemaining, isRefreshing = false, onCopy, idPrefix = 'credentials-totp' }: TotpCodeProps) {
  const { t } = useTranslation('msp/credentials');
  return (
    <Badge size="lg" id={`${idPrefix}-countdown`} data-code={code} data-seconds-remaining={secondsRemaining} className="bg-[rgb(var(--color-background))] border-transparent">
      <Timer className="h-3.5 w-3.5" />
      <Code id={`${idPrefix}-code`}>{code}</Code>
      <span className="text-xs text-[rgb(var(--color-text-500))]">
        {t('credentials.otp.expires', { seconds: secondsRemaining })}
      </span>
      {onCopy && (
        <Button id={`${idPrefix}-copy`} variant="ghost" size="sm" onClick={onCopy} disabled={isRefreshing}>
          <Copy className="h-3.5 w-3.5" />
          {t('credentials.otp.copy')}
        </Button>
      )}
    </Badge>
  );
}
