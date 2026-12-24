'use client';

import { useEffect, useState } from 'react';
import type { IBoard } from '@alga-psa/types';
import { Button } from '@alga-psa/ui/components/Button';
import { Switch } from '@alga-psa/ui/components/Switch';
import { RadioGroup } from '@alga-psa/ui/components/RadioGroup';
import { Label } from '@alga-psa/ui/components/Label';
import { Tooltip } from '@alga-psa/ui/components/Tooltip';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@alga-psa/ui/components/Card';
import { PortalBillingProfileAccess } from './PortalBillingProfileAccess';
import { ContactBillingProfileAssociations } from './ContactBillingProfileAssociations';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Mail, Shield, User, Info, RefreshCw } from 'lucide-react';
import { Badge } from '@alga-psa/ui/components/Badge';
import type { BadgeVariant } from '@alga-psa/ui/components/Badge';
import { Checkbox } from '@alga-psa/ui/components/Checkbox';
import type { IContact } from '@alga-psa/types';
import {
  updateContactPortalAdminStatus,
  getUserByContactId,
  getContactReportCount,
  getClientPortalVisibilityBoardsByClient,
  getClientPortalVisibilityGroupById,
  getClientPortalVisibilityGroupAssignmentForContact,
  getClientPortalVisibilityGroupsForContact,
  assignClientPortalVisibilityGroupToContact,
  createClientPortalVisibilityGroupForContact,
  updateClientPortalVisibilityGroupForContact,
  deleteClientPortalVisibilityGroupForContact
} from '../../actions/contact-actions/contactActions';
import {
  assignRoleToUser,
  removeRoleFromUser,
  getRoles
} from '@alga-psa/auth/actions';
import {
  sendPortalInvitation,
  getPortalInvitations,
  revokePortalInvitation,
  updateClientUser
} from '../../actions/contact-actions/portalInvitationBridgeActions';
import type { InvitationHistoryItem, PortalInvitationErrorCode } from '@alga-psa/portal-shared/types';
import {
  getErrorMessage,
  isActionMessageError,
  isActionPermissionError,
  type ActionMessageError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { useToast } from '@alga-psa/ui';
import SettingsTabSkeleton from '@alga-psa/ui/components/skeletons/SettingsTabSkeleton';
import { Input } from '@alga-psa/ui/components/Input';
import { TextArea } from '@alga-psa/ui/components/TextArea';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';

const PORTAL_INVITE_ERROR_KEYS: Partial<Record<PortalInvitationErrorCode, string>> = {
  PERMISSION_DENIED_INVITE: 'contactPortalTab.toast.errors.permissionDeniedInvite',
  EMAIL_NOT_CONFIGURED: 'contactPortalTab.toast.errors.emailNotConfigured',
  CONTACT_NOT_FOUND: 'contactPortalTab.toast.errors.contactNotFound',
  CONTACT_MISSING_EMAIL: 'contactPortalTab.toast.errors.contactMissingEmail',
  CONTACT_INVALID_EMAIL: 'contactPortalTab.toast.errors.contactInvalidEmail',
  CONTACT_INACTIVE: 'contactPortalTab.toast.errors.contactInactive',
  USER_EXISTS_FOR_CONTACT: 'contactPortalTab.toast.errors.userExistsForContact',
  PORTAL_USER_ALREADY_EXISTS: 'contactPortalTab.toast.errors.portalUserAlreadyExists',
  NO_DEFAULT_CLIENT: 'contactPortalTab.toast.errors.noDefaultClient',
  NO_DEFAULT_LOCATION: 'contactPortalTab.toast.errors.noDefaultLocation',
  NO_LOCATION_EMAIL: 'contactPortalTab.toast.errors.noLocationEmail',
  BASE_URL_NOT_CONFIGURED: 'contactPortalTab.toast.errors.noBaseUrl',
  INVITATION_FAILED: 'contactPortalTab.toast.sendInviteFailed',
  INVITATION_NOT_FOUND: 'contactPortalTab.toast.errors.invitationNotFound',
  REVOKE_FAILED: 'contactPortalTab.toast.revokeInviteFailed',
  RATE_LIMITED: 'contactPortalTab.toast.errors.rateLimited'
};

const isReturnedActionError = (value: unknown): value is ActionMessageError | ActionPermissionError =>
  isActionMessageError(value) || isActionPermissionError(value);

const NO_GROUP_VALUE = '__no_group__';

interface VisibilityGroup {
  ticket_scope: 'client' | 'contact';
  asset_scope: 'client' | 'contact';
  project_scope: 'client' | 'contact';
  service_request_scope: 'client' | 'contact' | 'group';
  group_id: string;
  name: string;
  description: string | null;
  board_count: number;
}

interface ContactPortalTabProps {
  contact: IContact;
  currentUserPermissions: {
    canInvite: boolean;
    canUpdateRoles: boolean;
    canRead: boolean;
  };
  /**
   * Called with the contact's portal-admin state whenever this tab changes it.
   * `contacts.is_client_admin` mirrors the client portal 'Admin' role once a
   * portal user exists, so adding or removing that role here moves the flag the
   * surrounding screen prints ("Client admin" / "Standard") — without this it
   * stayed wrong until a reload (alga-2026-0003347).
   */
  onPortalAdminChanged?: (isClientAdmin: boolean) => void;
  /**
   * Called after an invitation is sent, resent or revoked here. Whoever opened
   * this tab (the contact list behind a drawer, for one) shows the contact's
   * invitation state elsewhere, and that state is stale the moment this tab
   * changes it.
   */
  onInvitationChanged?: () => void;
}

interface ClientRole {
  role_id: string;
  role_name: string;
}

interface UserRole {
  role_id: string;
  role_name: string;
}

export function ContactPortalTab({
  contact,
  currentUserPermissions,
  onPortalAdminChanged,
  onInvitationChanged
}: ContactPortalTabProps) {
  const { t } = useTranslation(['msp/contacts', 'msp/settings']);
  const { formatDate: formatLocalizedDate } = useFormatters();

  const translatePortalInvitationError = (
    result: { error?: string; errorCode?: PortalInvitationErrorCode },
    defaultKey: string,
    defaultValue: string
  ): string => {
    if (result.errorCode) {
      const key = PORTAL_INVITE_ERROR_KEYS[result.errorCode];
      if (key) {
        return t(key, { defaultValue });
      }
    }
    return t(defaultKey, { defaultValue });
  };
  const [isLoading, setIsLoading] = useState(true);
  const [isUpdating, setIsUpdating] = useState(false);
  const [isSendingInvitation, setIsSendingInvitation] = useState(false);
  const [existingUser, setExistingUser] = useState<any>(null);
  const [isPortalAdmin, setIsPortalAdmin] = useState(contact.is_client_admin || false);
  const [clientRoles, setClientRoles] = useState<ClientRole[]>([]);
  const [selectedRoleId, setSelectedRoleId] = useState<string>('');
  const [userRoles, setUserRoles] = useState<UserRole[]>([]);
  const [invitationHistory, setInvitationHistory] = useState<InvitationHistoryItem[]>([]);
  const [resendingInvitationId, setResendingInvitationId] = useState<string | null>(null);
  const [isRefreshingInvitationHistory, setIsRefreshingInvitationHistory] = useState(false);
  const [reportCount, setReportCount] = useState(0);
  const [visibilityGroups, setVisibilityGroups] = useState<VisibilityGroup[]>([]);
  const [visibilityBoards, setVisibilityBoards] = useState<IBoard[]>([]);
  const [selectedVisibilityGroupId, setSelectedVisibilityGroupId] = useState<string | null>(
    contact.portal_visibility_group_id || null
  );
  const [visibilityGroupName, setVisibilityGroupName] = useState('');
  const [visibilityGroupDescription, setVisibilityGroupDescription] = useState('');
  const [ticketScope, setTicketScope] = useState<'client' | 'contact'>('client');
  const [assetScope, setAssetScope] = useState<'client' | 'contact'>('client');
  const [projectScope, setProjectScope] = useState<'client' | 'contact'>('client');
  const [serviceRequestScope, setServiceRequestScope] = useState<'client' | 'contact' | 'group'>('contact');
  const [visibilityGroupBoardIds, setVisibilityGroupBoardIds] = useState<string[]>([]);
  const [editingVisibilityGroupId, setEditingVisibilityGroupId] = useState<string | null>(null);
  const { toast } = useToast();

  const showReturnedActionError = (error: ActionMessageError | ActionPermissionError) => {
    toast({
      title: t('contactPortalTab.toast.errorTitle', { defaultValue: 'Error' }),
      description: getErrorMessage(error),
      variant: 'destructive'
    });
  };

  useEffect(() => {
    loadData();
  }, [contact.contact_name_id]);

  const loadInvitationHistory = async () => {
    const invitations = await getPortalInvitations(contact.contact_name_id);
    setInvitationHistory(invitations);
  };

  const loadData = async () => {
    setIsLoading(true);
    try {
      if (!contact.client_id) {
        setExistingUser(null);
        setUserRoles([]);
        setClientRoles([]);
        setVisibilityGroups([]);
        setVisibilityBoards([]);
        setSelectedVisibilityGroupId(null);
        setInvitationHistory([]);
        return;
      }

      // Check for existing user
      const { user, error } = await getUserByContactId(contact.contact_name_id);
      const portalUser = !error && user ? user : null;
      if (portalUser) {
        setExistingUser(portalUser);
        // Set user roles
        if (portalUser.roles && Array.isArray(portalUser.roles)) {
          setUserRoles(portalUser.roles);
        }
      }

      // Load available client roles
      const roles = await getRoles();
      const clientPortalRoles = roles.filter(role => role.client && !role.msp);
      setClientRoles(clientPortalRoles);

      // Once a portal user exists the contact's portal-admin flag is a mirror
      // of their client 'Admin' role, so this is where both this tab and the
      // screen around it learn the state a role change just produced. Without
      // a user the flag is still the pre-mark the toggle below owns, so it is
      // left alone.
      if (portalUser) {
        const clientAdminRoleIds = new Set(
          roles
            .filter(role => role.client && (role.role_name || '').toLowerCase() === 'admin')
            .map(role => role.role_id)
        );
        const holdsClientAdminRole = (Array.isArray(portalUser.roles) ? portalUser.roles : [])
          .some((role: UserRole) => clientAdminRoleIds.has(role.role_id));
        setIsPortalAdmin(holdsClientAdminRole);
        onPortalAdminChanged?.(holdsClientAdminRole);
      }

      const [groupRows, boardRows, assignment] = await Promise.all([
        getClientPortalVisibilityGroupsForContact(contact.contact_name_id),
        getClientPortalVisibilityBoardsByClient(contact.contact_name_id),
        getClientPortalVisibilityGroupAssignmentForContact(contact.contact_name_id),
      ]);

      if (isReturnedActionError(groupRows)) {
        showReturnedActionError(groupRows);
        setVisibilityGroups([]);
      } else {
        setVisibilityGroups(groupRows || []);
      }

      if (isReturnedActionError(boardRows)) {
        showReturnedActionError(boardRows);
        setVisibilityBoards([]);
      } else {
        setVisibilityBoards(boardRows || []);
      }
      // The `contact` prop never changes after the page renders, so re-reading the
      // assignment is what keeps the dropdown from snapping back to a stale group.
      if (isReturnedActionError(assignment)) {
        showReturnedActionError(assignment);
      } else {
        setSelectedVisibilityGroupId(assignment?.group_id ?? null);
      }

      // Load invitation history
      await loadInvitationHistory();
    } catch (error) {
      console.error('Error loading portal tab data:', error);
      toast({
        title: t('contactPortalTab.toast.errorTitle', { defaultValue: 'Error' }),
        description: t('contactPortalTab.toast.loadError', { defaultValue: 'Failed to load portal information' }),
        variant: "destructive"
      });
    } finally {
      setIsLoading(false);
    }
  };

  const resetVisibilityGroupForm = () => {
    setEditingVisibilityGroupId(null);
    setVisibilityGroupName('');
    setVisibilityGroupDescription('');
    setVisibilityGroupBoardIds([]);
    setTicketScope('client');
    setAssetScope('client');
    setProjectScope('client');
    setServiceRequestScope('contact');
  };

  const handleVisibilityGroupSelect = async (selectedValue: string) => {
    const groupId = selectedValue === NO_GROUP_VALUE ? null : selectedValue;
    const previousValue = selectedVisibilityGroupId;
    setSelectedVisibilityGroupId(groupId);

    try {
      setIsUpdating(true);
      const result = await assignClientPortalVisibilityGroupToContact(contact.contact_name_id, groupId);
      if (isReturnedActionError(result)) {
        setSelectedVisibilityGroupId(previousValue);
        showReturnedActionError(result);
        return;
      }
      toast({
        title: t('contactPortalTab.toast.successTitle', { defaultValue: 'Success' }),
        description: t('portal.visibilityGroups.assignmentUpdated', { defaultValue: 'Contact visibility assignment updated' })
      });
    } catch (error) {
      setSelectedVisibilityGroupId(previousValue);
      console.error('Error assigning visibility group:', error);
      toast({
        title: t('contactPortalTab.toast.errorTitle', { defaultValue: 'Error' }),
        description: t('portal.visibilityGroups.assignFailed', { defaultValue: 'Failed to assign visibility group' }),
        variant: 'destructive'
      });
    } finally {
      setIsUpdating(false);
    }
  };

  const handleToggleGroupBoard = (boardId: string) => {
    setVisibilityGroupBoardIds((current) =>
      current.includes(boardId)
        ? current.filter((value) => value !== boardId)
        : [...current, boardId]
    );
  };

  const handleSaveVisibilityGroup = async () => {
    const trimmedName = visibilityGroupName.trim();
    if (!trimmedName) {
      toast({
        title: t('contactPortalTab.toast.validationErrorTitle', { defaultValue: 'Validation Error' }),
        description: t('portal.visibilityGroups.nameRequired', { defaultValue: 'Visibility group name is required' }),
        variant: 'destructive'
      });
      return;
    }

    setIsUpdating(true);
    try {
      if (editingVisibilityGroupId) {
        const result = await updateClientPortalVisibilityGroupForContact(contact.contact_name_id, editingVisibilityGroupId, {
          name: trimmedName,
          description: visibilityGroupDescription.trim() || null,
          boardIds: visibilityGroupBoardIds,
          ticketScope,
          assetScope,
          projectScope,
          serviceRequestScope
        });
        if (isReturnedActionError(result)) {
          showReturnedActionError(result);
          return;
        }
        toast({ title: t('contactPortalTab.toast.successTitle', { defaultValue: 'Success' }), description: t('portal.visibilityGroups.updated', { defaultValue: 'Visibility group updated' }) });
      } else {
        const result = await createClientPortalVisibilityGroupForContact(contact.contact_name_id, {
          name: trimmedName,
          description: visibilityGroupDescription.trim() || null,
          boardIds: visibilityGroupBoardIds,
          ticketScope,
          assetScope,
          projectScope,
          serviceRequestScope
        });
        if (isReturnedActionError(result)) {
          showReturnedActionError(result);
          return;
        }
        toast({ title: t('contactPortalTab.toast.successTitle', { defaultValue: 'Success' }), description: t('portal.visibilityGroups.created', { defaultValue: 'Visibility group created' }) });
      }

      resetVisibilityGroupForm();
      const updatedGroups = await getClientPortalVisibilityGroupsForContact(contact.contact_name_id);
      if (isReturnedActionError(updatedGroups)) {
        showReturnedActionError(updatedGroups);
      } else {
        setVisibilityGroups(updatedGroups || []);
      }
    } catch (error) {
      console.error('Failed to save visibility group:', error);
      toast({
        title: t('contactPortalTab.toast.errorTitle', { defaultValue: 'Error' }),
        description: t('portal.visibilityGroups.saveFailed', { defaultValue: 'Failed to save visibility group' }),
        variant: 'destructive'
      });
    } finally {
      setIsUpdating(false);
    }
  };

  const handleEditVisibilityGroup = async (groupId: string) => {
    try {
      const group = await getClientPortalVisibilityGroupById(contact.contact_name_id, groupId);
      if (isReturnedActionError(group)) {
        showReturnedActionError(group);
        return;
      }
      setEditingVisibilityGroupId(group.group_id);
      setVisibilityGroupName(group.name);
      setVisibilityGroupDescription(group.description || '');
      setVisibilityGroupBoardIds(group.board_ids || []);
      setTicketScope(group.ticket_scope);
      setAssetScope(group.asset_scope ?? 'client');
      setProjectScope(group.project_scope ?? 'client');
      setServiceRequestScope(group.service_request_scope ?? 'contact');
    } catch (error) {
      console.error('Failed to load visibility group:', error);
      toast({
        title: t('contactPortalTab.toast.errorTitle', { defaultValue: 'Error' }),
        description: t('portal.visibilityGroups.loadFailed', { defaultValue: 'Failed to load visibility group for editing' }),
        variant: 'destructive'
      });
    }
  };

  const handleDeleteVisibilityGroup = async (groupId: string) => {
    if (!confirm(t('portal.visibilityGroups.deleteConfirm', { defaultValue: 'Delete this visibility group?' }))) {
      return;
    }

    setIsUpdating(true);
    try {
      const result = await deleteClientPortalVisibilityGroupForContact(contact.contact_name_id, groupId);
      if (isReturnedActionError(result)) {
        showReturnedActionError(result);
        return;
      }
      if (selectedVisibilityGroupId === groupId) {
        setSelectedVisibilityGroupId(null);
      }
      const updatedGroups = await getClientPortalVisibilityGroupsForContact(contact.contact_name_id);
      if (isReturnedActionError(updatedGroups)) {
        showReturnedActionError(updatedGroups);
      } else {
        setVisibilityGroups(updatedGroups || []);
      }
      toast({ title: t('contactPortalTab.toast.successTitle', { defaultValue: 'Success' }), description: t('portal.visibilityGroups.deleted', { defaultValue: 'Visibility group deleted' }) });
    } catch (error) {
      console.error('Failed to delete visibility group:', error);
      toast({
        title: t('contactPortalTab.toast.errorTitle', { defaultValue: 'Error' }),
        description: t('portal.visibilityGroups.deleteFailed', { defaultValue: 'Failed to delete visibility group' }),
        variant: 'destructive'
      });
    } finally {
      setIsUpdating(false);
    }
  };

  const handleRefreshInvitationHistory = async () => {
    setIsRefreshingInvitationHistory(true);
    try {
      await loadInvitationHistory();
    } catch (error) {
      console.error('Error refreshing invitation history:', error);
      toast({
        title: t('contactPortalTab.toast.errorTitle', { defaultValue: 'Error' }),
        description: t('contactPortalTab.toast.refreshHistoryError', { defaultValue: 'Failed to refresh invitation history' }),
        variant: "destructive"
      });
    } finally {
      setIsRefreshingInvitationHistory(false);
    }
  };

  const handleSendInvitation = async () => {
    if (!currentUserPermissions.canInvite) {
      toast({
        title: t('contactPortalTab.toast.permissionDeniedTitle', { defaultValue: 'Permission Denied' }),
        description: t('contactPortalTab.toast.sendInvitePermissionDenied', { defaultValue: 'You do not have permission to send invitations' }),
        variant: "destructive"
      });
      return;
    }

    setIsSendingInvitation(true);
    try {
      const result = await sendPortalInvitation(contact.contact_name_id);

      if (result.success) {
        toast({
          title: t('contactPortalTab.toast.successTitle', { defaultValue: 'Success' }),
          description: t('contactPortalTab.toast.sendInviteSuccess', { defaultValue: 'Portal invitation sent successfully!' })
        });
        // Reload invitation history to show the new invitation
        await loadData();
        onInvitationChanged?.();
      } else {
        toast({
          title: t('contactPortalTab.toast.errorTitle', { defaultValue: 'Error' }),
          description: translatePortalInvitationError(result, 'contactPortalTab.toast.sendInviteFailed', 'Failed to send invitation'),
          variant: "destructive"
        });
      }
    } catch (error) {
      console.error('Error sending portal invitation:', error);
      toast({
        title: t('contactPortalTab.toast.errorTitle', { defaultValue: 'Error' }),
        description: t('contactPortalTab.toast.sendInviteFailed', { defaultValue: 'Failed to send invitation' }),
        variant: "destructive"
      });
    } finally {
      setIsSendingInvitation(false);
    }
  };

  const handleRevokeInvitation = async (invitationId: string) => {
    try {
      setIsUpdating(true);
      const result = await revokePortalInvitation(invitationId);

      if (result.success) {
        toast({
          title: t('contactPortalTab.toast.successTitle', { defaultValue: 'Success' }),
          description: t('contactPortalTab.toast.revokeInviteSuccess', { defaultValue: 'Invitation revoked successfully' })
        });
        // Reload invitation history
        await loadData();
        onInvitationChanged?.();
      } else {
        toast({
          title: t('contactPortalTab.toast.errorTitle', { defaultValue: 'Error' }),
          description: translatePortalInvitationError(result, 'contactPortalTab.toast.revokeInviteFailed', 'Failed to revoke invitation'),
          variant: "destructive"
        });
      }
    } catch (error) {
      console.error('Error revoking invitation:', error);
      toast({
        title: t('contactPortalTab.toast.errorTitle', { defaultValue: 'Error' }),
        description: t('contactPortalTab.toast.revokeInviteFailed', { defaultValue: 'Failed to revoke invitation' }),
        variant: "destructive"
      });
    } finally {
      setIsUpdating(false);
    }
  };

  const handleResendInvitation = async (invitationId: string) => {
    if (!currentUserPermissions.canInvite) {
      toast({
        title: t('contactPortalTab.toast.permissionDeniedTitle', { defaultValue: 'Permission Denied' }),
        description: t('contactPortalTab.toast.sendInvitePermissionDenied', { defaultValue: 'You do not have permission to send invitations' }),
        variant: "destructive"
      });
      return;
    }

    setResendingInvitationId(invitationId);
    try {
      const result = await sendPortalInvitation(contact.contact_name_id);

      if (result.success) {
        toast({
          title: t('contactPortalTab.toast.successTitle', { defaultValue: 'Success' }),
          description: t('contactPortalTab.toast.resendInviteSuccess', { defaultValue: 'Portal invitation resent successfully!' })
        });
        await loadData();
        onInvitationChanged?.();
      } else {
        toast({
          title: t('contactPortalTab.toast.errorTitle', { defaultValue: 'Error' }),
          description: translatePortalInvitationError(result, 'contactPortalTab.toast.resendInviteFailed', 'Failed to resend invitation'),
          variant: "destructive"
        });
      }
    } catch (error) {
      console.error('Error resending portal invitation:', error);
      toast({
        title: t('contactPortalTab.toast.errorTitle', { defaultValue: 'Error' }),
        description: t('contactPortalTab.toast.resendInviteFailed', { defaultValue: 'Failed to resend invitation' }),
        variant: "destructive"
      });
    } finally {
      setResendingInvitationId(null);
    }
  };

  const formatDate = (dateValue: string | Date) => {
    return formatLocalizedDate(dateValue, {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit'
    });
  };

  const getStatusBadgeVariant = (status: string): BadgeVariant => {
    switch (status) {
      case 'pending':
        return 'warning';
      case 'used':
        return 'success';
      case 'expired':
        return 'error';
      case 'revoked':
        return 'default-muted';
      default:
        return 'default-muted';
    }
  };

  const selectedGroup = visibilityGroups.find((group) => group.group_id === selectedVisibilityGroupId);
  // The reports-to tree drives tickets, devices and projects alike.
  const selectedGroupIsContactScoped =
    selectedGroup?.ticket_scope === 'contact' ||
    selectedGroup?.asset_scope === 'contact' ||
    selectedGroup?.project_scope === 'contact' ||
    selectedGroup?.service_request_scope === 'contact' ||
    selectedGroup?.service_request_scope === 'group';

  useEffect(() => {
    let cancelled = false;
    if (!selectedGroupIsContactScoped || !contact.client_id) {
      setReportCount(0);
      return;
    }
    (async () => {
      try {
        const count = await getContactReportCount(contact.contact_name_id);
        if (!cancelled) setReportCount(typeof count === 'number' ? count : 0);
      } catch (err) {
        if (!cancelled) setReportCount(0);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [selectedGroupIsContactScoped, contact.client_id, contact.contact_name_id, contact.manager_contact_id]);

  const visibilityGroupSelectOptions = [
    { value: NO_GROUP_VALUE, label: t('portal.visibilityGroups.noGroup', { defaultValue: 'No visibility group' }) },
    ...visibilityGroups.map((group) => ({
      value: group.group_id,
      label: `${group.name} (${t('contactPortalTab.boardCount', { defaultValue: '{{count}} boards', count: group.board_count })})`
    }))
  ];

  const handlePortalAdminToggle = async (checked: boolean) => {
    if (!currentUserPermissions.canUpdateRoles) {
      toast({
        title: t('contactPortalTab.toast.permissionDeniedTitle', { defaultValue: 'Permission Denied' }),
        description: t('contactPortalTab.toast.updatePortalSettingsPermissionDenied', { defaultValue: 'You do not have permission to update client settings' }),
        variant: "destructive"
      });
      return;
    }

    setIsUpdating(true);
    try {
      const result = await updateContactPortalAdminStatus(contact.contact_name_id, checked);
      if (result.success) {
        setIsPortalAdmin(checked);
        onPortalAdminChanged?.(checked);
        toast({
          title: t('contactPortalTab.toast.successTitle', { defaultValue: 'Success' }),
          description: checked
            ? t('contactPortalTab.toast.portalAdminEnabled', { defaultValue: 'Contact marked as admin for client portal' })
            : t('contactPortalTab.toast.portalAdminDisabled', { defaultValue: 'Contact unmarked as admin for client portal' })
        });
      } else {
        toast({
          title: t('contactPortalTab.toast.errorTitle', { defaultValue: 'Error' }),
          description: result.error || t('contactPortalTab.toast.updatePortalAdminFailed', { defaultValue: 'Failed to update status' }),
          variant: "destructive"
        });
      }
    } catch (error) {
      console.error('Error updating portal admin status:', error);
      toast({
        title: t('contactPortalTab.toast.errorTitle', { defaultValue: 'Error' }),
        description: t('contactPortalTab.toast.updateAdminFailed', { defaultValue: 'Failed to update admin flag' }),
        variant: "destructive"
      });
    } finally {
      setIsUpdating(false);
    }
  };

  const handleAddRole = async () => {
    if (!currentUserPermissions.canUpdateRoles || !existingUser || !selectedRoleId) {
      toast({
        title: t('contactPortalTab.toast.permissionDeniedTitle', { defaultValue: 'Permission Denied' }),
        description: t('contactPortalTab.toast.updateRolesPermissionDenied', { defaultValue: 'You do not have permission to update user roles' }),
        variant: "destructive"
      });
      return;
    }

    setIsUpdating(true);
    try {
      const result = await assignRoleToUser(existingUser.user_id, selectedRoleId);
      if (isReturnedActionError(result)) {
        toast({
          title: t('contactPortalTab.toast.errorTitle', { defaultValue: 'Error' }),
          description: getErrorMessage(result),
          variant: "destructive"
        });
        return;
      }

      toast({
        title: t('contactPortalTab.toast.successTitle', { defaultValue: 'Success' }),
        description: t('contactPortalTab.toast.roleAdded', { defaultValue: 'Role added successfully' })
      });
      setSelectedRoleId('');

      // Reload user data
      await loadData();
    } catch (error) {
      console.error('Error adding role:', error);
      toast({
        title: t('contactPortalTab.toast.errorTitle', { defaultValue: 'Error' }),
        description: t('contactPortalTab.toast.addRoleFailed', { defaultValue: 'Failed to add role' }),
        variant: "destructive"
      });
    } finally {
      setIsUpdating(false);
    }
  };

  const handleRemoveRole = async (roleId: string) => {
    if (!currentUserPermissions.canUpdateRoles || !existingUser) {
      toast({
        title: t('contactPortalTab.toast.permissionDeniedTitle', { defaultValue: 'Permission Denied' }),
        description: t('contactPortalTab.toast.updateRolesPermissionDenied', { defaultValue: 'You do not have permission to update user roles' }),
        variant: "destructive"
      });
      return;
    }

    setIsUpdating(true);
    try {
      const result = await removeRoleFromUser(existingUser.user_id, roleId);
      if (isReturnedActionError(result)) {
        toast({
          title: t('contactPortalTab.toast.errorTitle', { defaultValue: 'Error' }),
          description: getErrorMessage(result),
          variant: "destructive"
        });
        return;
      }

      toast({
        title: t('contactPortalTab.toast.successTitle', { defaultValue: 'Success' }),
        description: t('contactPortalTab.toast.roleRemoved', { defaultValue: 'Role removed successfully' })
      });

      // Reload user data
      await loadData();
    } catch (error) {
      console.error('Error removing role:', error);
      toast({
        title: t('contactPortalTab.toast.errorTitle', { defaultValue: 'Error' }),
        description: t('contactPortalTab.toast.removeRoleFailed', { defaultValue: 'Failed to remove role' }),
        variant: "destructive"
      });
    } finally {
      setIsUpdating(false);
    }
  };

  if (isLoading) {
    return (
      <SettingsTabSkeleton
        title={t('contactPortalTab.title', { defaultValue: 'Client Portal Access' })}
        description={t('contactPortalTab.loadingDescription', { defaultValue: 'Loading portal information...' })}
        showForm={true}
        showTable={false}
        noCard={false}
      />
    );
  }

  if (!contact.client_id) {
    return (
      <div className="space-y-6">
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Shield className="h-5 w-5" />
              {t('contactPortalTab.title', { defaultValue: 'Client Portal Access' })}
            </CardTitle>
            <CardDescription>
              {t('contactPortalTab.description', { defaultValue: 'Manage client portal access and permissions for this contact' })}
            </CardDescription>
          </CardHeader>
          <CardContent>
            <Alert>
              <Info className="h-4 w-4" />
              <AlertDescription>
                {t('contactPortalTab.noClient.description', {
                  defaultValue: 'Assign this contact to a client to manage portal access.'
                })}
              </AlertDescription>
            </Alert>
          </CardContent>
        </Card>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Shield className="h-5 w-5" />
            {t('contactPortalTab.title', { defaultValue: 'Client Portal Access' })}
          </CardTitle>
          <CardDescription>
            {t('contactPortalTab.description', { defaultValue: 'Manage client portal access and permissions for this contact' })}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-6">
          {/* User Status and Actions */}
          {!existingUser ? (
            <div className="space-y-6">
              {/* Portal Admin Setting - Only shows when no user exists */}
              {contact.contact_kind !== 'shared_mailbox' && <div className="flex items-center justify-between">
                <div className="space-y-0.5">
                  <Label htmlFor="portal-admin" className="text-base">
                    {t('contactPortalTab.portalAdmin.label', { defaultValue: 'Portal Administrator' })}
                  </Label>
                  <p className="text-sm text-muted-foreground">
                    {t('contactPortalTab.portalAdmin.helper', { defaultValue: 'Invitations use Client Admin when enabled and Client User when disabled. Registration and provisioning use their assigned role.' })}
                  </p>
                </div>
                <Switch
                  id="portal-admin"
                  checked={isPortalAdmin}
                  onCheckedChange={handlePortalAdminToggle}
                  disabled={!currentUserPermissions.canUpdateRoles || isUpdating}
                />
              </div>}

              {contact.contact_kind !== 'shared_mailbox' && <div className="border-t pt-6">
                <div className="space-y-4">
                <Alert className="mb-4">
                  <Info className="h-4 w-4" />
                  <AlertDescription>
                    {t('contactPortalTab.information', {
                      defaultValue:
                        'Invitation emails will be sent from your organization\'s email system. Replies will go to your client\'s default location email address.'
                    })}
                  </AlertDescription>
                </Alert>
                <div className="flex items-center justify-between">
                  <div>
                    <h4 className="text-sm font-medium">{t('contactPortalTab.noAccess.title', { defaultValue: 'No Portal Access' })}</h4>
                    <p className="text-sm text-muted-foreground">
                      {t('contactPortalTab.noAccess.description', { defaultValue: 'This contact does not have client portal access yet' })}
                    </p>
                  </div>
                  <Button
                    id="send-invite-button"
                    onClick={handleSendInvitation}
                    disabled={!currentUserPermissions.canInvite || isSendingInvitation}
                    className="flex items-center gap-2"
                    >
                      <Mail className="h-4 w-4" />
                    {isSendingInvitation
                      ? t('contactPortalTab.actions.sending', { defaultValue: 'Sending...' })
                      : t('contactPortalTab.actions.sendInvitation', { defaultValue: 'Send Portal Invitation' })}
                    </Button>
                  </div>
                </div>
              </div>}
            </div>
          ) : contact.contact_kind === 'shared_mailbox' ? (
            <div className="rounded-md border p-3 text-sm text-muted-foreground">
              <Badge variant="default-muted">{t('contactsPage.sharedMailbox')}</Badge>
            </div>
          ) : (
            <div className="border-t pt-6">
              <div className="space-y-4">
                <div className="flex items-center gap-2 text-sm text-muted-foreground">
                  <User className="h-4 w-4" />
                  <span>{t('contactPortalTab.activeAccess', { defaultValue: 'Portal access active' })}</span>
                </div>

                {/* Role Management */}
                <div className="space-y-2">
                  <Label>{t('contactPortalTab.roles.label', { defaultValue: 'Portal Roles' })}</Label>

                  {/* Display current roles */}
                  <div className="space-y-2">
                    {userRoles.length > 0 ? (
                      userRoles.map((role) => {
                        // The server refuses to leave a user with no role; don't offer it.
                        const isOnlyRole = userRoles.length === 1;
                        const removeButton = (
                          <Button
                            id="remove-permission-button"
                            variant="ghost"
                            size="sm"
                            onClick={(e) => {
                              if (isOnlyRole) {
                                e.preventDefault();
                                e.stopPropagation();
                                return;
                              }
                              handleRemoveRole(role.role_id);
                            }}
                            disabled={!currentUserPermissions.canUpdateRoles || isUpdating}
                            aria-disabled={isOnlyRole || undefined}
                            className={`text-red-500 hover:text-red-600${isOnlyRole ? ' cursor-not-allowed opacity-50' : ''}`}
                          >
                            {t('common.actions.remove', { defaultValue: 'Remove' })}
                          </Button>
                        );
                        return (
                          <div key={role.role_id} className="flex items-center justify-between p-2 bg-gray-50 rounded">
                            <span className="text-sm">{role.role_name}</span>
                            {isOnlyRole
                              ? (
                                <Tooltip content={t('msp/settings:errors.roles.lastRole', {
                                  defaultValue: 'A user must keep at least one role. Assign another role first, then remove this one.'
                                })}>
                                  {removeButton}
                                </Tooltip>
                              )
                              : removeButton}
                          </div>
                        );
                      })
                    ) : (
                      <p className="text-sm text-muted-foreground">{t('contactPortalTab.roles.none', { defaultValue: 'No roles assigned' })}</p>
                    )}
                  </div>

                  {/* Add new role */}
                  <div className="flex gap-2">
                    <CustomSelect
                      id="add-role"
                      value={selectedRoleId}
                      onValueChange={setSelectedRoleId}
                      disabled={!currentUserPermissions.canUpdateRoles || isUpdating}
                      options={clientRoles
                        .filter(role => !userRoles.some(userRole => userRole.role_id === role.role_id))
                        .map(role => ({
                          value: role.role_id,
                          label: role.role_name
                        }))}
                      placeholder={t('contactPortalTab.roles.placeholder', { defaultValue: 'Select role to add' })}
                      className="flex-1"
                    />
                    {selectedRoleId && (
                      <Button
                        id="add-role-button"
                        onClick={handleAddRole}
                        disabled={!currentUserPermissions.canUpdateRoles || isUpdating}
                        size="sm"
                      >
                        {t('contactPortalTab.roles.addButton', { defaultValue: 'Add Role' })}
                      </Button>
                    )}
                  </div>
                </div>

                {/* Which billing segments this portal user may see (F126).
                    Renders nothing for a client with a single profile. */}
                <PortalBillingProfileAccess
                  portalUserId={existingUser.user_id}
                  clientId={contact.client_id}
                  canEdit={currentUserPermissions.canUpdateRoles}
                />

                {/* Which segments this contact belongs to, and whether that
                    comes with the profile's tickets. Read-only: membership is
                    edited on the profile. */}
                <ContactBillingProfileAssociations contactNameId={contact.contact_name_id} />

                {/* Last Login Info */}
                {existingUser.last_login_at && (
                  <div className="p-3 rounded-lg border bg-gray-50">
                    <Label className="text-sm font-medium">{t('contactPortalTab.lastLogin.label', { defaultValue: 'Last Login' })}</Label>
                    <div className="mt-1 space-y-1">
                      <p className="text-sm text-muted-foreground">
                        {formatDate(existingUser.last_login_at)}
                      </p>
                      {existingUser.last_login_method && (
                        <p className="text-xs text-muted-foreground">
                          {t('contactPortalTab.lastLogin.via', { defaultValue: 'via {{method}}', method: existingUser.last_login_method })}
                        </p>
                      )}
                    </div>
                  </div>
                )}

                {/* User Status */}
                <div className="flex items-center justify-between p-3 rounded-lg border">
                  <div>
                    <Label htmlFor="user-status">{t('contactPortalTab.userStatus.label', { defaultValue: 'User Status' })}</Label>
                    <p className="text-sm text-muted-foreground">
                      {existingUser.is_inactive
                        ? t('contactPortalTab.userStatus.inactive', { defaultValue: 'User is currently inactive' })
                        : t('contactPortalTab.userStatus.active', { defaultValue: 'User is currently active' })}
                    </p>
                  </div>
                  <Switch
                    id="user-status"
                    checked={!existingUser.is_inactive}
                    onCheckedChange={async (checked) => {
                      if (!currentUserPermissions.canUpdateRoles) {
                        toast({
                          title: t('contactPortalTab.toast.permissionDeniedTitle', { defaultValue: 'Permission Denied' }),
                          description: t('contactPortalTab.toast.updateStatusPermissionDenied', { defaultValue: 'You do not have permission to update user status' }),
                          variant: "destructive"
                        });
                        return;
                      }
                      setIsUpdating(true);
                      try {
                        const updateResult = await updateClientUser(existingUser.user_id, { is_inactive: !checked });
                        if (isReturnedActionError(updateResult)) {
                          toast({
                            title: t('contactPortalTab.toast.errorTitle', { defaultValue: 'Error' }),
                            description: getErrorMessage(updateResult),
                            variant: "destructive"
                          });
                          return;
                        }
                        if (!updateResult) {
                          toast({
                            title: t('contactPortalTab.toast.errorTitle', { defaultValue: 'Error' }),
                            description: t('contactPortalTab.toast.userNotFound', { defaultValue: 'Client user not found' }),
                            variant: "destructive"
                          });
                          return;
                        }

                        toast({
                          title: t('contactPortalTab.toast.successTitle', { defaultValue: 'Success' }),
                          description: checked
                            ? t('contactPortalTab.toast.userActivated', { defaultValue: 'User activated successfully' })
                            : t('contactPortalTab.toast.userDeactivated', { defaultValue: 'User deactivated successfully' })
                        });
                        await loadData();
                      } catch (error) {
                        console.error('Error updating user status:', error);
                        toast({
                          title: t('contactPortalTab.toast.errorTitle', { defaultValue: 'Error' }),
                          description: t('contactPortalTab.toast.updateUserStatusFailed', { defaultValue: 'Failed to update user status' }),
                          variant: "destructive"
                        });
                      } finally {
                        setIsUpdating(false);
                      }
                    }}
                    disabled={!currentUserPermissions.canUpdateRoles || isUpdating}
                  />
                </div>
              </div>
            </div>
          )}

          <div className="border-t pt-6">
            <div className="space-y-4">
              <div>
                <Label className="text-sm font-medium">{t('portal.visibilityGroups.assignmentLabel', { defaultValue: 'Visibility group' })}</Label>
                <p className="text-sm text-muted-foreground">
                  {t('portal.visibilityGroups.assignmentHelp')}
                </p>
              </div>
              <CustomSelect
                id="visibility-group-assignment"
                value={selectedVisibilityGroupId || NO_GROUP_VALUE}
                onValueChange={handleVisibilityGroupSelect}
                disabled={!currentUserPermissions.canUpdateRoles || isUpdating}
                options={visibilityGroupSelectOptions}
                placeholder={t('portal.visibilityGroups.assignmentPlaceholder', { defaultValue: 'Select visibility assignment' })}
              />
              {!selectedVisibilityGroupId && (
                <p className="text-sm text-muted-foreground">
                  {t(isPortalAdmin
                    ? 'portal.visibilityGroups.noGroupAdminHelp'
                    : 'portal.visibilityGroups.noGroupContactHelp')}
                </p>
              )}
              {selectedGroupIsContactScoped && !isPortalAdmin && reportCount > 0 && (
                <p className="text-sm text-muted-foreground" id="visibility-group-report-count">
                  {t('portal.visibilityGroups.managerScopeNote', {
                    count: reportCount,
                    defaultValue: 'Their view also includes records of {{count}} people who report to them.'
                  })}
                </p>
              )}

              <div>
                <Label className="text-sm font-medium">{t('portal.visibilityGroups.manageLabel', { defaultValue: 'Visibility groups for client' })}</Label>
                <p className="text-sm text-muted-foreground">
                  {t('portal.visibilityGroups.manageHelp', { defaultValue: 'Create or edit groups of boards and use them for contact assignments.' })}
                </p>
              </div>

              <div className="space-y-3">
                <div className="space-y-2">
                  <Label htmlFor="visibility-group-name">{t('portal.visibilityGroups.nameLabel', { defaultValue: 'Group name' })}</Label>
                  <Input
                    id="visibility-group-name"
                    value={visibilityGroupName}
                    onChange={(event) => setVisibilityGroupName(event.target.value)}
                    placeholder={t('portal.visibilityGroups.nameLabel', { defaultValue: 'Group name' })}
                    disabled={isUpdating}
                  />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="visibility-group-description">{t('portal.visibilityGroups.descriptionLabel', { defaultValue: 'Description' })}</Label>
                  <TextArea
                    id="visibility-group-description"
                    value={visibilityGroupDescription}
                    onChange={(event) => setVisibilityGroupDescription(event.target.value)}
                    placeholder={t('portal.visibilityGroups.descriptionPlaceholder', { defaultValue: 'Optional description' })}
                    rows={3}
                    disabled={isUpdating}
                  />
                </div>

                <div className="space-y-2">
                  <Label>{t('portal.visibilityGroups.boardsLabel', { defaultValue: 'Boards' })}</Label>
                  {visibilityBoards.length > 0 ? (
                    <div className="space-y-2 rounded-lg border p-3 max-h-56 overflow-y-auto">
                      {visibilityBoards.map((board) => {
                        if (!board.board_id) {
                          return null;
                        }

                        const checked = visibilityGroupBoardIds.includes(board.board_id);
                        return (
                          <label
                            key={board.board_id}
                            className="flex items-center space-x-2 text-sm"
                          >
                            <Checkbox
                              id={`visibility-group-board-${board.board_id}`}
                              checked={checked}
                              onChange={() => handleToggleGroupBoard(board.board_id!)}
                              disabled={isUpdating}
                            />
                            <span>{board.board_name}</span>
                          </label>
                        );
                      })}
                    </div>
                  ) : (
                    <p className="text-sm text-muted-foreground">{t('portal.visibilityGroups.noBoards', { defaultValue: 'No boards available' })}</p>
                  )}
                </div>

                <RadioGroup
                  id="contact-visibility-ticket-scope"
                  name="contact-visibility-ticket-scope"
                  label={t('portal.visibilityGroups.scopeLabel')}
                  value={ticketScope}
                  onChange={(value) => setTicketScope(value as 'client' | 'contact')}
                  disabled={isUpdating}
                  orientation="vertical"
                  options={[
                    { value: 'client', label: t('portal.visibilityGroups.scopeClient'), description: t('portal.visibilityGroups.scopeClientDescription') },
                    { value: 'contact', label: t('portal.visibilityGroups.scopeContact'), description: t('portal.visibilityGroups.scopeContactDescription') },
                  ]}
                />
                <RadioGroup
                  id="contact-visibility-asset-scope"
                  name="contact-visibility-asset-scope"
                  label={t('portal.visibilityGroups.assetScopeLabel')}
                  value={assetScope}
                  onChange={(value) => setAssetScope(value as 'client' | 'contact')}
                  disabled={isUpdating}
                  orientation="vertical"
                  options={[
                    { value: 'client', label: t('portal.visibilityGroups.assetScopeClient'), description: t('portal.visibilityGroups.assetScopeClientDescription') },
                    { value: 'contact', label: t('portal.visibilityGroups.assetScopeContact'), description: t('portal.visibilityGroups.assetScopeContactDescription') },
                  ]}
                />
                <RadioGroup
                  id="contact-visibility-project-scope"
                  name="contact-visibility-project-scope"
                  label={t('portal.visibilityGroups.projectScopeLabel')}
                  value={projectScope}
                  onChange={(value) => setProjectScope(value as 'client' | 'contact')}
                  disabled={isUpdating}
                  orientation="vertical"
                  options={[
                    { value: 'client', label: t('portal.visibilityGroups.projectScopeClient'), description: t('portal.visibilityGroups.projectScopeClientDescription') },
                    { value: 'contact', label: t('portal.visibilityGroups.projectScopeContact'), description: t('portal.visibilityGroups.projectScopeContactDescription') },
                  ]}
                />
                <RadioGroup
                  id="contact-visibility-service-request-scope"
                  name="contact-visibility-service-request-scope"
                  label={t('portal.visibilityGroups.serviceRequestScopeLabel')}
                  value={serviceRequestScope}
                  onChange={(value) => setServiceRequestScope(value as 'client' | 'contact' | 'group')}
                  disabled={isUpdating}
                  orientation="vertical"
                  options={[
                    { value: 'client', label: t('portal.visibilityGroups.serviceRequestScopeClient'), description: t('portal.visibilityGroups.serviceRequestScopeClientDescription') },
                    { value: 'contact', label: t('portal.visibilityGroups.serviceRequestScopeContact'), description: t('portal.visibilityGroups.serviceRequestScopeContactDescription') },
                    { value: 'group', label: t('portal.visibilityGroups.serviceRequestScopeGroup'), description: t('portal.visibilityGroups.serviceRequestScopeGroupDescription') },
                  ]}
                />
                <div className="flex items-end justify-end gap-2">
                  {editingVisibilityGroupId && (
                    <Button
                      id="visibility-group-cancel-button"
                      variant="outline"
                      size="sm"
                      onClick={resetVisibilityGroupForm}
                      disabled={isUpdating}
                    >
                      {t('contactPortalTab.actions.cancel', { defaultValue: 'Cancel' })}
                    </Button>
                  )}
                  <Button
                    id="visibility-group-save-button"
                    size="sm"
                    onClick={handleSaveVisibilityGroup}
                    disabled={isUpdating || !visibilityGroupName.trim()}
                  >
                    {editingVisibilityGroupId
                      ? t('portal.visibilityGroups.updateGroup', { defaultValue: 'Update group' })
                      : t('portal.visibilityGroups.createGroup', { defaultValue: 'Create group' })}
                  </Button>
                </div>
              </div>
            </div>

            <div className="mt-4 space-y-3">
              {visibilityGroups.length > 0 ? (
                visibilityGroups.map((group) => (
                  <div key={group.group_id} className="rounded-lg border p-3">
                    <div className="flex items-start justify-between gap-3">
                      <div className="space-y-1">
                        <p className="text-sm font-medium">{group.name}</p>
                        <p className="text-xs text-muted-foreground">
                          {t('portal.visibilityGroups.scopeSummary', {
                            defaultValue: 'Tickets: {{tickets}} · Devices: {{devices}} · Projects: {{projects}} · Service requests: {{serviceRequests}}',
                            tickets: t(group.ticket_scope === 'contact' ? 'portal.visibilityGroups.scopeSummaryOwn' : 'portal.visibilityGroups.scopeSummaryAll'),
                            devices: t(group.asset_scope === 'contact' ? 'portal.visibilityGroups.scopeSummaryOwn' : 'portal.visibilityGroups.scopeSummaryAll'),
                            projects: t(group.project_scope === 'contact' ? 'portal.visibilityGroups.scopeSummaryOwn' : 'portal.visibilityGroups.scopeSummaryAll'),
                            serviceRequests: t(
                              group.service_request_scope === 'client'
                                ? 'portal.visibilityGroups.serviceRequestSummaryClient'
                                : group.service_request_scope === 'group'
                                  ? 'portal.visibilityGroups.scopeSummaryGroup'
                                  : 'portal.visibilityGroups.serviceRequestSummaryContact'
                            ),
                          })} · {t('contactPortalTab.boardCount', { defaultValue: '{{count}} boards', count: group.board_count })}
                        </p>
                        {group.description ? (
                          <p className="text-xs text-muted-foreground">{group.description}</p>
                        ) : null}
                      </div>
                      <div className="flex gap-2">
                        <Button
                          id={`visibility-group-edit-${group.group_id}`}
                          variant="outline"
                          size="sm"
                          onClick={() => handleEditVisibilityGroup(group.group_id)}
                          disabled={isUpdating}
                        >
                          {t('contactPortalTab.actions.edit', { defaultValue: 'Edit' })}
                        </Button>
                        <Button
                          id={`visibility-group-delete-${group.group_id}`}
                          variant="outline"
                          size="sm"
                          onClick={() => handleDeleteVisibilityGroup(group.group_id)}
                          disabled={isUpdating}
                          className="text-red-600"
                        >
                          {t('contactPortalTab.actions.delete', { defaultValue: 'Delete' })}
                        </Button>
                      </div>
                    </div>
                  </div>
                ))
              ) : (
                <p className="text-sm text-muted-foreground">{t('portal.visibilityGroups.empty', { defaultValue: 'No visibility groups yet' })}</p>
              )}
            </div>
          </div>

          {/* Invitation History */}
          <div className="border-t pt-6">
            <div className="space-y-4">
                <div className="flex items-start justify-between gap-3">
                  <div>
                  <h4 className="text-sm font-medium">{t('contactPortalTab.history.title', { defaultValue: 'Invitation History' })}</h4>
                  <p className="text-sm text-muted-foreground">
                    {t('contactPortalTab.history.description', { defaultValue: 'Recent portal invitations sent to this contact' })}
                  </p>
                </div>
                <Button
                  id="refresh-invitation-history-button"
                  variant="outline"
                  size="sm"
                  onClick={handleRefreshInvitationHistory}
                  disabled={isRefreshingInvitationHistory}
                  className="flex items-center gap-2"
                  >
                  <RefreshCw className={`h-4 w-4 ${isRefreshingInvitationHistory ? 'animate-spin' : ''}`} />
                  {isRefreshingInvitationHistory
                    ? t('contactPortalTab.actions.refreshing', { defaultValue: 'Refreshing...' })
                    : t('contactPortalTab.actions.refresh', { defaultValue: 'Refresh' })}
                </Button>
              </div>

              {invitationHistory.length > 0 ? (
                <div className="space-y-2">
                  {invitationHistory.map((invitation) => (
                    <div key={invitation.invitation_id} className="flex items-center justify-between p-3 border rounded-lg">
                      <div className="space-y-1">
                        <div className="flex items-center gap-2">
                          <span className="text-sm font-medium">{invitation.email}</span>
                          <Badge variant={getStatusBadgeVariant(invitation.status)} size="sm">
                            {t(`contactPortalTab.history.status.${invitation.status}`, {
                              defaultValue: invitation.status
                            })}
                          </Badge>
                        </div>
                        <div className="text-xs text-muted-foreground">
                          {t('contactPortalTab.history.sentPrefix', { defaultValue: 'Sent:' })} {formatDate(invitation.created_at)}
                          {/* A resend renews this same invitation, so without
                              this the history would still show only the day it
                              was first created. */}
                          {invitation.last_sent_at && (
                            <span> • {t('contactPortalTab.history.lastSentPrefix', { defaultValue: 'Last sent:' })} {formatDate(invitation.last_sent_at)}</span>
                          )}
                          {/* How many times it was sent again, so "Last sent"
                              is not the only trace of a chase-up. */}
                          {invitation.resend_count ? (
                            <span> • {t('contactPortalTab.history.resendCount', {
                              count: invitation.resend_count,
                              defaultValue_one: 'sent again once',
                              defaultValue_other: 'sent again {{count}} times',
                            })}</span>
                          ) : null}
                          {invitation.status === 'pending' && (
                            <span> • {t('contactPortalTab.history.expiresPrefix', { defaultValue: 'Expires:' })} {formatDate(invitation.expires_at)}</span>
                          )}
                          {invitation.used_at && (
                            <span> • {t('contactPortalTab.history.usedPrefix', { defaultValue: 'Used:' })} {formatDate(invitation.used_at)}</span>
                          )}
                        </div>
                        {/* The link is refused when it is opened even though
                            its expiry has not passed, so the row says why
                            instead of leaving the MSP to wonder why an
                            invitation sent yesterday reads as expired. */}
                        {invitation.unusable_reason && (
                          <div className="text-xs text-[rgb(var(--color-status-warning))]">
                            {invitation.unusable_reason === 'contact_inactive'
                              ? t('contactPortalTab.history.unusable.contactInactive', {
                                defaultValue: 'This contact is inactive, so the link cannot be used. Reactivate the contact, then send a new invitation.',
                              })
                              : t('contactPortalTab.history.unusable.emailChanged', {
                                defaultValue: 'This invitation was sent to an address the contact no longer has, so the link no longer works. Resend it to mail a new link to the contact\'s current address.',
                              })}
                          </div>
                        )}
                      </div>

                      {currentUserPermissions.canInvite && (
                        <div className="flex items-center gap-2">
                          {(invitation.status === 'pending' || invitation.status === 'expired' || invitation.status === 'revoked') && (
                            <Button
                              id={`resend-invitation-${invitation.invitation_id}`}
                              variant="outline"
                              size="sm"
                              onClick={() => handleResendInvitation(invitation.invitation_id)}
                              disabled={resendingInvitationId === invitation.invitation_id}
                            >
                              {resendingInvitationId === invitation.invitation_id
                                ? t('contactPortalTab.actions.resending', { defaultValue: 'Resending...' })
                                : t('contactPortalTab.actions.resend', { defaultValue: 'Resend' })}
                            </Button>
                          )}
                          {invitation.status === 'pending' && (
                            <Button
                              id={`revoke-invitation-${invitation.invitation_id}`}
                              variant="ghost"
                              size="sm"
                              onClick={() => handleRevokeInvitation(invitation.invitation_id)}
                              disabled={isUpdating}
                              className="text-red-500 hover:text-red-600"
                            >
                              {t('contactPortalTab.actions.revoke', { defaultValue: 'Revoke' })}
                            </Button>
                          )}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              ) : (
                <p className="text-sm text-muted-foreground">
                  {t('contactPortalTab.history.empty', { defaultValue: 'No portal invitations have been sent to this contact yet.' })}
                </p>
              )}
            </div>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
