'use client';

import React, { useEffect, Suspense, lazy, useState } from 'react';
import * as Collapsible from '@radix-ui/react-collapsible';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

interface RightSidebarProps {
  isOpen: boolean;
  setIsOpen: React.Dispatch<React.SetStateAction<boolean>>;
  onRequestClose?: () => void;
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
  handoffChatId?: string | null;
  handoffNonce?: number;
  onInterruptibleStateChange?: (isInterruptible: boolean) => void;
  onRegisterCancelHandler?: (cancelHandler: (() => void) | null) => void;
}

const resolvedEdition =
  (process.env.NEXT_PUBLIC_EDITION ?? process.env.EDITION ?? '').toLowerCase();
const isEnterpriseEditionEnv =
  resolvedEdition === 'enterprise' || resolvedEdition === 'ee';
const EnterpriseRightSidebar = lazy(
  () => import('@enterprise/components/layout/RightSidebar')
);

const RightSidebar: React.FC<RightSidebarProps> = ({
  isOpen,
  setIsOpen,
  ...props
}) => {
  const { t } = useTranslation('msp/core');
  const [shouldUseEnterpriseSidebar, setShouldUseEnterpriseSidebar] = useState(
    isEnterpriseEditionEnv
  );

  useEffect(() => {
    if (isEnterpriseEditionEnv) {
      return;
    }
    if (typeof window !== 'undefined') {
      const host = window.location.hostname;
      if (host === 'localhost' || host === '127.0.0.1') {
        setShouldUseEnterpriseSidebar(true);
      }
    }
  }, [isEnterpriseEditionEnv]);

  if (shouldUseEnterpriseSidebar) {
    // The Enterprise sidebar renders nothing while closed, so its chunk is requested on first open only.
    if (!isOpen) return null;
    return (
      <Suspense
        fallback={
          <div className="fixed top-0 right-0 z-[45] h-full bg-gray-50 w-96 shadow-xl">
            <div className="flex items-center justify-center h-full">
              <div className="animate-spin rounded-full h-control w-control border-b-2 border-gray-900 dark:border-gray-100"></div>
            </div>
          </div>
        }
      >
        <EnterpriseRightSidebar isOpen={isOpen} setIsOpen={setIsOpen} {...props} />
      </Suspense>
    );
  }

  return (
    <Collapsible.Root open={isOpen} onOpenChange={setIsOpen}>
      <Collapsible.Content
        id="right-sidebar-content"
        className={`fixed top-0 right-0 z-[45] h-full bg-gray-50 w-96 shadow-xl overflow-hidden transition-all duration-300 ease-in-out ${isOpen ? 'translate-x-0' : 'translate-x-full'}`}
      >
        <div className="flex flex-col h-full border-l-2 border-gray-200 dark:border-[rgb(var(--color-border-200))]">
          <div className="p-card">
            <h2 className="text-xl font-bold text-gray-800 dark:text-[rgb(var(--color-text-800))] mb-title">
              {t('rightSidebar.title', { defaultValue: 'Chat' })}
            </h2>
            <p className="text-gray-600 dark:text-[rgb(var(--color-text-500))]">
              {t('rightSidebar.enterpriseOnly', {
                defaultValue: 'The chat feature is only available in Pro.',
              })}
            </p>
          </div>
        </div>
      </Collapsible.Content>
    </Collapsible.Root>
  );
};

export default RightSidebar;
