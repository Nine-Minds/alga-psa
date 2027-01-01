export interface TenantEntity {
  tenant?: string;
}

export * from './accountingExport.interfaces';
export * from './accountingExportAdapter.interfaces';
export * from './adjustmentAccounting.interfaces';
export * from './activity.interfaces';
export * from './asset.interfaces';
export * from './assetAudit.interfaces';
export * from './assetCustody.interfaces';
export * from './inventory.interfaces';
export type {
  IUser,
  IRole,
  IPermission,
  IUserWithRoles,
  ITeam,
  ITeamMember,
  IRoleWithPermissions,
  IPolicy,
  ICondition,
  IUserRole,
  IUserRegister,
  IUserAuthenticated,
  TPasswordCriteria,
} from './auth.interfaces';
export * from './billing.interfaces';
export * from './billingCompute.interfaces';
export * from './board.interface';
export * from './cache.interfaces';
export * from './calendar.interfaces';
export * from './client.interfaces';
export * from './comment.interface';
export * from './commentReaction.interface';
export * from './commentThread.interface';
export * from './contact.interfaces';
export * from './contract.interfaces';
export * from './contractLineServiceConfiguration.interfaces';
export * from './contractSimulation.interfaces';
export * from './contractTemplate.interfaces';
export * from './dataTable.interfaces';
export * from './listView.interfaces';
export * from './document-association.interface';
export * from './document.interface';
export * from './documentKnexTables'; // type-only: the knex `Tables` declaration for documents / document_folders
export * from './documentBlockContent.interface';
export * from './drag.interfaces';
export * from './diagnostics.interfaces';
export * from './entraDiagnostics.interfaces';
export * from './event.interfaces';
export * from './externalSystem.interfaces';
export * from './interaction.interfaces';
export * from './invoice.interfaces';
export * from './job';
export * from './material.interfaces';
export * from './staging.interfaces';
export * from './microsoft365-diagnostics.interfaces';
export * from './online-meeting.interfaces';
export * from './payment.interfaces';
export * from './phaseTaskImport.interfaces';
export * from './project.interfaces';
export * from './projectBilling.interfaces';
export * from './ticketImport.interfaces';
export * from './projectTaskComment.interface';
export * from './projectTemplate.interfaces';
export * from './quote.interfaces';
export * from './opportunity.interfaces';
export * from './marketing.interfaces';
export * from './salesOrderDocument.interfaces';
export * from './recurrenceRule.interfaces';
export * from './recurringTiming.interfaces';
export * from './ticketTemplate.interfaces';
export * from './cannedResponse.interfaces';
export * from './schedule.interfaces';
export * from './scheduling.interfaces';
export * from './stopwatch.interfaces';
export * from './serviceTier.interfaces';
export * from './session.interfaces';
export * from './software.interfaces';
export * from './status.interface';
export * from './subscription.interfaces';
export * from './survey.interface';
export * from './storage.interfaces';
export * from './tag.interfaces';
export * from './taskResource.interfaces';
export * from './tenant.interface';
export * from './ticket.interfaces';
export * from './ticketResource.interfaces';
export * from './timeEntry.interfaces';
export * from './hourBlock.interfaces';
export * from './prepaidBlock.interfaces';
export * from './recordsImport.interfaces';
export * from './usage.interfaces';
export * from './usagePeriod.interfaces';
export * from './validation.interfaces';
export * from './workItem.interfaces';

// Email interfaces are intentionally not exported here to avoid name collisions with outbound email types.
export * from './emailProvider.interface';

// Selectively export portal user types without re-exporting IUser/IRole/etc. (which would collide with auth.interfaces).
export type { AllowlistedUserField, CreatePortalUserInput, CreatePortalUserResult, PortalRoleOptions, PortalUserWithContext, IUserBasic } from './user.interfaces';

// SLA backend interface types (used by both @alga-psa/sla and @alga-psa/ee-stubs)
export * from './sla.interfaces';
