'use client';

import { Star } from 'lucide-react';
import { cn } from '@alga-psa/ui/lib/utils';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { interpolateFallback } from '@alga-psa/ui/lib/i18n/interpolateFallback';
import {
  DEFAULT_RATING_LABELS,
  ratingEmoji,
  type RatingType,
} from '@alga-psa/ui/form-fields/ratingMarks';

export type { RatingType };

interface RatingDisplayProps {
  rating: number;
  type: RatingType;
  scale: number;
  size?: 'sm' | 'md' | 'lg';
  className?: string;
}

const SIZE_CLASSES = {
  sm: 'text-base',
  md: 'text-2xl',
  lg: 'text-4xl',
};

const STAR_SIZE_CLASSES = {
  sm: 'h-3 w-3',
  md: 'h-4 w-4',
  lg: 'h-6 w-6',
};

/**
 * Displays a rating in the specified format (stars, numbers, or emojis)
 */
export function RatingDisplay({ rating, type, scale, size = 'md', className }: RatingDisplayProps) {
  if (type === 'stars') {
    return (
      <div className={cn('flex items-center justify-center gap-toolbar flex-wrap', className)}>
        {Array.from({ length: scale }, (_, index) => {
          const starRating = index + 1;
          const isFilled = starRating <= rating;
          return (
            <Star
              key={starRating}
              className={cn(
                STAR_SIZE_CLASSES[size],
                'flex-shrink-0',
                isFilled ? 'fill-yellow-400 text-yellow-400' : 'text-gray-300'
              )}
            />
          );
        })}
      </div>
    );
  }

  if (type === 'emojis') {
    return (
      <span className={cn(SIZE_CLASSES[size], className)}>{ratingEmoji(rating, scale)}</span>
    );
  }

  // numbers (default)
  return (
    <span className={cn('font-semibold tabular-nums', SIZE_CLASSES[size], className)}>
      {rating}
    </span>
  );
}

interface RatingButtonProps {
  rating: number;
  type: RatingType;
  scale: number;
  label?: string;
  selected: boolean;
  disabled?: boolean;
  onClick: () => void;
  className?: string;
}

/**
 * Interactive button for selecting a rating
 */
export function RatingButton({
  rating,
  type,
  scale,
  label,
  selected,
  disabled,
  onClick,
  className,
}: RatingButtonProps) {
  const { t } = useTranslation('msp/surveys');

  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-pressed={selected}
      aria-label={
        label
          ? interpolateFallback(
              t('rating.buttonAriaWithLabel', {
                defaultValue: '{{rating}} - {{label}}',
                rating,
                label,
              }),
              { rating, label }
            )
          : interpolateFallback(
              t('rating.buttonAria', {
                defaultValue: 'Rating {{rating}} of {{scale}}',
                rating,
                scale,
              }),
              { rating, scale }
            )
      }
      className={cn(
        'flex flex-col items-center justify-center gap-head rounded-lg border-2 p-tile transition-all',
        'hover:border-primary hover:bg-primary/5 focus:outline-none focus:ring-2 focus:ring-primary focus:ring-offset-2',
        selected
          ? 'border-primary bg-primary text-primary-foreground hover:bg-primary'
          : 'border-gray-200 bg-white text-gray-900',
        disabled && 'cursor-not-allowed opacity-50',
        className
      )}
    >
      <RatingDisplay rating={rating} type={type} scale={scale} size="md" />
      {label && (
        <span
          className={cn(
            'text-xs font-medium',
            selected ? 'text-primary-foreground' : 'text-gray-600'
          )}
        >
          {label}
        </span>
      )}
    </button>
  );
}

/**
 * Default labels for each rating type and scale
 */
type RatingTranslate = (
  key: string,
  options?: {
    defaultValue: string;
    [key: string]: unknown;
  }
) => string;

export function getDefaultRatingLabels(
  type: RatingType,
  scale: number,
  t?: RatingTranslate
): Record<string, string> {
  void type;

  const labels = DEFAULT_RATING_LABELS[scale] ?? {};
  if (!t) {
    return labels;
  }

  return Object.fromEntries(
    Object.entries(labels).map(([key, value]) => [
      key,
      t(`rating.defaults.${scale}.${key}`, { defaultValue: value }),
    ])
  );
}
