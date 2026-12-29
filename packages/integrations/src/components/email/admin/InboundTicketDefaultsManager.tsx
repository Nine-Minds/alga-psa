'use client';

import React, { useState, useEffect } from 'react';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { SettingsRow, SettingsSection, SettingsSections, SettingsFact, SettingsFacts } from '@alga-psa/ui/components/SettingsSection';
import { Button } from '@alga-psa/ui/components/Button';
import { CreateButton } from '@alga-psa/ui/components/CreateButton';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import LoadingIndicator from '@alga-psa/ui/components/LoadingIndicator';
import { Badge } from '@alga-psa/ui/components/Badge';
import { Settings, Trash2, Edit, CheckCircle, XCircle } from 'lucide-react';
import { InboundTicketDefaultsForm } from '../forms/InboundTicketDefaultsForm';
import { 
  getInboundTicketDefaults, 
  deleteInboundTicketDefaults 
} from '@alga-psa/integrations/actions';
import type { InboundTicketDefaults, TicketFieldOptions } from '@alga-psa/types';
import { getTicketFieldOptions } from '@alga-psa/integrations/actions';
import { MoreVertical } from 'lucide-react';
import { 
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator
} from '@alga-psa/ui/components/DropdownMenu';
import {
  getErrorMessage,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';

export interface InboundTicketDefaultsManagerProps {
  onDefaultsChange?: () => void;
}

const isReturnedActionError = (value: unknown) =>
  isActionMessageError(value) || isActionPermissionError(value);

export function InboundTicketDefaultsManager({ onDefaultsChange }: InboundTicketDefaultsManagerProps) {
  const { t } = useTranslation('msp/admin');
  const [defaults, setDefaults] = useState<InboundTicketDefaults[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [showForm, setShowForm] = useState(false);
  const [editingDefaults, setEditingDefaults] = useState<InboundTicketDefaults | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);
  // Rows whose stored priority is not one its board offers (R3): emails they match get the
  // board's default priority, so the row is badged until an admin picks a fitting one.
  const [priorityMismatchIds, setPriorityMismatchIds] = useState<string[]>([]);
  const [fieldOptions, setFieldOptions] = useState<TicketFieldOptions>({
    boards: [],
    statuses: [],
    priorities: [],
    categories: [],
    users: [],
    locations: []
  });

  useEffect(() => {
    loadDefaults();
  }, []);

  useEffect(() => {
    // Load option names for display mapping
    const loadOptions = async () => {
      try {
        const data = await getTicketFieldOptions();
        if (isReturnedActionError(data)) {
          setError(getErrorMessage(data));
          return;
        }
        setFieldOptions(data.options);
      } catch (err) {
        // Keep options empty on failure; UI will fall back to IDs
      }
    };
    loadOptions();
  }, []);

  const loadDefaults = async () => {
    try {
      setLoading(true);
      setError(null);
      
      const data = await getInboundTicketDefaults();
      if (data.error) {
        setError(data.error);
      }
      setDefaults(data.defaults || []);
      setPriorityMismatchIds(data.priorityMismatchIds || []);
    } catch (err: any) {
      console.error('Failed to load inbound ticket defaults:', err);
      setError(t('inboundDefaults.errors.load', { defaultValue: 'Failed to load ticket defaults' }));
    } finally {
      setLoading(false);
    }
  };

  const handleDefaultsCreated = (newDefaults: InboundTicketDefaults) => {
    setDefaults(prev => [newDefaults, ...prev]);
    setShowForm(false);
    onDefaultsChange?.();
  };

  const handleDefaultsUpdated = (updatedDefaults: InboundTicketDefaults) => {
    setDefaults(prev => prev.map(d => d.id === updatedDefaults.id ? updatedDefaults : d));
    setEditingDefaults(null);
    onDefaultsChange?.();
  };

  const handleEdit = (defaults: InboundTicketDefaults) => {
    setEditingDefaults(defaults);
    setShowForm(false);
  };

  const handleDelete = async (id: string) => {
    try {
      setDeleting(id);
      setError(null);
      
      const result = await deleteInboundTicketDefaults(id);
      if (isReturnedActionError(result)) {
        setError(getErrorMessage(result));
        return;
      }
      setDefaults(prev => prev.filter(d => d.id !== id));
      onDefaultsChange?.();
    } catch (err: any) {
      setError(getErrorMessage(err) || t('inboundDefaults.errors.delete', { defaultValue: 'Failed to delete ticket defaults' }));
    } finally {
      setDeleting(null);
    }
  };

  const nameById = (list: { id: string; name: string }[], id?: string | null): string => {
    if (!id) return t('inboundDefaults.fallbacks.notSet', { defaultValue: 'Not set' });
    const found = list.find(x => String(x.id) === String(id));
    return found?.name || id;
  };

  const userNameById = (id?: string | null): string => {
    if (!id) return t('inboundDefaults.fallbacks.system', { defaultValue: 'System' });
    const u = fieldOptions.users.find(x => String(x.id) === String(id));
    return u ? (u.name || u.username || id) : id;
  };

  const handleCancel = () => {
    setShowForm(false);
    setEditingDefaults(null);
  };

  if (loading) {
    return (
      <LoadingIndicator className="py-8" layout="stacked" text={t('inboundDefaults.loading', { defaultValue: 'Loading ticket defaults...' })} spinnerProps={{ size: 'md' }} />
    );
  }

  return (
    <SettingsSections>
      <SettingsSection
        title={t('inboundDefaults.header.title', { defaultValue: 'Inbound ticket defaults' })}
        description={t('inboundDefaults.header.description', {
          defaultValue: 'Configure default values for tickets created from email processing'
        })}
      >
        {error && (
          <Alert variant="destructive">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}

        {defaults.length === 0 ? (
          <div className="rounded-md border border-border py-12 text-center">
            <Settings className="h-8 w-8 mx-auto text-muted-foreground mb-2" />
            <p className="text-muted-foreground">
              {t('inboundDefaults.empty.title', { defaultValue: 'No ticket defaults configured' })}
            </p>
            <p className="text-sm text-muted-foreground mt-1">
              {t('inboundDefaults.empty.description', {
                defaultValue: 'Create your first configuration to define default values for email-generated tickets'
              })}
            </p>
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-field">
            {defaults.map((defaultConfig) => (
              <div key={defaultConfig.id} className="rounded-md border border-border p-tile">
                <div className="flex items-start justify-between">
                  <div className="flex-1">
                    <div className="flex items-center gap-2 mb-2">
                      <h4 className="font-medium">{defaultConfig.display_name}</h4>
                      <Badge variant="secondary" className="text-xs">
                        {defaultConfig.short_name}
                      </Badge>
                      <Badge variant={defaultConfig.is_active ? "default" : "secondary"}>
                        {defaultConfig.is_active ? (
                          <>
                            <CheckCircle className="h-3 w-3 mr-1" />
                            {t('inboundDefaults.badges.active', { defaultValue: 'Active' })}
                          </>
                        ) : (
                          <>
                            <XCircle className="h-3 w-3 mr-1" />
                            {t('inboundDefaults.badges.inactive', { defaultValue: 'Inactive' })}
                          </>
                        )}
                      </Badge>
                      {priorityMismatchIds.includes(defaultConfig.id) && (
                        <Badge
                          id={`inbound-defaults-priority-mismatch-${defaultConfig.id}`}
                          variant="warning"
                        >
                          {t('inboundDefaults.badges.priorityNotOnBoard', {
                            defaultValue: 'Priority not on this board',
                          })}
                        </Badge>
                      )}
                    </div>

                    {defaultConfig.description && (
                      <p className="text-sm text-muted-foreground mb-3">
                        {defaultConfig.description}
                      </p>
                    )}

                    <SettingsFacts>
                      <SettingsFact label={t('inboundDefaults.fields.board', { defaultValue: 'Board:' })}>
                        {nameById(fieldOptions.boards, defaultConfig.board_id)}
                      </SettingsFact>
                      <SettingsFact label={t('inboundDefaults.fields.status', { defaultValue: 'Status:' })}>
                        {nameById(fieldOptions.statuses, defaultConfig.status_id)}
                      </SettingsFact>
                      <SettingsFact label={t('inboundDefaults.fields.priority', { defaultValue: 'Priority:' })}>
                        {nameById(fieldOptions.priorities, defaultConfig.priority_id)}
                      </SettingsFact>
                      <SettingsFact label={t('inboundDefaults.fields.enteredBy', { defaultValue: 'Entered by:' })}>
                        {userNameById(defaultConfig.entered_by)}
                      </SettingsFact>
                    </SettingsFacts>
                  </div>

                  <div className="ml-4">
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <Button id={`defaults-menu-${defaultConfig.id}`} variant="outline" size="sm">
                          <MoreVertical className="h-4 w-4" />
                        </Button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end">
                        <DropdownMenuItem
                          id={`defaults-menu-edit-${defaultConfig.id}`}
                          onClick={() => handleEdit(defaultConfig)}
                          disabled={showForm || !!editingDefaults || deleting === defaultConfig.id}
                        >
                          {t('inboundDefaults.menu.edit', { defaultValue: 'Edit' })}
                        </DropdownMenuItem>
                        <DropdownMenuSeparator />
                        <DropdownMenuItem
                          id={`defaults-menu-delete-${defaultConfig.id}`}
                          onClick={() => handleDelete(defaultConfig.id)}
                          disabled={showForm || !!editingDefaults || deleting === defaultConfig.id}
                          className="text-red-600 focus:text-red-700"
                        >
                          {deleting === defaultConfig.id
                            ? t('inboundDefaults.menu.deleting', { defaultValue: 'Deleting…' })
                            : t('inboundDefaults.menu.delete', { defaultValue: 'Delete' })}
                        </DropdownMenuItem>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}

        <SettingsRow>
          <CreateButton
            id="add-defaults-button"
            onClick={() => setShowForm(true)}
            disabled={showForm || !!editingDefaults}
            label={t('inboundDefaults.actions.addDefaults', { defaultValue: 'New defaults' })}
          />
        </SettingsRow>
      </SettingsSection>

      {(showForm || editingDefaults) && (
        <SettingsSection
          title={editingDefaults
            ? t('inboundDefaults.form.editTitle', { defaultValue: 'Edit ticket defaults' })
            : t('inboundDefaults.form.createTitle', { defaultValue: 'Create ticket defaults' })}
          description={t('inboundDefaults.form.description', {
            defaultValue: 'Configure the default values that will be applied to tickets created from email processing'
          })}
        >
          <InboundTicketDefaultsForm
            defaults={editingDefaults}
            onSuccess={editingDefaults ? handleDefaultsUpdated : handleDefaultsCreated}
            onCancel={handleCancel}
          />
        </SettingsSection>
      )}

      <SettingsSection title={t('inboundDefaults.help.title', { defaultValue: 'How it works' })}>
        <div className="space-y-label text-sm text-muted-foreground">
          <p>{t('inboundDefaults.help.items.providerReference', { defaultValue: '• Each email provider can reference one ticket defaults configuration' })}</p>
          <p>{t('inboundDefaults.help.items.requiredValues', { defaultValue: '• When an email creates a ticket, these defaults provide required field values' })}</p>
          <p>{t('inboundDefaults.help.items.systemCreator', { defaultValue: '• System-generated tickets will show "System" as the creator when entered_by is null' })}</p>
          <p>{t('inboundDefaults.help.items.scenarios', { defaultValue: '• You can create different defaults for different email scenarios (support, billing, etc.)' })}</p>
        </div>
      </SettingsSection>
    </SettingsSections>
  );
}
