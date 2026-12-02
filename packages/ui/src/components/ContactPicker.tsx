'use client';

import React, { useState, useEffect, useMemo, useRef } from 'react';
import { createPortal } from 'react-dom';
import { FocusScope } from '@radix-ui/react-focus-scope';
import { RemoveScroll } from 'react-remove-scroll';
import { Input } from './Input';
import { Button } from './Button';
import { ChevronDown, Plus, Search, Users } from 'lucide-react';
import ContactAvatar from './ContactAvatar';
import { EntityTagBadges } from './EntityChip';
import type { IContact, IContactGroup } from '@alga-psa/types';
import { useTranslation } from '../lib/i18n/client';
import { ReflectionContainer } from '../ui-reflection/ReflectionContainer';
import { useAutomationIdAndRegister } from '../ui-reflection/useAutomationIdAndRegister';
import { AutomationProps, ButtonComponent, FormFieldComponent } from '../ui-reflection/types';
import { withDataAutomationId } from '../ui-reflection/withDataAutomationId';

/**
 * Where the person works, as secondary text beside the tag badges. A remote worker with no links
 * reads "Remote" (translated by the caller); a contact with neither reads as nothing rather than
 * borrowing the client's default location, which is what the dispatcher is about to decide for
 * themselves.
 */
function contactLocationHint(
  contact: IContact,
  remoteLabel: string,
): string | null {
  const locations = contact.locations ?? [];
  const primary = locations.find((location) => location.is_primary)
    ?? (locations.length === 1 ? locations[0] : null)
    ?? contact.primaryLocation
    ?? null;
  const name = primary?.location_name?.trim();
  if (name) return locations.length > 1 ? `${name} +${locations.length - 1}` : name;
  return contact.work_arrangement === 'remote' ? remoteLabel : null;
}

interface ContactPickerProps {
  id?: string;
  contacts: IContact[];
  value: string;
  onValueChange: (value: string) => void;
  clientId?: string;
  label?: string;
  placeholder?: string;
  disabled?: boolean;
  className?: string;
  buttonWidth?: 'fit' | 'full';
  size?: 'sm' | 'lg';
  labelStyle?: 'bold' | 'medium' | 'normal' | 'none';
  modal?: boolean;
  onAddNew?: () => void;
  /**
   * Contact groups offered under a "Groups" section below the contacts, in the
   * same shape the teams section takes in `MultiUserAndTeamPicker`. Group
   * selection is a separate value from the contact (`onContactGroupChange`)
   * because a ticket keeps one requester contact and carries the group as an
   * additional recipient audience, so the caller owns how the two combine.
   * Callers pass only the active groups for the picked client; the same
   * `clientId` filter applies here as a guard.
   */
  groups?: IContactGroup[];
  contactGroupId?: string | null;
  onContactGroupChange?: (groupId: string | null) => void;
}

interface ContactOptionButtonProps {
  id: string;
  label: string;
  selected: boolean;
  onSelect: () => void;
  className?: string;
  children: React.ReactNode;
}

const ContactOptionButton: React.FC<ContactOptionButtonProps> = ({
  id,
  label,
  selected,
  onSelect,
  className,
  children,
}) => {
  const { automationIdProps } = useAutomationIdAndRegister<ButtonComponent>({
    type: 'button',
    id,
    label,
  });

  return (
    <button
      {...automationIdProps}
      type="button"
      role="option"
      aria-selected={selected}
      data-automation-type="button"
      className={className}
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        onSelect();
      }}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          event.stopPropagation();
          onSelect();
        }
      }}
    >
      {children}
    </button>
  );
};

export const ContactPicker = ({
  id,
  contacts,
  value,
  onValueChange,
  clientId,
  label = 'Contact',
  placeholder = 'Select Contact',
  disabled = false,
  className = '',
  buttonWidth = 'full',
  modal = true,
  onAddNew,
  groups,
  contactGroupId,
  onContactGroupChange,
  "data-automation-type": dataAutomationType = 'picker',
}: ContactPickerProps & AutomationProps) => {
  const { t } = useTranslation('common');
  const remoteLabel = t('pickers.contactRemoteLocation', { defaultValue: 'Remote' });
  const [isOpen, setIsOpen] = useState(false);
  const [searchTerm, setSearchTerm] = useState('');
  const dropdownRef = useRef<HTMLDivElement>(null);
  const dropdownContentRef = useRef<HTMLDivElement>(null);
  const [dropdownPosition, setDropdownPosition] = useState<'bottom' | 'top'>('bottom');
  const [dropdownCoords, setDropdownCoords] = useState({ top: 0, left: 0, width: 0 });
  const buttonRef = useRef<HTMLButtonElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);


  const selectedContact = useMemo(() =>
    contacts.find((c) => c.contact_name_id === value),
    [contacts, value]
  );


  const filteredContacts = useMemo(() => {
    let results = contacts;

    if (searchTerm) {
      const lowerSearchTerm = searchTerm.toLowerCase();
      results = results.filter(contact =>
        contact.full_name.toLowerCase().includes(lowerSearchTerm) ||
        (contact.email ?? '').toLowerCase().includes(lowerSearchTerm)
      );
    }

    if (clientId) {
      results = results.filter(contact => contact.client_id === clientId);
    }

    return results;
  }, [contacts, searchTerm, clientId]); // Removed internalFilterState from dependencies

  const selectedGroup = useMemo(() =>
    groups?.find((g) => g.group_id === contactGroupId) ?? null,
    [groups, contactGroupId]
  );

  const filteredGroups = useMemo(() => {
    if (!onContactGroupChange || !groups || groups.length === 0) return [];
    let results = groups.filter((group) => !group.is_inactive);
    if (searchTerm) {
      const lowerSearchTerm = searchTerm.toLowerCase();
      results = results.filter((group) => group.name.toLowerCase().includes(lowerSearchTerm));
    }
    if (clientId) {
      results = results.filter((group) => group.client_id === clientId);
    }
    // A selected group stays visible even when the search term hides it, so the
    // trigger and the list never disagree about what is chosen.
    if (selectedGroup && !results.some((g) => g.group_id === selectedGroup.group_id)) {
      results = [selectedGroup, ...results];
    }
    return results;
  }, [groups, searchTerm, clientId, contactGroupId, onContactGroupChange, selectedGroup]); // Removed internalFilterState from dependencies

  useEffect(() => {
    if (!isOpen) return;

    const handleClickOutside = (event: MouseEvent) => {
      const target = event.target as Node;
      if (
        buttonRef.current &&
        !buttonRef.current.contains(target) &&
        dropdownContentRef.current &&
        !dropdownContentRef.current.contains(target)
      ) {
        setIsOpen(false);
      }
    };

    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) return;

    const animationFrame = window.requestAnimationFrame(() => {
      searchInputRef.current?.focus();
    });

    return () => {
      window.cancelAnimationFrame(animationFrame);
    };
  }, [isOpen]);

  const updateDropdownPosition = () => {
    if (!buttonRef.current) return;

    const buttonRect = buttonRef.current.getBoundingClientRect();
    const viewportHeight = window.innerHeight;
    const spaceBelow = viewportHeight - buttonRect.bottom;
    const spaceAbove = buttonRect.top;

    const baseHeight = 40 + 40 + 16 + (onAddNew ? 49 : 0);
    const groupHeaderHeight = filteredGroups.length > 0 ? 24 : 0;
    const itemsHeight = (
      Math.min(filteredContacts.length, 5)
      + Math.min(filteredGroups.length, 3)
    ) * 36 + groupHeaderHeight;
    const estimatedDropdownHeight = baseHeight + itemsHeight + 10;

    // Determine vertical position
    const showAbove = spaceBelow < estimatedDropdownHeight && spaceAbove > spaceBelow && spaceAbove > 150;
    setDropdownPosition(showAbove ? 'top' : 'bottom');

    // Calculate dropdown width
    const dropdownWidth = Math.max(buttonRect.width, 250);

    // Calculate coordinates
    setDropdownCoords({
      top: showAbove ? buttonRect.top - estimatedDropdownHeight - 4 : buttonRect.bottom + 4,
      left: buttonRect.left,
      width: dropdownWidth
    });
  };

  useEffect(() => {
    if (isOpen) {
      updateDropdownPosition();

      window.addEventListener('scroll', updateDropdownPosition, true);
      window.addEventListener('resize', updateDropdownPosition);

      return () => {
        window.removeEventListener('scroll', updateDropdownPosition, true);
        window.removeEventListener('resize', updateDropdownPosition);
      };
    }
  }, [isOpen, filteredContacts.length, filteredGroups.length, onAddNew]);

  const toggleDropdown = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (!disabled) {
      const closing = isOpen;
      setIsOpen(!isOpen);
      if (closing) {
        setSearchTerm('');
      }
    }
  };

  const handleSelect = (contactId: string) => {
    onValueChange(contactId);
    setIsOpen(false);
  };

  const handleSelectGroup = (groupId: string) => {
    onContactGroupChange?.(groupId === contactGroupId ? null : groupId);
    setIsOpen(false);
  };

  const handleAddNew = (e: React.MouseEvent<HTMLButtonElement>) => {
    e.preventDefault();
    e.stopPropagation();
    setSearchTerm('');
    setIsOpen(false);
    onAddNew?.();
  };

  const dropdownContent = (
    <RemoveScroll allowPinchZoom>
      <FocusScope
        asChild
        loop
        trapped
        onMountAutoFocus={(event) => {
          event.preventDefault();
        }}
        onUnmountAutoFocus={(event) => {
          event.preventDefault();
          buttonRef.current?.focus();
        }}
      >
        <div
          ref={dropdownContentRef}
          className="fixed z-[9999] overflow-hidden bg-[rgb(var(--color-card))] rounded-md shadow-lg border border-[rgb(var(--color-border-200))] pointer-events-auto"
          style={{
            top: `${dropdownCoords.top}px`,
            left: `${dropdownCoords.left}px`,
            width: `${dropdownCoords.width}px`,
          }}
          onMouseDown={(e) => e.stopPropagation()}
          onClick={(e) => e.stopPropagation()}
          onPointerDown={(e) => e.stopPropagation()}
          onWheel={(e) => e.stopPropagation()}
          data-radix-popper-content-wrapper=""
        >
          {/* Search Input Container */}
          <div className="p-2 border-b border-[rgb(var(--color-border-200))]">
            <div className="relative">
              <Input
                ref={searchInputRef}
                id={`contact-picker-search-${label.replace(/\s+/g, '-').toLowerCase()}`}
                placeholder="Search contacts..."
                value={searchTerm}
                onChange={(e) => {
                  e.stopPropagation();
                  setSearchTerm(e.target.value);
                }}
                onClick={(e) => e.stopPropagation()}
                className="w-full px-3 py-2 pl-9 text-sm border border-[rgb(var(--color-border-200))] rounded-md focus:outline-none focus:ring-2 focus:ring-[rgb(var(--color-primary-500))] focus:border-transparent"
                autoComplete="off"
                autoFocus
              />
              <Search className="absolute left-2 top-2.5 h-4 w-4 text-gray-400" />
            </div>
          </div>
          <div
            className="overflow-y-auto"
            style={{ maxHeight: '200px', overscrollBehavior: 'contain' }}
            onWheel={(e) => e.stopPropagation()}
            role="listbox"
            id={`${id || 'contact-picker'}-listbox`}
            aria-label="Contacts"
          >
            {/* "None" Option */}
            <ContactOptionButton
              id={`${id || 'contact-picker'}-option-none`}
              label="None"
              selected={value === ''}
              onSelect={() => handleSelect('')}
              className="relative flex w-full items-center px-3 py-2 text-left text-sm rounded text-gray-700 cursor-pointer hover:bg-[rgb(var(--color-primary-500)/0.08)] focus:bg-[rgb(var(--color-primary-500)/0.08)] focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-500 focus-visible:ring-inset"
            >
              None
            </ContactOptionButton>

            {/* Contact List */}
            {filteredContacts.length === 0 ? (
              <div className="px-4 py-2 text-gray-500">No contacts found</div>
            ) : (
              filteredContacts.map((contact) => (
                <ContactOptionButton
                  key={contact.contact_name_id}
                  id={`${id || 'contact-picker'}-option-${contact.contact_name_id}`}
                  label={contact.email ? `${contact.full_name} (${contact.email})` : contact.full_name}
                  selected={contact.contact_name_id === value}
                  onSelect={() => handleSelect(contact.contact_name_id)}
                  className={`
                    relative flex w-full items-center justify-between px-3 py-2 text-left text-sm rounded cursor-pointer
                    hover:bg-[rgb(var(--color-primary-500)/0.08)] focus:bg-[rgb(var(--color-primary-500)/0.08)] focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-500 focus-visible:ring-inset
                    ${contact.is_inactive
                      ? 'text-gray-400 bg-[rgb(var(--color-border-100))]'
                      : contact.contact_name_id === value
                        ? 'bg-[rgb(var(--color-table-selected))] font-medium text-gray-900'
                        : 'text-gray-900'
                      }
                  `}
                >
                  <div className="flex items-center gap-2 flex-1">
                    <ContactAvatar
                      contactId={contact.contact_name_id}
                      contactName={contact.full_name}
                      avatarUrl={contact.avatarUrl || null}
                      size="sm"
                    />
                    <div className="flex-1">
                      <div className="flex items-center gap-2">
                        <span>{contact.full_name}</span>
                        <EntityTagBadges tags={contact.displayTags} maxBadges={2} />
                      </div>
                      <div className={`text-xs ${contact.is_inactive ? 'text-gray-400' : 'text-gray-500'}`}>
                        {contact.email}
                        {contactLocationHint(contact, remoteLabel) ? (
                          <span data-contact-location={contact.contact_name_id}> · {contactLocationHint(contact, remoteLabel)}</span>
                        ) : null}
                      </div>
                    </div>
                  </div>
                  {contact.is_inactive && <span className="text-xs text-gray-400">(Inactive)</span>}
                </ContactOptionButton>
              ))
            )}

            {/* Groups section: a separate audience from the requester contact, so
                selecting one never replaces the contact selection above. */}
            {filteredGroups.length > 0 && (
              <div className="px-3 pt-3 pb-1 text-xs uppercase text-[rgb(var(--color-text-500))] tracking-wide">
                {t('pickers.contactGroupsSection', { defaultValue: 'Groups' })}
              </div>
            )}
            {filteredGroups.map((group) => (
              <ContactOptionButton
                key={group.group_id}
                id={`${id || 'contact-picker'}-group-${group.group_id}`}
                label={`${group.name} (${group.member_count ?? group.members?.length ?? 0})`}
                selected={group.group_id === contactGroupId}
                onSelect={() => handleSelectGroup(group.group_id)}
                className={`
                  relative flex w-full items-center justify-between px-3 py-2 text-left text-sm rounded cursor-pointer
                  hover:bg-[rgb(var(--color-primary-500)/0.08)] focus:bg-[rgb(var(--color-primary-500)/0.08)] focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-500 focus-visible:ring-inset
                  ${group.group_id === contactGroupId
                    ? 'bg-[rgb(var(--color-table-selected))] font-medium text-[rgb(var(--color-text-900))]'
                    : 'text-[rgb(var(--color-text-900))]'
                  }
                `}
              >
                <div className="flex items-center gap-2 flex-1 min-w-0">
                  <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-[rgb(var(--color-primary-500)/0.12)] text-[rgb(var(--color-primary-700))]" aria-hidden="true">
                    <Users className="h-3.5 w-3.5" />
                  </span>
                  <div className="flex-1 min-w-0">
                    <div className="truncate">{group.name}</div>
                    <div className="text-xs text-[rgb(var(--color-text-500))] truncate">
                      {t('pickers.contactGroupMemberCount', {
                        count: group.member_count ?? group.members?.length ?? 0,
                        defaultValue: '{{count}} members',
                      })}
                    </div>
                  </div>
                </div>
              </ContactOptionButton>
            ))}
          </div>
          {onAddNew && (
            <>
              <div className="border-t border-[rgb(var(--color-border-200))]" />
              <Button
                id="contact-picker-add-new-btn"
                type="button"
                variant="ghost"
                size="sm"
                className="w-full justify-start gap-2 rounded-none text-primary"
                onClick={handleAddNew}
              >
                <Plus className="h-4 w-4" />
                {t('pickers.addNewContact', { defaultValue: 'Add new contact' })}
              </Button>
            </>
          )}
        </div>
      </FocusScope>
    </RemoveScroll>
  );


  const mappedOptions = useMemo(() => contacts.map((opt): { value: string; label: string } => ({
    value: opt.contact_name_id,
    label: opt.email ? `${opt.full_name} (${opt.email})` : opt.full_name
  })), [contacts]);

  const { automationIdProps: contactPickerProps, updateMetadata } = useAutomationIdAndRegister<FormFieldComponent>({
    type: 'formField',
    fieldType: 'select',
    id: `contact-picker-${label.replace(/\s+/g, '-').toLowerCase()}`,
    value: value || '',
    disabled: disabled,
    required: false,
    options: mappedOptions
  });

  const prevMetadataRef = useRef<{
    value: string;
    label: string;
    disabled: boolean;
    required: boolean;
    options: { value: string; label: string }[];
  } | null>(null);

  useEffect(() => {
    if (!updateMetadata) return;

    const newMetadata = {
      value: value || '',
      label: selectedContact?.full_name || placeholder,
      disabled: disabled,
      required: false,
      options: mappedOptions
    };

    const areOptionsEqual = (prev: { value: string; label: string }[] | undefined,
      curr: { value: string; label: string }[]) => {
      if (!prev) return false;
      if (prev.length !== curr.length) return false;

      const prevValues = new Set(prev.map((o): string => `${o.value}:${o.label}`));
      const currValues = new Set(curr.map((o): string => `${o.value}:${o.label}`));

      for (const value of prevValues) {
        if (!currValues.has(value)) return false;
      }
      return true;
    };

    const isMetadataEqual = () => {
      if (!prevMetadataRef.current) return false;

      const prev = prevMetadataRef.current;

      return prev.value === newMetadata.value &&
        prev.label === newMetadata.label &&
        prev.disabled === newMetadata.disabled &&
        prev.required === newMetadata.required &&
        areOptionsEqual(prev.options, newMetadata.options);
    };

    if (!isMetadataEqual()) {
      updateMetadata(newMetadata);
      prevMetadataRef.current = newMetadata;
    }
  }, [value, contacts, updateMetadata, selectedContact, placeholder, disabled]);

  return (
    <ReflectionContainer id={`contact-picker-container-${label.replace(/\s+/g, '-').toLowerCase()}`} label={label || "Contact Picker"}>
      <div className="">
        <div
          className={`${className} ${buttonWidth === 'fit' ? 'inline-flex' : 'w-full'} relative`}
          ref={dropdownRef}
          {...withDataAutomationId({ id: `contact-picker-${label.replace(/\s+/g, '-').toLowerCase()}` })}
          data-automation-type={dataAutomationType}
        >
          <button
            id={id}
            ref={buttonRef}
            type="button"
            onClick={toggleDropdown}
            onKeyDown={(event) => {
              if (disabled) return;
              if (event.key === 'ArrowDown') {
                event.preventDefault();
                setIsOpen(true);
              }
            }}
            disabled={disabled}
            aria-haspopup="listbox"
            aria-expanded={isOpen}
            aria-controls={`${id || 'contact-picker'}-listbox`}
            className={`
              inline-flex items-center justify-between
              rounded-lg p-2 h-10
              text-sm font-medium transition-colors
              bg-[rgb(var(--color-card))] cursor-pointer
              border border-[rgb(var(--color-border-400))] text-[rgb(var(--color-text-700))]
              hover:bg-[rgb(var(--color-primary-50))] hover:text-[rgb(var(--color-primary-700))]
              focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2
              disabled:pointer-events-none
              ${buttonWidth === 'full' ? 'w-full' : ''}
              ${disabled ? 'cursor-not-allowed' : ''}
            `}
          >
            <div className="flex items-center gap-2 flex-1">
              {selectedContact && (
                <ContactAvatar
                  contactId={selectedContact.contact_name_id}
                  contactName={selectedContact.full_name}
                  avatarUrl={selectedContact.avatarUrl || null}
                  size="xs"
                />
              )}
              {selectedGroup && !selectedContact && (
                <span className="flex h-5 w-6 shrink-0 items-center justify-center rounded-full bg-[rgb(var(--color-primary-500)/0.12)] text-[rgb(var(--color-primary-700))]" aria-hidden="true">
                  <Users className="h-3.5 w-3.5" />
                </span>
              )}
              <span className={!selectedContact && !selectedGroup ? 'text-gray-400' : ''}>
                {selectedContact?.full_name ?? (!selectedGroup ? placeholder : '')}
              </span>
              {selectedGroup && (
                <span className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs bg-[rgb(var(--color-primary-500)/0.12)] text-[rgb(var(--color-primary-700))]">
                  <Users className="h-3 w-3" aria-hidden="true" />
                  {selectedGroup.name}
                </span>
              )}
              {selectedContact && <EntityTagBadges tags={selectedContact.displayTags} maxBadges={2} />}
              {selectedContact && contactLocationHint(selectedContact, remoteLabel) ? (
                <span className="text-xs text-gray-500" data-contact-location-selected>
                  {contactLocationHint(selectedContact, remoteLabel)}
                </span>
              ) : null}
            </div>
            <div className="flex items-center">
              <ChevronDown className={`h-4 w-4 ${disabled ? 'text-gray-400' : ''}`} />
            </div>
          </button>

          {isOpen && typeof document !== 'undefined' && (
            modal ? createPortal(dropdownContent, document.body) : dropdownContent
          )}
        </div>
      </div>
    </ReflectionContainer>
  );
};
