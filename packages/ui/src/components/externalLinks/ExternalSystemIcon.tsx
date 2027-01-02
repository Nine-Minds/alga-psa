'use client';

import React from 'react';
import {
  ArrowLeftRight,
  BookOpen,
  ExternalLink,
  FileText,
  GitBranch,
  Github,
  Globe,
  Hash,
  Link,
  Link2,
  Mail,
  MessageSquare,
  MessagesSquare,
  Plug,
  SquareKanban,
  Ticket,
  Webhook,
  type LucideIcon,
} from 'lucide-react';

const EXTERNAL_SYSTEM_ICON_MAP: Record<string, LucideIcon> = {
  ArrowLeftRight,
  BookOpen,
  ExternalLink,
  FileText,
  GitBranch,
  Github,
  Globe,
  Hash,
  Link,
  Link2,
  Mail,
  MessageSquare,
  MessagesSquare,
  Plug,
  SquareKanban,
  Ticket,
  Webhook,
};

function toLucideName(iconName: string): string {
  return iconName
    .split(/[^a-zA-Z0-9]+/)
    .filter(Boolean)
    .map((segment) => segment.charAt(0).toUpperCase() + segment.slice(1))
    .join('');
}

export function ExternalSystemIcon({ iconName, className = 'h-4 w-4' }: { iconName: string; className?: string }) {
  const IconComponent = EXTERNAL_SYSTEM_ICON_MAP[toLucideName(iconName)] ?? Link2;
  return <IconComponent className={className} aria-hidden />;
}
