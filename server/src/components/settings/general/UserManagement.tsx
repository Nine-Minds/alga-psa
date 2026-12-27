'use client'


import React, { useState, useEffect, useMemo } from 'react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@alga-psa/ui/components/Card';
import UserList from './UserList';
import SeatTechnicianUsers from './SeatTechnicianUsers';
import { useCapability } from '@alga-psa/ui/hooks';
import { listCoManagedSeatTechniciansAction, type CoManagedSeatTechnicianListing } from '@/lib/actions/coManagedSeatActions';
import { getAllUsers, getUserWithRoles, getMSPRoles, getClientPortalRoles } from '@alga-psa/user-composition/actions/userQueryActions';
import { getUserAvatarUrlsBatchAction } from '@alga-psa/user-composition/actions/avatarActions';
import { addUser } from '@alga-psa/users/actions/user-actions/userActions';
import UserPicker from '@alga-psa/ui/components/UserPicker';
import { getContactsByClient, getAllContacts } from '@alga-psa/clients/actions/queryActions';
import { searchClientsForPicker } from '@alga-psa/clients/actions/clientPickerActions';
import { addContact, getContactsEligibleForInvitation } from '@alga-psa/clients/actions/contact-actions/contactActions';
import { sendPortalInvitation, createClientPortalUser } from '@alga-psa/client-portal/actions/portal-actions/portalInvitationActions';
import type { PortalInvitationErrorCode } from '@alga-psa/portal-shared/types';
import { CopyClientPortalLinkButton } from './CopyClientPortalLinkButton';
import { sendUserInvitation, getUserInvitations, revokeUserInvitation, type UserInvitationErrorCode } from '@alga-psa/users/actions/user-actions/userInvitationActions';
import { getUserInvitationSettings, updateUserInvitationSettings } from '@alga-psa/users/actions/user-actions/userInvitationSettingsActions';
import { DEFAULT_USER_INVITATION_VALIDITY_DAYS } from '@alga-psa/users/lib/userInvitationValidity';

type PendingUserInvitation = Awaited<ReturnType<typeof getUserInvitations>>[number];

const PORTAL_INVITE_ERROR_KEYS: Partial<Record<PortalInvitationErrorCode, string>> = {
  PERMISSION_DENIED_INVITE: 'users.messages.error.permissionDeniedInvite',
  PERMISSION_DENIED_CREATE: 'users.messages.error.permissionDeniedCreate',
  EMAIL_NOT_CONFIGURED: 'users.messages.error.emailNotConfigured',
  CONTACT_NOT_FOUND: 'users.messages.error.contactNotFound',
  CONTACT_MISSING_EMAIL: 'users.messages.error.contactMissingEmailGeneric',
  CONTACT_INVALID_EMAIL: 'users.messages.error.contactInvalidEmail',
  CONTACT_INACTIVE: 'users.messages.error.contactInactive',
  RATE_LIMITED: 'users.messages.error.invitationRateLimited',
  USER_EXISTS_FOR_CONTACT: 'users.messages.error.portalUserExistsForContact',
  PORTAL_USER_ALREADY_EXISTS: 'users.messages.error.portalUserExists',
  NO_DEFAULT_CLIENT: 'users.messages.error.noDefaultClient',
  NO_DEFAULT_LOCATION: 'users.messages.error.noDefaultLocation',
  NO_LOCATION_EMAIL: 'users.messages.error.noLocationEmail',
  BASE_URL_NOT_CONFIGURED: 'users.messages.error.noBaseUrl',
  INVITATION_FAILED: 'users.messages.error.sendInvitation',
  PASSWORD_TOO_SHORT: 'users.messages.error.passwordTooShort',
  CREATE_USER_FAILED: 'users.messages.error.createClientPortalUser',
  PORTAL_ROLE_NOT_CONFIGURED: 'users.messages.error.portalRoleNotConfigured'
};

// Same idea as PORTAL_INVITE_ERROR_KEYS, but for the internal-team-member
// email invite flow (sendUserInvitation) — mirrors the client-portal mapping
// so the same "create user" form can show either flavor of invitation error.
const USER_INVITE_ERROR_KEYS: Partial<Record<UserInvitationErrorCode, string>> = {
  PERMISSION_DENIED_INVITE: 'users.messages.error.permissionDeniedInvite',
  EMAIL_NOT_CONFIGURED: 'users.messages.error.emailNotConfigured',
  EMAIL_ALREADY_EXISTS: 'users.messages.error.emailAlreadyInUse',
  INVALID_EMAIL: 'users.messages.error.invalidEmail',
  ROLE_REQUIRED: 'users.messages.error.roleRequired',
  INVALID_ROLE: 'users.messages.error.invalidRole',
  BASE_URL_NOT_CONFIGURED: 'users.messages.error.noBaseUrl',
  INVITATION_FAILED: 'users.messages.error.sendInvitation',
  LICENSE_LIMIT_REACHED: 'users.messages.error.licenseLimitReached',
  SOLO_PLAN_LIMIT: 'users.messages.error.soloPlanLimit',
  INVITATION_NOT_FOUND: 'users.messages.error.invitationNotFound',
  REVOKE_FAILED: 'users.messages.error.revokeInvitation'
};

const GENERIC_USER_INVITE_ERROR_CODES: ReadonlySet<UserInvitationErrorCode> = new Set([
  'INVITATION_FAILED'
]);
import { ClientPicker } from '@alga-psa/ui/components/ClientPicker';
import { ContactPicker } from '@alga-psa/ui/components/ContactPicker';
import toast from 'react-hot-toast';
import { handleError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import { IUser, IRole, isLicensedUserType, isClientUserType } from '@alga-psa/types';
import { Button } from '@alga-psa/ui/components/Button';
import { FieldWarnings } from '@alga-psa/ui/components/FieldWarnings';
import { Input } from '@alga-psa/ui/components/Input';
import { SearchInput } from '@alga-psa/ui/components/SearchInput';
import { Label } from '@alga-psa/ui/components/Label';
import CustomSelect, { SelectOption } from '@alga-psa/ui/components/CustomSelect';
import ViewSwitcher, { ViewSwitcherOption } from '@alga-psa/ui/components/ViewSwitcher';
import { Tabs, TabsList, TabsTrigger, TabsContent } from '@alga-psa/ui/components/Tabs';
import { Eye, EyeOff } from 'lucide-react';
import { getLicenseUsageAction, getUserSeatAvailabilityAction, type UserSeatAvailability } from '@/lib/actions/licensingActions';
import { LicenseLimitMessage } from './LicenseLimitMessage';
import { useRouter } from 'next/navigation';
import type { LicenseUsage } from '@alga-psa/licensing/server';
import { translateFieldValidation, validateContactName, validateEmailAddress, validateEmailAddressField, validatePassword, getPasswordRequirements, isValidEmail } from '@alga-psa/validation';
import LoadingIndicator from '@alga-psa/ui/components/LoadingIndicator';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { parseContactActionError } from '@alga-psa/clients/lib/contactActionErrorCodes';
import OrgChart from './org-chart/OrgChart';
import QuickAddContact from '@alga-psa/clients/components/contacts/QuickAddContact';
import { useTier } from '@/context/TierContext';

const UserManagement = (): React.JSX.Element => {
  const { t } = useTranslation('msp/settings');
  // Field messages live under common:clients.validation.*, not this page's namespace.
  const { t: tValidation } = useTranslation('common');

  const translatePortalInvitationError = (
    result: { error?: string; errorCode?: PortalInvitationErrorCode },
    defaultKey: string
  ): string => {
    if (result.errorCode) {
      const key = PORTAL_INVITE_ERROR_KEYS[result.errorCode];
      if (key) {
        return t(key, { defaultValue: result.error ?? undefined });
      }
    }
    return result.error || t(defaultKey);
  };

  const translateUserInvitationError = (
    result: { error?: string; errorCode?: UserInvitationErrorCode },
    defaultKey: string
  ): string => {
    if (result.errorCode) {
      if (GENERIC_USER_INVITE_ERROR_CODES.has(result.errorCode) && result.error) {
        return result.error;
      }
      const key = USER_INVITE_ERROR_KEYS[result.errorCode];
      if (key) {
        return t(key, { defaultValue: result.error ?? undefined });
      }
    }
    return result.error || t(defaultKey);
  };
  const [users, setUsers] = useState<IUser[]>([]);
  const [roles, setRoles] = useState<IRole[]>([]);
  const [contacts, setContacts] = useState<any[]>([]);
  const [filterStatus, setFilterStatus] = useState<'all' | 'active' | 'inactive'>('active');
  const [searchTerm, setSearchTerm] = useState('');
  const [clientFilterState, setClientFilterState] = useState<'all' | 'active' | 'inactive'>('active');
  const [clientClientTypeFilter, setClientClientTypeFilter] = useState<'all' | 'company' | 'individual'>('all');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [showNewUserForm, setShowNewUserForm] = useState(false);
  const [showPassword, setShowPassword] = useState(false);
  const [pwdReq, setPwdReq] = useState({minLength:false,hasUpper:false,hasLower:false,hasNumber:false,hasSpecial:false});
  const [portalType, setPortalType] = useState<'msp' | 'client'>('msp');
  const [selectedClientId, setSelectedClientId] = useState<string | null>(null);
  const [selectedContactId, setSelectedContactId] = useState<string | null>(null);
  const [isQuickAddContactOpen, setIsQuickAddContactOpen] = useState(false);
  const [newUser, setNewUser] = useState({ 
    firstName: '',
    lastName: '',
    email: '',
    password: '',
    role: '',
    clientId: '',
    reportsTo: ''
  });
  const [requirePwdChange, setRequirePwdChange] = useState(false);
  const [licenseUsage, setLicenseUsage] = useState<LicenseUsage | null>(null);
  const [seatAvailability, setSeatAvailability] = useState<UserSeatAvailability | null>(null);
  const [errorIsSeatLimit, setErrorIsSeatLimit] = useState(false);
  const router = useRouter();
  // Seat technicians are listed apart from staff only while the seat capability is open; closed, this screen is unchanged.
  const seatCapability = useCapability('co-managed-seat');
  const seatsListed = portalType === 'msp' && (seatCapability.enabled || seatCapability.admitted);
  const [seatListings, setSeatListings] = useState<Record<string, CoManagedSeatTechnicianListing> | null>(null);
  const [seatListingsFailed, setSeatListingsFailed] = useState(false);
  const [fieldWarnings, setFieldWarnings] = useState<Record<string, string[]>>({});
  const [fieldErrors, setFieldErrors] = useState<{
    first_name: string[];
    last_name: string[];
    email: string[];
  }>({
    first_name: [],
    last_name: [],
    email: []
  });
  const [contactValidationError, setContactValidationError] = useState<string | null>(null);
  const [userView, setUserView] = useState<'list' | 'org'>('list');
  const [pendingInvitations, setPendingInvitations] = useState<PendingUserInvitation[]>([]);
  const [revokingInvitationId, setRevokingInvitationId] = useState<string | null>(null);
  const [invitationValidityDays, setInvitationValidityDays] = useState(
    DEFAULT_USER_INVITATION_VALIDITY_DAYS
  );
  const [invitationSettingsLoading, setInvitationSettingsLoading] = useState(true);
  const [invitationSettingsSaving, setInvitationSettingsSaving] = useState(false);
  const [invitationSettingsReadable, setInvitationSettingsReadable] = useState(true);
  const { isSolo } = useTier();
  const soloMspUserLimitReached = portalType === 'msp' && isSolo && (licenseUsage?.used ?? 0) >= 1;
  const soloMspLimitMessage = t('users.messages.error.soloPlanLimit', { defaultValue: 'Solo plan is limited to 1 user. Upgrade to Pro to add more users.' });
  // Seat state as the server's own seat checks answer it, never recomputed here.
  // An invitation also counts pending invitations, so it is refused first.
  const mspSeatLimitReached = portalType === 'msp' && seatAvailability?.inviteRefusal === 'LICENSE_LIMIT_REACHED';
  const seatsHeldByInvitations = mspSeatLimitReached
    && seatAvailability?.createRefusal === null
    && seatAvailability.pendingInvitations > 0;
  const formSeatLimitReached = portalType === 'msp' && (
    newUser.password ? seatAvailability?.createRefusal : seatAvailability?.inviteRefusal
  ) === 'LICENSE_LIMIT_REACHED';
  const seatLimitMessage = seatsHeldByInvitations
    ? t('users.license.invitationsHoldSeats', {
        count: seatAvailability?.pendingInvitations ?? 0,
        defaultValue_one: '{{count}} pending invitation is holding the last free license, so no new invitation can be sent. Revoke it or add licenses.',
        defaultValue_other: '{{count}} pending invitations are holding the remaining licenses, so no new invitation can be sent. Revoke one or add licenses.',
      })
    : t('users.license.limitReached', { defaultValue: 'All of your MSP user licenses are in use.' });

  const extractErrorMessage = (error: unknown): string => {
    if (typeof error === 'string') {
      return error.trim();
    }
    if (error instanceof Error) {
      return error.message.trim();
    }
    if (
      error &&
      typeof error === 'object' &&
      'message' in error &&
      typeof (error as { message?: unknown }).message === 'string'
    ) {
      return (error as { message: string }).message.trim();
    }
    return '';
  };

  const normalizeCreateUserError = (error: unknown): string => {
    const rawMessage = extractErrorMessage(error);
    if (!rawMessage) {
      return t('users.messages.error.createUser');
    }

    if (rawMessage.includes('EMAIL_EXISTS:') || rawMessage.includes('VALIDATION_ERROR:')) {
      return rawMessage.replace('EMAIL_EXISTS:', '').replace('VALIDATION_ERROR:', '').trim();
    }

    if (/already exists|duplicate key value|unique constraint/i.test(rawMessage)) {
      if (rawMessage.includes('already exists for this contact or email address')) {
        return t('users.messages.error.portalUserExists');
      }
      if (rawMessage.includes('already exists for this contact')) {
        return t('users.messages.error.portalUserExistsForContact');
      }
      return t('users.messages.error.emailAlreadyInUse');
    }

    if (/cannot assign/i.test(rawMessage)) {
      return t('users.messages.error.selectAppropriateRole');
    }

    return rawMessage;
  };

  const reportCreateUserError = (error: unknown): void => {
    const message = normalizeCreateUserError(error);
    toast.error(message);
    setError(message);
  };

  useEffect(() => {
    setLoading(true);
    fetchUsers();
    fetchRoles();
    fetchLicenseUsage();
    if (portalType === 'msp') {
      fetchPendingInvitations();
      fetchInvitationSettings();
      fetchSeatAvailability();
    }
    if (portalType === 'client') {
      fetchContacts();
    }
  }, [portalType]);

  useEffect(() => {
    if (portalType !== 'msp') {
      setUserView('list');
    }
  }, [portalType]);

  // Licenses bought in another tab show up here as soon as this tab is back in front.
  useEffect(() => {
    if (portalType !== 'msp') return;
    const refreshSeats = () => {
      void fetchSeatAvailability();
      void fetchLicenseUsage();
    };
    window.addEventListener('focus', refreshSeats);
    return () => window.removeEventListener('focus', refreshSeats);
  }, [portalType]);

  useEffect(() => {
    if (portalType === 'client') {
      fetchContacts();
    }
    setSelectedContactId(null);
  }, [selectedClientId]);

  useEffect(() => {
    if (portalType === 'client') {
      fetchContacts();
    }
  }, [newUser.password]);

  // Show live password requirements feedback when typing
  useEffect(() => {
    const pw = newUser.password || '';
    setPwdReq(getPasswordRequirements(pw));
  }, [newUser.password]);

  // Validation functions
  const validateField = (fieldName: keyof typeof fieldErrors, value: string) => {
    let error: string | null = null;
    let errors: string[] = [];
    
    switch (fieldName) {
      case 'first_name':
        error = validateContactName(value);
        if (error) errors = [error];
        break;
      case 'last_name':
        error = validateContactName(value);
        if (error) errors = [error];
        break;
      case 'email': {
        const result = translateFieldValidation(validateEmailAddressField(value), tValidation);
        error = result.error;
        if (error) errors = [error];
        // Plausibility only; never gates the invite.
        setFieldWarnings(prev => ({ ...prev, email: result.warnings }));
        break;
      }
      default:
        errors = [];
    }
    
    setFieldErrors(prev => ({
      ...prev,
      [fieldName]: errors
    }));
    
    return errors.length === 0;
  };

  const validateAllFields = () => {
    const firstNameValid = validateField('first_name', newUser.firstName);
    const lastNameValid = validateField('last_name', newUser.lastName);
    const emailValid = validateField('email', newUser.email);
    
    return firstNameValid && lastNameValid && emailValid;
  };

  const handleFieldChange = (fieldName: keyof typeof fieldErrors, value: string) => {
    // Update the user state using the camelCase property names
    const userFieldMap = {
      first_name: 'firstName',
      last_name: 'lastName',
      email: 'email'
    } as const;

    const userField = userFieldMap[fieldName];
    setNewUser(prev => ({ ...prev, [userField]: value }));

    // Clear existing errors when user starts typing (but don't validate yet)
    if (fieldErrors[fieldName].length > 0) {
      setFieldErrors(prev => ({
        ...prev,
        [fieldName]: []
      }));
    }
  };

  const fetchLicenseUsage = async (): Promise<void> => {
    if (portalType === 'msp') {
      try {
        const result = await getLicenseUsageAction();
        if (result.success && result.data) {
          setLicenseUsage(result.data);
        }
      } catch (err) {
        console.error('Error fetching license usage:', err);
      }
    }
  };

  const fetchSeatAvailability = async (): Promise<void> => {
    try {
      setSeatAvailability(await getUserSeatAvailabilityAction());
    } catch (err) {
      console.error('Error fetching seat availability:', err);
      setSeatAvailability(null);
    }
  };

  const fetchPendingInvitations = async (): Promise<void> => {
    try {
      const invitations = await getUserInvitations();
      setPendingInvitations(invitations.filter(inv => inv.status === 'pending'));
    } catch (err) {
      console.error('Error fetching pending team invitations:', err);
    }
  };

  const fetchInvitationSettings = async (): Promise<void> => {
    try {
      const settings = await getUserInvitationSettings();
      if (isActionPermissionError(settings)) {
        // No settings read: hide the control instead of showing a validity this
        // viewer cannot see or change.
        setInvitationSettingsReadable(false);
        return;
      }
      setInvitationValidityDays(settings.invitationValidityDays);
    } catch (err) {
      console.error('Error fetching team invitation settings:', err);
    } finally {
      setInvitationSettingsLoading(false);
    }
  };

  // A curated set inside the allowed 1–30 days; a validity stored outside it
  // (a hand-edited setting) is offered too rather than silently reading as
  // something else.
  const invitationValidityOptions = useMemo<SelectOption[]>(() => {
    const days = [...new Set([1, 2, 3, 5, 7, 14, 21, 30, invitationValidityDays])]
      .sort((left, right) => left - right);
    return days.map((count) => ({
      value: String(count),
      label: t('users.invitations.validityOption', {
        count,
        defaultValue_one: '{{count}} day',
        defaultValue_other: '{{count}} days'
      })
    }));
  }, [invitationValidityDays, t]);

  const handleInvitationValidityDaysChange = async (next: string): Promise<void> => {
    const days = Number(next);
    if (!Number.isFinite(days) || days === invitationValidityDays) return;

    const previous = invitationValidityDays;
    setInvitationValidityDays(days);
    setInvitationSettingsSaving(true);

    try {
      const result = await updateUserInvitationSettings({ invitationValidityDays: days });
      if (isActionPermissionError(result)) {
        setInvitationValidityDays(previous);
        handleError(result);
        return;
      }

      setInvitationValidityDays(result.invitationValidityDays);
      toast.success(
        t('users.invitations.validityUpdated', {
          count: result.invitationValidityDays,
          defaultValue_one: 'New invitations will stay valid for {{count}} day',
          defaultValue_other: 'New invitations will stay valid for {{count}} days'
        })
      );
    } catch (err) {
      setInvitationValidityDays(previous);
      handleError(
        err,
        t('users.invitations.validityUpdateFailed', {
          defaultValue: 'Failed to update the team invitation validity'
        })
      );
    } finally {
      setInvitationSettingsSaving(false);
    }
  };

  const handleRevokeInvitation = async (invitationId: string): Promise<void> => {
    setRevokingInvitationId(invitationId);
    try {
      const result = await revokeUserInvitation(invitationId);
      if (result.success) {
        toast.success(t('users.messages.success.invitationRevoked', { defaultValue: 'Invitation revoked' }));
        await fetchPendingInvitations();
        void fetchSeatAvailability();
      } else {
        toast.error(translateUserInvitationError(result, 'users.messages.error.revokeInvitation'));
      }
    } catch (err) {
      console.error('Error revoking team invitation:', err);
      toast.error(t('users.messages.error.revokeInvitation', { defaultValue: 'Failed to revoke invitation' }));
    } finally {
      setRevokingInvitationId(null);
    }
  };

  const formatInvitationExpiry = (dateValue: string): string =>
    new Date(dateValue).toLocaleDateString('en-US', {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit'
    });

  const fetchSeatListings = async (): Promise<void> => {
    try {
      const listings = await listCoManagedSeatTechniciansAction();
      setSeatListings(Object.fromEntries(listings.map((listing) => [listing.userId, listing])));
      setSeatListingsFailed(false);
    } catch (err) {
      // The screen falls back to the single list it had before rather than staying empty.
      console.error('Error fetching seat technicians:', err);
      setSeatListings(null);
      setSeatListingsFailed(true);
    }
  };

  useEffect(() => {
    if (seatsListed) void fetchSeatListings();
    else { setSeatListings(null); setSeatListingsFailed(false); }
  }, [seatsListed]);

  const fetchUsers = async (): Promise<void> => {
    try {
      const fetchedUsers = await getAllUsers(true);
      console.log('All fetched users:', fetchedUsers);
      
      // Filter users based on portal type
      const filteredByType = portalType === 'msp' 
        ? fetchedUsers.filter(user => isLicensedUserType(user.user_type) || !user.user_type)
        : fetchedUsers.filter(user => isClientUserType(user.user_type));
      
      console.log(`Filtered ${portalType} users:`, filteredByType);
      
      const sortedUsers = [...filteredByType].sort((a, b) =>
        (a.first_name || '').toLowerCase().localeCompare((b.first_name || '').toLowerCase())
      );
      setUsers(sortedUsers);
      setLoading(false);
    } catch (err) {
      console.error('Error fetching users:', err);
      setError(t('users.messages.error.fetchUsers'));
      setLoading(false);
    }
  };

  const fetchRoles = async (): Promise<void> => {
    try {
      const fetchedRoles = portalType === 'msp' 
        ? await getMSPRoles()
        : await getClientPortalRoles();
      
      console.log(`Fetched ${portalType} roles:`, fetchedRoles);
      setRoles(fetchedRoles);

      // Set default role to the first role in the list
      if (fetchedRoles.length > 0) {
        setNewUser(prevState => ({ ...prevState, role: fetchedRoles[0].role_id }));
      } else {
        console.warn(`No ${portalType} roles found`);
      }
    } catch (err) {
      console.error('Error fetching roles:', err);
      setError(t('users.messages.error.fetchRoles'));
    }
  };

  const fetchContacts = async (): Promise<void> => {
    try {
      const invitationMode = portalType === 'client' && !newUser.password;
      if (invitationMode) {
        const cs = await getContactsEligibleForInvitation(selectedClientId || undefined, 'active' as any);
        setContacts(cs);
      } else {
        if (selectedClientId) {
          const cs = await getContactsByClient(selectedClientId, 'active' as any);
          setContacts(cs);
        } else {
          const cs = await getAllContacts('active' as any);
          setContacts(cs);
        }
      }
    } catch (err) {
      console.error('Error fetching contacts:', err);
      setContacts([]);
    }
  };

  const filteredUsers = users.filter(user => {
    const isStatusMatch =
      filterStatus === 'all' ||
      (filterStatus === 'active' && !user.is_inactive) ||
      (filterStatus === 'inactive' && user.is_inactive);

    const fullName = `${user.first_name || ''} ${user.last_name || ''}`.toLowerCase();
    const isNameMatch = fullName.includes(searchTerm.toLowerCase()) ||
      user.email.toLowerCase().includes(searchTerm.toLowerCase());

    return isStatusMatch && isNameMatch;
  });

  // MSP staff are the users without a live seat; seat technicians are listed in their own section.
  const seatsSplit = seatsListed && seatListings !== null;
  // The staff list waits for the split, so seat technicians never flash up as staff.
  const seatsPending = seatsListed && seatListings === null && !seatListingsFailed;
  const staffUsers = seatsSplit ? users.filter(user => !seatListings[user.user_id]) : users;
  const staffFilteredUsers = seatsSplit ? filteredUsers.filter(user => !seatListings[user.user_id]) : filteredUsers;
  const seatTechnicianUsers = seatsSplit ? filteredUsers.filter(user => seatListings[user.user_id]) : [];

  const handleCreateUser = async () => {
    try {
      // Clear any previous errors
      setError(null);
      setErrorIsSeatLimit(false);
      
      // Validate all fields first
      const fieldsValid = validateAllFields();
      if (!fieldsValid) {
        setError(t('users.messages.error.fixValidationErrors'));
        return;
      }
      
      // Password is optional for both portal types — leaving it blank sends
      // an email invitation (client-portal or internal-team) instead of
      // requiring the admin to invent and hand over a temporary password.
      if (!newUser.firstName || !newUser.lastName || !newUser.email) {
        setError(t('users.messages.error.fillRequiredFields'));
        return;
      }

      if (portalType === 'client') {
        if (!newUser.password) {
          // Check for validation errors before sending invitation
          if (contactValidationError) {
            toast.error(t('users.messages.error.fixValidationBeforeInvitation'));
            return;
          }
          
          if (selectedContactId) {
            try {
              const invitationResult = await sendPortalInvitation(selectedContactId);
              if (invitationResult.success) {
                toast.success(t('users.messages.success.portalInvitationSent'));
              } else {
                toast(translatePortalInvitationError(invitationResult, 'users.messages.error.sendInvitation'), { icon: '⚠️', duration: 5000 });
              }
            } catch (inviteError) {
              toast(t('users.messages.error.sendInvitationManual'), { icon: '⚠️', duration: 5000 });
            }
          } else {
            try {
              const contactResult = await addContact({
                full_name: `${newUser.firstName} ${newUser.lastName}`,
                email: newUser.email,
                client_id: newUser.clientId || undefined,
                is_inactive: false
              });
              if (!contactResult.success) {
                const errorMsg = normalizeCreateUserError(contactResult.error);
                handleError(new Error(contactResult.error), errorMsg);
                setError(errorMsg);
                return;
              }

              const contact = contactResult.contact;
              try {
                const invitationResult = await sendPortalInvitation(contact.contact_name_id);
                if (invitationResult.success) {
                  toast.success(t('users.messages.success.portalInvitationSent'));
                } else {
                  toast(translatePortalInvitationError(invitationResult, 'users.messages.error.sendInvitation'), { icon: '⚠️', duration: 5000 });
                }
              } catch (inviteError) {
                toast(t('users.messages.error.sendInvitationManual'), { icon: '⚠️', duration: 5000 });
              }
            } catch (contactError: any) {
              // Handle contact creation errors
              const { code, detail } = parseContactActionError(contactError?.message ?? '');
              const errorMsg = code === 'EMAIL_EXISTS' || code === 'VALIDATION_ERROR'
                ? detail
                : t('users.messages.error.createContact', {
                    defaultValue: 'Failed to create contact: {{reason}}',
                    reason: contactError?.message || t('users.messages.error.unknown', { defaultValue: 'Unknown error' }),
                  });
              handleError(contactError, errorMsg);
              setError(errorMsg);
              return; // Stop execution to prevent further processing
            }
          }
          await fetchUsers();
        } else {
          // Use unified password validation
          const passwordError = validatePassword(newUser.password, tValidation);
          if (passwordError) {
            toast.error(passwordError);
            return;
          }
          const result = await createClientPortalUser(
            selectedContactId
              ? { password: newUser.password, contactId: selectedContactId, roleId: newUser.role, requirePasswordChange: requirePwdChange }
              : { password: newUser.password, contact: { email: newUser.email, fullName: `${newUser.firstName} ${newUser.lastName}`, clientId: newUser.clientId || '', isClientAdmin: false }, roleId: newUser.role, requirePasswordChange: requirePwdChange }
          );
          if (result.success) {
            toast.success(t('users.messages.success.clientPortalUserCreated'));
          } else {
            const message = translatePortalInvitationError(result, 'users.messages.error.createClientPortalUser');
            toast.error(message);
            setError(message);
            return;
          }
          await fetchUsers();
        }
      } else if (!newUser.password) {
        // No password entered — send an email invite instead of forcing the
        // admin to invent and hand over a temporary password. Mirrors the
        // client-portal invitation flow and the onboarding wizard's Team
        // Members step, which use the same sendUserInvitation action.
        const invitationResult = await sendUserInvitation({
          email: newUser.email,
          firstName: newUser.firstName,
          lastName: newUser.lastName,
          roleId: newUser.role || (roles.length > 0 ? roles[0].role_id : '')
        });

        if (!invitationResult.success) {
          const message = translateUserInvitationError(invitationResult, 'users.messages.error.sendInvitation');
          toast.error(message);
          setError(message);
          if (invitationResult.errorCode === 'LICENSE_LIMIT_REACHED') {
            setErrorIsSeatLimit(true);
            void fetchSeatAvailability();
          }
          return;
        }

        toast.success(t('users.messages.success.teamInvitationSent', { defaultValue: 'Invitation sent successfully!' }));
        await fetchPendingInvitations();
      } else {
        // Create MSP user immediately with the admin-provided password
        const passwordError = validatePassword(newUser.password, tValidation);
        if (passwordError) {
          toast.error(passwordError);
          return;
        }

        const result = await addUser({
          firstName: newUser.firstName,
          lastName: newUser.lastName,
          email: newUser.email,
          password: newUser.password,
          roleId: newUser.role || (roles.length > 0 ? roles[0].role_id : undefined),
          reportsTo: newUser.reportsTo || undefined
        });

        if (!result.success) {
          const keysByCode: Partial<Record<typeof result.code, string>> = {
            ROLE_REQUIRED: 'users.messages.error.roleRequired',
            INVALID_ROLE: 'users.messages.error.invalidRole',
            ROLE_MSP_NOT_ALLOWED_FOR_CLIENT: 'users.messages.error.selectAppropriateRole',
            ROLE_CLIENT_NOT_ALLOWED_FOR_MSP: 'users.messages.error.selectAppropriateRole',
            EMAIL_ALREADY_EXISTS: 'users.messages.error.emailAlreadyInUse',
            LICENSE_LIMIT_REACHED: 'users.messages.error.licenseLimitReached',
            SOLO_PLAN_LIMIT: 'users.messages.error.soloPlanLimit',
            PERMISSION_DENIED: 'users.messages.error.permissionDenied',
            USER_CREATE_FAILED: 'users.messages.error.createUser',
          };
          const message = (keysByCode[result.code] ? t(keysByCode[result.code] as string, { defaultValue: result.error }) : result.error);
          toast.error(message);
          setError(message);
          if (result.code === 'LICENSE_LIMIT_REACHED') {
            setErrorIsSeatLimit(true);
            void fetchSeatAvailability();
          }
          return;
        }

        // Fetch the updated user with roles
        const updatedUser = await getUserWithRoles(result.user.user_id);
        if (updatedUser) {
          setUsers([...users, updatedUser]);
        }
      }

      setShowNewUserForm(false);
      // Refresh license usage after creating a user
      fetchLicenseUsage();
      if (portalType === 'msp') void fetchSeatAvailability();
      // Reset newUser state with the default role
      setNewUser({
        firstName: '',
        lastName: '',
        email: '',
        password: '',
        role: roles.length > 0 ? roles[0].role_id : '',
        clientId: '',
        reportsTo: ''
      });
      // Clear field errors
      setFieldErrors({
        first_name: [],
        last_name: [],
        email: []
      });
    } catch (error: unknown) {
      const message = normalizeCreateUserError(error);
      handleError(error, message);
      setError(message);
    }
  };

  const handleDeleteSuccess = () => {
    fetchUsers();
    fetchLicenseUsage();
    if (portalType === 'msp') void fetchSeatAvailability();
  };

  const handlePortalTypeChange = (type: 'msp' | 'client') => {
    setPortalType(type);
    setShowNewUserForm(false);
    setSelectedClientId(null);
    setNewUser({
      firstName: '',
      lastName: '',
      email: '',
      password: '',
      role: '',
      clientId: '',
      reportsTo: ''
    });
    setError(null);
    setErrorIsSeatLimit(false);
    setFieldErrors({
      first_name: [],
      last_name: [],
      email: []
    });
  };

  const statusOptions = [
    { value: 'all', label: t('users.filter.all') },
    { value: 'active', label: t('users.filter.active') },
    { value: 'inactive', label: t('users.filter.inactive') }
  ];

  const viewOptions: ViewSwitcherOption<'msp' | 'client'>[] = [
    { value: 'msp', label: t('users.viewSwitcher.msp') },
    { value: 'client', label: t('users.viewSwitcher.clientPortal') }
  ];


  const getDisplayName = (user: IUser) => {
    const fullName = `${user.first_name || ''} ${user.last_name || ''}`.trim();
    return fullName || user.email;
  };

  const renderNewUserForm = () => (
    <div className="mb-4 p-4 border rounded-md">
      <h3 className="text-lg font-semibold mb-2">
        {portalType === 'msp' ? t('users.form.title.msp') : t('users.form.title.client')}
      </h3>
      {error && (
        <Alert variant="destructive" className="mb-4">
          <AlertDescription>
            {errorIsSeatLimit ? (
              <LicenseLimitMessage
                message={error}
                access={seatAvailability}
                buttonId="new-user-error-add-licenses-btn"
                t={t}
              />
            ) : error}
          </AlertDescription>
        </Alert>
      )}
      {formSeatLimitReached && seatAvailability?.purchaseInApp && !errorIsSeatLimit && (
        <Alert id="new-user-license-limit-notice" variant="warning" className="mb-4">
          <AlertDescription>
            <LicenseLimitMessage
              message={seatLimitMessage}
              access={seatAvailability}
              buttonId="new-user-form-add-licenses-btn"
              t={t}
            />
          </AlertDescription>
        </Alert>
      )}
      <div className="space-y-2">
        <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
          {/* Left column: manual details */}
          <div className="space-y-2">
            <div>
              <Label htmlFor="first-name">{t('users.form.fields.firstName')} <span className="text-destructive">*</span></Label>
              <Input
                id="first-name"
                value={newUser.firstName}
                onChange={(e) => {
                  handleFieldChange('first_name', e.target.value);
                }}
                onBlur={() => {
                  validateField('first_name', newUser.firstName);
                }}
                className={fieldErrors.first_name.length > 0 ? 'border-destructive' : ''}
              />
              {fieldErrors.first_name.length > 0 && (
                <div className="text-sm text-destructive mt-1">
                  {fieldErrors.first_name.map((error, idx) => (
                    <p key={idx}>{error}</p>
                  ))}
                </div>
              )}
            </div>
            <div>
              <Label htmlFor="last-name">{t('users.form.fields.lastName')} <span className="text-destructive">*</span></Label>
              <Input
                id="last-name"
                value={newUser.lastName}
                onChange={(e) => {
                  handleFieldChange('last_name', e.target.value);
                }}
                onBlur={() => {
                  validateField('last_name', newUser.lastName);
                }}
                className={fieldErrors.last_name.length > 0 ? 'border-destructive' : ''}
              />
              {fieldErrors.last_name.length > 0 && (
                <div className="text-sm text-destructive mt-1">
                  {fieldErrors.last_name.map((error, idx) => (
                    <p key={idx}>{error}</p>
                  ))}
                </div>
              )}
            </div>
            <div>
              <Label htmlFor="email">{t('users.form.fields.email')} <span className="text-destructive">*</span></Label>
              <Input
                id="email"
                type="email"
                value={newUser.email}
                onChange={(e) => {
                  handleFieldChange('email', e.target.value);
                }}
                onBlur={() => {
                  validateField('email', newUser.email);
                }}
                className={fieldErrors.email.length > 0 ? 'border-destructive' : ''}
              />
              <FieldWarnings warnings={fieldWarnings.email ?? []} />
              {fieldErrors.email.length > 0 && (
                <div className="text-sm text-destructive mt-1">
                  {fieldErrors.email.map((error, idx) => (
                    <p key={idx}>{error}</p>
                  ))}
                </div>
              )}
            </div>
            {portalType === 'client' && (
              <div>
                <label className="block text-sm font-medium text-gray-700 mb-1">{t('users.form.fields.client')}
                  <span className="text-sm text-gray-500"> {t('users.form.fields.clientOptional')}</span>
                </label>
                <ClientPicker
                  id="new-user-client-picker"
                  searchClients={searchClientsForPicker}
                  selectedClientId={newUser.clientId || null}
                  onSelect={(clientId) => setNewUser({ ...newUser, clientId: clientId || '' })}
                  filterState={clientFilterState}
                  onFilterStateChange={(state) => setClientFilterState(state)}
                  clientTypeFilter={clientClientTypeFilter}
                  onClientTypeFilterChange={(filter) => setClientClientTypeFilter(filter)}
                  placeholder={t('users.form.fields.selectClient')}
                  fitContent={false}
                />
              </div>
            )}
            <div>
              <CustomSelect
                label={t('users.form.fields.primaryRole')}
                value={newUser.role}
                onValueChange={(value) => setNewUser({ ...newUser, role: value })}
                options={roles.map((role): SelectOption => ({
                  value: role.role_id,
                  label: role.role_name
                }))}
                placeholder={t('users.form.fields.selectRole')}
              />
            </div>
            {portalType === 'msp' && (
              <div>
                <Label>{t('users.form.fields.reportsTo')} <span className="text-sm text-muted-foreground font-normal">{t('users.form.fields.reportsToOptional')}</span></Label>
                <UserPicker
                  value={newUser.reportsTo}
                  onValueChange={(value) => setNewUser({ ...newUser, reportsTo: value || '' })}
                  users={users.filter(u => !u.is_inactive)}
                  getUserAvatarUrlsBatch={getUserAvatarUrlsBatchAction}
                  labelStyle="none"
                  buttonWidth="full"
                  size="sm"
                  placeholder={t('users.form.fields.selectManager')}
                />
              </div>
            )}
          </div>

          {/* Right column: existing contact OR set password */}
          <div className="space-y-4">
            {portalType === 'client' && (
              <div>
                <Label className="block text-sm font-medium text-gray-700 mb-1">{t('users.form.fields.existingContact')}
                  <span className="text-sm text-gray-500"> {t('users.form.fields.existingContactOptional')}</span> </Label>
                <ContactPicker
                  id="new-user-contact-picker"
                  contacts={contacts}
                  value={selectedContactId || ''}
                  onValueChange={(cid) => {
                    setSelectedContactId(cid || null);
                    setContactValidationError(null);
                    if (cid) {
                      const c = contacts.find((x) => x.contact_name_id === cid);
                      if (c) {
                        const parts = (c.full_name || '').trim().split(' ');
                        setNewUser({
                          ...newUser,
                          firstName: parts[0] || c.full_name || '',
                          lastName: parts.slice(1).join(' '),
                          email: c.email || '',
                          clientId: c.client_id || ''
                        });

                        // Check if contact has a usable email when sending invitation
                        if (!newUser.password) {
                          if (!c.email || c.email.trim() === '') {
                            setContactValidationError(t('users.messages.error.contactMissingEmail', { name: c.full_name }));
                          } else if (!isValidEmail(c.email.trim())) {
                            setContactValidationError(t('users.messages.error.contactInvalidEmail'));
                          }
                        }
                      }
                    } else {
                      setContactValidationError(null);
                    }
                  }}
                  clientId={newUser.clientId || undefined}
                  label={newUser.password ? t('users.form.fields.selectExistingContact') : t('users.form.fields.selectExistingContactRequired')}
                  placeholder={newUser.password ? t('users.form.fields.selectExistingContact') : t('users.form.fields.selectContactToInvite')}
                  onAddNew={() => setIsQuickAddContactOpen(true)}
                />
                <QuickAddContact
                  isOpen={isQuickAddContactOpen}
                  onClose={() => setIsQuickAddContactOpen(false)}
                  onContactAdded={(newContact) => {
                    setContacts((prevContacts) => {
                      const existingIndex = prevContacts.findIndex((contact) => contact.contact_name_id === newContact.contact_name_id);
                      if (existingIndex >= 0) {
                        const nextContacts = [...prevContacts];
                        nextContacts[existingIndex] = newContact;
                        return nextContacts;
                      }
                      return [...prevContacts, newContact];
                    });
                    setSelectedContactId(newContact.contact_name_id);
                    const parts = (newContact.full_name || '').trim().split(' ');
                    setNewUser((prevUser) => ({
                      ...prevUser,
                      firstName: parts[0] || newContact.full_name || '',
                      lastName: parts.slice(1).join(' '),
                      email: newContact.email || '',
                      clientId: newContact.client_id || prevUser.clientId,
                    }));
                    setContactValidationError(null);
                    setIsQuickAddContactOpen(false);
                  }}
                  selectedClientId={newUser.clientId || undefined}
                />
              </div>
            )}
            <div>
              <Label htmlFor="password">
                {t('users.form.fields.password')} <span className="text-sm text-gray-500">{t('users.form.fields.passwordOptional')}</span>
              </Label>
              <div className="relative">
                <Input
                  id="password"
                  type={showPassword ? "text" : "password"}
                  value={newUser.password}
                  onChange={(e) => {
                    setNewUser({ ...newUser, password: e.target.value });
                    // Clear validation error when password is entered
                    if (e.target.value && contactValidationError) {
                      setContactValidationError(null);
                    }
                  }}
                  className="pr-10"
                  placeholder={t('users.form.fields.passwordPlaceholder.client')}
                  autoComplete="new-password"
                />
                <button
                  type="button"
                  id={showPassword ? 'hide-password-button' : 'show-password-button'}
                  onClick={() => setShowPassword(!showPassword)}
                  className="absolute inset-y-0 right-0 pr-3 flex items-center"
                >
                  {showPassword ? (
                    <EyeOff className="h-5 w-5 text-gray-400" />
                  ) : (
                    <Eye className="h-5 w-5 text-gray-400" />
                  )}
                </button>
              </div>
              <Alert variant={newUser.password ? 'info' : 'warning'} className="mt-2">
                <AlertDescription>
                  {newUser.password
                    ? t('users.form.passwordAlert.withPassword')
                    : portalType === 'client'
                      ? t('users.form.passwordAlert.withoutPassword')
                      : t('users.form.passwordAlert.withoutPasswordMsp', {
                          defaultValue: 'No password required — we will send them an email invitation to set it themselves.'
                        })}
                </AlertDescription>
              </Alert>
            </div>
          </div>
        </div>
        <div className="flex gap-2 justify-end">
          <Button
            id={`submit-new-${portalType}-user-btn`}
            onClick={handleCreateUser}
            disabled={portalType === 'client' && !newUser.password && !!contactValidationError}
          >
            {newUser.password
                ? t('users.actions.createUser')
                : portalType === 'client'
                  ? t('users.actions.sendInvitation')
                  : t('users.actions.sendTeamInvitation', { defaultValue: 'Send invitation' })}
          </Button>
          <Button
            id={`cancel-new-${portalType}-user-btn`}
            variant="outline"
            onClick={() => {
              setShowNewUserForm(false);
              setNewUser({
                firstName: '',
                lastName: '',
                email: '',
                password: '',
                role: roles.length > 0 ? roles[0].role_id : '',
                clientId: '',
                reportsTo: ''
              });
              setError(null);
              setErrorIsSeatLimit(false);
              setFieldErrors({
                first_name: [],
                last_name: [],
                email: []
              });
            }}
          >
            {t('users.actions.cancel')}
          </Button>
        </div>
      </div>
    </div>
  );

  const renderCreateUserActions = () => (
    <div className="flex items-center gap-3">
      {portalType === 'client' && (
        <CopyClientPortalLinkButton id="copy-client-portal-link-users-button" />
      )}
      {!showNewUserForm && (
        <div className="flex flex-col items-end gap-1">
          <Button
            id={`create-new-${portalType}-user-btn`}
            onClick={() => setShowNewUserForm(true)}
            disabled={portalType === 'msp' && soloMspUserLimitReached}
          >
            {portalType === 'msp' ? t('users.actions.createNewUser') : t('users.actions.createNewClientUser')}
          </Button>
          {portalType === 'msp' && soloMspUserLimitReached && (
            <span className="text-sm text-muted-foreground">
              {soloMspLimitMessage}
            </span>
          )}
          {mspSeatLimitReached && !soloMspUserLimitReached && seatAvailability?.purchaseInApp && (
            <span id="msp-user-license-limit-hint" className="text-sm text-muted-foreground">
              <LicenseLimitMessage
                message={seatLimitMessage}
                access={seatAvailability}
                buttonId="create-user-add-licenses-btn"
                t={t}
                onNavigate={(path) => router.push(path)}
              />
            </span>
          )}
        </div>
      )}
    </div>
  );

  return (
    <Card>
      <CardHeader>
        <div className="flex justify-between items-center">
          <div>
            <CardTitle>{t('users.title')}</CardTitle>
            <CardDescription>
              {portalType === 'msp' ? t('users.description.msp') : t('users.description.client')}
            </CardDescription>
          </div>
          <ViewSwitcher
            currentView={portalType}
            onChange={handlePortalTypeChange}
            options={viewOptions}
          />
        </div>
      </CardHeader>
      <CardContent>
        {/* License Usage Banner for MSP Portal */}
        {portalType === 'msp' && licenseUsage && (
          <Alert
            id="msp-licence-usage-banner"
            variant="info"
            className="mb-4"
          >
            <AlertDescription className="flex items-center justify-between">
              <span>
                {t('users.license.usage', {
                  used: licenseUsage.used,
                  limit: licenseUsage.limit !== null
                    ? t('users.license.ofLimit', { limit: licenseUsage.limit })
                    : t('users.license.noLimit')
                })}
              </span>
              {(seatAvailability?.purchaseInApp
                ? mspSeatLimitReached
                : licenseUsage.limit !== null && licenseUsage.remaining === 0) && (
                <LicenseLimitMessage
                  message={seatAvailability?.purchaseInApp ? seatLimitMessage : t('users.license.addLicensePrompt')}
                  access={seatAvailability}
                  buttonId="msp-licence-usage-add-licenses-btn"
                  t={t}
                  onNavigate={showNewUserForm ? undefined : (path) => router.push(path)}
                />
              )}
            </AlertDescription>
          </Alert>
        )}
        {portalType === 'msp' ? (
          <>
            <div className="flex justify-between mb-4">
              <div className="flex gap-6 items-center">
                <div className="relative p-0.5">
                  <SearchInput
                    placeholder={t('users.search')}
                    value={searchTerm}
                    onChange={(e) => setSearchTerm(e.target.value)}
                    onClear={() => setSearchTerm('')}
                    className="border-2 border-gray-200 focus:border-[rgb(var(--color-primary-500))] rounded-md py-2 w-64 outline-none bg-white h-9 text-sm"
                  />
                </div>
                <div>
                  <CustomSelect
                    value={filterStatus}
                    onValueChange={(value) => setFilterStatus(value as 'all' | 'active' | 'inactive')}
                    options={statusOptions}
                    placeholder={t('users.filter.selectStatus')}
                  />
                </div>
              </div>
              {renderCreateUserActions()}
            </div>
            {showNewUserForm && renderNewUserForm()}
            {invitationSettingsReadable && (
              <div className="mb-4 flex items-start justify-between gap-6 border rounded-lg p-4">
                <div>
                  <h4 className="text-sm font-medium">
                    {t('users.invitations.validityLabel', { defaultValue: 'Invitation validity' })}
                  </h4>
                  <p className="mt-1 text-sm text-muted-foreground">
                    {t('users.invitations.validityHelp', {
                      defaultValue:
                        'How long a team invitation link stays usable. Applies to invitations sent from now on; invitations already sent keep the period they were sent with. Resending an invitation gives it the full period again. A pending invitation holds a licensed user seat until it is accepted or expires, so a longer period holds that seat longer.'
                    })}
                  </p>
                </div>
                <div className="w-48 shrink-0">
                  <CustomSelect
                    id="user-invitation-validity-days"
                    value={String(invitationValidityDays)}
                    options={invitationValidityOptions}
                    onValueChange={handleInvitationValidityDaysChange}
                    disabled={invitationSettingsLoading || invitationSettingsSaving}
                    data-automation-id="user-invitation-validity-days-select"
                  />
                </div>
              </div>
            )}
            {pendingInvitations.length > 0 && (
              <div className="mb-4 border rounded-lg p-4 space-y-3">
                <div>
                  <h4 className="text-sm font-medium">
                    {t('users.invitations.title', { defaultValue: 'Pending invitations' })}
                  </h4>
                  <p className="text-sm text-muted-foreground">
                    {t('users.invitations.description', { defaultValue: "Invited team members who haven't set up their account yet." })}
                  </p>
                </div>
                <div className="space-y-2">
                  {pendingInvitations.map((invitation) => (
                    <div key={invitation.invitation_id} className="flex items-center justify-between p-3 border rounded-lg">
                      <div className="space-y-1">
                        <div className="text-sm font-medium">
                          {invitation.first_name} {invitation.last_name}
                          <span className="ml-2 font-normal text-muted-foreground">{invitation.email}</span>
                        </div>
                        <div className="text-xs text-muted-foreground">
                          {t('users.invitations.expiresPrefix', { defaultValue: 'Expires:' })} {formatInvitationExpiry(invitation.expires_at)}
                        </div>
                      </div>
                      <Button
                        id={`revoke-invitation-${invitation.invitation_id}`}
                        variant="outline"
                        size="sm"
                        onClick={() => handleRevokeInvitation(invitation.invitation_id)}
                        disabled={revokingInvitationId === invitation.invitation_id}
                      >
                        {revokingInvitationId === invitation.invitation_id
                          ? t('users.invitations.revoking', { defaultValue: 'Revoking...' })
                          : t('users.invitations.revoke', { defaultValue: 'Revoke' })}
                      </Button>
                    </div>
                  ))}
                </div>
              </div>
            )}
            <Tabs value={userView} onValueChange={(v) => setUserView(v as 'list' | 'org')}>
              <TabsList>
                <TabsTrigger value="list">{t('users.tabs.list')}</TabsTrigger>
                <TabsTrigger value="org">{t('users.tabs.structure')}</TabsTrigger>
              </TabsList>
              <TabsContent value="list">
                <p className="text-sm text-muted-foreground mt-3 mb-4">{t('users.tabs.listDescription')}</p>
                {loading || seatsPending ? (
                  <div className="flex items-center justify-center py-8">
                    <LoadingIndicator
                      layout="stacked"
                      text={t('users.loading')}
                      spinnerProps={{ size: 'md' }}
                    />
                  </div>
                ) : (
                  <>
                    <UserList
                      users={staffFilteredUsers}
                      onUpdate={fetchUsers}
                      onDeleteSuccess={handleDeleteSuccess}
                      selectedClientId={null}
                    />
                    {seatTechnicianUsers.length > 0 && seatListings && (
                      <SeatTechnicianUsers users={seatTechnicianUsers} listings={seatListings} />
                    )}
                  </>
                )}
              </TabsContent>
              <TabsContent value="org">
                <p className="text-sm text-muted-foreground mt-3 mb-4">{t('users.tabs.structureDescription')}</p>
                {loading ? (
                  <div className="flex items-center justify-center py-8">
                    <LoadingIndicator
                      layout="stacked"
                      text={t('users.loading')}
                      spinnerProps={{ size: 'md' }}
                    />
                  </div>
                ) : (
                  <OrgChart
                    users={staffUsers.filter(u =>
                      filterStatus === 'all' ||
                      (filterStatus === 'active' && !u.is_inactive) ||
                      (filterStatus === 'inactive' && u.is_inactive)
                    )}
                    onUserUpdated={fetchUsers}
                    searchTerm={searchTerm}
                  />
                )}
              </TabsContent>
            </Tabs>
          </>
        ) : (
          <>
            <div className="flex justify-between mb-4">
              <div className="flex gap-6 items-center">
                <div className="relative p-0.5">
                  <SearchInput
                    placeholder={t('users.search')}
                    value={searchTerm}
                    onChange={(e) => setSearchTerm(e.target.value)}
                    onClear={() => setSearchTerm('')}
                    className="border-2 border-gray-200 focus:border-[rgb(var(--color-primary-500))] rounded-md py-2 w-64 outline-none bg-white h-9 text-sm"
                  />
                </div>
                <div>
                  <CustomSelect
                    value={filterStatus}
                    onValueChange={(value) => setFilterStatus(value as 'all' | 'active' | 'inactive')}
                    options={statusOptions}
                    placeholder={t('users.filter.selectStatus')}
                  />
                </div>
                {portalType === 'client' && (
                  <div>
                    <ClientPicker
                      id="user-management-client-filter"
                      searchClients={searchClientsForPicker}
                      selectedClientId={selectedClientId}
                      onSelect={(clientId) => setSelectedClientId(clientId)}
                      filterState={clientFilterState}
                      onFilterStateChange={(state) => setClientFilterState(state)}
                      clientTypeFilter={clientClientTypeFilter}
                      onClientTypeFilterChange={(filter) => setClientClientTypeFilter(filter)}
                      placeholder={t('users.form.fields.selectClient')}
                      fitContent={true}
                    />
                  </div>
                )}
              </div>
              {renderCreateUserActions()}
            </div>
            {showNewUserForm && renderNewUserForm()}
            {loading ? (
              <div className="flex items-center justify-center py-8">
                <LoadingIndicator
                  layout="stacked"
                  text={t('users.loading')}
                  spinnerProps={{ size: 'md' }}
                />
              </div>
            ) : (
              <UserList
                users={filteredUsers}
                onUpdate={fetchUsers}
                onDeleteSuccess={handleDeleteSuccess}
                selectedClientId={portalType === 'client' ? selectedClientId : null}
              />
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
};

export default UserManagement;
