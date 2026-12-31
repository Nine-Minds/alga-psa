'use client';

import React from 'react';
import { AlertTriangle, CheckCircle2 } from 'lucide-react';
import { Dialog } from '@alga-psa/ui/components/Dialog';
import type { AlertProps } from '@alga-psa/types';

const Alert: React.FC<AlertProps> = ({ type, title, message, isOpen, onClose }) => {
  const Icon = type === 'success' ? CheckCircle2 : AlertTriangle;
  const tone = {
    error: 'bg-error text-error-foreground',
    success: 'bg-success text-success-foreground',
    warning: 'bg-warning text-warning-foreground',
    info: 'bg-muted text-muted-foreground',
  }[type];

  return (
    <Dialog
      id="alert-dialog"
      title={title}
      width="small"
      isOpen={isOpen ?? false}
      onClose={onClose ?? (() => {})}
      draggable={false}
    >
      <div className="space-y-block text-center">
        <div className={`flex justify-center rounded-lg p-tile ${tone}`}>
          <Icon className="h-12 w-12" aria-hidden="true" />
        </div>
        <p className="break-words text-sm text-muted-foreground">{message}</p>
      </div>
    </Dialog>
  );
};

export default Alert;
