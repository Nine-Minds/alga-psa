'use client';

import React from 'react';
import { Check, Copy } from 'lucide-react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@alga-psa/ui/components/Card';
import { Button } from '@alga-psa/ui/components/Button';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { quickCallLinkTemplate } from '@alga-psa/telephony/lib/quickCallRoute';

/**
 * The softphone link, for any phone system that can open a URL when a call is
 * answered. It needs no integration at all — which is why this card is shown
 * whether or not a provider is connected (#alga-2026-0003510).
 */
export function SoftphoneLinkCard() {
  const { t } = useTranslation('msp/integrations');
  const [copied, setCopied] = React.useState(false);
  const [template, setTemplate] = React.useState('');

  React.useEffect(() => {
    setTemplate(quickCallLinkTemplate(window.location.origin));
  }, []);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(template);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // A browser that refuses the clipboard still shows the template to select.
    }
  };

  return (
    <Card id="telephony-softphone-link-card">
      <CardHeader>
        <CardTitle>
          {t('integrations.telephony.softphoneLink.title', { defaultValue: 'Softphone link' })}
        </CardTitle>
        <CardDescription id="telephony-softphone-link-description">
          {t('integrations.telephony.softphoneLink.description', {
            defaultValue:
              'Paste this into your phone system\'s "open URL on answer" setting. It opens a ready-made ticket screen with the caller already looked up. Works with any phone system, connected here or not.',
          })}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-2">
        <div className="flex items-center gap-2">
          <code
            id="telephony-softphone-link-template"
            className="flex-1 overflow-x-auto rounded border border-border bg-muted px-3 py-2 text-xs"
          >
            {template}
          </code>
          <Button
            id="telephony-softphone-link-copy"
            type="button"
            variant="outline"
            size="sm"
            // Named by its own text, described by the link it copies: an
            // aria-label of the same key would just repeat "Copy".
            aria-describedby="telephony-softphone-link-template"
            onClick={() => void copy()}
          >
            {copied ? <Check className="h-4 w-4" aria-hidden="true" /> : <Copy className="h-4 w-4" aria-hidden="true" />}
            <span className="ml-1">
              {copied
                ? t('integrations.telephony.softphoneLink.copied', { defaultValue: 'Copied' })
                : t('integrations.telephony.softphoneLink.copy', { defaultValue: 'Copy' })}
            </span>
          </Button>
        </div>
        <p className="text-xs text-muted-foreground" id="telephony-softphone-link-hint">
          {t('integrations.telephony.softphoneLink.hint', {
            defaultValue:
              'Replace {number} with whatever your phone system calls the caller ID. You can also add &callId= and &direction=inbound.',
          })}
        </p>
      </CardContent>
    </Card>
  );
}

export default SoftphoneLinkCard;
