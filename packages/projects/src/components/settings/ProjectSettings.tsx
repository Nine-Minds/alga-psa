'use client';

import React, { useState, useEffect } from 'react';
import { useSearchParams } from 'next/navigation';
import CustomTabs from '@alga-psa/ui/components/CustomTabs';
import { useTabCrumb } from '@alga-psa/ui/components/RecordCrumb';
import NumberingSettings from '@alga-psa/reference-data/components/settings/NumberingSettings';
import { TenantProjectTaskStatusSettings } from './projects/TenantProjectTaskStatusSettings';
import { ProjectStatusSettings } from './projects/ProjectStatusSettings';
import TaskPrioritySettings from './projects/TaskPrioritySettings';
import { useTranslation } from 'react-i18next';

const DEFAULT_TAB = 'project-numbering';

interface ProjectSettingsProps {
  /** The list of external systems; the host brings it because tickets use the same one. */
  externalSystemsTab?: React.ReactNode;
}

const ProjectSettings = ({ externalSystemsTab }: ProjectSettingsProps): React.JSX.Element => {
  const { t } = useTranslation('features/projects');
  const searchParams = useSearchParams();
  const sectionParam = searchParams?.get('section');

  // Determine initial active tab based on URL parameter
  const [activeTab, setActiveTab] = useState<string>(() => {
    return sectionParam?.toLowerCase() || DEFAULT_TAB;
  });

  // Follow the URL when it changes (back/forward, deep links). A click sets the
  // tab first and the router reports the new URL later, so this must not run on
  // tab changes: it would put the old tab back and load both tabs again.
  useEffect(() => {
    const targetTab = sectionParam?.toLowerCase() || DEFAULT_TAB;
    setActiveTab((currentTab) => (currentTab === targetTab ? currentTab : targetTab));
  }, [sectionParam]);

  const tabs = [
    {
      id: 'project-numbering',
      label: t('settings.page.tabs.projectNumbering', 'Project numbering'),
      content: <NumberingSettings entityType="PROJECT" />
    },
    {
      id: 'project-statuses',
      label: t('settings.page.tabs.projectStatuses', 'Project statuses'),
      content: <ProjectStatusSettings />
    },
    {
      id: 'task-statuses',
      label: t('settings.page.tabs.taskStatuses', 'Task statuses'),
      content: <TenantProjectTaskStatusSettings />
    },
    {
      id: 'task-priorities',
      label: t('settings.page.tabs.taskPriorities', 'Task priorities'),
      content: <TaskPrioritySettings />
    },
    ...(externalSystemsTab ? [{
      id: 'external-systems',
      label: t('settings.page.tabs.externalSystems', 'External systems'),
      content: externalSystemsTab
    }] : [])
  ];
  useTabCrumb(tabs.find((tab) => tab.id === activeTab)?.label);

  const updateURL = (tabId: string) => {
    // Build new URL with tab and section parameters
    const currentSearchParams = new URLSearchParams(window.location.search);

    if (tabId !== DEFAULT_TAB) {
      currentSearchParams.set('section', tabId);
    } else {
      currentSearchParams.delete('section');
    }

    // Stay on this route's path: server actions post to the current URL.
    const query = currentSearchParams.toString();
    const newUrl = query
      ? `${window.location.pathname}?${query}`
      : window.location.pathname;

    window.history.pushState({}, '', newUrl);
  };

  return (
    <CustomTabs
      tabs={tabs}
      defaultTab={activeTab}
      onTabChange={(tab) => {
        setActiveTab(tab);
        updateURL(tab);
      }}
    />
  );
};

export default ProjectSettings;
