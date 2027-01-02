import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import ts from 'typescript';
import { expect, it } from 'vitest';

const actionRoot = __dirname;

const gateNames = new Set([
  'authorizeRecordMutation',
  'assertRecordCreateAllowed',
  'authorizeRecordCreate',
  'runProfileWrite',
  'createContactAs',
  'findOrCreateContactAs',
  'updateContactAs',
  'deleteContactAs',
  'setClientContactsInactiveAs',
  'authorizeClientContactLifecycle',
  'resolveContactAndVerifyPermission',
  'authorizeGroupRecordWrite',
  'authorizeMembershipWrite',
  'authorizeContactGroupsWrite',
]);

const gatedActions: Record<string, readonly string[]> = {
  'algapayBillingProfileActions.ts': [
    'startMspBillingProfileAlgaPaySessionAction',
    'updateMspBillingProfileAlgaPayPolicyAction',
    'revokeMspBillingProfileAlgaPayConsentAction',
  ],
  'billingProfileContactActions.ts': [
    'setBillingProfileContacts',
  ],
  'clientActions.ts': [
    'updateClient',
    'createClient',
    'deleteClient',
    'uploadClientLogo',
    'recropClientLogo',
    'deleteClientLogo',
    'deactivateClientContacts',
    'markClientInactiveWithContacts',
    'markClientActiveWithContacts',
    'reactivateClientContacts',
  ],
  'clientBillingProfileActions.ts': [
    'startClientAutopaySetup',
    'setClientAutopay',
    'createClientBillingProfile',
    'renameClientBillingProfile',
    'setDefaultClientBillingProfile',
    'archiveClientBillingProfile',
    'unarchiveClientBillingProfile',
    'deleteClientBillingProfile',
    'assignBillingProfile',
    'updateClientBillingProfileSettings',
  ],
  'clientInboundEmailDomainActions.ts': [
    'addClientInboundEmailDomain',
    'setClientInboundEmailDomainAutoCreateContacts',
    'removeClientInboundEmailDomain',
  ],
  'clientLifecycleActions.ts': [
    'setClientLifecycleStatus',
  ],
  'clientLocaleActions.ts': [
    'updateClientLocaleAction',
  ],
  'clientLocationActions.ts': [
    'createClientLocation',
    'updateClientLocation',
    'deleteClientLocation',
    'setDefaultClientLocation',
  ],
  'clientMergeActions.ts': [
    'mergeClientIntoParent',
    'applyClientMergeAccountingRemap',
  ],
  'clientNameAliasActions.ts': [
    'addClientNameAlias',
    'removeClientNameAlias',
  ],
  'clientNoteActions.ts': [
    'saveClientNote',
    'deleteClientNote',
  ],
  'clientTaxRateActions.ts': [
    'addClientTaxRate',
    'removeClientTaxRate',
    'updateDefaultClientTaxRate',
  ],
  'contact-actions/contactActions.tsx': [
    'deleteContact',
    'addContact',
    'updateContact',
    'updateContactsForClient',
    'createClientContact',
    'updateContactPortalAdminStatus',
    'setContactGroupsForContact',
  ],
  'contactGroupActions.ts': [
    'createClientContactGroup',
    'updateClientContactGroup',
    'deleteClientContactGroup',
    'addContactToGroup',
    'removeContactFromGroup',
    'setClientDefaultContactGroup',
  ],
  'contact-actions/contactNoteActions.ts': [
    'saveContactNote',
    'deleteContactNote',
  ],
  'contact-actions/portalInvitationBridgeActions.ts': [
    'sendPortalInvitation',
    'sendBulkPortalInvitations',
    'revokePortalInvitation',
    'updateClientUser',
  ],
  'contactAvatarActions.ts': [
    'uploadContactAvatar',
    'deleteContactAvatar',
  ],
  'entraClientSyncActions.ts': [
    'startClientEntraSync',
  ],
  'inboundTicketDestinationActions.ts': [
    'updateClientInboundTicketDestination',
    'updateContactInboundTicketDestination',
  ],
  'invoiceCopyRecipientActions.ts': [
    'saveInvoiceCopyRecipients',
  ],
  'portalBillingProfileAccessActions.ts': [
    'setPortalUserBillingProfileAccess',
  ],
  'queryActions.ts': [
    'createOrFindContactByEmail',
  ],
};

const nonMutatingActions: Record<string, readonly string[]> = {
  'algapayBillingProfileActions.ts': [
    'getMspBillingProfileAlgaPaySettingsAction',
  ],
  'billingProfileContactActions.ts': [
    'getBillingProfileContacts',
    'getContactBillingProfiles',
  ],
  'clientActions.ts': [
    'getClientLogoChangeAccess',
    'getAllClientsPaginated',
    'getClientsWithBillingCycleRangePaginated',
    'validateClientDeletion',
    'exportClientsToCSV',
    'generateClientCSVTemplate',
    'getAllClientIds',
    'checkExistingClients',
  ],
  'clientBillingProfileActions.ts': [
    'getClientAutopaySettings',
    'getTenantDefaultPaymentTerms',
    'getClientPaymentTerms',
    'getClientBillingProfileSettings',
    'getClientBillingProfileCardOnFile',
    'getClientBillingProfileCycles',
    // Writes nothing; it shares the write gate because only someone who may save the change asks.
    'previewClientBillingProfileCadenceChange',
  ],
  'clientChecklistTemplateActions.ts': [
    'getClientChecklistTemplates',
  ],
  'clientContractActions.ts': [
    'getClientContracts',
    'getActiveClientContractsByClientIds',
    'getClientContractById',
    'getDetailedClientContract',
    'getClientContractLines',
  ],
  'clientContractLineActions.ts': [
    'getClientContractLine',
  ],
  'clientInboundEmailDomainActions.ts': [
    'listClientInboundEmailDomains',
  ],
  'clientListPageActions.ts': [
    'loadClientsPage',
    'loadClientListPage',
  ],
  'clientLocaleActions.ts': [
    'getClientLocaleAction',
  ],
  'clientLocationActions.ts': [
    'getClientLocations',
    'getClientLocationContacts',
    'getClientLocation',
    'getDefaultClientLocation',
    'getClientLocationsWithContacts',
  ],
  'clientMergeActions.ts': [
    'previewClientMerge',
  ],
  'clientNameAliasActions.ts': [
    'listClientNameAliases',
  ],
  'clientNoteActions.ts': [
    'getClientNoteContent',
  ],
  'clientPickerActions.ts': [
    'searchClientsForPicker',
  ],
  'clientTaxRateActions.ts': [
    'getClientTaxRates',
    'getClientDefaultTaxRegionCode',
  ],
  'clientTicketStatsActions.ts': [
    'getClientOpenTicketCounts',
  ],
  'clientTimelineActions.ts': [
    'listClientTimeline',
  ],
  'contact-actions/contactActions.tsx': [
    'getContactByContactNameId',
    'getContactsEligibleForInvitation',
    'listContactPhoneTypeSuggestions',
    'getCustomPhoneTypeUsageCount',
    'getContactLastUsagePhoneTypes',
    'exportContactsToCSV',
    'generateContactCSVTemplate',
    'checkExistingEmails',
    'getContactByEmail',
    'getUserByContactId',
    'getClientPortalVisibilityGroupsForContact',
    'getContactClientChangeImpact',
    'getContactReportCount',
    'getContactGroupIdsForContact',
  ],
  'contactGroupActions.ts': [
    'listClientContactGroups',
    'getClientContactGroupOptions',
    'getContactGroupDeleteImpact',
    'listClientContactGroupOptions',
  ],
  'contact-actions/contactBentoActions.ts': [
    'getContactTicketsSummary',
    'getContactStats',
    'getContactPortalSummary',
    'getContactRelatedWork',
  ],
  'contact-actions/contactNoteActions.ts': [
    'getContactNoteContent',
  ],
  'contact-actions/portalInvitationBridgeActions.ts': [
    'getPortalInvitations',
    'getPortalInvitationStatesForClient',
  ],
  'contactBootstrapActions.ts': [
    'getQuickAddContactBootstrap',
  ],
  'contactFormContextActions.ts': [
    'getContactFormContext',
  ],
  'contactListPageActions.ts': [
    'loadContactsPage',
    'exportContactsList',
  ],
  'countryActions.ts': [
    'getAllCountries',
    'getTenantDefaultCountry',
    'getClientCountryDefaultsPreview',
    'getDateFormatPreference',
  ],
  'entraClientSyncActions.ts': [
    'canManageEntraSync',
    'getEntraFieldSyncRules',
  ],
  'inboundTicketDestinationActions.ts': [
    'listInboundTicketDestinationOptions',
  ],
  'interactionActions.ts': [
    'getInteractionById',
    'getInteractionTypes',
    'getInteractionsForEntity',
    'getRecentInteractions',
    'getInteractionsPage',
    'getInteractionStatuses',
  ],
  'interactionCallArtifactActions.ts': [
    'getInteractionCallArtifacts',
    'getInteractionTranscript',
  ],
  'interactionCreateHelper.ts': [
    'getDefaultInteractionStatusId',
    'resolveInteractionWindow',
    'resolveScheduleAssignees',
  ],
  'interactionTypeActions.ts': [
    'getAllInteractionTypes',
    'getSystemInteractionTypes',
    'getSystemInteractionTypeById',
    'getInteractionTypeById',
  ],
  'invoiceCopyRecipientActions.ts': [
    'getInvoiceCopyRecipients',
  ],
  'onlineMeetingActions.ts': [
    'getOnlineMeetingForInteraction',
  ],
  'queryActions.ts': [
    'getClientById',
    'getAllClients',
    'getContactsByClient',
    'searchContactListIds',
    'getAllContacts',
    'getContactsListPage',
    'getContactListOutput',
    'findContactByEmailAddress',
    'getInteractionById',
  ],
};

interface Exception {
  reason: string;
  check: (node: ts.Node) => boolean;
}

const calls = (...names: string[]): Exception['check'] => {
  const targets = new Set(names);
  function hasCall(node: ts.Node): boolean {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && targets.has(node.expression.text)) return true;
    return Boolean(ts.forEachChild(node, (child) => hasCall(child) || undefined));
  }
  return hasCall;
};

/** The `resourceType` of each `authorizeRecordMutation` call under a node, in source order. */
function authorizedResources(node: ts.Node): string[] {
  const found: string[] = [];
  const visit = (child: ts.Node) => {
    if (ts.isCallExpression(child) && child.expression.getText() === 'authorizeRecordMutation') {
      const input = child.arguments[1];
      if (input && ts.isObjectLiteralExpression(input)) {
        for (const property of input.properties) {
          if (ts.isPropertyAssignment(property) && property.name.getText() === 'resourceType') {
            found.push(property.initializer.getText());
          }
        }
      }
    }
    ts.forEachChild(child, visit);
  };
  visit(node);
  return found;
}

const contractWrites: Exception = {
  reason: 'Writes a contract or assignment under the independent contract RBAC checks in clientContractActions.ts:49.',
  check: calls('assertCanCreateClientContracts', 'assertCanUpdateClientContracts'),
};
const contractLineWrites: Exception = {
  reason: 'Writes a billing contract line under the independent contract RBAC check in clientContractLineActions.ts:116.',
  check: calls('assertCanUpdateClientContractLines'),
};
const interactionWrites: Exception = {
  reason: 'Operates on the separately permissioned interaction resource in interactionActions.ts:125, :320 and :457.',
  check: calls('assertMspPermission'),
};
const interactionTypeWrites: Exception = {
  reason: 'Operates on tenant-wide types under interaction RBAC in interactionTypeActions.ts:137, :186 and :239.',
  check: calls('assertMspPermission'),
};

// These reads can initialize a missing system-managed default billing profile
// (shared/billingClients/billingProfiles.ts:52). Their caller cannot supply profile data.
function scopedDefaultProfileRead(reason: string, downstream: string): Exception {
  return {
    reason,
    check(node) {
      const body = node.getText();
      const guard = body.indexOf(".permits('client',");
      return calls('createClientScopeContext')(node) && guard !== -1 && guard < body.indexOf(`${downstream}(`);
    },
  };
}

const exceptions: Record<string, Record<string, Exception>> = {
  'clientBillingProfileActions.ts': {
    getClientBillingProfiles: scopedDefaultProfileRead(
      'Client read scope is checked before system default materialization in clientBillingProfileActions.ts:143.',
      'listClientBillingProfiles',
    ),
  },
  'portalBillingProfileAccessActions.ts': {
    getPortalUserBillingProfileAccess: scopedDefaultProfileRead(
      'Client read scope is checked before system default materialization in portalBillingProfileAccessActions.ts:60.',
      'listClientBillingProfiles',
    ),
  },
  'clientPulseActions.ts': {
    getClientPulse: scopedDefaultProfileRead(
      'The parent client read gates the billing section in clientPulseActions.ts:1179.',
      'fetchMoney',
    ),
  },
  'clientBillingSetupBundleActions.ts': {
    getClientBillingSetupBundle: scopedDefaultProfileRead(
      'The parent client read gates the same profile getter in clientBillingSetupBundleActions.ts:89.',
      'getClientBillingProfiles',
    ),
  },
  'clientContractActions.ts': {
    assignContractToClient: contractWrites,
    createClientContract: contractWrites,
    updateClientContract: contractWrites,
    deactivateClientContract: contractWrites,
    applyContractToClient: contractWrites,
  },
  'clientContractLineActions.ts': {
    updateClientContractLine: contractLineWrites,
    addClientContractLine: contractLineWrites,
    removeClientContractLine: contractLineWrites,
    editClientContractLine: contractLineWrites,
  },
  'interactionActions.ts': {
    addInteraction: interactionWrites,
    updateInteraction: interactionWrites,
    deleteInteraction: interactionWrites,
  },
  'interactionTypeActions.ts': {
    createInteractionType: interactionTypeWrites,
    updateInteractionType: interactionTypeWrites,
    deleteInteractionType: interactionTypeWrites,
  },
  'interactionCreateHelper.ts': Object.fromEntries([
    'createInteractionRecord', 'publishInteractionSearchEvent', 'publishInteractionCreatedSideEffects',
    'createInteractionWithSideEffects', 'createInteractionScheduleEntry', 'deleteInteractionScheduleEntries',
    'syncInteractionScheduleEntries',
  ].map((name) => [name, {
    reason: 'Shared interaction and calendar helpers. The CRM action callers enforce interaction RBAC in interactionActions.ts:132, :327 and :459.',
    check: (node: ts.Node) => ts.isFunctionDeclaration(node)
      && !node.getSourceFile().statements.some((statement) =>
        ts.isExpressionStatement(statement) && ts.isStringLiteral(statement.expression) && statement.expression.text === 'use server'),
  }])),
  'contact-actions/contactActions.tsx': {
    deleteOrphanedPhoneTypes: {
      reason: 'Tenant-level orphan cleanup with no target record ID in contact-actions/contactActions.tsx:642.',
      check: (node) => calls('assertMspPermission')(node)
        && node.getText().includes('ContactModel.findOrphanedPhoneTypeDefinitions(tenant, trx)')
        && node.getText().includes('ContactModel.deletePhoneTypeDefinitions(idsToDelete, tenant, trx)'),
    },
  },
  'inboundActions.ts': {
    clientInboundActions: {
      reason: 'System handlers registered in inboundActions.ts:448 and reached via webhook authentication in server/src/lib/inboundWebhooks/requestProcessor.ts:82.',
      check(node) {
        const source = node.getSourceFile().getText();
        return ts.isVariableDeclaration(node) && !!node.initializer && ts.isArrayLiteralExpression(node.initializer)
          && node.initializer.elements.map((entry) => entry.getText()).join(',') ===
            'upsertClientByExternalIdAction,setClientActiveByExternalIdAction,upsertContactByExternalIdAction'
          && node.initializer.elements.every((entry) => source.includes(`registerAction(${entry.getText()})`));
      },
    },
  },
};

/** Verify both ends of each portal bridge. */
const portalDelegates = new Map([
  ['sendPortalInvitation', 'sendPortalInvitationForContact'],
  ['sendBulkPortalInvitations', 'sendPortalInvitationForContact'],
  ['revokePortalInvitation', 'authorizeRecordMutation'],
  ['updateClientUser', 'authorizeRecordMutation'],
]);
const portalPath = resolve(actionRoot, '../../../portal-shared/src/actions/portalInvitationActions.ts');

function collectFiles(root: string): string[] {
  return readdirSync(root, { withFileTypes: true }).flatMap((entry) => {
    const fullPath = join(root, entry.name);
    if (entry.isDirectory()) return collectFiles(fullPath);
    return /\.(ts|tsx)$/.test(entry.name) && !/\.test\./.test(entry.name) ? [fullPath] : [];
  });
}

/** Use the TypeScript export table so named lists, aliases and barrels share discovery. */
function checkInventory(actionSources: Map<string, string>) {
  const sources = new Map(actionSources).set(portalPath, readFileSync(portalPath, 'utf8'));
  const options: ts.CompilerOptions = { noLib: true, moduleResolution: ts.ModuleResolutionKind.Bundler, jsx: ts.JsxEmit.Preserve };
  const host = ts.createCompilerHost(options);
  host.fileExists = (file) => sources.has(file);
  host.readFile = (file) => sources.get(file);
  host.getSourceFile = (file, version) => {
    const source = sources.get(file);
    return source === undefined ? undefined : ts.createSourceFile(file, source, version, true);
  };
  const program = ts.createProgram([...sources.keys()], options, host);
  const checker = program.getTypeChecker();
  const problems: string[] = [];
  const seen = new Set<string>();

  function exportsOf(file: string) {
    const source = program.getSourceFile(file);
    const symbol = source && checker.getSymbolAtLocation(source);
    return symbol ? checker.getExportsOfModule(symbol) : [];
  }

  for (const file of actionSources.keys()) {
    const source = program.getSourceFile(file)!;
    for (const statement of source.statements) {
      if (ts.isExportDeclaration(statement) && !statement.isTypeOnly && statement.moduleSpecifier
        && ts.isStringLiteral(statement.moduleSpecifier)
        && !ts.resolveModuleName(statement.moduleSpecifier.text, file, options, host).resolvedModule) {
        problems.push(`Unresolved export in ${relative(actionRoot, file)}`);
      }
    }
    for (const exported of exportsOf(file)) {
      if (exported.declarations?.every((node) =>
        ts.isExportSpecifier(node) && (node.isTypeOnly || node.parent.parent.isTypeOnly))) continue;
      const target = exported.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(exported) : exported;
      const declaration = target.valueDeclaration;
      if (!declaration && target.flags & ts.SymbolFlags.Type && !(target.flags & ts.SymbolFlags.Value)) continue;
      const name = exported.getName();
      // A barrel can forward an existing classification under the same name.
      // Any rename needs an explicit entry on the exposing module.
      const owner = target.getName() === name && declaration && actionSources.has(declaration.getSourceFile().fileName)
        ? declaration.getSourceFile().fileName : file;
      const module = relative(actionRoot, owner);
      const label = `${module}:${name}`;
      if (seen.has(label)) continue;
      seen.add(label);

      const gated = gatedActions[module]?.includes(name) ?? false;
      const read = nonMutatingActions[module]?.includes(name) ?? false;
      const exception = exceptions[module]?.[name];
      if (Number(gated) + Number(read) + Number(Boolean(exception)) !== 1) {
        problems.push(`Classify ${label}`);
      } else if (exception) {
        if (/^client(Location|Merge)Actions\.ts$/.test(module)
          || !/\.tsx?:\d+/.test(exception.reason)
          || !declaration || !exception.check(declaration)) problems.push(`Invalid exception for ${label}`);
      } else if (gated) {
        const delegate = module === 'contact-actions/portalInvitationBridgeActions.ts' && portalDelegates.get(name);
        const implementation = delegate && exportsOf(portalPath).find((candidate) => candidate.name === name)?.valueDeclaration;
        const ok = declaration && (delegate
          ? calls(name + 'Action')(declaration) && implementation && calls(delegate)(implementation)
          : calls(...gateNames)(declaration));
        if (!ok) problems.push(`Missing gate for ${label}`);
      }
    }
  }
  return { problems, seen };
}

it('T005 classifies every action export and checks the write gates and exceptions', () => {
  const sources = new Map(collectFiles(actionRoot).map((file) => [file, readFileSync(file, 'utf8')]));
  const { problems, seen } = checkInventory(sources);
  expect(problems).toEqual([]);
  for (const [file, actions] of Object.entries(gatedActions)) {
    for (const action of actions) expect(seen.has(`${file}:${action}`)).toBe(true);
  }

  // The group actions reach the shared authorizer through local helpers; pin both links.
  const groupFile = join(actionRoot, 'contactGroupActions.ts');
  const groupSource = ts.createSourceFile(groupFile, sources.get(groupFile)!, ts.ScriptTarget.Latest, true);
  const helper = (name: string) => groupSource.statements
    .find((node) => ts.isFunctionDeclaration(node) && node.name?.text === name)!;
  expect(calls('authorizeRecordMutation')(helper('authorizeGroupRecordWrite'))).toBe(true);
  expect(calls('authorizeGroupRecordWrite')(helper('authorizeMembershipWrite'))).toBe(true);
  const setDefault = groupSource.statements.find((node) => ts.isVariableStatement(node)
    && node.declarationList.declarations[0].name.getText() === 'setClientDefaultContactGroup')!;
  expect(calls('authorizeGroupRecordWrite')(setDefault)).toBe(true);

  // Every billing profile write goes through one wrapper, which locks the client.
  const profileFile = join(actionRoot, 'clientBillingProfileActions.ts');
  const profileSource = ts.createSourceFile(profileFile, sources.get(profileFile)!, ts.ScriptTarget.Latest, true);
  const profileWrite = profileSource.statements
    .find((node) => ts.isFunctionDeclaration(node) && node.name?.text === 'runProfileWrite')!;
  expect(authorizedResources(profileWrite)).toEqual(["'client'"]);

  // Replacing a contact's groups locks its client and then the contact.
  const contactFile = join(actionRoot, 'contact-actions/contactActions.tsx');
  const contactSource = ts.createSourceFile(contactFile, sources.get(contactFile)!, ts.ScriptTarget.Latest, true);
  const setGroups = contactSource.statements.find((node) => ts.isVariableStatement(node)
    && node.declarationList.declarations[0].name.getText() === 'setContactGroupsForContact')!;
  const groupsGate = contactSource.statements
    .find((node) => ts.isFunctionDeclaration(node) && node.name?.text === 'authorizeContactGroupsWrite')!;
  expect(calls('authorizeContactGroupsWrite')(setGroups)).toBe(true);
  expect(authorizedResources(groupsGate)).toEqual(["'client'", "'contact'"]);

  const importer = resolve(actionRoot, '../lib/recordsImport/clientRowImporter.ts');
  const source = ts.createSourceFile(importer, readFileSync(importer, 'utf8'), ts.ScriptTarget.Latest, true);
  const factory = source.statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === 'createClientRowImporter');
  const create = source.statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === 'createClient');
  expect(factory && calls('createClient')(factory) && calls('authorizeRecordMutation')(factory)).toBe(true);
  expect(create && calls('authorizeRecordCreate')(create)).toBe(true);
});

it.each([
  ['unfamiliar verb', 'export async function overwriteClient() { await writeClient(); }', 'overwriteClient'],
  ['named export', 'async function updateClient() { await writeClient(); } export { updateClient };', 'updateClient'],
  ['export alias', 'async function updateClient() { await writeClient(); } export { updateClient as overwriteClient };', 'overwriteClient'],
])('T005 rejects an ungated mutation exposed through %s', (_form, source, name) => {
  const file = 'clientActions.ts';
  const { problems } = checkInventory(new Map([[join(actionRoot, file), source]]));
  expect(problems).toEqual([name === 'updateClient' ? `Missing gate for ${file}:${name}` : `Classify ${file}:${name}`]);
});
