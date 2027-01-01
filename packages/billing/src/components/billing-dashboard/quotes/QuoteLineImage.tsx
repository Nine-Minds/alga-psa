'use client';

import React, { useState } from 'react';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { Button } from '@alga-psa/ui/components/Button';
import type { DraftQuoteItem } from './quoteLineItemDraft';

interface QuoteLineImageProps {
  item: DraftQuoteItem;
  /** The picture stored on a saved line, as embedded data. */
  savedImage?: string;
  disabled?: boolean;
  onChoose: (choice: 'none' | 'product') => void;
}

/** Picture of one quote line, with "No image" and "Use current product image". Both apply on save. */
export function QuoteLineImage({ item, savedImage, disabled, onChoose }: QuoteLineImageProps): React.JSX.Element | null {
  const { t } = useTranslation('msp/quotes');
  const [failedSrc, setFailedSrc] = useState<string | null>(null);

  // A new line shows what it will be given: the product's picture from the picker.
  const current = savedImage
    ?? (!item.quote_item_id && item.image_document_id ? `/api/documents/${item.image_document_id}/thumbnail` : undefined);
  const src = item.image_choice || current === failedSrc ? undefined : current;
  const hasProduct = item.service_item_kind === 'product' && Boolean(item.service_id);
  const hasImage = Boolean(src) || item.image_choice === 'product';
  // A new line already follows the product, so there the choice only undoes "No image".
  const canUseProductImage = hasProduct && item.image_choice !== 'product'
    && Boolean(item.quote_item_id || (item.image_choice === 'none' && item.image_document_id));
  if (!hasImage && !canUseProductImage) return null;

  const action = (choice: 'none' | 'product', label: string) => (
    <Button
      id={`quote-line-image-${choice}-${item.local_id}`}
      type="button"
      variant="link"
      size="sm"
      className="h-auto justify-start whitespace-normal p-0 text-left text-xs"
      disabled={disabled}
      onClick={() => onChoose(choice)}
    >
      {label}
    </Button>
  );

  return (
    <div className="flex items-center gap-toolbar">
      {src && (
        <img
          src={src}
          alt={item.description}
          className="h-14 w-14 shrink-0 rounded border border-border bg-white object-contain"
          onError={() => setFailedSrc(src)}
        />
      )}
      <div className="flex flex-col items-start gap-fact">
        {item.image_choice === 'product' && (
          <span className="text-xs text-muted-foreground">
            {t('quoteLineItems.image.afterSave', { defaultValue: 'The current product image is used after saving.' })}
          </span>
        )}
        {hasImage && action('none', t('quoteLineItems.image.none', { defaultValue: 'No image' }))}
        {canUseProductImage
          && action('product', t('quoteLineItems.image.useProduct', { defaultValue: 'Use current product image' }))}
      </div>
    </div>
  );
}
