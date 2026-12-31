'use client';

import React from 'react';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { Badge, type BadgeVariant } from '@alga-psa/ui/components/Badge';
import type { CommentAudience } from '@alga-psa/types';
import { useTicketDataSource } from './TicketDataSourceContext';

/** Any audience a composer may name; which ones are offered is the data source's `conversation.audiences`. */
export type ComposerAudience = CommentAudience;
/**
 * Audiences the NATIVE write path accepts. `shared_it` needs the co-managed command's
 * authority, so a native write (and the close-with-resolution flow) never carries it.
 */
export type NativeComposerAudience = Extract<CommentAudience, 'requester' | 'organization_private'>;

/** The composer's audience choices from the data source; null means the legacy Internal toggle. */
export function useComposerAudiences(): readonly ComposerAudience[] | null {
  const audiences = useTicketDataSource().conversation.audiences;
  return audiences && audiences.length > 0 ? audiences : null;
}

/** Narrowest first: the default never reaches further than the author has to choose to. */
const NARROWEST_FIRST: readonly CommentAudience[] = ['organization_private', 'shared_it', 'requester'];

/**
 * The audience a composer starts on among those it offers: the data source's own default when it is offered,
 * otherwise the narrowest offered (Private, then Shared IT, then Requester). Null only when nothing is offered.
 */
export function defaultAudienceAmong<A extends CommentAudience>(
  offered: readonly A[],
  preferred?: CommentAudience | null,
): A | null {
  if (preferred && (offered as readonly CommentAudience[]).includes(preferred)) return preferred as A;
  return (NARROWEST_FIRST.find((audience) => (offered as readonly CommentAudience[]).includes(audience)) as A | undefined) ?? null;
}

/** The audience a fresh composer starts on: the data source's default, or the narrowest audience it offers. */
export function useDefaultComposerAudience(): ComposerAudience | null {
  const { audiences, defaultAudience } = useTicketDataSource().conversation;
  return defaultAudienceAmong(audiences ?? [], defaultAudience);
}

/** The data source's named default, unresolved; for a composer that offers a narrowed list (a resolution). */
export function usePreferredComposerAudience(): ComposerAudience | null {
  return useTicketDataSource().conversation.defaultAudience ?? null;
}

export const nativeComposerAudiences = (audiences: readonly ComposerAudience[]): NativeComposerAudience[] =>
  audiences.filter((audience): audience is NativeComposerAudience => audience !== 'shared_it');

export const audienceIsInternal = (audience: CommentAudience | null | undefined): boolean =>
  audience != null && audience !== 'requester';

const BADGE_VARIANT: Record<CommentAudience, BadgeVariant> = {
  requester: 'info',
  shared_it: 'secondary',
  organization_private: 'warning',
};

function useAudienceLabels() {
  const { t } = useTranslation('features/tickets');
  const overrides = useTicketDataSource().conversation.audienceLabels;
  return (audience: CommentAudience): string => {
    if (overrides?.[audience]) return overrides[audience] as string;
    switch (audience) {
      case 'requester':
        return t('conversation.audience.requester', 'Requester');
      case 'shared_it':
        return t('conversation.audience.sharedIt', 'Shared IT');
      default:
        return t('conversation.audience.organizationPrivate', 'Organization private');
    }
  };
}

export function CommentAudienceBadge({ audience, id }: { audience: CommentAudience; id?: string }) {
  const label = useAudienceLabels()(audience);
  return (
    <Badge id={id} variant={BADGE_VARIANT[audience]} size="sm">
      {label}
    </Badge>
  );
}

interface CommentAudienceSelectProps {
  id: string;
  audiences: readonly ComposerAudience[];
  value: ComposerAudience | null;
  onChange: (audience: ComposerAudience) => void;
  disabled?: boolean;
}

/** Audience picker for the composer. Its value starts on `defaultAudienceAmong`; with no value the author must choose (fail-closed). */
export function CommentAudienceSelect({ id, audiences, value, onChange, disabled }: CommentAudienceSelectProps) {
  const { t } = useTranslation('features/tickets');
  const labelOf = useAudienceLabels();
  return (
    <div className="flex flex-col gap-fact">
      <CustomSelect
        id={id}
        value={value ?? ''}
        onValueChange={(next: string) => {
          if ((audiences as readonly string[]).includes(next)) onChange(next as ComposerAudience);
        }}
        options={audiences.map((audience) => ({ value: audience, label: labelOf(audience) }))}
        placeholder={t('conversation.audience.placeholder', 'Who can see this?')}
        disabled={disabled}
      />
      {value == null && (
        <p id={`${id}-required`} role="alert" className="text-xs text-[rgb(var(--color-text-500))]">
          {t('conversation.audience.required', 'Choose who can see this comment before posting it.')}
        </p>
      )}
    </div>
  );
}
