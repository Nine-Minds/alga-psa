"use client";

import { useEffect, useState } from "react";
import { Alert, AlertDescription } from "@alga-psa/ui/components/Alert";
import { SettingsPart, SettingsSection, SettingsSwitchField } from "@alga-psa/ui/components/SettingsSection";
import { Checkbox } from "@alga-psa/ui/components/Checkbox";
import { Button } from "@alga-psa/ui/components/Button";
import { useTranslation } from "@alga-psa/ui/lib/i18n/client";
import {
  getLoginPolicyAction,
  updateLoginPolicyAction,
  type LoginPolicyState,
  type LoginPolicyUpdate,
} from "@ee/lib/actions/auth/loginPolicy";

type GuardErrorCode =
  | "sso_provider_required"
  | "break_glass_required"
  | "break_glass_invalid_user"
  | "client_portal_sso_provider_invalid";
type SaveErrorCode = GuardErrorCode | "save_failed";

/**
 * Tenant login policy controls. The server validates every save (provider
 * configured, valid break-glass admin) and is the authority: this component only
 * renders the codes it returns.
 */
export default function LoginPolicySettings() {
  const { t } = useTranslation("msp/settings");
  const [state, setState] = useState<LoginPolicyState | null>(null);
  const [pending, setPending] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saveFailed, setSaveFailed] = useState(false);
  const [guardErrors, setGuardErrors] = useState<GuardErrorCode[]>([]);

  useEffect(() => {
    let cancelled = false;
    getLoginPolicyAction()
      .then((next) => {
        if (!cancelled) setState(next);
      })
      .catch(() => {
        if (!cancelled) setLoadError(t("loginPolicy.errors.load"));
      });
    return () => {
      cancelled = true;
    };
  }, [t]);

  async function save(updates: LoginPolicyUpdate) {
    setPending(true);
    setGuardErrors([]);
    setSaveFailed(false);
    try {
      const result = await updateLoginPolicyAction(updates);
      if (result.success && result.state) {
        // Show the persisted policy the server returned, not the optimistic toggle.
        setState(result.state);
      } else {
        // Controls are bound to `state`, so leaving it untouched reverts the toggle.
        const codes = (result.errors ?? []) as SaveErrorCode[];
        setGuardErrors(codes.filter((code): code is GuardErrorCode => code !== "save_failed"));
        setSaveFailed(codes.includes("save_failed") || codes.length === 0);
      }
    } catch {
      // Never surface a raw error message (it can carry SQL); show the generic text.
      setSaveFailed(true);
    } finally {
      setPending(false);
    }
  }

  if (!state) {
    return loadError ? (
      <Alert variant="destructive" id="login-policy-load-error">
        <AlertDescription>{loadError}</AlertDescription>
      </Alert>
    ) : null;
  }

  const { policy, eligibleBreakGlassAdmins } = state;
  const ineligibleBreakGlassUsers = state.ineligibleBreakGlassUsers ?? [];
  const availableClientPortalSsoProviders = state.availableClientPortalSsoProviders ?? [];
  // No saved list means every available provider is offered.
  const effectiveClientPortalSsoProviders =
    policy.clientPortalSsoProviders ?? availableClientPortalSsoProviders;

  const toggles: Array<{
    id: string;
    key: keyof LoginPolicyUpdate;
    checked: boolean;
    title: string;
    body: string;
    disabled?: boolean;
  }> = [
    {
      id: "login-policy-require-sso-internal",
      key: "requireSsoForInternalUsers",
      checked: policy.requireSsoForInternalUsers,
      title: t("loginPolicy.requireSso.title"),
      body: t("loginPolicy.requireSso.body"),
    },
    {
      id: "login-policy-require-2fa-internal",
      key: "require2faForInternalUsers",
      checked: policy.require2faForInternalUsers,
      title: t("loginPolicy.require2faInternal.title"),
      body: t("loginPolicy.require2faInternal.body"),
    },
    {
      id: "login-policy-require-2fa-client",
      key: "require2faForClientUsers",
      checked: policy.require2faForClientUsers,
      title: t("loginPolicy.require2faClient.title"),
      body: t("loginPolicy.require2faClient.body"),
    },
    {
      id: "login-policy-known-device-skip",
      key: "allowKnownDevice2faSkip",
      checked: policy.allowKnownDevice2faSkip,
      title: t("loginPolicy.knownDeviceSkip.title"),
      body: t("loginPolicy.knownDeviceSkip.body"),
    },
  ];

  return (
    <SettingsSection
      id="login-policy-card"
      title={t("loginPolicy.title")}
      description={t("loginPolicy.description")}
    >
      {toggles.map((toggle) => (
        <SettingsSwitchField
          key={toggle.id}
          id={toggle.id}
          checked={toggle.checked}
          disabled={pending || toggle.disabled}
          onCheckedChange={(checked) => void save({ [toggle.key]: checked })}
          label={toggle.title}
          help={toggle.body}
        />
      ))}

      <Alert variant="warning" id="login-policy-signout-warning">
        <AlertDescription>{t("loginPolicy.requireSso.signOutWarning")}</AlertDescription>
      </Alert>

      <SettingsPart title={t("loginPolicy.breakGlass.title")} help={t("loginPolicy.breakGlass.body")}>
        {eligibleBreakGlassAdmins.length === 0 ? (
          <p className="text-sm text-muted-foreground" id="login-policy-break-glass-empty">
            {t("loginPolicy.breakGlass.noEligible")}
          </p>
        ) : (
          eligibleBreakGlassAdmins.map((admin) => {
            const selected = policy.passwordBreakGlassUserIds.includes(admin.userId);
            return (
              <Checkbox
                key={admin.userId}
                id={`login-policy-break-glass-${admin.userId}`}
                checked={selected}
                disabled={pending}
                label={`${admin.name} (${admin.email})`}
                onChange={(event) => {
                  const ids = new Set(policy.passwordBreakGlassUserIds);
                  if (event.target.checked) ids.add(admin.userId);
                  else ids.delete(admin.userId);
                  void save({ passwordBreakGlassUserIds: Array.from(ids) });
                }}
              />
            );
          })
        )}
        {ineligibleBreakGlassUsers.length > 0 && (
          <div className="space-y-field" id="login-policy-break-glass-stale-list">
            {ineligibleBreakGlassUsers.map((stale) => (
              <div
                key={stale.userId}
                id={`login-policy-break-glass-stale-${stale.userId}`}
                className="flex items-center justify-between gap-block"
              >
                <div className="space-y-title">
                  <p className="text-sm font-medium">
                    {stale.name ? `${stale.name} (${stale.email})` : stale.userId}
                  </p>
                  <p className="text-sm text-muted-foreground">
                    {t("loginPolicy.breakGlass.noLongerEligible")}
                    {stale.reason ? ` ${t(`loginPolicy.breakGlass.reasons.${stale.reason}`)}` : ""}
                  </p>
                </div>
                <Button
                  id={`login-policy-break-glass-remove-${stale.userId}`}
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={pending}
                  onClick={() =>
                    void save({
                      passwordBreakGlassUserIds: policy.passwordBreakGlassUserIds.filter(
                        (id) => id !== stale.userId
                      ),
                    })
                  }
                >
                  {t("loginPolicy.breakGlass.remove")}
                </Button>
              </div>
            ))}
          </div>
        )}
      </SettingsPart>

      <SettingsPart
        title={<span id="login-policy-client-portal-sso-title">{t("loginPolicy.clientPortalSso.title")}</span>}
        help={t("loginPolicy.clientPortalSso.body")}
      >
        <div
          className="space-y-field"
          id="login-policy-client-portal-sso"
          role="group"
          aria-labelledby="login-policy-client-portal-sso-title"
        >
          {availableClientPortalSsoProviders.length === 0 ? (
            <p className="text-sm text-muted-foreground" id="login-policy-client-portal-sso-none">
              {t("loginPolicy.clientPortalSso.noneAvailable")}
            </p>
          ) : (
            availableClientPortalSsoProviders.map((providerId) => (
              <Checkbox
                key={providerId}
                id={`login-policy-client-portal-sso-${providerId}`}
                checked={effectiveClientPortalSsoProviders.includes(providerId)}
                disabled={pending}
                label={t(`loginPolicy.clientPortalSso.providers.${providerId}`)}
                onChange={(event) => {
                  const chosen = new Set(effectiveClientPortalSsoProviders);
                  if (event.target.checked) chosen.add(providerId);
                  else chosen.delete(providerId);
                  // Save the full resulting list; the server normalizes the order.
                  void save({
                    clientPortalSsoProviders: availableClientPortalSsoProviders.filter((id) =>
                      chosen.has(id)
                    ),
                  });
                }}
              />
            ))
          )}
        </div>
      </SettingsPart>

      {guardErrors.length > 0 && (
        <Alert variant="destructive" id="login-policy-guard-errors">
          <AlertDescription>
            <ul className="list-disc pl-indent">
              {guardErrors.map((code) => (
                <li key={code}>{t(`loginPolicy.guard.${code}`)}</li>
              ))}
            </ul>
          </AlertDescription>
        </Alert>
      )}
      {saveFailed && (
        <Alert variant="destructive" id="login-policy-save-error">
          <AlertDescription>{t("loginPolicy.errors.save")}</AlertDescription>
        </Alert>
      )}
    </SettingsSection>
  );
}
