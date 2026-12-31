'use client';

import React from 'react';
import { Input } from '@alga-psa/ui/components/Input';
import { FormField } from '@alga-psa/ui/components/FormField';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { custodyPhotosWithinLimit } from '../../lib/custody/photoLimits';

export function CustodyPhotoField({ id, photos, onChange }: { id: string; photos: File[]; onChange: (files: File[]) => void }) {
  const { t } = useTranslation('msp/assets');
  return (
    <FormField
      label={t('custody.receiveEquipment.photos', { defaultValue: 'Photos (optional)' })}
      help={t('custody.photos.limit', { defaultValue: 'Up to 20 photos, 10 MB total. Photos are hidden from clients.' })}
      error={custodyPhotosWithinLimit(photos) ? null : t('custody.photos.tooLarge', { defaultValue: 'Choose at most 20 photos totalling no more than 10 MB.' })}
    >
      <Input id={id} type="file" accept="image/*" multiple onChange={e => onChange(Array.from(e.target.files ?? []))} />
    </FormField>
  );
}
