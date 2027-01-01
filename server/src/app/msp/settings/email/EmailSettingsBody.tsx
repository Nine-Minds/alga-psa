'use client';

import React from 'react';
import { useProduct } from '@/context/ProductContext';
import { EmailSettings } from '@alga-psa/integrations/email/settings/entry';
import { EmailProviderConfiguration } from '@alga-psa/integrations/components/email/EmailProviderConfiguration';

export default function EmailSettingsBody(): React.JSX.Element {
  const { productCode } = useProduct();
  const isAlgaDesk = productCode === 'algadesk';

  return isAlgaDesk ? <EmailProviderConfiguration /> : <EmailSettings />;
}
