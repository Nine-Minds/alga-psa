'use client';

import { Suspense, useState, useCallback, useEffect } from 'react';
import { useSearchParams } from 'next/navigation';
import { CustomTabs } from '@alga-psa/ui/components/CustomTabs';
import { SlaPolicyList } from '@alga-psa/sla/components/SlaPolicyList';
import { SlaPolicyForm } from '@alga-psa/sla/components/SlaPolicyForm';
import { SlaPauseSettings } from '@alga-psa/sla/components/SlaPauseSettings';
import { BusinessHoursSettings } from '@alga-psa/sla/components/BusinessHoursSettings';
import { EscalationManagerSettings } from '@alga-psa/sla/components/EscalationManagerSettings';
import { SlaDashboardView } from '@alga-psa/sla/components/dashboard/SlaDashboardView';
import { ISlaPolicy } from '@alga-psa/sla/types';
import { getAllBoards } from '@alga-psa/reference-data/actions/boardActions';
import BackNav from '@alga-psa/ui/components/BackNav';
import LoadingIndicator from '@alga-psa/ui/components/LoadingIndicator';
import { PageHeader } from '@alga-psa/ui/components/PageHeader';
import { useTabCrumb } from '@alga-psa/ui/components/RecordCrumb';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

const DEFAULT_TAB = 'dashboard';
const SLA_TAB_IDS = ['dashboard', 'policies', 'business-hours', 'pause-rules', 'escalation'] as const;

export default function SlaSettingsPage() {
  const { t } = useTranslation('common');
  const { t: tSettings } = useTranslation('msp/settings');
  const searchParams = useSearchParams();
  const tabParam = searchParams?.get('tab');

  // State for policy form management
  const [editingPolicy, setEditingPolicy] = useState<ISlaPolicy | null>(null);
  const [isAddingPolicy, setIsAddingPolicy] = useState(false);

  // Board reference data for SlaPolicyForm (clients are searched on the server by the form's picker)
  const [boardOptions, setBoardOptions] = useState<{ board_id: string; name: string }[]>([]);

  // Determine initial tab from URL
  const getInitialTab = (): string => {
    const requestedTab = tabParam?.toLowerCase();
    return requestedTab && SLA_TAB_IDS.includes(requestedTab as typeof SLA_TAB_IDS[number])
      ? requestedTab
      : DEFAULT_TAB;
  };

  const [currentTab, setCurrentTab] = useState<string>(getInitialTab());

  // Sync state when URL changes
  useEffect(() => {
    const newTab = getInitialTab();
    if (newTab !== currentTab) {
      setCurrentTab(newTab);
      // Reset form state when switching tabs
      setEditingPolicy(null);
      setIsAddingPolicy(false);
    }
  }, [tabParam]);

  // Update URL when tab changes
  const updateURL = useCallback((tabId: string) => {
    const currentSearchParams = new URLSearchParams(window.location.search);

    if (tabId !== DEFAULT_TAB) {
      currentSearchParams.set('tab', tabId);
    } else {
      currentSearchParams.delete('tab');
    }

    const newUrl = currentSearchParams.toString()
      ? `${window.location.pathname}?${currentSearchParams.toString()}`
      : window.location.pathname;

    window.history.pushState({}, '', newUrl);
  }, []);

  // Handle tab change
  const handleTabChange = useCallback((newTab: string) => {
    if (newTab === currentTab) return;
    setCurrentTab(newTab);
    updateURL(newTab);
    // Reset form state when switching tabs
    setEditingPolicy(null);
    setIsAddingPolicy(false);
  }, [currentTab, updateURL]);

  // Policy form handlers
  const handleAddPolicy = useCallback(() => {
    setEditingPolicy(null);
    setIsAddingPolicy(true);
  }, []);

  const handleEditPolicy = useCallback((policy: ISlaPolicy) => {
    setEditingPolicy(policy);
    setIsAddingPolicy(false);
  }, []);

  const handleFormSave = useCallback(() => {
    setEditingPolicy(null);
    setIsAddingPolicy(false);
  }, []);

  const handleFormCancel = useCallback(() => {
    setEditingPolicy(null);
    setIsAddingPolicy(false);
  }, []);

  // Fetch board/client data when the policy form is about to be shown
  useEffect(() => {
    if (isAddingPolicy || editingPolicy !== null) {
      getAllBoards(true).then(boards => boards
        .filter((b): b is typeof b & { board_id: string; board_name: string } => !!b.board_id && !!b.board_name)
        .map(b => ({ board_id: b.board_id, name: b.board_name }))
      ).then(setBoardOptions);
    }
  }, [isAddingPolicy, editingPolicy]);

  // Determine if we're showing the form or the list for the Policies tab
  const showPolicyForm = isAddingPolicy || editingPolicy !== null;

  // Render the policies tab content based on state
  const renderPoliciesContent = () => {
    if (showPolicyForm) {
      return (
        <div className="space-y-4">
          <div className="flex items-center gap-2">
            <BackNav id="back-to-policies-list" onBack={handleFormCancel} backTo="slaPolicies" />
            <h2 className="text-lg font-medium">
              {editingPolicy
                ? tSettings('sla.policyForm.editTitle', { defaultValue: 'Edit SLA policy' })
                : tSettings('sla.policyForm.createTitle', { defaultValue: 'Create SLA policy' })}
            </h2>
          </div>
          <SlaPolicyForm
            policyId={editingPolicy?.sla_policy_id}
            boards={boardOptions}
            onSave={handleFormSave}
            onCancel={handleFormCancel}
          />
        </div>
      );
    }

    return (
      <Suspense fallback={
        <div className="flex items-center justify-center py-8">
          <LoadingIndicator
            layout="stacked"
            text={tSettings('sla.loading.policies', { defaultValue: 'Loading SLA policies...' })}
            spinnerProps={{ size: 'md' }}
          />
        </div>
      }>
        <SlaPolicyList
          onAddPolicy={handleAddPolicy}
          onEditPolicy={handleEditPolicy}
        />
      </Suspense>
    );
  };

  const tabs = [
    {
      id: 'dashboard',
      label: tSettings('sla.tabs.dashboard', { defaultValue: 'Dashboard' }),
      content: <SlaDashboardView />,
    },
    {
      id: 'policies',
      label: tSettings('sla.tabs.policies', { defaultValue: 'Policies' }),
      content: renderPoliciesContent(),
    },
    {
      id: 'business-hours',
      label: tSettings('sla.tabs.businessHours', { defaultValue: 'Business hours' }),
      content: (
        <Suspense fallback={
          <div className="flex items-center justify-center py-8">
            <LoadingIndicator
              layout="stacked"
              text={tSettings('sla.loading.businessHours', { defaultValue: 'Loading business hours...' })}
              spinnerProps={{ size: 'md' }}
            />
          </div>
        }>
          <BusinessHoursSettings />
        </Suspense>
      ),
    },
    {
      id: 'pause-rules',
      label: tSettings('sla.tabs.pauseRules', { defaultValue: 'Pause rules' }),
      content: (
        <Suspense fallback={
          <div className="flex items-center justify-center py-8">
            <LoadingIndicator
              layout="stacked"
              text={tSettings('sla.loading.pauseRules', { defaultValue: 'Loading pause settings...' })}
              spinnerProps={{ size: 'md' }}
            />
          </div>
        }>
          <SlaPauseSettings />
        </Suspense>
      ),
    },
    {
      id: 'escalation',
      label: tSettings('sla.tabs.escalation', { defaultValue: 'Escalation' }),
      content: (
        <Suspense fallback={
          <div className="flex items-center justify-center py-8">
            <LoadingIndicator
              layout="stacked"
              text={tSettings('sla.loading.escalation', { defaultValue: 'Loading escalation settings...' })}
              spinnerProps={{ size: 'md' }}
            />
          </div>
        }>
          <EscalationManagerSettings />
        </Suspense>
      ),
    },
  ];
  useTabCrumb(tabs.find((tab) => tab.id === currentTab)?.label);

  return (
    <div className="container mx-auto p-6">
      <PageHeader
        className="mb-6"
        title={t('pages.titles.slaSettings')}
        subtitle={tSettings('sla.subtitle', { defaultValue: 'Configure service level agreement policies, business hours, and pause rules' })}
      />
      <CustomTabs
        tabs={tabs}
        value={currentTab}
        onTabChange={handleTabChange}
        idPrefix="sla-settings"
      />
    </div>
  );
}
