'use client';

import React from 'react';
import { externalRecordReference } from '@alga-psa/types';
import { Tooltip } from '../Tooltip';
import { cn } from '../../lib/utils';
import { ExternalSystemIcon } from './ExternalSystemIcon';
import { useExternalSystemLabel } from './useExternalSystemLabel';
import type { ExternalLinkChipItem } from './types';

const CHIP_CLASS = 'inline-flex min-w-0 max-w-full items-center rounded-full border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] px-2 py-0.5 text-xs text-[rgb(var(--color-text-600))]';

interface ExternalLinkChipProps {
  id: string;
  link: ExternalLinkChipItem;
  /** Leaves the site to the hover title, for places with room for little more than the key. */
  short?: boolean;
  className?: string;
}

/** One external record: its system, key and status. Opens the record without acting on the card or row around it. */
export function ExternalLinkChip({ id, link, short = false, className }: ExternalLinkChipProps) {
  const systemLabel = useExternalSystemLabel();
  const label = systemLabel(link.system, link.display.label);
  const title = [link.title, `${label} · ${externalRecordReference(link)}`, link.external_status].filter(Boolean).join(' · ');
  const content = (
    <>
      <ExternalSystemIcon iconName={link.display.icon} className="mr-1 h-3 w-3 shrink-0" />
      {/* The key names the record: when space is short, the system and site give way first, then the status.
          The key is cut only when it alone is wider than the chip, less the icon and the status padding. */}
      <span className="min-w-0 shrink-[9999] overflow-hidden text-ellipsis whitespace-pre">
        {`${label} · ${!short && link.realm ? `${link.realm}/` : ''}`}
      </span>
      <span className="max-w-[calc(100%-2rem)] shrink-0 truncate">{link.external_id}</span>
      {link.external_status ? (
        <span className="ml-1 min-w-0 max-w-24 truncate rounded-full bg-[rgb(var(--color-border-100))] px-1.5 font-medium">
          {link.external_status}
        </span>
      ) : null}
    </>
  );

  if (!link.display.href) {
    return <span id={id} title={title} className={cn(CHIP_CLASS, className)}>{content}</span>;
  }
  return (
    <a
      id={id}
      href={link.display.href}
      target="_blank"
      rel="noopener noreferrer"
      title={title}
      // A link is draggable by itself, which would start dragging the address instead of the card.
      draggable={false}
      className={cn(CHIP_CLASS, 'hover:underline', className)}
      onClick={(event) => event.stopPropagation()}
    >
      {content}
    </a>
  );
}

interface ExternalLinkChipsProps {
  /** Prefix of the chip ids. */
  id: string;
  links: readonly ExternalLinkChipItem[];
  /** How many chips to show; the rest are counted and named in a tooltip. */
  max: number;
  short?: boolean;
  className?: string;
}

export function ExternalLinkChips({ id, links, max, short, className }: ExternalLinkChipsProps) {
  const systemLabel = useExternalSystemLabel();
  if (links.length === 0) return null;
  const rest = links.slice(max);
  return (
    <span className={cn('inline-flex min-w-0 max-w-full items-center gap-1', className)}>
      {links.slice(0, max).map((link) => (
        <ExternalLinkChip key={link.link_id} id={`${id}-${link.link_id}`} link={link} short={short} />
      ))}
      {rest.length > 0 ? (
        <Tooltip
          content={(
            <ul className="space-y-1">
              {rest.map((link) => (
                <li key={link.link_id}>
                  {[`${systemLabel(link.system, link.display.label)} · ${externalRecordReference(link)}`, link.external_status].filter(Boolean).join(' · ')}
                </li>
              ))}
            </ul>
          )}
        >
          <span id={`${id}-more`} className="shrink-0 cursor-help text-xs font-medium text-[rgb(var(--color-text-500))]">
            +{rest.length}
          </span>
        </Tooltip>
      ) : null}
    </span>
  );
}
