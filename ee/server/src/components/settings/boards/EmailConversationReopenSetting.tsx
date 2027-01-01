'use client';

import React, { useEffect, useState } from 'react';
import { Label } from '@alga-psa/ui/components/Label';
import { Switch } from '@alga-psa/ui/components/Switch';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { getEmailConversationReopenAvailability } from './boardReopenActions';

export function useEmailConversationReopenAvailability(editorOpen: boolean): boolean {
  const [available, setAvailable] = useState(false);

  useEffect(() => {
    if (!editorOpen) {
      setAvailable(false);
      return;
    }

    let active = true;
    getEmailConversationReopenAvailability()
      .then((result) => { if (active) setAvailable(result === true); })
      .catch(() => { if (active) setAvailable(false); });
    return () => { active = false; };
  }, [editorOpen]);

  return available;
}

export function EmailConversationReopenSetting({ checked, disabled, onCheckedChange }: {
  checked: boolean;
  disabled: boolean;
  onCheckedChange: (checked: boolean) => void;
}) {
  const { t } = useTranslation('msp/settings');
  const id = 'inbound_reply_reopen_email_conversations_enabled';
  const helpId = `${id}_help`;

  return (
    <div className="flex items-center justify-between">
      <div>
        <Label htmlFor={id}>{t('ticketing.boards.fields.inboundReplyReopen.emailConversationsLabel')}</Label>
        <p id={helpId} className="text-xs text-muted-foreground mt-help">
          {t('ticketing.boards.fields.inboundReplyReopen.emailConversationsHelp')}
        </p>
      </div>
      <Switch
        id={id}
        aria-describedby={helpId}
        checked={checked}
        disabled={disabled}
        onCheckedChange={onCheckedChange}
      />
    </div>
  );
}
