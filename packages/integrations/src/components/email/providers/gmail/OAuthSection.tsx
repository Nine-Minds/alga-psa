"use client";

import React from 'react';
import { Button } from '@alga-psa/ui/components/Button';
import { SettingsPart, SettingsRow } from '@alga-psa/ui/components/SettingsSection';
import { CheckCircle, Clock } from 'lucide-react';

export type OAuthStatus = 'idle' | 'authorizing' | 'success' | 'error';

interface Labels {
  title: string;
  descriptionIdle: string;
  descriptionSuccess: string;
  buttonIdleText: string;
  buttonAuthorizingText: string;
  buttonSuccessText: string;
}

interface Props {
  oauthStatus: OAuthStatus;
  onAuthorize: () => void | Promise<void>;
  authorizeButtonId: string;
  buttonDisabled: boolean;
  isEditing: boolean;
  labels: Labels;
}

export function OAuthSection({
  oauthStatus,
  onAuthorize,
  authorizeButtonId,
  buttonDisabled,
  isEditing,
  labels,
}: Props) {
  return (
    <SettingsPart
      title={labels.title}
      help={oauthStatus === 'success' ? labels.descriptionSuccess : labels.descriptionIdle}
    >
      {/* Success state is conveyed in the help above; no countdown or extra steps. */}
      <SettingsRow>
        <Button
          id={authorizeButtonId}
          type="button"
          variant="outline"
          onClick={onAuthorize}
          disabled={buttonDisabled || oauthStatus === 'authorizing'}
        >
          {oauthStatus === 'authorizing' && (
            <>
              <Clock className="h-4 w-4 mr-toolbar animate-spin" />
              {labels.buttonAuthorizingText}
            </>
          )}
          {oauthStatus === 'success' && (
            <>
              <CheckCircle className="h-4 w-4 mr-toolbar" />
              {labels.buttonSuccessText}
            </>
          )}
          {(oauthStatus === 'idle' || oauthStatus === 'error') && labels.buttonIdleText}
        </Button>
      </SettingsRow>
    </SettingsPart>
  );
}
