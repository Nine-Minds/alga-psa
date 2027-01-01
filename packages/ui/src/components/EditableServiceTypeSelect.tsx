'use client';

import React, { useState, useEffect } from 'react';
import { Button } from './Button';
import { CreateButton } from './CreateButton';
import { Input } from './Input';
import { Label } from './Label';
import { Pencil, Trash2, Check, X } from 'lucide-react';
import * as Select from '@radix-ui/react-select';
import { ChevronDown } from 'lucide-react';
import { ConfirmationDialog } from './ConfirmationDialog';
import { useTranslation } from '../lib/i18n/client';

interface ServiceType {
  id: string;
  name: string;
  is_standard?: boolean;
}

interface EditableServiceTypeSelectProps {
  value: string;
  onChange: (value: string) => void;
  serviceTypes: ServiceType[];
  onCreateType: (name: string) => Promise<void>;
  onUpdateType: (id: string, name: string) => Promise<void>;
  onDeleteType: (id: string) => Promise<void>;
  className?: string;
  placeholder?: string;
  disabled?: boolean;
  label?: string;
}

export function EditableServiceTypeSelect({
  value,
  onChange,
  serviceTypes,
  onCreateType,
  onUpdateType,
  onDeleteType,
  className = '',
  placeholder,
  disabled = false,
  label,
}: EditableServiceTypeSelectProps) {
  const { t } = useTranslation('common');
  const resolvedPlaceholder = placeholder ?? t('serviceTypeSelect.placeholder');
  const [isOpen, setIsOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingName, setEditingName] = useState('');
  const [isAdding, setIsAdding] = useState(false);
  const [newTypeName, setNewTypeName] = useState('');
  const [isSaving, setIsSaving] = useState(false);
  const [pendingDeleteId, setPendingDeleteId] = useState<string | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [isDeleting, setIsDeleting] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);

  const selectedType = serviceTypes.find(t => t.id === value);

  const handleStartEdit = (id: string, currentName: string) => {
    setEditingId(id);
    setEditingName(currentName);
  };

  const handleCancelEdit = () => {
    setEditingId(null);
    setEditingName('');
  };

  const handleSaveEdit = async () => {
    if (!editingId || !editingName.trim()) return;

    setIsSaving(true);
    try {
      await onUpdateType(editingId, editingName.trim());
      setEditingId(null);
      setEditingName('');
    } catch (error) {
      console.error('Error updating service type:', error);
    } finally {
      setIsSaving(false);
    }
  };

  const handleRequestDelete = (id: string) => {
    setDeleteError(null);
    setPendingDeleteId(id);
    // Close the Radix Select so the confirmation dialog owns focus cleanly.
    setIsOpen(false);
  };

  const handleCancelDelete = () => {
    setPendingDeleteId(null);
    setDeleteError(null);
  };

  const handleConfirmDelete = async () => {
    // After an "in use" error the confirm button becomes a Close action.
    if (deleteError) {
      handleCancelDelete();
      return;
    }
    if (!pendingDeleteId) return;

    setIsDeleting(true);
    try {
      await onDeleteType(pendingDeleteId);
      // If the deleted type was selected, clear the selection
      if (value === pendingDeleteId) {
        onChange('');
      }
      setPendingDeleteId(null);
    } catch (error) {
      console.error('Error deleting service type:', error);
      setDeleteError(t('serviceTypeSelect.errors.delete'));
    } finally {
      setIsDeleting(false);
    }
  };

  const handleStartAdd = () => {
    setIsAdding(true);
    setNewTypeName('');
    setCreateError(null);
  };

  const handleCancelAdd = () => {
    setIsAdding(false);
    setNewTypeName('');
    setCreateError(null);
  };

  const handleSaveAdd = async () => {
    if (!newTypeName.trim()) return;

    setIsSaving(true);
    setCreateError(null);
    try {
      await onCreateType(newTypeName.trim());
      setIsAdding(false);
      setNewTypeName('');
    } catch (error) {
      console.error('Error creating service type:', error);
      setCreateError(t('serviceTypeSelect.errors.create'));
    } finally {
      setIsSaving(false);
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent, action: 'edit' | 'add') => {
    if (e.key === 'Enter') {
      e.preventDefault();
      if (action === 'edit') {
        handleSaveEdit();
      } else {
        handleSaveAdd();
      }
    } else if (e.key === 'Escape') {
      e.preventDefault();
      if (action === 'edit') {
        handleCancelEdit();
      } else {
        handleCancelAdd();
      }
    }
  };

  return (
    <div className={className}>
      {label && (
        <Label className="block text-sm font-medium text-[rgb(var(--color-text-700))] mb-1">
          {label}
        </Label>
      )}
      <Select.Root
        value={value}
        onValueChange={onChange}
        disabled={disabled}
        open={isOpen}
        onOpenChange={setIsOpen}
      >
        <Select.Trigger
          className="inline-flex items-center justify-between w-full h-control px-3 text-sm bg-card border border-[rgb(var(--color-border-300))] rounded-md shadow-sm hover:bg-muted focus:outline-none disabled:bg-muted disabled:cursor-not-allowed"
          disabled={disabled}
        >
          <Select.Value placeholder={resolvedPlaceholder}>
            {selectedType?.name || resolvedPlaceholder}
          </Select.Value>
          <Select.Icon>
            <ChevronDown className="h-4 w-4" />
          </Select.Icon>
        </Select.Trigger>

        <Select.Portal>
          <Select.Content
            className="bg-card rounded-md shadow-lg border border-[rgb(var(--color-border-200))] z-50"
            position="popper"
            sideOffset={5}
          >
            <div
              className="max-h-60 overflow-y-auto p-1"
              onWheel={(e) => {
                e.stopPropagation();
              }}
            >
              {serviceTypes.map((type) => (
                <div key={type.id}>
                  {editingId === type.id ? (
                    // Editing mode
                    <div className="flex items-center gap-1 px-2 py-1">
                      <Input
                        value={editingName}
                        onChange={(e) => setEditingName(e.target.value)}
                        onKeyDown={(e) => handleKeyDown(e, 'edit')}
                        className="flex-1 text-sm"
                        autoFocus
                        disabled={isSaving}
                      />
                      <Button
                        id={`save-edit-service-type-${type.id}`}
                        variant="ghost"
                        size="sm"
                        className="h-control w-control p-0"
                        onClick={handleSaveEdit}
                        disabled={isSaving || !editingName.trim()}
                      >
                        <Check className="h-4 w-4 text-success" />
                      </Button>
                      <Button
                        id={`cancel-edit-service-type-${type.id}`}
                        variant="ghost"
                        size="sm"
                        className="h-control w-control p-0"
                        onClick={handleCancelEdit}
                        disabled={isSaving}
                      >
                        <X className="h-4 w-4 text-destructive" />
                      </Button>
                    </div>
                  ) : (
                    // Display mode with select and action buttons
                    <div className="flex items-center justify-between group">
                      <Select.Item
                        value={type.id}
                        className="flex-1 relative flex items-center px-8 py-2 text-sm outline-none cursor-pointer select-none hover:bg-muted data-[highlighted]:bg-muted"
                      >
                        <Select.ItemText>{type.name}</Select.ItemText>
                      </Select.Item>
                      <div className="flex items-center gap-1 pr-2 opacity-0 group-hover:opacity-100 transition-opacity">
                        <Button
                          id={`start-edit-service-type-${type.id}`}
                          variant="ghost"
                          size="sm"
                          className="h-6 w-6 p-0"
                          onClick={(e) => {
                            e.stopPropagation();
                            handleStartEdit(type.id, type.name);
                          }}
                          disabled={isSaving}
                        >
                          <Pencil className="h-3 w-3 text-muted-foreground" />
                        </Button>
                        <Button
                          id={`delete-service-type-${type.id}`}
                          variant="ghost"
                          size="sm"
                          className="h-6 w-6 p-0"
                          onClick={(e) => {
                            e.stopPropagation();
                            handleRequestDelete(type.id);
                          }}
                          disabled={isSaving}
                        >
                          <Trash2 className="h-3 w-3 text-destructive" />
                        </Button>
                      </div>
                    </div>
                  )}
                </div>
              ))}

              {/* Separator before add button */}
              {serviceTypes.length > 0 && (
                <Select.Separator className="h-px bg-[rgb(var(--color-border-200))] my-1" />
              )}

              {/* Add new service type */}
              {isAdding ? (
                <div className="px-2 py-1">
                  <div className="flex items-center gap-1">
                  <Input
                    value={newTypeName}
                    onChange={(e) => {
                      setNewTypeName(e.target.value);
                      setCreateError(null);
                    }}
                    onKeyDown={(e) => handleKeyDown(e, 'add')}
                    className="flex-1 text-sm"
                    placeholder={t('serviceTypeSelect.newNamePlaceholder')}
                    autoFocus
                    disabled={isSaving}
                  />
                  <Button
                    id="save-new-service-type-button"
                    variant="ghost"
                    size="sm"
                    className="h-control w-control p-0"
                    onClick={handleSaveAdd}
                    disabled={isSaving || !newTypeName.trim()}
                  >
                    <Check className="h-4 w-4 text-success" />
                  </Button>
                  <Button
                    id="cancel-new-service-type-button"
                    variant="ghost"
                    size="sm"
                    className="h-control w-control p-0"
                    onClick={handleCancelAdd}
                    disabled={isSaving}
                  >
                    <X className="h-4 w-4 text-destructive" />
                  </Button>
                  </div>
                  {createError && (
                    <p className="mt-1 text-xs text-destructive">{createError}</p>
                  )}
                </div>
              ) : (
                <CreateButton
                  id="service-type-select-add-new-btn"
                  variant="ghost"
                  size="sm"
                  className="w-full justify-start rounded-none px-8 text-primary-600"
                  onClick={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    handleStartAdd();
                  }}
                  disabled={isSaving}
                  label={t('serviceTypeSelect.addNew')}
                />
              )}
            </div>
          </Select.Content>
        </Select.Portal>
      </Select.Root>

      <ConfirmationDialog
        id="delete-service-type-confirmation"
        isOpen={pendingDeleteId !== null}
        onClose={handleCancelDelete}
        onConfirm={handleConfirmDelete}
        title={t('serviceTypeSelect.deleteTitle')}
        message={deleteError ?? t('serviceTypeSelect.deleteConfirm')}
        confirmLabel={deleteError ? t('actions.close') : t('actions.delete')}
        cancelLabel={t('actions.cancel')}
        isConfirming={isDeleting}
      />
    </div>
  );
}
