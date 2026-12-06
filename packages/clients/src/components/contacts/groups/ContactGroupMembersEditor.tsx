'use client';

import React, { useEffect, useMemo, useState } from 'react';
import {
  DndContext,
  KeyboardSensor,
  PointerSensor,
  closestCenter,
  useSensor,
  useSensors,
  type DragEndEvent,
} from '@dnd-kit/core';
import {
  SortableContext,
  arrayMove,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { GripVertical, X } from 'lucide-react';
import type { IContact, IContactGroupMember } from '@alga-psa/types';
import { getContactsByClient } from '@alga-psa/clients/actions';
import { Button } from '@alga-psa/ui/components/Button';
import ContactAvatar from '@alga-psa/ui/components/ContactAvatar';
import MultiContactPicker from '@alga-psa/ui/components/MultiContactPicker';
import { getErrorMessage, isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
  ContactGroupInactiveBadge,
  ContactGroupPrimaryBadge,
  primaryContactGroupMemberId,
} from './ContactGroupMembersTable';

const isActionError = (value: unknown): boolean =>
  isActionMessageError(value) || isActionPermissionError(value);

export function contactToGroupMember(contact: IContact): IContactGroupMember {
  return {
    contact_name_id: contact.contact_name_id,
    full_name: contact.full_name,
    email: contact.email,
    phone_numbers: contact.phone_numbers ?? [],
    avatarUrl: contact.avatarUrl ?? null,
    is_inactive: !!contact.is_inactive,
    added_at: new Date().toISOString(),
  };
}

interface ContactGroupMembersEditorProps {
  idPrefix: string;
  clientId: string;
  members: IContactGroupMember[];
  onChange: (members: IContactGroupMember[]) => void;
  disabled?: boolean;
}

/**
 * Ordered, editable membership. Order matters: the first active member is the
 * one single-address channels (Stripe receipts) use, so rows drag (or move
 * with the keyboard via the grip) to set it. Changes stay local until the
 * owning form saves them.
 */
export function ContactGroupMembersEditor({
  idPrefix,
  clientId,
  members,
  onChange,
  disabled = false,
}: ContactGroupMembersEditorProps) {
  const { t } = useTranslation('msp/contacts');
  const [contacts, setContacts] = useState<IContact[]>([]);
  const [addValues, setAddValues] = useState<string[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    setLoadError(null);
    getContactsByClient(clientId, 'active')
      .then((result) => {
        if (!active) return;
        if (isActionError(result)) {
          setLoadError(getErrorMessage(result));
          return;
        }
        setContacts(result as IContact[]);
      })
      .catch((cause) => {
        if (!active) return;
        console.error('Error loading contacts for group members:', cause);
        setLoadError(getErrorMessage(cause));
      });
    return () => { active = false; };
  }, [clientId]);

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );

  const memberIds = useMemo(() => members.map((member) => member.contact_name_id), [members]);
  const existing = useMemo(() => new Set(memberIds), [memberIds]);
  const primaryId = primaryContactGroupMemberId(members);

  const handleDragEnd = ({ active, over }: DragEndEvent) => {
    if (!over || active.id === over.id) return;
    const from = memberIds.indexOf(String(active.id));
    const to = memberIds.indexOf(String(over.id));
    if (from < 0 || to < 0) return;
    onChange(arrayMove(members, from, to));
  };

  const handleAdd = () => {
    const byId = new Map(contacts.map((contact) => [contact.contact_name_id, contact]));
    const added = addValues
      .filter((contactId) => !existing.has(contactId))
      .map((contactId) => byId.get(contactId))
      .filter((contact): contact is IContact => !!contact)
      .map(contactToGroupMember);
    if (added.length > 0) onChange([...members, ...added]);
    setAddValues([]);
  };

  return (
    <div id={`${idPrefix}-members-editor`} className="space-y-3">
      <p className="text-xs text-[rgb(var(--color-text-500))]">
        {t('contactGroupMembers.orderHint', {
          defaultValue: 'Drag to reorder. The first active member is used where only one address is allowed.',
        })}
      </p>
      {members.length === 0 ? (
        <p className="text-sm text-[rgb(var(--color-text-500))]">
          {t('clientContactGroupsList.empty.members', { defaultValue: 'No members yet.' })}
        </p>
      ) : (
        <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={handleDragEnd}>
          <SortableContext items={memberIds} strategy={verticalListSortingStrategy}>
            <ul className="divide-y divide-[rgb(var(--color-border-100))] rounded-md border border-[rgb(var(--color-border-200))]">
              {members.map((member) => (
                <SortableMemberRow
                  key={member.contact_name_id}
                  idPrefix={idPrefix}
                  member={member}
                  isPrimary={member.contact_name_id === primaryId}
                  disabled={disabled}
                  onRemove={() => onChange(members.filter((m) => m.contact_name_id !== member.contact_name_id))}
                />
              ))}
            </ul>
          </SortableContext>
        </DndContext>
      )}
      {loadError ? (
        <p className="text-sm text-[rgb(var(--color-destructive))]">{loadError}</p>
      ) : null}
      <div className="flex items-end gap-2">
        <div className="min-w-0 flex-1">
          <MultiContactPicker
            id={`${idPrefix}-members-add-picker`}
            label={t('clientContactGroupsList.edit.addLabel', { defaultValue: 'Add contacts' })}
            values={addValues}
            onValuesChange={setAddValues}
            contacts={contacts}
            clientId={clientId}
            disabled={disabled}
            isContactEligible={(contact) => !existing.has(contact.contact_name_id)}
          />
        </div>
        <Button
          id={`${idPrefix}-members-add`}
          type="button"
          variant="secondary"
          disabled={disabled || addValues.length === 0}
          onClick={handleAdd}
        >
          {t('clientContactGroupsList.edit.addBtn', { defaultValue: 'Add to group' })}
        </Button>
      </div>
    </div>
  );
}

function SortableMemberRow({
  idPrefix,
  member,
  isPrimary,
  disabled,
  onRemove,
}: {
  idPrefix: string;
  member: IContactGroupMember;
  isPrimary: boolean;
  disabled: boolean;
  onRemove: () => void;
}) {
  const { t } = useTranslation('msp/contacts');
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: member.contact_name_id,
    disabled,
  });

  return (
    <li
      ref={setNodeRef}
      style={{ transform: CSS.Transform.toString(transform), transition }}
      className={`flex items-center gap-2 bg-[rgb(var(--color-card))] px-2 py-1.5 text-sm ${isDragging ? 'relative z-10 shadow-md' : ''}`}
    >
      <button
        id={`${idPrefix}-member-reorder-${member.contact_name_id}`}
        type="button"
        className="cursor-grab touch-none rounded p-1 text-[rgb(var(--color-text-400))] hover:text-[rgb(var(--color-text-700))] disabled:cursor-not-allowed"
        aria-label={t('contactGroupMembers.reorder', { defaultValue: 'Reorder {{name}}', name: member.full_name })}
        disabled={disabled}
        {...attributes}
        {...listeners}
      >
        <GripVertical className="h-4 w-4" />
      </button>
      <ContactAvatar
        contactId={member.contact_name_id}
        contactName={member.full_name}
        avatarUrl={member.avatarUrl ?? null}
        size="xs"
      />
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="truncate font-medium">{member.full_name}</span>
          {isPrimary ? <ContactGroupPrimaryBadge /> : null}
          {member.is_inactive ? <ContactGroupInactiveBadge /> : null}
        </div>
        {member.email ? <div className="truncate text-xs text-[rgb(var(--color-text-500))]">{member.email}</div> : null}
      </div>
      <Button
        id={`${idPrefix}-member-remove-${member.contact_name_id}`}
        type="button"
        variant="ghost"
        size="sm"
        className="h-7 w-7 p-0"
        disabled={disabled}
        aria-label={t('contactGroupMembers.remove', { defaultValue: 'Remove {{name}}', name: member.full_name })}
        onClick={onRemove}
      >
        <X className="h-4 w-4" />
      </Button>
    </li>
  );
}
