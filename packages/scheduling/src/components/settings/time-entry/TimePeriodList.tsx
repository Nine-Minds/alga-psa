'use client';

import React, { useState, useEffect } from 'react';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { SettingsRow, SettingsSection } from '@alga-psa/ui/components/SettingsSection';
import { Button } from '@alga-psa/ui/components/Button';
import { CreateButton } from '@alga-psa/ui/components/CreateButton';
import { ITimePeriodSettings, ITimePeriodView } from '@alga-psa/types';
import TimePeriodForm from './TimePeriodForm';
import { getTimePeriodSettings, fetchAllTimePeriods } from '@alga-psa/scheduling/actions/timePeriodsActions';
import { MoreVertical } from 'lucide-react';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import { ColumnDefinition } from '@alga-psa/types';
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
} from '@alga-psa/ui/components/DropdownMenu';
import LoadingIndicator from '@alga-psa/ui/components/LoadingIndicator';
import { formatPeriodLastDay } from '../../../lib/timePeriodDisplay';
import { getErrorMessage, isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import type { TimePeriodPermissions } from './useTimePeriodPermissions';

interface TimePeriodListProps {
  /** `time_period` permissions of the viewer; without create/update/delete the list is read-only. */
  permissions: TimePeriodPermissions;
}

const TimePeriodList: React.FC<TimePeriodListProps> = ({ permissions }) => {
  const { t } = useTranslation(['msp/settings', 'common']);
  const canEdit = permissions.update || permissions.delete;
  const [isFormOpen, setIsFormOpen] = useState<boolean>(false);
  const [timePeriods, setTimePeriods] = useState<ITimePeriodView[]>([]);
  const [settings, setSettings] = useState<ITimePeriodSettings[] | null>(null);
  const [selectedPeriod, setSelectedPeriod] = useState<ITimePeriodView | null>(null);
  const [mode, setMode] = useState<'create' | 'edit'>('create');
  const [currentPage, setCurrentPage] = useState<number>(1);
  const [pageSize, setPageSize] = useState<number>(10);
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const handleTimePeriodCreated = (newPeriod: ITimePeriodView) => {
    if (mode === 'edit') {
      setTimePeriods(timePeriods.map((p):ITimePeriodView =>
        p.period_id === newPeriod.period_id ? newPeriod : p
      ));
    } else {
      setTimePeriods([...timePeriods, newPeriod]);
    }
  };

  const handleTimePeriodDeleted = () => {
    if (selectedPeriod) {
      setTimePeriods(timePeriods.filter(p => p.period_id !== selectedPeriod.period_id));
    }
  };

  const handleEdit = (period: ITimePeriodView) => {
    setSelectedPeriod(period);
    setMode('edit');
    setIsFormOpen(true);
  };

  const handleClose = () => {
    setIsFormOpen(false);
    setSelectedPeriod(null);
    setMode('create');
  };

  const handleRowClick = (period: ITimePeriodView) => {
    handleEdit(period);
  };

  const handlePageChange = (page: number) => {
    setCurrentPage(page);
  };

  // Handle page size change - reset to page 1
  const handlePageSizeChange = (newPageSize: number) => {
    setPageSize(newPageSize);
    setCurrentPage(1);
  };

  useEffect(() => {
    async function fetchData() {
      try {
        const [timePeriodSettings, allTimePeriods] = await Promise.all([
          getTimePeriodSettings(),
          fetchAllTimePeriods()
        ]);
        if (isActionMessageError(timePeriodSettings) || isActionPermissionError(timePeriodSettings)) {
          setLoadError(getErrorMessage(timePeriodSettings));
          setSettings(null);
          setTimePeriods([]);
          return;
        }
        if (isActionMessageError(allTimePeriods) || isActionPermissionError(allTimePeriods)) {
          setLoadError(getErrorMessage(allTimePeriods));
          setSettings(timePeriodSettings);
          setTimePeriods([]);
          return;
        }
        setSettings(timePeriodSettings);
        setTimePeriods(allTimePeriods);
        setLoadError(null);
      } catch (error) {
        console.error('Error fetching time period data:', error);
        setLoadError(t('timeEntry.periods.errors.load'));
      } finally {
        setIsLoading(false);
      }
    }
    fetchData();
  }, []);

  // Define column definitions for the DataTable
  const columns: ColumnDefinition<ITimePeriodView>[] = [
    {
      title: t('timeEntry.periods.columns.startDate'),
      dataIndex: 'start_date',
      kind: 'date',
      render: (value) => value.slice(0, 10)
    },
    {
      title: t('timeEntry.periods.columns.endDate'),
      dataIndex: 'end_date',
      kind: 'date',
      keep: 1,
      // Show the last inclusive day (end_date is exclusive - the day AFTER the period)
      render: (value) => formatPeriodLastDay(value)
    },
    ...(canEdit ? [{
      title: t('timeEntry.periods.columns.actions'),
      dataIndex: 'period_id' as const,
      kind: 'actions' as const,
      keep: 'always' as const,
      render: (_: unknown, record: ITimePeriodView) => (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              id={`time-period-actions-menu-${record.period_id}`}
              variant="ghost"
              className="h-8 w-8 p-0"
              onClick={(e) => e.stopPropagation()}
            >
              <span className="sr-only">{t('timeEntry.periods.openMenu')}</span>
              <MoreVertical className="h-4 w-4" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem
              id={`edit-period-${record.period_id}`}
              onClick={(e) => {
                e.stopPropagation();
                handleEdit(record);
              }}
            >
              {t('common:actions.edit')}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      ),
    }] : []),
  ];

  if (isLoading) {
    return (
      <div className="flex items-center justify-center py-8">
        <LoadingIndicator 
          layout="stacked" 
          text={t('timeEntry.periods.loading')}
          spinnerProps={{ size: 'md' }}
        />
      </div>
    );
  }

  return (
    <SettingsSection title={t('timeEntry.periods.title')} description={t('timeEntry.periods.description')}>
      {loadError && (
        <Alert variant="destructive">
          <AlertDescription>{loadError}</AlertDescription>
        </Alert>
      )}
      <DataTable
        id="settings-time-periods-table"
        data={timePeriods}
        columns={columns}
        onRowClick={canEdit ? handleRowClick : undefined}
        pagination={true}
        currentPage={currentPage}
        onPageChange={handlePageChange}
        pageSize={pageSize}
        onItemsPerPageChange={handlePageSizeChange}
      />
      {permissions.create && (
        <SettingsRow>
          <CreateButton
            id="create-time-period-button"
            onClick={() => {
              setMode('create');
              setSelectedPeriod(null);
              setIsFormOpen(true);
            }}
            label={t('timeEntry.periods.create')}
          />
        </SettingsRow>
      )}
      <TimePeriodForm
        isOpen={isFormOpen}
        onClose={handleClose}
        onTimePeriodCreated={handleTimePeriodCreated}
        onTimePeriodDeleted={handleTimePeriodDeleted}
        settings={settings}
        existingTimePeriods={timePeriods}
        selectedPeriod={selectedPeriod}
        mode={mode}
        permissions={permissions}
      />
    </SettingsSection>
  );
};

export default TimePeriodList;
