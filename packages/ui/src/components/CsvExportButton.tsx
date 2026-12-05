'use client';

import * as React from 'react';
import { Download } from 'lucide-react';
import { Button, type ButtonProps } from './Button';
import { downloadCsv, type CsvDocument } from '../lib/csv';
import { useTranslation } from '../lib/i18n/client';

type CsvExportButtonProps = Omit<ButtonProps, 'children' | 'onClick' | 'label'> & {
  label?: string;
  /**
   * The document to save, built from what is on screen. `null` means there is nothing to export yet —
   * the button stays disabled, so there is no export path that does not go through a loaded,
   * already-authorised payload.
   */
  getCsv: (() => CsvDocument) | null;
};

export function CsvExportButton({ label, getCsv, disabled, ...buttonProps }: CsvExportButtonProps) {
  const { t } = useTranslation('common');
  const buttonLabel = label ?? t('actions.exportCsv', { defaultValue: 'Export CSV' });

  return (
    <Button
      {...buttonProps}
      label={buttonLabel}
      disabled={disabled || !getCsv}
      onClick={() => {
        if (!getCsv) return;
        try {
          downloadCsv(getCsv());
        } catch (error) {
          console.error('Failed to export CSV:', error);
        }
      }}
    >
      <Download className="h-4 w-4 mr-2" />
      {buttonLabel}
    </Button>
  );
}

export default CsvExportButton;
