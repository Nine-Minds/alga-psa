'use client';

import React from 'react';
import type { IInteraction } from '@alga-psa/types';
import { RichTextViewer } from '@alga-psa/ui/editor';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

interface SchedulingInteractionDetailsProps {
  interaction: IInteraction;
}

type Translator = (key: string, options?: Record<string, unknown>) => string;

function formatDateTime(value: Date | string | null | undefined, t: Translator): string {
  if (!value) return t('interactionDetails.notAvailable', { defaultValue: 'N/A' });
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString();
}

function formatDuration(totalMinutes: number | null | undefined, t: Translator): string {
  if (!totalMinutes || totalMinutes <= 0) return t('interactionDetails.notAvailable', { defaultValue: 'N/A' });
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours > 0 && minutes > 0) return `${hours}h ${minutes}m`;
  if (hours > 0) return `${hours}h`;
  return `${minutes}m`;
}

function renderNotes(notes: string | null | undefined) {
  const raw = (notes || '').trim();
  if (!raw) return null;
  if (raw.startsWith('[') || raw.startsWith('{')) {
    try {
      return JSON.parse(raw);
    } catch {
      // Fall back to wrapping plain text below.
    }
  }

  return [
    {
      type: 'paragraph',
      props: { textAlignment: 'left', backgroundColor: 'default', textColor: 'default' },
      content: [{ type: 'text', text: raw, styles: {} }],
    },
  ];
}

export function SchedulingInteractionDetails({
  interaction,
}: SchedulingInteractionDetailsProps): React.JSX.Element {
  const { t } = useTranslation('msp/schedule');
  const noteContent = renderNotes(interaction.notes);

  return (
    <div className="h-full bg-[rgb(var(--color-card))] p-card rounded-lg shadow-sm">
      <div className="flex flex-col gap-block">
        <h2 className="text-2xl font-semibold">{t('interactionDetails.title', { defaultValue: 'Interaction details' })}</h2>

        <div>
          <span className="text-sm font-bold">{t('interactionDetails.fields.title', { defaultValue: 'Title' })}</span>
          <span className="text-sm block mt-label">{interaction.title || t('interactionDetails.noTitle', { defaultValue: 'No title' })}</span>
        </div>

        {noteContent && (
          <div>
            <span className="text-sm font-bold">{t('interactionDetails.fields.notes', { defaultValue: 'Notes' })}</span>
            <div className="mt-head prose max-w-none">
              <RichTextViewer content={noteContent} />
            </div>
          </div>
        )}

        <div>
          <span className="text-sm font-bold">{t('interactionDetails.fields.status', { defaultValue: 'Status' })}</span>
          <span className="text-sm block mt-label">{interaction.status_name || t('interactionDetails.notAvailable', { defaultValue: 'N/A' })}</span>
        </div>

        <div>
          <span className="text-sm font-bold">{t('interactionDetails.fields.user', { defaultValue: 'User' })}</span>
          <span className="text-sm block mt-label">{interaction.user_name || t('interactionDetails.unknownUser', { defaultValue: 'Unknown' })}</span>
        </div>

        <div>
          <span className="text-sm font-bold">{t('interactionDetails.fields.client', { defaultValue: 'Client' })}</span>
          <span className="text-sm block mt-label">{interaction.client_name || t('interactionDetails.noClient', { defaultValue: 'No client associated' })}</span>
        </div>

        <div>
          <span className="text-sm font-bold">{t('interactionDetails.fields.contact', { defaultValue: 'Contact' })}</span>
          <span className="text-sm block mt-label">{interaction.contact_name || t('interactionDetails.noContact', { defaultValue: 'No contact associated' })}</span>
        </div>

        <div>
          <span className="text-sm font-bold">{t('interactionDetails.fields.startTime', { defaultValue: 'Start time' })}</span>
          <span className="text-sm block mt-label">{formatDateTime(interaction.start_time, t)}</span>
        </div>

        <div>
          <span className="text-sm font-bold">{t('interactionDetails.fields.endTime', { defaultValue: 'End time' })}</span>
          <span className="text-sm block mt-label">{formatDateTime(interaction.end_time, t)}</span>
        </div>

        <div>
          <span className="text-sm font-bold">{t('interactionDetails.fields.duration', { defaultValue: 'Duration' })}</span>
          <span className="text-sm block mt-label">{formatDuration(interaction.duration, t)}</span>
        </div>
      </div>
    </div>
  );
}
