// Next.js instrumentation hook - runs before the application starts
// This file is automatically loaded by Next.js 13.4+ when present
export async function register() {
  if (process.env.E2E_SKIP_APP_INIT === 'true') {
    return;
  }
  // Only initialize telemetry on the server side
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    // Register the billing catalog context loader with @alga-psa/licensing before anything can reach the
    // co-managed gate (pages, server actions, API routes). Import side effect; the CE alias registers nothing.
    // Kept ahead of initializeApp so a failure there cannot leave the gate on the env fallback.
    try {
      await import('@enterprise/lib/stripe/offerCatalog/surfaceProbe');
    } catch (error) {
      console.error('Failed to register the billing catalog context loader:', error);
    }

    const { registerEmailConversationKindAtBoot } = await import('./lib/conversations/emailConversationBoot');
    await registerEmailConversationKindAtBoot();

    try {
      const { initializeTelemetry } = await import('./lib/telemetry/initialization');
      await initializeTelemetry();
    } catch (error) {
      // Don't break the application if observability fails to initialize
      console.error('Failed to initialize observability:', error);
    }

    // Registering the co-managed capability resolvers is a side effect of this import. A failure
    // leaves the gate unregistered, which fails closed (admits/serves are false).
    try {
      await import('@alga-psa/co-managed/capability');
    } catch (error) {
      console.error('Failed to register the co-managed capability:', error);
    }

    // Ticket conversations: the engine registers the `internal` kind and capability participation,
    // tickets registers who may reach a ticket's conversations. Import side effects. Without them
    // the engine stays closed.
    try {
      await import('@alga-psa/conversations/server');
      await import('@alga-psa/tickets/lib/conversations/registerTicketConversationAccess');
      const { registerConversationNotificationDispatcher } = await import('@alga-psa/conversations/server');
      const { dispatchConversationNotification } = await import('./lib/notifications/conversationNotificationDelivery');
      registerConversationNotificationDispatcher(dispatchConversationNotification);
    } catch (error) {
      console.error('Failed to register ticket conversations:', error);
    }

    // Entra co-managed contact-authority admission guard (S11): registers read-only authority
    // checks into @alga-psa/co-managed before server actions can admit seat invitations.
    // The CE alias resolves to a no-op stub; on registration failure in EE, installs a
    // fail-closed recovery guard (or rethrows if that fails) so admission is never unguarded.
    const { registerEntraCoManagedContactAuthorityAtBoot } = await import(
      './lib/co-managed/entraContactAuthorityBoot'
    );
    await registerEntraCoManagedContactAuthorityAtBoot();

    // Register the scheduling policy before initializeApp starts accepting
    // reminder jobs from pg-boss and Temporal.
    try {
      await import('@alga-psa/co-managed/schedulingRegistration');
    } catch (error) {
      console.error('Failed to register the co-managed scheduling providers:', error);
    }

    // Tenant exports read conversation files through this registration. Without it an export of a
    // workspace that has such files fails rather than leaving them out.
    try {
      await import('@alga-psa/co-managed/attachmentExport');
    } catch (error) {
      console.error('Failed to register the conversation file export reader:', error);
    }
    try {
      await import('@alga-psa/conversations/files/exportSource');
    } catch (error) {
      console.error('Failed to register the ticket conversation file export reader:', error);
    }
    try {
      const { registerRecordsExportType } = await import('@alga-psa/jobs/lib/migrations/recordsExport/registry');
      registerRecordsExportType((await import('@alga-psa/co-managed/ticketQueueExport')).coManagedTicketQueueExport);
    } catch (error) {
      console.error('Failed to register the co-managed ticket queue export:', error);
    }

    try {
      const { initializeApp } = await import('./lib/initializeApp');
      await initializeApp();
    } catch (error) {
      console.error('Failed to initialize application:', error);
    }

    // CM L6b: organization-SLA handlers on the ticket-lifecycle registry. Best-effort: without them
    // the registry stays empty and every ticket write is unchanged.
    try {
      await import('@alga-psa/co-managed/ticketSlaRegistration');
    } catch (error) {
      console.error('Failed to register the co-managed SLA lifecycle handlers:', error);
    }

    // SLA pause re-evaluation (`reevaluateSlaPause`): registering it is a side effect of this import.
    // Packages that contribute a pause condition (the co-managed seat handoff) ask through it rather
    // than importing the SLA package. Without it their condition changes fail and roll back.
    try {
      await import('@alga-psa/sla/services');
    } catch (error) {
      console.error('Failed to register SLA pause re-evaluation:', error);
    }

    // Co-managed time source (L6a2): registers into the scheduling time-source registry. Best-effort:
    // without it every time call resolves to native and behaves exactly as before.
    try {
      const { registerCoManagedTimeSource } = await import('./lib/co-managed/timeSource');
      registerCoManagedTimeSource();
      const { registerCoManagedTimeEntryWorkContributor } = await import('./lib/co-managed/timeWorkContext');
      registerCoManagedTimeEntryWorkContributor();
    } catch (error) {
      console.error('Failed to register the co-managed time source:', error);
    }

    // Delivery seam provider + inbound reply writer (CM L5; one entry point, shared with email-service). Best-effort: without it subscribers and the inbound path stay native.
    try {
      await import('@alga-psa/co-managed/deliveryRegistration');
      (await import('./lib/co-managed/routingRecovery')).defineCoManagedRoutingRecoveryJob();
    } catch (error) {
      console.error('Failed to register the co-managed delivery provider:', error);
    }

    // Wire the DB-prefs-aware locale resolver into @alga-psa/ui's server i18n.
    // Done here (instead of at the @alga-psa/ui level) to avoid a
    // ui→tenancy circular dependency; tenancy already depends on ui.
    try {
      const [{ registerServerLocaleResolver }, { getHierarchicalLocaleAction }] =
        await Promise.all([
          import('@alga-psa/ui/lib/i18n/serverOnly'),
          import('@alga-psa/tenancy/actions'),
        ]);
      registerServerLocaleResolver(() => getHierarchicalLocaleAction());
    } catch (error) {
      console.error('Failed to register server locale resolver:', error);
    }

    // CM L0c: install the co-managed write-admission resolver. Fails open: an image
    // whose co-managed packages do not resolve must still boot and write.
    try {
      const { installCoManagedWriteAdmission, installCoManagedReviewAdmission, devForcedStatesFromEnv,
        readCoManagedLifecycleForServer } = await import('@alga-psa/licensing/co-managed-write-admission');
      // devForcedStatesFromEnv is undefined in production; the installer also ignores it there.
      if (globalThis.__algaCoManagedReviewReader) {
        installCoManagedReviewAdmission(globalThis.__algaCoManagedReviewReader);
      } else {
        installCoManagedWriteAdmission({ readState: readCoManagedLifecycleForServer, devForcedStates: devForcedStatesFromEnv() });
      }
    } catch (error) {
      console.error('Failed to install co-managed write admission:', error);
    }
  }
}
