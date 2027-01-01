import {
  ASSET_CONTACT_UNAVAILABLE_MESSAGE,
  ASSET_MSP_CLIENT_MISMATCH_MESSAGE,
  ASSET_MSP_DEFAULT_COMPANY_MISSING_MESSAGE,
  ASSET_VENDOR_UNAVAILABLE_MESSAGE,
} from '../lib/assetValidationMessages';
export {
  ASSET_CONTACT_UNAVAILABLE_MESSAGE,
  ASSET_MSP_CLIENT_MISMATCH_MESSAGE,
  ASSET_MSP_DEFAULT_COMPANY_MISSING_MESSAGE,
  ASSET_VENDOR_UNAVAILABLE_MESSAGE,
} from '../lib/assetValidationMessages';
import {
  actionError,
  actionErrorFromValidationIssue,
  CodedError,
  getActionErrorMessageKey,
  isAuthorizationThrow,
  permissionError,
  type ActionMessageError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';



/** FR-E4: a shared-workspace member has users, not a single assignee. */
export const ASSET_WORKSPACE_MEMBER_MESSAGE = 'This asset belongs to a shared workspace and cannot have a single assignee';

export type AssetActionError = ActionMessageError | ActionPermissionError;

/** One field-level validation failure, as the form needs it to highlight an input. */
export type AssetValidationIssue = {
  path: Array<string | number>;
  code?: string;
  message: string;
};

/**
 * A returned (not thrown) validation failure: the first issue's localizable
 * action error plus the full issue list. `localizeActionError` spreads the
 * payload at the `withAuth` boundary, so `validationIssues` reaches the client
 * — unlike a thrown message, which Next.js masks in production builds
 * (alga0002283).
 */
export type AssetValidationError = { actionError: string; validationIssues: AssetValidationIssue[] };

export function assetValidationError(
  issues: ReadonlyArray<{
    code?: unknown;
    path?: ReadonlyArray<string | number>;
    message?: unknown;
    received?: unknown;
    params?: { messageKey?: unknown; messageParams?: unknown };
  }>,
): AssetActionError {
  return {
    // ActionMessageError is a nominal (never) type; the runtime value is a plain object.
    ...(actionErrorFromValidationIssue(issues[0]) as unknown as object),
    validationIssues: issues.map(({ path, code, message }) => ({
      path: [...(path ?? [])],
      ...(typeof code === 'string' ? { code } : {}),
      message: typeof message === 'string' && message ? message : 'Invalid value',
    })),
  } as unknown as AssetActionError;
}

export function isAssetValidationError(value: unknown): value is AssetValidationError {
  const candidate = value as { actionError?: unknown; validationIssues?: unknown } | null;
  return (
    !!candidate &&
    typeof candidate === 'object' &&
    typeof candidate.actionError === 'string' &&
    Array.isArray(candidate.validationIssues)
  );
}

export function assetActionErrorMessage(error: unknown): string {
  const candidate = error as { permissionError?: unknown; actionError?: unknown };
  return typeof candidate.permissionError === 'string' ? candidate.permissionError : String(candidate.actionError ?? 'Action failed');
}

export function isAssetActionError(value: unknown): value is AssetActionError {
  return assetActionErrorFrom(value) !== null;
}

/**
 * A returned action error rethrown for the catch-based call sites. `messageKey`
 * is the one on the payload: it marks a message the `withAuth` boundary already
 * rewrote into the caller's locale, so a screen may show it verbatim. Without a
 * key the text is English whatever the user's language, and the caller must fall
 * back to its own translated copy.
 */
export class AssetActionResultError extends Error {
  constructor(message: string, readonly messageKey?: string) {
    super(message);
    this.name = 'AssetActionResultError';
  }
}

/** The message of `error` when it is localized; null when showing it would leak English. */
export function localizedActionErrorText(error: unknown): string | null {
  return error instanceof AssetActionResultError && error.messageKey ? error.message : null;
}

export function unwrapAssetActionResult<T>(value: T | AssetActionError): T {
  const expected = assetActionErrorFrom(value);
  if (expected) {
    // The key comes off the returned payload: the mapper above re-wraps a
    // payload by shape and does not carry it over.
    throw new AssetActionResultError(assetActionErrorMessage(expected), getActionErrorMessageKey(value));
  }
  return value as T;
}

export function assetActionErrorFrom(error: unknown): AssetActionError | null {
  if (error && typeof error === 'object') {
    const assignment = error as { name?: string; kind?: string; code?: string; reason?: string };
    if (assignment.code === 'HUMAN_WORK_ASSIGNEE_INVALID') {
      return assignment.reason === 'seat_out_of_scope'
        ? actionError(
            "This would leave a client IT technician on work outside their scope. Client IT technicians work only on their own client's tickets, on boards shared with them.",
            'msp/assets:errors.asset.assigneeOutOfScope',
          )
        : actionError(
            'One or more selected agents cannot be assigned. Choose active internal agents and try again.',
            'msp/assets:errors.asset.assigneeInvalid',
          );
    }
    if (assignment.code === 'TICKET_BUNDLE_ASSIGNMENT_LOCKED') {
      return actionError(
        'This ticket is bundled; workflow fields are locked (assigned_to). Update the master ticket instead.',
        'features/tickets:errors.action.bundledAssignmentLocked',
      );
    }
    if (assignment.name === 'TeamAssignmentError') {
      if (assignment.kind === 'team_lead_missing') {
        return actionError(
          'The selected team does not have a team lead. Choose another team or assign a lead first.',
          'msp/assets:errors.asset.teamLeadNotFound',
        );
      }
      if (assignment.kind === 'team_not_found') {
        return actionError('Team not found. It may have been deleted. Please refresh and try again.', 'msp/assets:errors.asset.teamNotFound');
      }
    }
    if ((error as { code?: unknown }).code === 'ASSET_TAG_CONFLICT') {
      return assetValidationError([{
        code: 'custom', path: ['asset_tag'],
        message: 'This asset tag is already in use or reserved. Scan it to find the existing asset, or enter a different tag.',
        params: { messageKey: 'msp/assets:errors.asset.tagAlreadyExists' },
      }]);
    }
    const candidate = error as { permissionError?: unknown; actionError?: unknown };
    if (typeof candidate.permissionError === 'string') {
      return permissionError(candidate.permissionError);
    }
    if (typeof candidate.actionError === 'string') {
      return actionError(candidate.actionError);
    }
  }

  if (error instanceof Error) {
    const message = error.message;
    if (error.name === 'SoftwareChangesPausedError') {
      return actionError(message, 'msp/assets:errors.asset.softwareChangesPaused');
    }
    if (isAuthorizationThrow(error)) {
      // A refusal thrown as a keyed CodedError keeps its key, so the withAuth
      // boundary localizes the sentence a dialog then shows. Un-keyed throws —
      // every existing one — behave exactly as before.
      return error instanceof CodedError && error.messageKey
        ? permissionError(message, error.messageKey, error.messageParams)
        : permissionError(message);
    }
    if (error.name === 'AssetCheckoutError' && typeof (error as { code?: unknown }).code === 'string') {
      const code = (error as { code?: unknown }).code as string;
      if (code === 'asset_not_found') {
        return actionError('Asset not found. It may have been deleted. Please refresh and try again.', 'msp/assets:errors.asset.notFoundRefresh');
      }
      if (code === 'asset_holder_cycle') {
        return actionError('Cannot check this asset out to the selected asset because it would create a circular holder chain.');
      }
      if (code === 'already_checked_out') {
        return actionError('This asset is already checked out. Refresh the page or check it in first.');
      }
      if (code === 'checkout_not_found') {
        return actionError('Checkout record not found. Please refresh and try again.');
      }
      if (code === 'checkout_not_requested') {
        return actionError('This checkout is no longer awaiting approval. Please refresh and try again.');
      }
      if (code === 'approver_required') {
        return actionError('An approving user is required to approve this checkout.');
      }
      if (code === 'self_approval_forbidden') {
        return actionError('You cannot approve a checkout that you requested.');
      }
      if (code === 'self_custody_forbidden') {
        return actionError('You cannot perform this action on a checkout you hold.');
      }
      if (code === 'checkout_not_open') {
        return actionError('This checkout is no longer open. Please refresh and try again.');
      }
      if (code === 'checkin_request_forbidden') {
        return actionError('Only the user holding this checkout can request its check-in.');
      }
      if (code === 'checkin_approver_required') {
        return actionError('A check-in request is pending. A different user with checkout approval permission must complete it.');
      }
      if (code === 'strict_custody_disabled') {
        return actionError('Check-in requests are only available when strict custody is on.');
      }
      if (code === 'holder_not_found') {
        return actionError('Selected holder was not found. Please choose another holder.');
      }
      return actionError(message);
    }
    if (error.name === 'LicenseServiceError' && typeof (error as { code?: unknown }).code === 'string') {
      return actionError(message);
    }
    if (message === 'Asset not found') {
      return actionError('Asset not found. It may have been deleted. Please refresh and try again.', 'msp/assets:errors.asset.notFoundRefresh');
    }
    if (message === 'Project not found') return actionError(message);
    if (message === 'Ticket not found') {
      return actionError('Ticket not found. It may have been deleted. Please refresh and try again.', 'msp/assets:errors.asset.ticketNotFound');
    }
    if (message === "Asset does not belong to the ticket's client") {
      return actionError("This asset belongs to a different client than the ticket.");
    }
    if (message === 'Asset is already linked to this ticket') {
      return actionError('This asset is already linked to the ticket.', 'msp/assets:errors.asset.alreadyLinkedToTicket');
    }
    if (message === 'Software name is required') {
      return actionError(
        'A software name is required.',
        'msp/assets:softwareInventoryTab.dialog.errors.nameRequired',
      );
    }
    if (message === 'Software name is unsupported') {
      return actionError(
        "A software name must contain letters A-Z, digits, '.', '+' or '-'.",
        'msp/assets:softwareInventoryTab.dialog.errors.nameUnsupported',
      );
    }
    if (message === 'Software not found') {
      return actionError(
        'This software entry no longer exists. Please refresh and try again.',
        'msp/assets:softwareInventoryTab.errors.softwareNotFound',
      );
    }
    if (message === 'Client not found') {
      return actionError('Client not found. It may have been deleted. Please refresh and try again.', 'msp/assets:errors.asset.clientNotFound');
    }
    if (message === 'Maintenance schedule not found') {
      return actionError('Maintenance schedule not found. It may have been deleted. Please refresh and try again.', 'msp/assets:errors.asset.maintenanceNotFound');
    }
    if (message === 'Maintenance history schedule does not belong to the provided asset') {
      return actionError('This maintenance record does not match the selected asset. Please refresh and try again.', 'msp/assets:errors.asset.maintenanceMismatch');
    }
    if (message === 'Selected location is not available for this client') {
      return actionError('Selected location is not available for this client.', 'msp/assets:errors.asset.locationUnavailable');
    }
    if (message === ASSET_CONTACT_UNAVAILABLE_MESSAGE) {
      return actionError('Selected contact is not available for this client.', 'msp/assets:errors.asset.contactUnavailable');
    }
    if (message === ASSET_VENDOR_UNAVAILABLE_MESSAGE) {
      return actionError('Selected vendor is not available.', 'msp/assets:errors.asset.vendorUnavailable');
    }
    if (message === ASSET_MSP_DEFAULT_COMPANY_MISSING_MESSAGE) {
      return actionError(
        ASSET_MSP_DEFAULT_COMPANY_MISSING_MESSAGE,
        'msp/assets:errors.asset.mspDefaultCompanyMissing',
      );
    }
    if (message === ASSET_MSP_CLIENT_MISMATCH_MESSAGE) {
      return actionError(
        ASSET_MSP_CLIENT_MISMATCH_MESSAGE,
        'msp/assets:errors.asset.mspClientMismatch',
      );
    }
    if (message === 'Selected billing profile is not available for this client') {
      return actionError(
        'Selected billing profile is not available for this client.',
        'msp/assets:errors.asset.billingProfileUnavailable',
      );
    }
    if (message === ASSET_WORKSPACE_MEMBER_MESSAGE) {
      return actionError(
        'This asset belongs to a shared workspace, so it cannot be assigned to one person.',
        'msp/assets:errors.asset.workspaceMember',
      );
    }
    if (message === 'An asset cannot be related to itself') {
      return actionError('An asset cannot be related to itself.', 'msp/assets:errors.asset.selfRelation');
    }
    if (message === 'Select at least one asset') {
      return actionError('Select at least one asset.', 'msp/assets:errors.asset.selectAtLeastOne');
    }
    if (message.startsWith('Bulk actions are limited to')) {
      return actionError(message);
    }
    if (message.startsWith('Invalid input data:')) {
      return actionError(message.replace(/^Invalid input data:\s*/, ''));
    }
    if (message === 'Invalid asset input data. Review required fields and try again.') {
      return actionError(message);
    }
    if (message.startsWith('Asset validation failed:')) {
      return actionError(message.replace(/^Asset validation failed:\s*/, ''));
    }
    if (message.startsWith('{')) {
      try {
        const parsed = JSON.parse(message) as {
          kind?: string;
          asset_type?: string;
          issues?: Array<{
            code?: unknown;
            path?: Array<string | number>;
            message?: string;
            received?: unknown;
            params?: { messageKey?: unknown; messageParams?: unknown };
          }>;
        };
        if (parsed.kind === 'invalid_asset_type') {
          const namedType = typeof parsed.asset_type === 'string' && parsed.asset_type.trim()
            ? parsed.asset_type
            : null;
          if (namedType) {
            return actionError(
              `Asset type "${namedType}" is not available. Choose a valid asset type.`,
              'msp/assets:errors.asset.typeUnavailableNamed',
              { assetType: namedType },
            );
          }
          return actionError(
            'Asset type is not available. Choose a valid asset type.',
            'msp/assets:errors.asset.typeUnavailable',
          );
        }
        if (parsed.kind === 'validation' && Array.isArray(parsed.issues)) {
          return parsed.issues.length > 0 ? assetValidationError(parsed.issues) : null;
        }
      } catch {
        // Not a structured validation message.
      }
    }
    if (message === 'Asset document association not found') {
      return actionError('Document association not found. It may have already been removed. Please refresh and try again.', 'msp/assets:errors.asset.documentAssociationNotFound');
    }
  }

  const validationIssues = (error as { issues?: unknown[] })?.issues;
  if (Array.isArray(validationIssues) && validationIssues.length > 0) {
    const firstIssue = validationIssues[0];
    return firstIssue && typeof firstIssue === 'object'
      ? actionErrorFromValidationIssue(firstIssue)
      : null;
  }

  const dbError = error as { code?: string; column?: string; constraint?: string };
  if (dbError?.code === '22P02') {
    return actionError('One of the selected asset values is invalid. Please refresh and try again.', 'msp/assets:errors.asset.invalidValue');
  }
  if (dbError?.code === '22007' || dbError?.code === '22008') {
    return actionError('One of the selected asset dates is invalid. Please review the form and try again.', 'msp/assets:errors.asset.invalidDate');
  }
  if (dbError?.code === '23502') {
    return dbError.column
      ? actionError(
          `Missing required asset field: ${dbError.column}.`,
          'msp/assets:errors.asset.missingFieldNamed',
          { field: dbError.column },
        )
      : actionError('Missing required asset field.', 'msp/assets:errors.asset.missingField');
  }
  if (dbError?.code === '23503') {
    return actionError('The selected asset, document, or related record no longer exists. Please refresh and try again.', 'msp/assets:errors.asset.referenceMissing');
  }
  if (dbError?.code === '23505') {
    return actionError('This asset change conflicts with an existing record. Please refresh and try again.', 'msp/assets:errors.asset.conflict');
  }
  if (dbError?.code === '23514') {
    return actionError('One of the asset values is not allowed. Please review the form and try again.', 'msp/assets:errors.asset.notAllowed');
  }

  return null;
}
