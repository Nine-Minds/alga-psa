// server/src/components/chat/QuickAskOverlay.tsx
'use client';

import React, { Suspense, lazy, useEffect, useRef, useState } from 'react';

interface QuickAskOverlayProps {
  isOpen: boolean;
  onClose: () => void;
  onOpenInSidebar: (chatId: string) => void;

  clientUrl: string;
  accountId: string;
  messages: any[];
  userRole: string;
  userId: string | null;
  selectedAccount: string;
  handleSelectAccount: any;
  auth_token: string;
  setChatTitle: any;
  isTitleLocked: boolean;
  hf: any;
}

const resolvedEdition =
  (process.env.NEXT_PUBLIC_EDITION ?? process.env.EDITION ?? '').toLowerCase();
const isEnterpriseEditionEnv =
  resolvedEdition === 'enterprise' || resolvedEdition === 'ee';

const EnterpriseQuickAskOverlay = lazy(
  () => import('@enterprise/components/chat/QuickAskOverlay')
);

export const QuickAskOverlay: React.FC<QuickAskOverlayProps> = (props) => {
  const [shouldUseEnterprise, setShouldUseEnterprise] = useState(isEnterpriseEditionEnv);
  // The overlay's code and translations load the first time it is opened, not with every page; once
  // opened it stays mounted so closing and reopening behave exactly as before.
  const hasBeenOpened = useRef(false);
  if (props.isOpen) hasBeenOpened.current = true;

  useEffect(() => {
    if (isEnterpriseEditionEnv) {
      return;
    }
    if (typeof window !== 'undefined') {
      const host = window.location.hostname;
      if (host === 'localhost' || host === '127.0.0.1') {
        setShouldUseEnterprise(true);
      }
    }
  }, []);

  if (!shouldUseEnterprise || !hasBeenOpened.current) {
    return null;
  }

  return (
    <Suspense fallback={null}>
      <EnterpriseQuickAskOverlay {...props} />
    </Suspense>
  );
};

export default QuickAskOverlay;
