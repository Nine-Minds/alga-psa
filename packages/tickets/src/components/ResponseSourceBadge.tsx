'use client';

import React from 'react';
import { Mail, Monitor } from 'lucide-react';
import { cn } from '@alga-psa/ui';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
  COMMENT_RESPONSE_SOURCES,
  type CommentResponseSource,
} from '@alga-psa/types';

export interface ResponseSourceLabels {
  clientPortal: string;
  inboundEmail: string;
}

interface ResponseSourceBadgeProps {
  source: CommentResponseSource;
  labels?: Partial<ResponseSourceLabels>;
  /** 'icon': just the channel glyph, label in the tooltip (dense timelines). */
  size?: 'sm' | 'md' | 'icon';
  className?: string;
}

function ResponseSourceIcon({ source }: { source: CommentResponseSource }) {
  if (source === COMMENT_RESPONSE_SOURCES.INBOUND_EMAIL) {
    return <Mail className="h-3 w-3" />;
  }

  return <Monitor className="h-3 w-3" />;
}

export default function ResponseSourceBadge({
  source,
  labels = {},
  size = 'sm',
  className,
}: ResponseSourceBadgeProps) {
  const { t } = useTranslation('features/tickets');
  const resolvedLabels: ResponseSourceLabels = {
    clientPortal: labels.clientPortal ?? t('responseSource.clientPortal', 'Received via client portal'),
    inboundEmail: labels.inboundEmail ?? t('responseSource.inboundEmail', 'Received via inbound email'),
  };
  const label =
    source === COMMENT_RESPONSE_SOURCES.INBOUND_EMAIL
      ? resolvedLabels.inboundEmail
      : resolvedLabels.clientPortal;

  if (size === 'icon') {
    return (
      <span
        className={cn('inline-flex items-center text-[rgb(var(--color-text-400))]', className)}
        title={label}
        aria-label={label}
        data-testid="ticket-response-source-indicator"
        data-response-source={source}
      >
        <ResponseSourceIcon source={source} />
      </span>
    );
  }

  return (
    <div
      className={cn(
        'inline-flex items-center gap-toolbar rounded-full border border-[rgb(var(--badge-default-border))] bg-[rgb(var(--badge-default-bg))] text-[rgb(var(--badge-default-text))]',
        size === 'md' ? 'px-inset-x py-fact text-sm' : 'px-fact py-title text-xs',
        className
      )}
      data-testid="ticket-response-source-indicator"
      data-response-source={source}
    >
      <ResponseSourceIcon source={source} />
      <span>{label}</span>
    </div>
  );
}
