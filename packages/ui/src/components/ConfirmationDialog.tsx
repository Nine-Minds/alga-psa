'use client';

import React, { useState, useEffect, useRef } from 'react';
import { Dialog, DialogContent, DialogDescription, DialogFooter } from './Dialog';
import { Button } from './Button';
import { RadioGroup } from './RadioGroup';
import { useRegisterUIComponent } from '../ui-reflection/useRegisterUIComponent';
import { DialogComponent, ButtonComponent, AutomationProps } from '../ui-reflection/types';
import { withDataAutomationId } from '../ui-reflection/withDataAutomationId';
import { useTranslation } from '../lib/i18n/client';
import { useRecordList } from './useRecordList';

interface ConfirmationDialogProps {
  isOpen: boolean;
  onClose: () => void;
  onConfirm: (selectedValue?: string) => Promise<void> | void;
  title: string;
  message: string | React.ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
  isConfirming?: boolean;
  options?: Array<{ value: string; label: string }>;
  id?: string;
  onCancel?: () => Promise<void> | void;
  thirdButtonLabel?: string;
}

export const ConfirmationDialog = ({
  isOpen,
  onClose,
  onConfirm,
  title,
  message,
  confirmLabel,
  cancelLabel,
  isConfirming,
  options,
  id,
  onCancel,
  thirdButtonLabel
}: ConfirmationDialogProps & AutomationProps) => {
  const { t } = useTranslation('common');
  const [isProcessing, setIsProcessing] = useState(false);
  const [selectedValue, setSelectedValue] = useState('');
  const { listsRecords, messageRef } = useRecordList();
  const confirmButtonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (options?.[0]?.value) {
      setSelectedValue(options[0].value);
    }
  }, [isOpen, options]);

  const handleConfirm = async () => {
    setIsProcessing(true);
    try {
      await onConfirm(options ? selectedValue : undefined);
    } finally {
      setIsProcessing(false);
    }
  };

  const handleCancel = async () => {
    if (onCancel) {
      setIsProcessing(true);
      try {
        await onCancel();
      } finally {
        setIsProcessing(false);
      }
    }
  };

  return (
    <Dialog 
      isOpen={isOpen} 
      onClose={onClose}
      id={id}
      title={title}
      width={typeof message !== 'string' && listsRecords ? 'ordinary' : 'small'}
      onOpenAutoFocus={(e) => {
        e.preventDefault();
        confirmButtonRef.current?.focus();
      }}
    >
      <DialogContent>
        {/* The message renders exactly once. A string message *is* the dialog
            description (so aria-describedby points at the visible copy); a node
            message keeps the title as the description instead of repeating the
            body verbatim. */}
        {typeof message === 'string' ? (
          <DialogDescription className="text-gray-600">{message}</DialogDescription>
        ) : (
          <>
            <DialogDescription className="sr-only">{title}</DialogDescription>
            <div ref={messageRef} className="text-gray-600 [&_li]:[overflow-wrap:anywhere] [&_li_.truncate]:whitespace-normal">{message}</div>
          </>
        )}
        {options && (
          <RadioGroup
            id={`${id}-options`}
            name="dialog-option"
            options={options}
            value={selectedValue}
            onChange={setSelectedValue}
            className="mt-block"
          />
        )}
        <DialogFooter>
          {/* Render Cancel/Close button */}
          <Button
            variant="outline"
            onClick={onClose}
            id={`${id}-close`}
            disabled={isProcessing}
          >
            {cancelLabel === undefined ? t('actions.cancel') : cancelLabel}
          </Button>
          {/* Render third button if provided */}
          {thirdButtonLabel && onCancel && (
            <Button
              variant="outline"
              onClick={handleCancel}
              disabled={isProcessing}
              id={`${id}-cancel`}
            >
              {thirdButtonLabel}
            </Button>
          )}
          {/* Render Confirm button (last focusable element) */}
          <Button
            onClick={handleConfirm}
            disabled={isConfirming || isProcessing}
            id={`${id}-confirm`}
            ref={confirmButtonRef}
          >
            {confirmLabel === undefined ? t('actions.confirm') : confirmLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};
