"use client";

import { useEffect, useMemo, useState, useTransition, type MouseEvent, type ReactElement } from "react";
import { Button } from "@alga-psa/ui/components/Button";
import { DataTable } from "@alga-psa/ui/components/DataTable";
import type { ColumnDefinition } from "@alga-psa/types";
import { Alert, AlertDescription } from "@alga-psa/ui/components/Alert";
import { Badge } from "@alga-psa/ui/components/Badge";
import { ListFilterToolbar } from "@alga-psa/ui/components/ListFilterToolbar";
import { useListController } from "@alga-psa/ui/hooks/useListController";
import { SettingsField, SettingsList, SettingsPart, SettingsRow } from "@alga-psa/ui/components/SettingsSection";
import { Checkbox } from "@alga-psa/ui/components/Checkbox";
import { Tooltip } from "@alga-psa/ui/components/Tooltip";
import Spinner from "@alga-psa/ui/components/Spinner";
import { Loader2 } from "lucide-react";
import { useToast } from "server/src/hooks/use-toast";
import ViewSwitcher from "@alga-psa/ui/components/ViewSwitcher";
import { useTranslation } from "@alga-psa/ui/lib/i18n/client";
import { useRangeSelection } from "@alga-psa/ui/hooks";
import {
  executeBulkSsoAssignmentAction,
  previewBulkSsoAssignmentAction,
  listSsoAssignableUsersAction,
  type ListSsoAssignableUsersResponse,
  type SsoAssignableUser,
  type SsoBulkAssignmentActionResponse,
  type SsoBulkAssignmentProviderSummary,
  type SsoBulkAssignmentRequest,
  type SsoBulkAssignmentResult,
} from "@ee/lib/actions/ssoActions";

interface ProviderOption {
  id: string;
  name: string;
  description: string;
  configured: boolean;
}

interface SsoBulkAssignmentFormProps {
  providerOptions: ProviderOption[];
}

type LinkProvider = "google" | "microsoft";
type AssignmentMode = "link" | "unlink";

function normalizeProvider(id: string): LinkProvider | null {
  if (id === "google") return "google";
  if (id === "microsoft" || id === "azure-ad") return "microsoft";
  return null;
}

function buildRequest(
  provider: LinkProvider | null,
  selectedUserIds: Set<string>,
  mode: AssignmentMode,
): SsoBulkAssignmentRequest {
  return {
    providers: provider ? [provider] : [],
    userIds: Array.from(selectedUserIds),
    userType: "internal",
    mode,
  };
}

function useFormatProviderName() {
  const { t } = useTranslation("msp/settings");
  return (provider: LinkProvider): string =>
    provider === "microsoft"
      ? t("ssoBulk.form.providerNames.microsoft")
      : t("ssoBulk.form.providerNames.google");
}

function ActionButtons({
  disableActions,
  disabledReason,
  isPending,
  lastMode,
  onPreview,
  onExecute,
  location = "bottom",
  mode,
}: {
  disableActions: boolean;
  disabledReason: string | null;
  isPending: boolean;
  lastMode: "preview" | "execute" | null;
  onPreview: () => void;
  onExecute: () => void;
  location?: "top" | "bottom";
  mode: AssignmentMode;
}) {
  const { t } = useTranslation("msp/settings");
  const isTop = location === "top";
  const actionLabel = mode === "unlink"
    ? t("ssoBulk.form.actions.unlink")
    : t("ssoBulk.form.actions.link");
  const previewLabel = mode === "unlink"
    ? t("ssoBulk.form.actions.previewUnlink")
    : t("ssoBulk.form.actions.previewLink");
  // Disabled buttons swallow pointer events, so the tooltip hangs off a wrapper.
  const withReason = (button: ReactElement) =>
    disabledReason ? (
      <Tooltip content={disabledReason}>
        <span className="inline-flex" tabIndex={0}>{button}</span>
      </Tooltip>
    ) : button;
  return (
    <div role="group" aria-label={t("ssoBulk.form.actions.bulkLabel", { location })}>
      <SettingsRow>
        {withReason(<Button
          id={`sso-bulk-${location}-preview-${mode}-button`}
          type="button"
          variant={isTop ? "secondary" : "outline"}
          onClick={onPreview}
          disabled={disableActions}
        >
          {isPending && lastMode === "preview" ? (
            <>
              <Loader2 className="h-4 w-4 animate-spin" /> {t("ssoBulk.form.actions.preparingPreview")}
            </>
          ) : (
            previewLabel
          )}
        </Button>)}
        {withReason(<Button
          id={`sso-bulk-${location}-execute-${mode}-button`}
          type="button"
          onClick={onExecute}
          disabled={disableActions}
        >
          {isPending && lastMode === "execute" ? (
            <>
              <Loader2 className="h-4 w-4 animate-spin" />
              {mode === "unlink"
                ? t("ssoBulk.form.actions.unlinking")
                : t("ssoBulk.form.actions.linking")}
            </>
          ) : (
            actionLabel
          )}
        </Button>)}
      </SettingsRow>
    </div>
  );
}

function formatDate(value: string | null): string {
  if (!value) {
    return "—";
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return "—";
  }
  return date.toLocaleDateString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
  });
}

export default function SsoBulkAssignmentForm({ providerOptions }: SsoBulkAssignmentFormProps) {
  const { t } = useTranslation("msp/settings");
  const formatProviderName = useFormatProviderName();
  const providerMetadata = useMemo(() => {
    const map = new Map<LinkProvider, ProviderOption>();
    providerOptions.forEach((option) => {
      const normalized = normalizeProvider(option.id);
      if (normalized) {
        map.set(normalized, option);
      }
    });
    return map;
  }, [providerOptions]);

  const configuredProviders = useMemo(
    () =>
      Array.from(providerMetadata.entries())
        .filter(([, option]) => option.configured)
        .map(([provider]) => provider),
    [providerMetadata],
  );

  const fallbackProviders = useMemo(
    () => Array.from(providerMetadata.keys()),
    [providerMetadata],
  );

  const initialProvider = configuredProviders[0] ?? fallbackProviders[0] ?? null;

  const [selectedProvider, setSelectedProvider] = useState<LinkProvider | null>(initialProvider);
  const [selectedUserIds, setSelectedUserIds] = useState<Set<string>>(new Set());
  const [assignmentMode, setAssignmentMode] = useState<AssignmentMode>("link");
  const [result, setResult] = useState<SsoBulkAssignmentResult | null>(null);
  const [lastMode, setLastMode] = useState<"preview" | "execute" | null>(null);
  const [isPending, startTransition] = useTransition();
  const { toast } = useToast();

  const [tableError, setTableError] = useState<string | null>(null);
  const list = useListController({
    id: "sso-users",
    search: { placeholder: t("ssoBulk.form.searchPlaceholder") },
    filters: [],
    address: { prefix: "sso." },
    fetch: async ({ search, page, pageSize }, { signal }) => {
      const response: ListSsoAssignableUsersResponse = await listSsoAssignableUsersAction({ search: search.trim(), page, pageSize })
        .catch((error) => ({ success: false, error: error?.message }));
      const users = response.success ? response.users : undefined;
      if (!signal.aborted) setTableError(users ? null : response.error ?? t("ssoBulk.form.loadUsersFailed"));
      return { rows: users ?? [], total: response.pagination?.totalItems ?? users?.length ?? 0 };
    },
  });
  const { rows: users, loading: tableLoading } = list;

  useEffect(() => {
    if (!selectedProvider) {
      setSelectedProvider(configuredProviders[0] ?? fallbackProviders[0] ?? null);
    }
  }, [selectedProvider, configuredProviders, fallbackProviders]);

  const selectedProviderConfigured =
    selectedProvider !== null ? providerMetadata.get(selectedProvider)?.configured ?? false : false;

  const selectionCount = selectedUserIds.size;
  // With server-side pagination, users array already contains only current page items
  const currentPageIds = users.map((user) => user.userId);
  const selectedOnPage = currentPageIds.filter((id) => selectedUserIds.has(id));
  const isAllOnPageSelected = currentPageIds.length > 0 && selectedOnPage.length === currentPageIds.length;
  const isSomeOnPageSelected = selectedOnPage.length > 0 && !isAllOnPageSelected;

  const toggleCurrentPage = (checked: boolean) => {
    setSelectedUserIds((prev) => {
      const next = new Set(prev);
      currentPageIds.forEach((id) => {
        if (checked) {
          next.add(id);
        } else {
          next.delete(id);
        }
      });
      return next;
    });
  };

  const rangeSelect = useRangeSelection<SsoAssignableUser>({
    items: users,
    getId: (user) => user.userId,
    selectedIds: selectedUserIds,
    onSelectedIdsChange: setSelectedUserIds,
  });

  const clearSelection = () => setSelectedUserIds(new Set());

  const runAction = (mode: "preview" | "execute") => {
    const request = buildRequest(selectedProvider, selectedUserIds, assignmentMode);

    if (request.providers.length === 0) {
      toast({
        title: t("ssoBulk.form.toast.providerRequiredTitle"),
        variant: "destructive",
        description: t("ssoBulk.form.toast.providerRequiredDescription"),
      });
      return;
    }

    if (request.userIds.length === 0) {
      toast({
        title: t("ssoBulk.form.toast.noUsersTitle"),
        variant: "destructive",
        description: t("ssoBulk.form.toast.noUsersDescription"),
      });
      return;
    }

    startTransition(async () => {
      let response: SsoBulkAssignmentActionResponse;

      if (mode === "preview") {
        response = await previewBulkSsoAssignmentAction(request);
      } else {
        response = await executeBulkSsoAssignmentAction(request);
      }

      if (!response.success || !response.result) {
        toast({
          title: t("ssoBulk.form.toast.failedTitle"),
          variant: "destructive",
          description: response.error ?? t("ssoBulk.form.toast.failedDescription"),
        });
        return;
      }

      setResult(response.result);
      setLastMode(mode);

      const affectedCount = response.result.summary.providers.reduce(
        (total, provider) => total + provider.linked,
        0,
      );

      const providerName = formatProviderName(request.providers[0] as LinkProvider);

      toast({
        title: mode === "execute"
          ? request.mode === "unlink"
            ? t("ssoBulk.form.toast.unlinkCompleteTitle")
            : t("ssoBulk.form.toast.linkCompleteTitle")
          : t("ssoBulk.form.toast.previewReadyTitle"),
        description:
          mode === "execute"
            ? request.mode === "unlink"
              ? t("ssoBulk.form.toast.unlinkedCount", { count: affectedCount, provider: providerName })
              : t("ssoBulk.form.toast.linkedCount", { count: affectedCount, provider: providerName })
            : request.mode === "unlink"
              ? t("ssoBulk.form.toast.previewUnlink", { count: request.userIds.length })
              : t("ssoBulk.form.toast.previewLink"),
      });

      if (mode === "execute") {
        clearSelection();
        list.refresh();
      }
    });
  };

  const handlePreview = () => runAction("preview");
  const handleExecute = () => runAction("execute");

  const summaryProviders: SsoBulkAssignmentProviderSummary[] = result?.summary.providers ?? [];
  const activeResultMode: AssignmentMode = result?.mode ?? assignmentMode;

  const disableActions =
    isPending || !selectedProvider || !selectedProviderConfigured || selectedUserIds.size === 0;
  const disabledReason = isPending
    ? null
    : !selectedProvider || !selectedProviderConfigured
      ? t("ssoBulk.form.providerNotConfiguredAlert")
      : selectedUserIds.size === 0
        ? t("ssoBulk.form.actions.disabledSelectUsers")
        : null;

  const userTableColumns: ColumnDefinition<SsoAssignableUser>[] = [
    {
      title: (
        <Checkbox
          skipRegistration
          checked={isAllOnPageSelected}
          indeterminate={isSomeOnPageSelected}
          onChange={(event) => toggleCurrentPage(event.target.checked)}
          disabled={users.length === 0}
        />
      ),
      dataIndex: "checkbox",
      kind: "selection",
      keep: 'always',
      sortable: false,
      render: (_: unknown, record: SsoAssignableUser) => {
        const isChecked = selectedUserIds.has(record.userId);
        return (
          <div onClick={(e) => e.stopPropagation()} className="flex justify-center">
            <Checkbox
              skipRegistration
              checked={isChecked}
              onClick={(event: MouseEvent<HTMLInputElement>) => {
                event.stopPropagation();
                rangeSelect.handleSelect(record.userId, {
                  shiftKey: event.shiftKey,
                  selected: !isChecked,
                  preventDefault: () => event.preventDefault(),
                });
                event.preventDefault();
              }}
              onChange={() => { /* controlled via onClick for shift-range support */ }}
            />
          </div>
        );
      },
    },
    {
      title: t("ssoBulk.form.table.email"),
      dataIndex: "email",
      kind: "name",
      keep: 'always',
      render: (email: string | null, record: SsoAssignableUser) => (
        <div className="flex flex-col">
          <span className="font-medium text-foreground">{email || "—"}</span>
          <span className="text-xs text-muted-foreground">{t("ssoBulk.form.table.id")}: {record.userId}</span>
        </div>
      ),
    },
    {
      title: t("ssoBulk.form.table.name"),
      dataIndex: "displayName",
      kind: "person",
      keep: 2,
      render: (displayName: string | null) => displayName || "—",
    },
    {
      title: t("ssoBulk.form.table.status"),
      dataIndex: "inactive",
      kind: "status",
      keep: 3,
      render: (inactive: boolean) => (
        <div className="flex flex-wrap gap-toolbar">
          {inactive ? (
            <Badge variant="error">{t("ssoBulk.form.table.inactive")}</Badge>
          ) : (
            <Badge variant="secondary">{t("ssoBulk.form.table.active")}</Badge>
          )}
        </div>
      ),
    },
    {
      title: t("ssoBulk.form.table.linkedProviders"),
      dataIndex: "linkedProviders",
      kind: "tags",
      keep: 1,
      sortable: false,
      render: (linkedProviders: string[], record: SsoAssignableUser) => {
        if (linkedProviders.length === 0) {
          return <Badge variant="outline">{t("ssoBulk.form.table.unlinked")}</Badge>;
        }
        return (
          <div className="flex flex-wrap gap-toolbar">
            {linkedProviders.map((provider) => (
              <Badge key={`${record.userId}-${provider}`} variant="secondary">
                {formatProviderName(provider as LinkProvider)}
              </Badge>
            ))}
          </div>
        );
      },
    },
    {
      title: t("ssoBulk.form.table.lastLogin"),
      dataIndex: "lastLoginAt",
      kind: "date",
      keep: 4,
      render: (lastLoginAt: string | null) => formatDate(lastLoginAt),
    },
  ];

  return (
    <>
      <SettingsPart title={t("ssoBulk.form.title")} help={t("ssoBulk.form.description")}>
        <SettingsField label={t("ssoBulk.form.providerLabel")}>
          <SettingsRow>
            {Array.from(providerMetadata.entries()).map(([provider, option]) => {
              const selected = selectedProvider === provider;
              return (
                <Button
                  key={provider}
                  id={`bulk-sso-provider-${provider}-button`}
                  type="button"
                  variant={selected ? "default" : "outline"}
                  onClick={() => {
                    setSelectedProvider(provider);
                  }}
                  disabled={!option.configured || isPending}
                >
                  {option.name}
                  {!option.configured && (
                    <Badge variant="secondary">
                      {t("ssoBulk.form.notConfigured")}
                    </Badge>
                  )}
                </Button>
              );
            })}
          </SettingsRow>
        </SettingsField>
        {!selectedProviderConfigured && (
          <Alert variant="info">
            <AlertDescription>
              {t("ssoBulk.form.providerNotConfiguredAlert")}
            </AlertDescription>
          </Alert>
        )}

        <SettingsField label={t("ssoBulk.form.actionLabel")} help={t("ssoBulk.form.actionDescription")}>
          <ViewSwitcher
            currentView={assignmentMode}
            onChange={(value) => {
              if (value === "link" || value === "unlink") {
                setAssignmentMode(value);
              }
            }}
            options={[
              { value: "link" as AssignmentMode, label: t("ssoBulk.form.linkSelected"), disabled: isPending },
              { value: "unlink" as AssignmentMode, label: t("ssoBulk.form.unlinkSelected"), disabled: isPending },
            ]}
            aria-label={t("ssoBulk.form.actionPlaceholder")}
          />
        </SettingsField>

        <SettingsList>
          <ListFilterToolbar
            controller={list}
            end={(
              <>
                <span className="text-sm text-muted-foreground">
                  {selectionCount === 0
                    ? t("ssoBulk.form.noneSelected")
                    : t("ssoBulk.form.selected", { count: selectionCount })}
                </span>
                {selectionCount > 0 && (
                  <Button
                    id="bulk-sso-clear-selection-button"
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={clearSelection}
                  >
                    {t("ssoBulk.form.clearSelection")}
                  </Button>
                )}
              </>
            )}
          />

          <ActionButtons
            disableActions={disableActions}
            disabledReason={disabledReason}
            isPending={isPending}
            lastMode={lastMode}
            onPreview={handlePreview}
            onExecute={handleExecute}
            location="top"
            mode={assignmentMode}
          />

          {tableError && (
            <Alert variant="destructive">
              <AlertDescription>{tableError}</AlertDescription>
            </Alert>
          )}

          {tableLoading ? (
            <div className="flex flex-col items-center justify-center py-empty">
              <Spinner size="sm" />
              <p className="mt-block text-sm text-muted-foreground">{t("ssoBulk.form.loadingUsers")}</p>
            </div>
          ) : users.length === 0 ? (
            <div className="flex items-center justify-center py-empty text-sm text-muted-foreground">
              {list.isFiltered ? t("ssoBulk.form.noMatch") : t("ssoBulk.form.noUsers")}
            </div>
          ) : (
            <DataTable
              id="sso-bulk-users-table"
              data={users}
              columns={userTableColumns}
              pagination={true}
              totalItems={list.total}
              {...list.paging}
            />
          )}
        </SettingsList>

        <Alert variant="info">
          <AlertDescription>
            {t("ssoBulk.form.clientPortalComing")}
          </AlertDescription>
        </Alert>
      </SettingsPart>

      {result && (
        <SettingsPart
          title={lastMode === "execute" ? t("ssoBulk.form.results.completeTitle") : t("ssoBulk.form.results.previewTitle")}
          help={result.summary.scannedUsers === 0
            ? t("ssoBulk.form.results.noneMatched")
            : t("ssoBulk.form.results.processed", { count: result.summary.scannedUsers })}
        >
          <div className="grid grid-cols-1 gap-field sm:grid-cols-2">
            {summaryProviders.map((summary) => {
              const actionLabel = activeResultMode === "unlink"
                ? lastMode === "execute"
                  ? t("ssoBulk.form.results.unlinked")
                  : t("ssoBulk.form.results.wouldUnlink")
                : lastMode === "execute"
                  ? t("ssoBulk.form.results.linked")
                  : t("ssoBulk.form.results.wouldLink");
              const alreadyLabel = activeResultMode === "unlink"
                ? t("ssoBulk.form.results.alreadyUnlinked")
                : t("ssoBulk.form.results.alreadyLinked");
              return (
                <div
                  key={summary.provider}
                  className="rounded-lg border border-muted-foreground/20 p-tile"
                >
                  <div className="flex items-center justify-between">
                    <p className="text-sm font-medium text-muted-foreground">
                      {formatProviderName(summary.provider as LinkProvider)}
                    </p>
                    <Badge variant="secondary">{t("ssoBulk.form.results.candidatesSelected", { count: summary.candidates })}</Badge>
                  </div>
                  <dl className="mt-block space-y-fact text-sm">
                    <div className="flex justify-between">
                      <dt>{actionLabel}</dt>
                      <dd className="font-semibold">{summary.linked}</dd>
                    </div>
                    <div className="flex justify-between">
                      <dt>{alreadyLabel}</dt>
                      <dd>{summary.alreadyLinked}</dd>
                    </div>
                    <div className="flex justify-between">
                      <dt>{t("ssoBulk.form.results.skippedInactive")}</dt>
                      <dd>{summary.skippedInactive}</dd>
                    </div>
                  </dl>
                </div>
              );
            })}
          </div>
        </SettingsPart>
      )}
      <ActionButtons
        disableActions={disableActions}
        disabledReason={disabledReason}
        isPending={isPending}
        lastMode={lastMode}
        onPreview={handlePreview}
        onExecute={handleExecute}
        location="bottom"
        mode={assignmentMode}
      />
    </>
  );
}
