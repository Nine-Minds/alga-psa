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
import { Button } from '@alga-psa/ui/components/Button';
import { ArrowLeft } from 'lucide-react';
import LoadingIndicator from '@alga-psa/ui/components/LoadingIndicator';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

const DEFAULT_TAB = 'dashboard';
const SLA_TAB_IDS = ['dashboard', 'policies', 'business-hours', 'pause-rules', 'escalation'] as const;

export default function SlaSettingsPage() {
  const { t } = useTranslation('common');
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
            <Button
              id="back-to-policies-list"
              variant="ghost"
              size="sm"
              onClick={handleFormCancel}
              className="gap-1"
            >
              <ArrowLeft className="h-4 w-4" />
              Back to Policies
            </Button>
            <h2 className="text-lg font-medium">
              {editingPolicy ? 'Edit SLA Policy' : 'Create SLA Policy'}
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
            text="Loading SLA policies..."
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
      label: 'Dashboard',
      content: <SlaDashboardView />,
    },
    {
      id: 'policies',
      label: 'Policies',
      content: renderPoliciesContent(),
    },
    {
      id: 'business-hours',
      label: 'Business Hours',
      content: (
        <Suspense fallback={
          <div className="flex items-center justify-center py-8">
            <LoadingIndicator
              layout="stacked"
              text="Loading business hours..."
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
      label: 'Pause Rules',
      content: (
        <Suspense fallback={
          <div className="flex items-center justify-center py-8">
            <LoadingIndicator
              layout="stacked"
              text="Loading pause settings..."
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
      label: 'Escalation',
      content: (
        <Suspense fallback={
          <div className="flex items-center justify-center py-8">
            <LoadingIndicator
              layout="stacked"
              text="Loading escalation settings..."
              spinnerProps={{ size: 'md' }}
            />
          </div>
        }>
          <EscalationManagerSettings />
        </Suspense>
      ),
    },
  ];

  return (
    <div className="container mx-auto p-6">
      <div className="mb-6">
        <h1 className="text-2xl font-semibold">{t('pages.titles.slaSettings')}</h1>
        <p className="text-gray-600 text-sm mt-1">
          Configure service level agreement policies, business hours, and pause rules
        </p>
      </div>
      <CustomTabs
        tabs={tabs}
        value={currentTab}
        onTabChange={handleTabChange}
        idPrefix="sla-settings"
      />
    </div>
  );
}
