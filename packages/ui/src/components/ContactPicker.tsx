'use client';

import React, { useState, useEffect, useId, useMemo, useRef } from 'react';
import { createPortal } from 'react-dom';
import { FocusScope } from '@radix-ui/react-focus-scope';
import { RemoveScroll } from 'react-remove-scroll';
import { Input } from './Input';
import { CreateButton } from './CreateButton';
import { FormFieldBoundary, useFormFieldButton } from './FormFieldContext';
import { ChevronDown, Search } from 'lucide-react';
import ContactAvatar from './ContactAvatar';
import { EntityTagBadges } from './EntityChip';
import type { IContact } from '@alga-psa/types';
import { useTranslation } from '../lib/i18n/client';
import { ReflectionContainer } from '../ui-reflection/ReflectionContainer';
import { useAutomationIdAndRegister } from '../ui-reflection/useAutomationIdAndRegister';
import { AutomationProps, ButtonComponent, FormFieldComponent } from '../ui-reflection/types';
import { withDataAutomationId } from '../ui-reflection/withDataAutomationId';

type ContactPickerOption = Pick<IContact, 'contact_name_id' | 'full_name' | 'email'>
  & Partial<Pick<IContact, 'client_id' | 'is_inactive' | 'locations' | 'primaryLocation' | 'work_arrangement' | 'avatarUrl' | 'displayTags'>>;

/**
 * Where the person works, as secondary text beside the tag badges. A remote worker with no links
 * reads "Remote" (translated by the caller); a contact with neither reads as nothing rather than
 * borrowing the client's default location, which is what the dispatcher is about to decide for
 * themselves.
 */
function contactLocationHint(
  contact: ContactPickerOption,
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
  contacts: ContactPickerOption[];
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
  placeholder: placeholderProp,
  disabled = false,
  className = '',
  buttonWidth = 'full',
  modal = true,
  onAddNew,
  "data-automation-type": dataAutomationType = 'picker',
}: ContactPickerProps & AutomationProps) => {
  const { t } = useTranslation('common');
  const generatedId = useId();
  const triggerId = id || generatedId;
  const field = useFormFieldButton(triggerId);
  const placeholder = placeholderProp ?? t('pickers.selectContact', { defaultValue: 'Select contact' });
  const noneLabel = t('pickers.none', { defaultValue: 'None' });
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
    const itemsHeight = Math.min(filteredContacts.length, 5) * 36;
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
  }, [isOpen, filteredContacts.length, onAddNew]);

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
                placeholder={t('pickers.searchContacts', { defaultValue: 'Search contacts...' })}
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
              <Search className="absolute left-2 top-1/2 h-4 w-4 -translate-y-1/2 text-gray-400" />
            </div>
          </div>
          <div
            className="overflow-y-auto"
            style={{ maxHeight: '200px', overscrollBehavior: 'contain' }}
            onWheel={(e) => e.stopPropagation()}
            role="listbox"
            id={`${id || 'contact-picker'}-listbox`}
            aria-label={t('pickers.contacts', { defaultValue: 'Contacts' })}
          >
            {/* "None" Option */}
            <ContactOptionButton
              id={`${id || 'contact-picker'}-option-none`}
              label={noneLabel}
              selected={value === ''}
              onSelect={() => handleSelect('')}
              className="relative flex w-full items-center px-3 py-2 text-left text-sm rounded text-gray-700 cursor-pointer hover:bg-[rgb(var(--color-primary-500)/0.08)] focus:bg-[rgb(var(--color-primary-500)/0.08)] focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-500 focus-visible:ring-inset"
            >
              {noneLabel}
            </ContactOptionButton>

            {/* Contact List */}
            {filteredContacts.length === 0 ? (
              <div className="px-4 py-2 text-gray-500">{t('pickers.noContactsFound', { defaultValue: 'No contacts found' })}</div>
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
                  {contact.is_inactive && <span className="text-xs text-gray-400">{t('pickers.inactiveSuffix', { defaultValue: '(Inactive)' })}</span>}
                </ContactOptionButton>
              ))
            )}
          </div>
          {onAddNew && (
            <>
              <div className="border-t border-[rgb(var(--color-border-200))]" />
              <CreateButton
                id="contact-picker-add-new-btn"
                type="button"
                variant="ghost"
                size="sm"
                className="w-full justify-start rounded-none text-primary"
                onClick={handleAddNew}
                label={t('pickers.addNewContact', { defaultValue: 'New contact' })}
              />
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
            id={field.inField ? triggerId : id}
            {...field.aria}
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
              rounded-lg px-3 h-control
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
            <div className="flex min-w-0 items-center gap-2 flex-1">
              {selectedContact && (
                <ContactAvatar
                  contactId={selectedContact.contact_name_id}
                  contactName={selectedContact.full_name}
                  avatarUrl={selectedContact.avatarUrl || null}
                  size="xs"
                />
              )}
              <span className={`truncate ${!selectedContact ? 'text-gray-400' : ''}`}>{selectedContact ? selectedContact.full_name : placeholder}</span>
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
            <FormFieldBoundary>
              {modal ? createPortal(dropdownContent, document.body) : dropdownContent}
            </FormFieldBoundary>
          )}
        </div>
      </div>
    </ReflectionContainer>
  );
};
