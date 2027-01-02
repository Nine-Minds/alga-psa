'use client';

import React from 'react';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { ITaskType } from '@alga-psa/types';
import { useTranslation } from 'react-i18next';
import { useTaskTypeLabel } from '../lib/useTaskTypeLabel';
import { ClipboardList, Bug, Sparkles, TrendingUp, Flag, BookOpen, GitBranch } from 'lucide-react';

interface TaskTypeSelectorProps {
  value: string;
  taskTypes: ITaskType[];
  onChange: (typeKey: string) => void;
  disabled?: boolean;
}

const taskTypeIcons: Record<string, React.ComponentType<any>> = {
  task: ClipboardList,
  bug: Bug,
  feature: Sparkles,
  improvement: TrendingUp,
  epic: Flag,
  story: BookOpen
};

export const TaskTypeSelector: React.FC<TaskTypeSelectorProps> = ({
  value,
  taskTypes,
  onChange,
  disabled = false
}) => {
  const { t } = useTranslation(['features/projects', 'common']);
  const taskTypeLabel = useTaskTypeLabel();
  const options = taskTypes.map(type => {
    const Icon = taskTypeIcons[type.type_key] || ClipboardList;
    return {
      value: type.type_key,
      // Inline icon + raw text so the consuming select's `truncate` span can
      // ellipsize the name directly (a nested flex won't shrink/truncate).
      label: (
        <>
          <Icon
            className="inline-block w-4 h-4 mr-toolbar align-middle shrink-0"
            style={{ color: type.color || '#6B7280' }}
          />
          {taskTypeLabel(type)}
        </>
      )
    };
  });

  return (
    <CustomSelect
      value={value}
      onValueChange={onChange}
      disabled={disabled}
      placeholder={t('taskTypeSelect.placeholder', 'Select task type')}
      options={options}
    />
  );
};