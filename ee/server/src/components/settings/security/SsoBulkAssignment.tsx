"use client";

import { useEffect, useState } from "react";
import { Alert, AlertDescription } from "@alga-psa/ui/components/Alert";
import { Badge } from "@alga-psa/ui/components/Badge";
import CustomSelect from "@alga-psa/ui/components/CustomSelect";
import { Input } from "@alga-psa/ui/components/Input";
import {
  SettingsFact,
  SettingsFacts,
  SettingsField,
  SettingsSection,
  SettingsSections,
  SettingsSwitchField,
} from "@alga-psa/ui/components/SettingsSection";
import SettingsTabSkeleton from "@alga-psa/ui/components/skeletons/SettingsTabSkeleton";
import type { SsoProviderOption } from "@ee/lib/auth/providerConfig";
import { getSsoProviderOptionsAction } from "@ee/lib/actions/auth/getSsoProviderOptions";
import { getSsoPreferencesAction, updateSsoPreferencesAction, type SsoPreferences } from "@ee/lib/actions/auth/ssoPreferences";
import { useTranslation } from "@alga-psa/ui/lib/i18n/client";
import SsoBulkAssignmentForm from "./SsoBulkAssignmentForm";

export default function SsoBulkAssignment() {
  const { t } = useTranslation("msp/settings");
  const [providerOptions, setProviderOptions] = useState<SsoProviderOption[] | null>(null);
  const [preferences, setPreferences] = useState<SsoPreferences | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [prefPending, setPrefPending] = useState(false);

  useEffect(() => {
    let cancelled = false;

    async function loadProviderOptions() {
      try {
        const [optionsResult, prefsResult] = await Promise.all([
          getSsoProviderOptionsAction({ scope: "settings" }),
          getSsoPreferencesAction(),
        ]);
        if (!cancelled) {
          // Bulk assignment seeds links by email domain; a Keycloak link keys on the
          // realm subject id, so it is linked per user at first sign-in instead.
          setProviderOptions(optionsResult.options.filter((option) => option.id !== "keycloak"));
          setPreferences(prefsResult);
          setError(null);
        }
      } catch (err: any) {
        if (!cancelled) {
          setError(err?.message ?? t("ssoBulk.errors.loadProviders"));
          setProviderOptions([]);
        }
      } finally {
        if (!cancelled) {
          setIsLoading(false);
        }
      }
    }

    loadProviderOptions();

    return () => {
      cancelled = true;
    };
  }, [t]);

  if (isLoading) {
    return (
      <SettingsTabSkeleton
        title={t("ssoBulk.loading.title")}
        description={t("ssoBulk.loading.description")}
        showTable
      />
    );
  }

  const shouldShowFallback = !providerOptions || providerOptions.length === 0;
  const autoLinkInternalEnabled = Boolean(preferences?.autoLinkInternal);
  const autoLinkClientEnabled = Boolean(preferences?.autoLinkClient);
  const clientPortalEntraProvisioningMode = preferences?.clientPortalEntraProvisioningMode ?? "disabled";
  const clientPortalDefaultRoleName = preferences?.clientPortalDefaultRoleName ?? "User";
  const deactivateOnEntitlementRemoval =
    preferences?.deactivateEntraManagedPortalUsersOnEntitlementRemoval ?? true;

  async function handleInternalAutoLinkToggle(checked: boolean) {
    setPrefPending(true);
    try {
      const updated = await updateSsoPreferencesAction({ autoLinkInternal: checked });
      setPreferences(updated);
    } catch (err: any) {
      setError(err?.message ?? t("ssoBulk.errors.updatePreferences"));
    } finally {
      setPrefPending(false);
    }
  }

  async function handleClientAutoLinkToggle(checked: boolean) {
    setPrefPending(true);
    try {
      const updated = await updateSsoPreferencesAction({ autoLinkClient: checked });
      setPreferences(updated);
    } catch (err: any) {
      setError(err?.message ?? t("ssoBulk.errors.updatePreferences"));
    } finally {
      setPrefPending(false);
    }
  }

  async function handleProvisioningModeChange(mode: SsoPreferences["clientPortalEntraProvisioningMode"]) {
    setPrefPending(true);
    try {
      const updated = await updateSsoPreferencesAction({ clientPortalEntraProvisioningMode: mode });
      setPreferences(updated);
    } catch (err: any) {
      setError(err?.message ?? t("ssoBulk.errors.updatePreferences"));
    } finally {
      setPrefPending(false);
    }
  }

  async function handleDeactivateToggle(checked: boolean) {
    setPrefPending(true);
    try {
      const updated = await updateSsoPreferencesAction({
        deactivateEntraManagedPortalUsersOnEntitlementRemoval: checked,
      });
      setPreferences(updated);
    } catch (err: any) {
      setError(err?.message ?? t("ssoBulk.errors.updatePreferences"));
    } finally {
      setPrefPending(false);
    }
  }

  async function handleDefaultRoleNameBlur(roleName: string) {
    setPrefPending(true);
    try {
      const updated = await updateSsoPreferencesAction({
        clientPortalDefaultRoleName: roleName.trim() || "User",
      });
      setPreferences(updated);
    } catch (err: any) {
      setError(err?.message ?? t("ssoBulk.errors.updatePreferences"));
    } finally {
      setPrefPending(false);
    }
  }

  return (
    <SettingsSections>
      {!shouldShowFallback && (
        <SettingsSection title={t("ssoBulk.status.title")} description={t("ssoBulk.status.caption")}>
          <SettingsFacts>
            {providerOptions!.map((option) => (
              <SettingsFact key={option.id} label={option.name}>
                <Badge variant={option.configured ? "success" : "secondary"}>
                  {option.configured
                    ? t("ssoBulk.status.available")
                    : t("ssoBulk.status.notConfigured")}
                </Badge>
              </SettingsFact>
            ))}
          </SettingsFacts>
        </SettingsSection>
      )}

      <SettingsSection title={t("ssoBulk.autoLink.title")} description={t("ssoBulk.autoLink.description")}>
        <SettingsSwitchField
          id="sso-auto-link-internal"
          checked={autoLinkInternalEnabled}
          onCheckedChange={handleInternalAutoLinkToggle}
          disabled={prefPending}
          label={t("ssoBulk.autoLink.internalTitle", { defaultValue: "Auto-link internal users" })}
          help={t("ssoBulk.autoLink.internalBody", {
            defaultValue: "When enabled, matching MSP/internal users are automatically linked to their SSO identities on login.",
          })}
        />
        <SettingsField
          htmlFor="sso-client-portal-default-role"
          label={t("ssoBulk.clientPortalProvisioning.defaultRoleTitle", {
            defaultValue: "MSP workspace default client portal role",
          })}
          help={t("ssoBulk.clientPortalProvisioning.defaultRoleBody", {
            defaultValue:
              "Used for newly provisioned client portal users in built-in mode when a client mapping does not override the role.",
          })}
        >
          <Input
            id="sso-client-portal-default-role"
            className="w-short-control"
            defaultValue={clientPortalDefaultRoleName}
            disabled={prefPending}
            onBlur={(event) => void handleDefaultRoleNameBlur(event.target.value)}
          />
        </SettingsField>
        <SettingsSwitchField
          id="sso-auto-link-client"
          checked={autoLinkClientEnabled}
          onCheckedChange={handleClientAutoLinkToggle}
          disabled={prefPending}
          label={t("ssoBulk.autoLink.clientTitle", { defaultValue: "Auto-link client portal users" })}
          help={t("ssoBulk.autoLink.clientBody", {
            defaultValue: "When enabled, matching client portal users are automatically linked to their SSO identities on login.",
          })}
        />
        {!autoLinkInternalEnabled && !autoLinkClientEnabled && (
          <Alert variant="info">
            <AlertDescription>
              {t("ssoBulk.autoLink.disabledInfo")}
            </AlertDescription>
          </Alert>
        )}
        <SettingsField
          help={t("ssoBulk.clientPortalProvisioning.modeBody", {
            defaultValue:
              "Choose whether client portal access from Entra sync is disabled, handled by built-in provisioning, or delegated to workflows.",
          })}
        >
          <CustomSelect
            id="sso-client-portal-provisioning-mode"
            label={t("ssoBulk.clientPortalProvisioning.modeTitle", {
              defaultValue: "Client portal Entra provisioning mode",
            })}
            containerClassName="mb-0"
            value={clientPortalEntraProvisioningMode}
            disabled={prefPending}
            onValueChange={(value) =>
              void handleProvisioningModeChange(value as SsoPreferences["clientPortalEntraProvisioningMode"])
            }
            options={[
              { value: "disabled", label: t("ssoBulk.clientPortalProvisioning.modeDisabled", { defaultValue: "Disabled" }) },
              { value: "built_in", label: t("ssoBulk.clientPortalProvisioning.modeBuiltIn", { defaultValue: "Built-in" }) },
              {
                value: "workflow_managed",
                label: t("ssoBulk.clientPortalProvisioning.modeWorkflowManaged", { defaultValue: "Workflow-managed" }),
              },
            ]}
          />
        </SettingsField>
        {clientPortalEntraProvisioningMode === "workflow_managed" ? (
          <Alert variant="info">
            <AlertDescription>
              {t("ssoBulk.clientPortalProvisioning.workflowManagedInfo", {
                defaultValue:
                  "Workflow-managed mode publishes Entra access events only. The selected workflow is responsible for client portal user provisioning, role assignment, invitations, and lifecycle changes.",
              })}
            </AlertDescription>
          </Alert>
        ) : null}
        <SettingsSwitchField
          id="sso-deactivate-on-entitlement-removal"
          checked={deactivateOnEntitlementRemoval}
          onCheckedChange={handleDeactivateToggle}
          disabled={prefPending}
          label={t("ssoBulk.clientPortalProvisioning.deactivateTitle", {
            defaultValue: "Deactivate Entra-managed users on entitlement removal",
          })}
          help={t("ssoBulk.clientPortalProvisioning.deactivateBody", {
            defaultValue:
              "When enabled, users managed by Entra provisioning are deactivated when access-group entitlement is removed.",
          })}
        />
      </SettingsSection>

      <SettingsSection wide title={t("ssoBulk.bulk.title")} description={t("ssoBulk.bulk.description")}>
        {shouldShowFallback ? (
          <Alert variant="info">
            <AlertDescription>
              {error ?? t("ssoBulk.bulk.noProviders")}
            </AlertDescription>
          </Alert>
        ) : (
          <SsoBulkAssignmentForm providerOptions={providerOptions} />
        )}
      </SettingsSection>
    </SettingsSections>
  );
}
