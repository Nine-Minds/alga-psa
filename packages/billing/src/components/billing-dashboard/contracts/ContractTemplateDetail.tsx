// @ts-nocheck
// TODO: Type mismatches with IContractLineServiceFixedConfig
"use client";

import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import dynamic from "next/dynamic";
import { useSearchParams } from "next/navigation";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "@alga-psa/ui/components/Card";
import { Badge } from "@alga-psa/ui/components/Badge";
import BackNav from '@alga-psa/ui/components/BackNav';
import { useRecordCrumb } from '@alga-psa/ui/components/RecordCrumb';
import { Button } from "@alga-psa/ui/components/Button";
import { FormActions } from "@alga-psa/ui/components/FormActions";
import { Alert, AlertDescription } from "@alga-psa/ui/components/Alert";
import {
  Layers3,
  Package,
  ListChecks,
  Pencil,
  StickyNote,
  Play,
} from "lucide-react";
import LoadingIndicator from "@alga-psa/ui/components/LoadingIndicator";
import { Label } from "@alga-psa/ui/components/Label";
import { Input } from "@alga-psa/ui/components/Input";
import { TextArea } from "@alga-psa/ui/components/TextArea";
import CustomSelect from "@alga-psa/ui/components/CustomSelect";
import TemplateDefaultDiscountsPanel from "./TemplateDefaultDiscountsPanel";

import { IContract, IContractAssignmentSummary } from "@alga-psa/types";
import type { DetailedContractLine } from "../../../repositories/contractLineRepository";
import {
  IContractLineServiceBucketConfig,
  IContractLineServiceConfiguration,
  IContractLineServiceHourlyConfig,
  IContractLineServiceUsageConfig,
} from "@alga-psa/types";
import {
  getContractById,
  getContractSummary,
  updateContract,
  getContractAssignments,
  getDetailedContractLines,
  updateContractLineRate,
} from "@alga-psa/billing/actions/contractActions";
import { updateContractLine } from "@alga-psa/billing/actions/contractLineAction";
import {
  getContractLineServicesWithConfigurations,
  getTemplateLineServicesWithConfigurations,
} from "@alga-psa/billing/actions/contractLineServiceActions";
import { toPlainDate } from "@alga-psa/core";
import { useBillingFrequencyOptions } from "@alga-psa/billing/hooks/useBillingEnumOptions";
import { useCurrencyFormat } from "@alga-psa/ui/lib";
import { useTemplateMoney } from "./useTemplateMoney";
import { TemplatePricingSection } from "./TemplatePricingSection";
import { updateContractTemplateCurrency } from "@alga-psa/billing/actions/contractTemplatePriceSetActions";
import CurrencyPicker from "@alga-psa/ui/components/CurrencyPicker";
import { ClientPicker } from "@alga-psa/ui/components/ClientPicker";
import GenericPlanServicesList from "../contract-lines/GenericContractLineServicesList";
import { ContractLineEditDialog } from "./ContractLineEditDialog";
import { BillingTimingField } from "./BillingTimingField";
import { isAdvanceTimingAllowedForLineType } from "@shared/billingClients/contractLineTimingRule";
import { getContractLineBillingTimingLabel } from "./contractLineBillingTimingLabel";
import { useTranslation } from "@alga-psa/ui/lib/i18n/client";
import { unitFixedServiceAmountCents } from "../../../lib/fixedServiceBasis";
import {
  hourlyMinutesOrNull,
  resolveHourlyMinutes,
} from "../../../lib/billing/compute/hourlyTerms";
import {
  getErrorMessage,
  isActionMessageError,
  isActionPermissionError,
} from "@alga-psa/ui/lib/errorHandling";

const isReturnedActionError = (value: unknown) =>
  isActionMessageError(value) || isActionPermissionError(value);

/**
 * What a template line + service pair would bill under, by the engine's own
 * rule (resolveHourlyMinutes: the line's value wins, an explicit 0 included;
 * the per-service copy applies only when the line carries none). null = neither
 * side states a term, so there is nothing honest to print and the row is
 * dropped — never a hardcoded 15.
 */
const templateHourlyMinutes = (
  lineValue: number | null | undefined,
  serviceValue: number | null | undefined,
): number | null =>
  hourlyMinutesOrNull(lineValue) === null &&
  hourlyMinutesOrNull(serviceValue) === null
    ? null
    : resolveHourlyMinutes(lineValue, serviceValue);

import TemplatePrepaidBlockPanel from "./TemplatePrepaidBlockPanel";

const ContractSimulator = dynamic(
  async () => (await import("@product/billing/entry")).ContractSimulator,
  { ssr: false },
);

type TemplateMetadataService = {
  service_id?: string;
  service_name?: string;
  notes?: string;
  [key: string]: unknown;
};

type BucketOverlayInput = {
  total_minutes?: number;
  overage_rate?: number;
  allow_rollover?: boolean;
  billing_period?: "monthly" | "weekly";
};

type TemplateMetadata = {
  usage_notes?: string;
  recommended_services?: TemplateMetadataService[];
  recommended_billing_cadence?: string;
  tags?: Array<string | null | undefined>;
  [key: string]: unknown;
};

type TemplateLineService = {
  service_id: string;
  service_name: string;
  billing_method?: string | null;
  configuration: IContractLineServiceConfiguration;
  bucket_overlay?: BucketOverlayInput | null;
  unit_of_measure?: string | null;
  minimum_billable_time?: number | null;
  round_up_to_nearest?: number | null;
  quantity?: number | null;
  /** 'unit' = per-seat service billed quantity × unit rate; otherwise a bundle allocation. */
  pricing_basis?: "unit" | "bundle" | null;
  /** Default unit rate in minor units; null follows the catalog price in the contract currency. */
  unit_rate?: number | null;
};

type TemplateSummary = {
  contractLineCount: number;
  totalClientAssignments: number;
  activeClientCount: number;
  poRequiredCount: number;
};

type TemplateContractLine = {
  contract_line_id: string;
  contract_line_name: string;
  contract_line_type: string;
  billing_frequency: string;
  billing_timing: "arrears" | "advance";
  rate?: number | null;
  /** 'PrepaidBlock' for an Hourly template line carrying a block config; otherwise the line type. */
  display_kind?: string;
  /** Bundle title on invoices; blank falls back to the line name. */
  invoice_line_description?: string | null;
  /** Muted second line under the bundle title (Fixed lines). */
  invoice_line_subtitle?: string | null;
  /** The line's own hourly terms; null = the per-service copy applies. */
  minimum_billable_time?: number | null;
  round_up_to_nearest?: number | null;
  enable_proration?: boolean;
  billing_cycle_alignment?: "start" | "end" | "prorated";
  services: TemplateLineService[];
};

type DetailedContractLineRow = {
  contract_line_id: string;
  contract_line_name: string;
  contract_line_type: string;
  billing_frequency: string;
  billing_timing?: "arrears" | "advance";
  invoice_line_description?: string | null;
  invoice_line_subtitle?: string | null;
  enable_proration?: boolean;
  billing_cycle_alignment?: "start" | "end" | "prorated";
};

type RawContractSummary = Awaited<ReturnType<typeof getContractSummary>>;

type BasicsFormState = {
  contract_name: string;
  contract_description: string;
  billing_frequency: string;
};

type GuidanceFormState = {
  usageNotes: string;
  recommendedCadence: string;
  tags: string;
};

const formatDate = (value?: string | Date | null): string => {
  if (!value) {
    return "—";
  }

  try {
    const plainDate = toPlainDate(value);
    const displayDate = new Date(
      Date.UTC(plainDate.year, plainDate.month - 1, plainDate.day, 12),
    );
    return new Intl.DateTimeFormat(undefined, { dateStyle: "medium" }).format(
      displayDate,
    );
  } catch (error) {
    console.error("Error formatting date:", error);
    return "—";
  }
};

/**
 * Formats a template money amount (minor units) in the template's own currency,
 * or "Not set" when absent. Shared by the detail view and the services manager
 * so both render rates identically.
 */
const formatTemplateMinorUnits = (
  formatTemplateAmount: (minorUnits: number) => string,
  t: (key: string, options?: Record<string, unknown>) => string,
  minorUnits?: number | null,
): string => {
  if (minorUnits === null || minorUnits === undefined) {
    return t("templateDetail.composition.notSet", {
      defaultValue: "Not set",
    });
  }
  return formatTemplateAmount(minorUnits);
};

const humanize = (value?: string | null): string => {
  if (!value) {
    return "";
  }

  return value
    .split(/[_\s-]+/)
    .filter(Boolean)
    .map((segment, index) => index === 0 ? segment.charAt(0).toUpperCase() + segment.slice(1) : segment)
    .join(" ");
};

const serviceTypeLabel = (
  value: string | null | undefined,
  t: (key: string, options?: Record<string, unknown>) => string,
): string => {
  switch (value?.toLowerCase()) {
    case "fixed":
      return t("templateDetail.composition.serviceTypes.fixed", { defaultValue: "Fixed" });
    case "hourly":
      return t("templateDetail.composition.serviceTypes.hourly", { defaultValue: "Hourly" });
    case "usage":
      return t("templateDetail.composition.serviceTypes.usage", { defaultValue: "Usage" });
    case "bucket":
      return t("templateDetail.composition.serviceTypes.bucket", { defaultValue: "Bucket" });
    case "per_unit":
      return t("templateDetail.composition.serviceTypes.perUnit", { defaultValue: "Per unit" });
    default:
      return humanize(value);
  }
};

const billingFrequencyLabel = (
  value: string | null | undefined,
  options: ReturnType<typeof useBillingFrequencyOptions>,
): string => options.find((option) => option.value === value)?.label ?? humanize(value);

function isBucketConfig(
  config:
    | IContractLineServiceBucketConfig
    | IContractLineServiceHourlyConfig
    | IContractLineServiceUsageConfig
    | null,
): config is IContractLineServiceBucketConfig {
  return Boolean(
    config && "total_minutes" in config && "overage_rate" in config,
  );
}

function isHourlyConfig(
  config:
    | IContractLineServiceBucketConfig
    | IContractLineServiceHourlyConfig
    | IContractLineServiceUsageConfig
    | null,
): config is IContractLineServiceHourlyConfig {
  return Boolean(
    config && "hourly_rate" in config && "minimum_billable_time" in config,
  );
}

function isUsageConfig(
  config:
    | IContractLineServiceBucketConfig
    | IContractLineServiceHourlyConfig
    | IContractLineServiceUsageConfig
    | null,
): config is IContractLineServiceUsageConfig {
  return Boolean(
    config && "unit_of_measure" in config && "enable_tiered_pricing" in config,
  );
}

const ContractTemplateDetail: React.FC = () => {
  const { money } = useCurrencyFormat();
  const { t } = useTranslation("msp/contracts");
  // Loading depends on the contract ID, not on the identity of the translator.
  // Keep error messages current without restarting the load on every render.
  const translateRef = useRef(t);
  translateRef.current = t;
  const billingFrequencyOptions = useBillingFrequencyOptions();
  const searchParams = useSearchParams();
  const contractId = searchParams?.get("contractId") ?? undefined;

  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [contract, setContract] = useState<IContract | null>(null);
  useRecordCrumb(contract?.contract_name);
  const templateCurrency = contract?.currency_code ?? "USD";
  const formatTemplateAmount = useTemplateMoney(templateCurrency);
  const formatTemplateRate = (minorUnits?: number | null) =>
    formatTemplateMinorUnits(formatTemplateAmount, t, minorUnits);
  /** Resolved minutes as words: 0 is "none", never "0 min". */
  const hourlyTermLabel = (minutes: number, noneLabel: string): string =>
    minutes === 0
      ? noneLabel
      : t("templateDetail.composition.minutesValue", {
          count: minutes,
          defaultValue: "{{count}} min",
        });
  const [summary, setSummary] = useState<TemplateSummary | null>(null);
  const [templateLines, setTemplateLines] = useState<TemplateContractLine[]>(
    [],
  );
  const [assignments, setAssignments] = useState<IContractAssignmentSummary[]>(
    [],
  );

  const [isEditingBasics, setIsEditingBasics] = useState(false);
  const [basicsForm, setBasicsForm] = useState<BasicsFormState>({
    contract_name: "",
    contract_description: "",
    billing_frequency: "monthly",
  });
  const [isSavingBasics, setIsSavingBasics] = useState(false);
  const [basicsError, setBasicsError] = useState<string | null>(null);

  const [isEditingGuidance, setIsEditingGuidance] = useState(false);
  const [guidanceForm, setGuidanceForm] = useState<GuidanceFormState>({
    usageNotes: "",
    recommendedCadence: "",
    tags: "",
  });
  const [isSavingGuidance, setIsSavingGuidance] = useState(false);
  const [guidanceError, setGuidanceError] = useState<string | null>(null);

  const [showServicesEditor, setShowServicesEditor] = useState(false);
  const [showSimulator, setShowSimulator] = useState(false);
  // The simulator runs against a hypothetical profile or one real client, picked by server search.
  const [simulatorMode, setSimulatorMode] = useState<"profile" | "client">("profile");
  const [simulatorClientId, setSimulatorClientId] = useState<string | null>(null);
  const [simulatorClientFilter, setSimulatorClientFilter] = useState<"all" | "active" | "inactive">("active");
  const [simulatorClientType, setSimulatorClientType] = useState<"all" | "company" | "individual">("all");
  const simulatedClientId = simulatorMode === "client" ? simulatorClientId : null;
  const lastContractIdRef = useRef<string | null>(null);

  const templateMetadata = useMemo<TemplateMetadata>(() => {
    if (!contract?.template_metadata) {
      return {};
    }

    if (
      typeof contract.template_metadata === "object" &&
      !Array.isArray(contract.template_metadata)
    ) {
      return contract.template_metadata as TemplateMetadata;
    }

    if (typeof contract.template_metadata === "string") {
      try {
        const parsed = JSON.parse(contract.template_metadata) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          return parsed as TemplateMetadata;
        }
      } catch (metadataError) {
        console.warn(
          "Unable to parse contract template metadata JSON",
          metadataError,
        );
      }
    }

    return {};
  }, [contract]);

  const usageNotes =
    typeof templateMetadata.usage_notes === "string"
      ? templateMetadata.usage_notes
      : "";
  const recommendedCadence =
    typeof templateMetadata.recommended_billing_cadence === "string"
      ? billingFrequencyLabel(templateMetadata.recommended_billing_cadence, billingFrequencyOptions)
      : "";
  const recommendedServices = useMemo(
    () =>
      Array.isArray(templateMetadata.recommended_services)
        ? templateMetadata.recommended_services.filter(
            (service): service is TemplateMetadataService =>
              Boolean(service) && typeof service === "object",
          )
        : [],
    [templateMetadata.recommended_services],
  );

  const templateTags = useMemo(
    () =>
      Array.isArray(templateMetadata.tags)
        ? templateMetadata.tags.filter(
            (tag): tag is string =>
              typeof tag === "string" && tag.trim().length > 0,
          )
        : [],
    [templateMetadata.tags],
  );

  useEffect(() => {
    if (contract) {
      setBasicsForm({
        contract_name: contract.contract_name ?? "",
        contract_description: contract.contract_description ?? "",
        billing_frequency: contract.billing_frequency ?? "monthly",
      });
    }
  }, [contract]);

  useEffect(() => {
    const currentContractId = contractId ?? null;
    if (!currentContractId) {
      return;
    }

    if (lastContractIdRef.current !== currentContractId) {
      setShowServicesEditor(false);
      lastContractIdRef.current = currentContractId;
    }
  }, [contractId]);

  useEffect(() => {
    setGuidanceForm({
      usageNotes:
        typeof templateMetadata.usage_notes === "string"
          ? templateMetadata.usage_notes
          : "",
      recommendedCadence:
        typeof templateMetadata.recommended_billing_cadence === "string"
          ? templateMetadata.recommended_billing_cadence
          : "",
      tags: templateTags.join(", "),
    });
  }, [templateMetadata, templateTags]);

  const enrichServices = useCallback(
    async (
      contractLineId: string,
      isTemplateContext: boolean,
    ): Promise<TemplateLineService[]> => {
      try {
        const servicesWithConfig = isTemplateContext
          ? await getTemplateLineServicesWithConfigurations(contractLineId)
          : await getContractLineServicesWithConfigurations(contractLineId, 'live');
        if (isReturnedActionError(servicesWithConfig)) {
          throw new Error(getErrorMessage(servicesWithConfig));
        }
        const serviceMap = new Map<string, TemplateLineService>();

        servicesWithConfig.forEach(
          ({ service, configuration, typeConfig, bucketConfig }) => {
            const base: TemplateLineService = serviceMap.get(
              configuration.service_id,
            ) ?? {
              service_id: service.service_id,
              service_name: service.service_name,
              billing_method: service.billing_method ?? null,
              configuration,
              bucket_overlay: null,
              unit_of_measure: null,
              minimum_billable_time: null,
              round_up_to_nearest: null,
              quantity: configuration.quantity ?? null,
            };

            const resolvedBucketConfig =
              (bucketConfig && isBucketConfig(bucketConfig)
                ? bucketConfig
                : null) ??
              (configuration.configuration_type === "Bucket" &&
              isBucketConfig(typeConfig)
                ? typeConfig
                : null);

            if (resolvedBucketConfig) {
              base.bucket_overlay = {
                total_minutes: resolvedBucketConfig.total_minutes ?? undefined,
                overage_rate: resolvedBucketConfig.overage_rate ?? undefined,
                allow_rollover: Boolean(resolvedBucketConfig.allow_rollover),
                billing_period:
                  (resolvedBucketConfig.billing_period as BucketOverlayInput["billing_period"]) ??
                  "monthly",
              };
            }

            if (
              configuration.configuration_type === "Hourly" &&
              isHourlyConfig(typeConfig)
            ) {
              base.minimum_billable_time =
                typeConfig.minimum_billable_time ?? base.minimum_billable_time;
              base.round_up_to_nearest =
                typeConfig.round_up_to_nearest ?? base.round_up_to_nearest;
            } else if (
              configuration.configuration_type === "Usage" &&
              isUsageConfig(typeConfig)
            ) {
              base.unit_of_measure =
                typeConfig.unit_of_measure ?? base.unit_of_measure;
            } else if (configuration.configuration_type === "Fixed") {
              base.quantity = configuration.quantity ?? base.quantity;
              const fixedTypeConfig = typeConfig as { pricing_basis?: string | null; base_rate?: number | string | null } | null;
              if (fixedTypeConfig?.pricing_basis === "unit") {
                base.pricing_basis = "unit";
                base.unit_rate =
                  fixedTypeConfig.base_rate != null ? Number(fixedTypeConfig.base_rate) : null;
              }
            }

            if (configuration.custom_rate != null) {
              base.configuration = {
                ...base.configuration,
                custom_rate: configuration.custom_rate,
              };
            }

            serviceMap.set(configuration.service_id, base);
          },
        );

        return Array.from(serviceMap.values());
      } catch (serviceError) {
        console.error(
          `Error fetching services for contract line ${contractLineId}`,
          serviceError,
        );
        return [];
      }
    },
    [],
  );

  const loadTemplate = useCallback(
    async (id: string) => {
      setIsLoading(true);
      setError(null);

      try {
        const assignmentOptions = { includeTemplateAssignments: true };
        const templateResults = await Promise.all([
          getContractById(id),
          getContractSummary(id, assignmentOptions),
          getDetailedContractLines(id),
          getContractAssignments(id, assignmentOptions),
        ]);
        const expectedLoadError = templateResults.find(isReturnedActionError);
        if (expectedLoadError) {
          setContract(null);
          setTemplateLines([]);
          setSummary(null);
          setAssignments([]);
          setError(getErrorMessage(expectedLoadError));
          return;
        }
        const [contractData, summaryDataRaw, detailedLinesRaw, assignmentRows] =
          templateResults as [
            IContract | null,
            RawContractSummary,
            DetailedContractLine[],
            IContractAssignmentSummary[],
          ];

        if (!contractData) {
          setContract(null);
          setTemplateLines([]);
          setSummary(null);
          setAssignments([]);
          setError(
            translateRef.current("templateDetail.templateNotFound", {
              defaultValue: "Contract template not found",
            }),
          );
          return;
        }

        const normalizedSummary: TemplateSummary | null = summaryDataRaw
          ? {
              contractLineCount: Number(summaryDataRaw.contractLineCount ?? 0),
              totalClientAssignments: Number(
                summaryDataRaw.totalClientAssignments ?? 0,
              ),
              activeClientCount: Number(summaryDataRaw.activeClientCount ?? 0),
              poRequiredCount: Number(summaryDataRaw.poRequiredCount ?? 0),
            }
          : null;

        const isTemplateContext = Boolean(contractData?.is_template);

        const linesWithServices = await Promise.all(
          detailedLinesRaw.map(async (line) => {
            const services = await enrichServices(
              line.contract_line_id,
              isTemplateContext,
            );
            return {
              contract_line_id: line.contract_line_id,
              contract_line_name: line.contract_line_name,
              contract_line_type: line.contract_line_type,
              billing_frequency: line.billing_frequency,
              billing_timing: (line.billing_timing ?? "arrears") as
                | "arrears"
                | "advance",
              rate: line.rate ?? null,
              display_kind: (line as { display_kind?: string }).display_kind,
              invoice_line_description: (line as DetailedContractLineRow).invoice_line_description ?? null,
              invoice_line_subtitle: (line as DetailedContractLineRow).invoice_line_subtitle ?? null,
              minimum_billable_time: line.minimum_billable_time ?? null,
              round_up_to_nearest: line.round_up_to_nearest ?? null,
              enable_proration: Boolean((line as DetailedContractLineRow).enable_proration ?? false),
              billing_cycle_alignment: (line as DetailedContractLineRow).billing_cycle_alignment,
              services,
            } as TemplateContractLine;
          }),
        );

        setContract(contractData);
        setSummary(normalizedSummary);
        setTemplateLines(linesWithServices);
        setAssignments(assignmentRows);
      } catch (loadError) {
        console.error("Error loading contract template detail:", loadError);
        setError(
          translateRef.current("templateDetail.failedToLoadTemplate", {
            defaultValue: "Failed to load contract template",
          }),
        );
        setAssignments([]);
      } finally {
        setIsLoading(false);
      }
    },
    [enrichServices],
  );

  const resetBasicsForm = useCallback(() => {
    if (!contract) {
      setBasicsForm({
        contract_name: "",
        contract_description: "",
        billing_frequency: "monthly",
      });
      return;
    }

    setBasicsForm({
      contract_name: contract.contract_name ?? "",
      contract_description: contract.contract_description ?? "",
      billing_frequency: contract.billing_frequency ?? "monthly",
    });
  }, [contract]);

  const resetGuidanceForm = useCallback(() => {
    setGuidanceForm({
      usageNotes:
        typeof templateMetadata.usage_notes === "string"
          ? templateMetadata.usage_notes
          : "",
      recommendedCadence:
        typeof templateMetadata.recommended_billing_cadence === "string"
          ? templateMetadata.recommended_billing_cadence
          : "",
      tags: templateTags.join(", "),
    });
  }, [templateMetadata, templateTags]);

  const [pricingReloadToken, setPricingReloadToken] = useState(0);

  // Relabels the base currency; stored amounts keep their numeric value (no FX).
  const handleChangeBaseCurrency = useCallback(
    async (nextCurrency: string) => {
      if (!contract?.contract_id || !nextCurrency || nextCurrency === contract.currency_code) return;
      const confirmed = window.confirm(
        translateRef.current("templateDetail.pricing.changeBaseConfirm", {
          defaultValue:
            "Change the base currency to {{currency}}? Existing amounts are NOT converted: they keep their numeric value and are read as {{currency}}.",
          currency: nextCurrency,
        }),
      );
      if (!confirmed) return;
      const result = await updateContractTemplateCurrency(contract.contract_id, nextCurrency);
      if (isReturnedActionError(result)) {
        setError(getErrorMessage(result));
        return;
      }
      await loadTemplate(contract.contract_id);
      setPricingReloadToken((value) => value + 1);
    },
    [contract?.contract_id, contract?.currency_code, loadTemplate],
  );

  const handleSaveBasics = useCallback(async () => {
    if (!contract) {
      return;
    }

    if (!basicsForm.contract_name.trim()) {
      setBasicsError(
        t("templateDetail.validation.templateNameRequired", {
          defaultValue: "Template name is required",
        }),
      );
      return;
    }

    if (!basicsForm.billing_frequency) {
      setBasicsError(
        t("templateDetail.validation.billingFrequencyRequired", {
          defaultValue: "Billing frequency is required",
        }),
      );
      return;
    }

    try {
      setIsSavingBasics(true);
      setBasicsError(null);

      const result = await updateContract(contract.contract_id, {
        contract_name: basicsForm.contract_name.trim(),
        contract_description: basicsForm.contract_description.trim()
          ? basicsForm.contract_description.trim()
          : null,
        billing_frequency: basicsForm.billing_frequency,
      });
      if (isReturnedActionError(result)) {
        setBasicsError(getErrorMessage(result));
        return;
      }

      if (contract.contract_id) {
        await loadTemplate(contract.contract_id);
      }

      setIsEditingBasics(false);
    } catch (saveError) {
      console.error("Failed to update template basics", saveError);
      setBasicsError(
        saveError instanceof Error
          ? saveError.message
          : t("templateDetail.validation.failedToUpdateBasics", {
              defaultValue: "Failed to update template basics",
            }),
      );
    } finally {
      setIsSavingBasics(false);
    }
  }, [basicsForm, contract, loadTemplate, t]);

  const handleCancelBasics = useCallback(() => {
    setBasicsError(null);
    resetBasicsForm();
    setIsEditingBasics(false);
  }, [resetBasicsForm]);

  const handleSaveGuidance = useCallback(async () => {
    if (!contract) {
      return;
    }

    try {
      setIsSavingGuidance(true);
      setGuidanceError(null);

      const nextMetadata: TemplateMetadata = { ...templateMetadata };

      if (guidanceForm.usageNotes.trim()) {
        nextMetadata.usage_notes = guidanceForm.usageNotes.trim();
      } else {
        delete nextMetadata.usage_notes;
      }

      if (guidanceForm.recommendedCadence) {
        nextMetadata.recommended_billing_cadence =
          guidanceForm.recommendedCadence;
      } else {
        delete nextMetadata.recommended_billing_cadence;
      }

      const parsedTags = guidanceForm.tags
        .split(",")
        .map((tag) => tag.trim())
        .filter((tag) => tag.length > 0);

      if (parsedTags.length > 0) {
        nextMetadata.tags = parsedTags;
      } else {
        delete nextMetadata.tags;
      }

      const result = await updateContract(contract.contract_id, {
        template_metadata: nextMetadata,
      });
      if (isReturnedActionError(result)) {
        setGuidanceError(getErrorMessage(result));
        return;
      }

      if (contract.contract_id) {
        await loadTemplate(contract.contract_id);
      }

      setIsEditingGuidance(false);
    } catch (saveError) {
      console.error("Failed to update template guidance", saveError);
      setGuidanceError(
        saveError instanceof Error
          ? saveError.message
          : t("templateDetail.validation.failedToUpdateGuidance", {
              defaultValue: "Failed to update template guidance",
            }),
      );
    } finally {
      setIsSavingGuidance(false);
    }
  }, [contract, guidanceForm, loadTemplate, t, templateMetadata]);

  const handleCancelGuidance = useCallback(() => {
    setGuidanceError(null);
    resetGuidanceForm();
    setIsEditingGuidance(false);
  }, [resetGuidanceForm]);

  useEffect(() => {
    if (contractId) {
      void loadTemplate(contractId);
    }
  }, [contractId, loadTemplate]);

  const groupedLines = useMemo(() => {
    return templateLines.reduce<
      Record<"Fixed" | "Hourly" | "Usage" | "Other", TemplateContractLine[]>
    >(
      (acc, line) => {
        if (line.contract_line_type === "Fixed") {
          acc.Fixed.push(line);
        } else if (line.contract_line_type === "Hourly") {
          acc.Hourly.push(line);
        } else if (line.contract_line_type === "Usage") {
          acc.Usage.push(line);
        } else {
          acc.Other.push(line);
        }
        return acc;
      },
      { Fixed: [], Hourly: [], Usage: [], Other: [] },
    );
  }, [templateLines]);

  const totalServices = useMemo(
    () =>
      templateLines.reduce((count, line) => count + line.services.length, 0),
    [templateLines],
  );

  if (isLoading) {
    return (
      <div className="p-6">
        <LoadingIndicator
          className="py-12 text-muted-foreground"
          layout="stacked"
          spinnerProps={{ size: "md" }}
          text={t("templateDetail.loadingTemplate", {
            defaultValue: "Loading template...",
          })}
        />
      </div>
    );
  }

  if (error || !contract) {
    return (
      <div className="flex items-start gap-3 p-6">
        <BackNav
          id="back-to-contracts-error"
          href="/msp/billing?tab=contract-templates"
          backTo="contractTemplates"
        />
        <Alert variant="destructive" className="min-w-0 flex-1">
          <AlertDescription>
            {error ||
              t("templateDetail.templateNotFound", {
                defaultValue: "Contract template not found",
              })}
          </AlertDescription>
        </Alert>
      </div>
    );
  }

  return (
    <div className="p-6 space-y-6">
      <div className="space-y-4">
        <div className="space-y-3">
          <div className="flex items-start gap-3">
            <BackNav
              id="back-to-contracts"
              href="/msp/billing?tab=contract-templates"
              backTo="contractTemplates"
              className="mt-0.5"
            />
            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-3">
              <h2 className="text-3xl font-bold text-[rgb(var(--color-text-900))]">
                {contract.contract_name}
              </h2>
              <Badge
                variant={(() => {
                  const normalized = contract.status?.toLowerCase() ?? "draft";
                  const map: Record<
                    string,
                    "success" | "default-muted" | "warning" | "error"
                  > = {
                    active: "success",
                    draft: "default-muted",
                    terminated: "warning",
                    expired: "error",
                    published: "success",
                    archived: "default-muted",
                  };
                  return map[normalized] ?? map.draft;
                })()}
              >
                {contract.status &&
                  t(`templatesTab.status.${contract.status.toLowerCase()}`, {
                    defaultValue: humanize(contract.status),
                  })}
              </Badge>
              <Badge variant="secondary">
                {t("templateDetail.templateBadge", { defaultValue: "Template" })}
              </Badge>
              <Badge variant="outline">{templateCurrency}</Badge>
              <Button
                id="toggle-basics-editor"
                size="sm"
                variant={isEditingBasics ? "default" : "ghost"}
                onClick={() => {
                  if (isEditingBasics) {
                    handleCancelBasics();
                  } else {
                    resetBasicsForm();
                    setIsEditingBasics(true);
                  }
                }}
                className="px-2 text-xs gap-1.5"
              >
                <Pencil className="h-3.5 w-3.5" />
                {isEditingBasics
                  ? t("common.actions.close", { defaultValue: "Close" })
                  : t("common.actions.edit", { defaultValue: "Edit" })}
              </Button>
              <Button
                id="toggle-template-simulator"
                size="sm"
                variant={showSimulator ? "default" : "outline"}
                onClick={() => setShowSimulator((value) => !value)}
                className="gap-1.5 px-2 text-xs"
              >
                <Play className="h-3.5 w-3.5" />
                {showSimulator
                  ? t("common.actions.close", { defaultValue: "Close" })
                  : t("templateDetail.simulation.open", {
                      defaultValue: "Simulate",
                    })}
              </Button>
            </div>
          </div>
          {contract.contract_description && (
            <p className="text-sm text-[rgb(var(--color-text-700))] max-w-2xl">
              {contract.contract_description}
            </p>
          )}
        </div>

        {showSimulator && (
          <Card>
            <CardHeader>
              <CardTitle className="text-base font-semibold">
                {t("templateDetail.simulation.title", {
                  defaultValue: "Template simulation",
                })}
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="max-w-sm space-y-2">
                <Label htmlFor="template-simulation-client">
                  {t("templateDetail.simulation.client", {
                    defaultValue: "Client context",
                  })}
                </Label>
                <CustomSelect
                  id="template-simulation-client"
                  value={simulatorMode}
                  onValueChange={(value) => setSimulatorMode(value === "client" ? "client" : "profile")}
                  options={[
                    {
                      value: "profile",
                      label: t("templateDetail.simulation.hypothetical", {
                        defaultValue: "Hypothetical client profile",
                      }),
                    },
                    {
                      value: "client",
                      label: t("templateDetail.simulation.specificClient", {
                        defaultValue: "A specific client",
                      }),
                    },
                  ]}
                />
                {simulatorMode === "client" && (
                  <ClientPicker
                    id="template-simulation-client-picker"
                    selectedClientId={simulatorClientId}
                    onSelect={setSimulatorClientId}
                    filterState={simulatorClientFilter}
                    onFilterStateChange={setSimulatorClientFilter}
                    clientTypeFilter={simulatorClientType}
                    onClientTypeFilterChange={setSimulatorClientType}
                    placeholder={t("templateDetail.simulation.pickClient", {
                      defaultValue: "Select a client",
                    })}
                    className="w-full"
                  />
                )}
              </div>
              <ContractSimulator
                key={`${contract.contract_id}:${simulatedClientId ?? "profile"}`}
                contractId={contract.contract_id}
                clientContractId={null}
                clientId={simulatedClientId}
                forceProfile={simulatedClientId === null}
              />
            </CardContent>
          </Card>
        )}

        {isEditingBasics && (
          <Card>
            <CardHeader>
              <CardTitle className="text-base font-semibold text-[rgb(var(--color-text-800))]">
                {t("templateDetail.editBasicsTitle", {
                  defaultValue: "Edit template basics",
                })}
              </CardTitle>
            </CardHeader>
            <CardContent>
              {basicsError && (
                <Alert variant="destructive" className="mb-4">
                  <AlertDescription>{basicsError}</AlertDescription>
                </Alert>
              )}
              <form
                className="space-y-4"
                onSubmit={(event) => {
                  event.preventDefault();
                  void handleSaveBasics();
                }}
              >
                <div className="space-y-2">
                  <Label htmlFor="template-name-inline">
                    {t("templateDetail.form.templateNameLabel", {
                      defaultValue: "Template name *",
                    })}
                  </Label>
                  <Input
                    id="template-name-inline"
                    value={basicsForm.contract_name}
                    onChange={(event) =>
                      setBasicsForm((prev) => ({
                        ...prev,
                        contract_name: event.target.value,
                      }))
                    }
                    placeholder={t(
                      "templateDetail.form.templateNamePlaceholder",
                      {
                        defaultValue:
                          "Managed services starter, Premium support bundle, etc.",
                      },
                    )}
                  />
                </div>

                <div className="space-y-2">
                  <Label htmlFor="template-description-inline">
                    {t("templateDetail.form.internalNotesLabel", {
                      defaultValue: "Internal notes",
                    })}
                  </Label>
                  <TextArea
                    id="template-description-inline"
                    value={basicsForm.contract_description}
                    onChange={(event) =>
                      setBasicsForm((prev) => ({
                        ...prev,
                        contract_description: event.target.value,
                      }))
                    }
                    placeholder={t(
                      "templateDetail.form.internalNotesPlaceholder",
                      {
                        defaultValue:
                          "Describe where this template applies, onboarding tips, or approval requirements.",
                      },
                    )}
                    className="min-h-[96px]"
                  />
                </div>

                <div className="grid grid-cols-2 gap-4">
                  <div className="space-y-2">
                    <Label htmlFor="template-billing-frequency-inline">
                      {t(
                        "templateDetail.form.recommendedBillingFrequencyLabel",
                        {
                          defaultValue: "Recommended billing frequency *",
                        },
                      )}
                    </Label>
                    <CustomSelect
                      id="template-billing-frequency-inline"
                      options={billingFrequencyOptions}
                      value={basicsForm.billing_frequency}
                      onValueChange={(value) =>
                        setBasicsForm((prev) => ({
                          ...prev,
                          billing_frequency: value,
                        }))
                      }
                      placeholder={t(
                        "templateDetail.form.recommendedBillingFrequencyPlaceholder",
                        {
                          defaultValue: "Select billing cadence",
                        },
                      )}
                    />
                  </div>
                </div>

                <FormActions
                  id="template-basics"
                  cancelId="cancel-template-basics-edit"
                  saveId="save-template-basics"
                  mode="edit"
                  isSaving={isSavingBasics}
                  onCancel={handleCancelBasics}
                  className="pt-2"
                />
              </form>
            </CardContent>
          </Card>
        )}

        {isEditingGuidance && (
          <Card>
            <CardHeader>
              <CardTitle className="text-base font-semibold text-[rgb(var(--color-text-800))]">
                {t("templateDetail.editGuidanceTitle", {
                  defaultValue: "Edit template guidance",
                })}
              </CardTitle>
            </CardHeader>
            <CardContent>
              {guidanceError && (
                <Alert variant="destructive" className="mb-4">
                  <AlertDescription>{guidanceError}</AlertDescription>
                </Alert>
              )}
              <form
                className="space-y-4"
                onSubmit={(event) => {
                  event.preventDefault();
                  void handleSaveGuidance();
                }}
              >
                <div className="space-y-2">
                  <Label htmlFor="template-usage-notes-inline">
                    {t("templateDetail.guidance.usageNotesLabel", {
                      defaultValue: "Usage notes",
                    })}
                  </Label>
                  <TextArea
                    id="template-usage-notes-inline"
                    value={guidanceForm.usageNotes}
                    onChange={(event) =>
                      setGuidanceForm((prev) => ({
                        ...prev,
                        usageNotes: event.target.value,
                      }))
                    }
                    placeholder={t(
                      "templateDetail.guidance.usageNotesPlaceholder",
                      {
                        defaultValue:
                          "Add guidance to help others understand how to use this template.",
                      },
                    )}
                    className="min-h-[96px]"
                  />
                </div>

                <div className="space-y-2">
                  <Label htmlFor="template-recommended-cadence-inline">
                    {t("templateDetail.guidance.recommendedCadenceLabel", {
                      defaultValue: "Recommended cadence",
                    })}
                  </Label>
                  <CustomSelect
                    id="template-recommended-cadence-inline"
                    options={billingFrequencyOptions}
                    value={guidanceForm.recommendedCadence}
                    onValueChange={(value) =>
                      setGuidanceForm((prev) => ({
                        ...prev,
                        recommendedCadence: value,
                      }))
                    }
                    placeholder={t(
                      "templateDetail.guidance.recommendedCadencePlaceholder",
                      {
                        defaultValue: "Select a cadence",
                      },
                    )}
                    allowClear
                  />
                </div>

                <div className="space-y-2">
                  <Label htmlFor="template-tags-inline">
                    {t("templateDetail.guidance.tagsLabel", {
                      defaultValue: "Tags",
                    })}
                  </Label>
                  <Input
                    id="template-tags-inline"
                    value={guidanceForm.tags}
                    onChange={(event) =>
                      setGuidanceForm((prev) => ({
                        ...prev,
                        tags: event.target.value,
                      }))
                    }
                    placeholder={t("templateDetail.guidance.tagsPlaceholder", {
                      defaultValue:
                        "Comma separated (e.g., onboarding, finance)",
                    })}
                  />
                  <p className="text-xs text-muted-foreground">
                    {t("templateDetail.guidance.tagsHint", {
                      defaultValue:
                        "Tags help teams find relevant templates quickly.",
                    })}
                  </p>
                </div>

                <FormActions
                  id="template-guidance"
                  cancelId="cancel-template-guidance-edit"
                  saveId="save-template-guidance"
                  mode="edit"
                  isSaving={isSavingGuidance}
                  onCancel={handleCancelGuidance}
                  className="pt-2"
                />
              </form>
            </CardContent>
          </Card>
        )}

        <section className="grid gap-4 md:grid-cols-3">
          <Card>
            <CardHeader>
              <CardTitle className="text-sm font-semibold text-[rgb(var(--color-text-700))]">
                {t("templateDetail.templateSnapshotTitle", {
                  defaultValue: "Template snapshot",
                })}
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-3 text-sm text-[rgb(var(--color-text-700))]">
              <div className="flex items-center justify-between">
                <span>
                  {t("billing.labels.billingFrequency", {
                    defaultValue: "Billing frequency",
                  })}
                </span>
                <span className="font-medium">
                  {billingFrequencyLabel(contract.billing_frequency, billingFrequencyOptions)}
                </span>
              </div>
              <div className="flex items-center justify-between">
                <span>
                  {t("common.labels.currency", { defaultValue: "Currency" })}
                </span>
                <span className="flex items-center gap-2 font-medium">
                  <Badge variant="outline" id="template-base-currency-badge">
                    {templateCurrency}
                  </Badge>
                  <CurrencyPicker
                    id="template-base-currency-picker"
                    value={templateCurrency}
                    onValueChange={(value) => void handleChangeBaseCurrency(value)}
                    placeholder={t("templateDetail.pricing.changeBaseCurrency", {
                      defaultValue: "Change base currency",
                    })}
                  />
                </span>
              </div>
              <div className="flex items-center justify-between">
                <span>
                  {t("contractDetail.tabs.lines", {
                    defaultValue: "Contract lines",
                  })}
                </span>
                <span className="font-medium">
                  {summary?.contractLineCount ?? templateLines.length}
                </span>
              </div>
              <div className="flex items-center justify-between">
                <span>
                  {t("templateDetail.servicesLabel", {
                    defaultValue: "Services",
                  })}
                </span>
                <span className="font-medium">{totalServices}</span>
              </div>
              <div className="flex items-center justify-between">
                <span>
                  {t("common.labels.created", { defaultValue: "Created" })}
                </span>
                <span className="font-medium">
                  {formatDate(contract.created_at)}
                </span>
              </div>
              <div className="flex items-center justify-between">
                <span>
                  {t("common.labels.lastUpdated", {
                    defaultValue: "Last updated",
                  })}
                </span>
                <span className="font-medium">
                  {formatDate(contract.updated_at)}
                </span>
              </div>
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-sm font-semibold text-[rgb(var(--color-text-700))]">
                {t("templateDetail.clientAssignments.title", {
                  defaultValue: "Client assignments",
                })}
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-4 text-sm text-[rgb(var(--color-text-700))]">
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <span>
                    {t("templateDetail.clientAssignments.totalAssignments", {
                      defaultValue: "Total assignments",
                    })}
                  </span>
                  <span className="font-medium">
                    {summary?.totalClientAssignments ??
                      new Set(assignments.map((assignment) => assignment.client_contract_id)).size}
                  </span>
                </div>
                <div className="flex items-center justify-between">
                  <span>
                    {t("templateDetail.clientAssignments.activeClients", {
                      defaultValue: "Active clients",
                    })}
                  </span>
                  <span className="font-medium">
                    {summary?.activeClientCount ??
                      new Set(
                        assignments
                          .filter((assignment) => assignment.assignment_status === "active")
                          .map((assignment) => assignment.client_id),
                      ).size}
                  </span>
                </div>
                <div className="space-y-1">
                  <span className="text-xs uppercase tracking-wide text-muted-foreground">
                    {t("templateDetail.clientAssignments.purchaseOrders", {
                      defaultValue: "Purchase orders",
                    })}
                  </span>
                  <p className="text-sm text-[rgb(var(--color-text-800))]">
                    {summary?.poRequiredCount ||
                    assignments.some((assignment) => assignment.po_required)
                      ? t("templateDetail.clientAssignments.poRequiredCount", {
                          defaultValue: "{{count}} assignments require PO",
                          count:
                            summary?.poRequiredCount ??
                            assignments.filter(
                              (assignment) => assignment.po_required,
                            ).length,
                        })
                      : t("templateDetail.clientAssignments.noPoRequirements", {
                          defaultValue: "No PO requirements captured.",
                        })}
                  </p>
                </div>
              </div>

              <div className="border-t border-[rgb(var(--color-border-100))] pt-3">
                {assignments.length === 0 ? (
                  <p className="text-sm text-muted-foreground">
                    {t("templateDetail.clientAssignments.noClientContracts", {
                      defaultValue:
                        "No client contracts are currently using this template.",
                    })}
                  </p>
                ) : (
                  <p className="text-sm text-muted-foreground">
                    {t("templateDetail.clientAssignments.reviewBelow", {
                      defaultValue:
                        "Review the full assignment list in the details section below.",
                    })}
                  </p>
                )}
              </div>
            </CardContent>
          </Card>

          <Card>
            <CardHeader className="flex items-center justify-between gap-2">
              <CardTitle className="text-sm font-semibold text-[rgb(var(--color-text-700))]">
                {t("templateDetail.guidance.title", {
                  defaultValue: "Template guidance",
                })}
              </CardTitle>
              <Button
                id="toggle-guidance-editor"
                size="sm"
                variant={isEditingGuidance ? "default" : "ghost"}
                onClick={() => {
                  if (isEditingGuidance) {
                    handleCancelGuidance();
                  } else {
                    resetGuidanceForm();
                    setIsEditingGuidance(true);
                  }
                }}
                className="px-2 text-xs gap-1.5"
              >
                <StickyNote className="h-3.5 w-3.5" />
                {isEditingGuidance
                  ? t("common.actions.close", { defaultValue: "Close" })
                  : t("common.actions.edit", { defaultValue: "Edit" })}
              </Button>
            </CardHeader>
            <CardContent className="space-y-3 text-sm text-[rgb(var(--color-text-700))]">
              <div>
                <span className="text-xs uppercase tracking-wide text-muted-foreground">
                  {t("templateDetail.guidance.usageNotesLabel", {
                    defaultValue: "Usage notes",
                  })}
                </span>
                <p
                  className={
                    usageNotes
                      ? "text-[rgb(var(--color-text-800))]"
                      : "text-muted-foreground italic"
                  }
                >
                  {usageNotes ||
                    t("templateDetail.guidance.usageNotesPlaceholder", {
                      defaultValue:
                        "Add guidance to help others understand how to use this template.",
                    })}
                </p>
              </div>
              <div>
                <span className="text-xs uppercase tracking-wide text-muted-foreground">
                  {t("templateDetail.guidance.recommendedCadenceLabel", {
                    defaultValue: "Recommended cadence",
                  })}
                </span>
                <p
                  className={
                    recommendedCadence
                      ? "text-[rgb(var(--color-text-800))]"
                      : "text-muted-foreground italic"
                  }
                >
                  {recommendedCadence ||
                    t("templateDetail.guidance.noCadenceProvided", {
                      defaultValue: "No recommended cadence provided.",
                    })}
                </p>
              </div>
              {templateTags.length > 0 && (
                <div>
                  <span className="text-xs uppercase tracking-wide text-muted-foreground">
                    {t("templateDetail.guidance.tagsLabel", {
                      defaultValue: "Tags",
                    })}
                  </span>
                  <div className="flex flex-wrap gap-2 mt-1">
                    {templateTags.map((tag) => (
                      <Badge key={tag} variant="default-muted">
                        {tag}
                      </Badge>
                    ))}
                  </div>
                </div>
              )}
            </CardContent>
          </Card>
        </section>
      </div>

      <TemplateDefaultDiscountsPanel
        templateId={contract.contract_id}
        definitions={templateMetadata.default_discounts ?? []}
        lines={templateLines}
        currencyCode={templateCurrency}
        onSaved={() => void loadTemplate(contract.contract_id)}
      />

      <Card className="mt-4">
        <CardHeader>
          <CardTitle className="text-base font-semibold text-[rgb(var(--color-text-800))]">
            {t("templateDetail.assignmentDetails.title", {
              defaultValue: "Assignment details",
            })}
          </CardTitle>
        </CardHeader>
        <CardContent>
          {assignments.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              {t("templateDetail.assignmentDetails.empty", {
                defaultValue:
                  "When client contracts adopt this template they will be listed here with purchase order context.",
              })}
            </p>
          ) : (
            <div className="rounded-md border border-[rgb(var(--color-border-200))]">
              <div className="max-h-96 overflow-y-auto">
                <table className="min-w-full divide-y divide-[rgb(var(--color-border-200))] text-sm">
                  <thead className="bg-muted text-xs uppercase tracking-wide text-muted-foreground">
                    <tr>
                      <th
                        scope="col"
                        className="sticky top-0 z-10 bg-muted px-4 py-2 text-left font-medium"
                      >
                        {t("templateDetail.assignmentDetails.columns.client", {
                          defaultValue: "Client",
                        })}
                      </th>
                      <th
                        scope="col"
                        className="sticky top-0 z-10 bg-muted px-4 py-2 text-left font-medium"
                      >
                        {t("templateDetail.assignmentDetails.columns.status", {
                          defaultValue: "Status",
                        })}
                      </th>
                      <th
                        scope="col"
                        className="sticky top-0 z-10 bg-muted px-4 py-2 text-left font-medium"
                      >
                        {t("templateDetail.assignmentDetails.columns.start", {
                          defaultValue: "Start",
                        })}
                      </th>
                      <th
                        scope="col"
                        className="sticky top-0 z-10 bg-muted px-4 py-2 text-left font-medium"
                      >
                        {t("templateDetail.assignmentDetails.columns.end", {
                          defaultValue: "End",
                        })}
                      </th>
                      <th
                        scope="col"
                        className="sticky top-0 z-10 bg-muted px-4 py-2 text-left font-medium"
                      >
                        {t(
                          "templateDetail.assignmentDetails.columns.poRequired",
                          { defaultValue: "PO required" },
                        )}
                      </th>
                      <th
                        scope="col"
                        className="sticky top-0 z-10 bg-muted px-4 py-2 text-left font-medium"
                      >
                        {t(
                          "templateDetail.assignmentDetails.columns.poNumber",
                          { defaultValue: "PO number" },
                        )}
                      </th>
                      <th
                        scope="col"
                        className="sticky top-0 z-10 bg-muted px-4 py-2 text-right font-medium"
                      >
                        {t(
                          "templateDetail.assignmentDetails.columns.poAmount",
                          { defaultValue: "PO amount" },
                        )}
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[rgb(var(--color-border-100))]">
                    {assignments.map((assignment) => {
                      // An assignment is a real client contract with its own currency.
                      const poAmount =
                        assignment.po_required && assignment.po_amount != null
                          ? money(
                              Number(assignment.po_amount),
                              assignment.currency_code ?? undefined,
                            )
                          : "—";

                      return (
                        <tr
                          key={assignment.client_contract_id}
                          className="bg-card hover:bg-muted"
                        >
                          <td className="whitespace-nowrap px-4 py-3">
                            <div className="flex flex-col">
                              <span className="font-medium text-[rgb(var(--color-text-900))]">
                                {assignment.client_name || assignment.client_id}
                              </span>
                              <span className="text-xs text-muted-foreground">
                                {t(
                                  "templateDetail.assignmentDetails.contractId",
                                  {
                                    defaultValue: "Contract ID: {{id}}",
                                    id: assignment.client_contract_id,
                                  },
                                )}
                              </span>
                            </div>
                          </td>
                          <td className="px-4 py-3">
                            <Badge
                              variant={
                                assignment.is_active
                                  ? "success"
                                  : "default-muted"
                              }
                            >
                              {assignment.is_active
                                ? t(
                                    "templateDetail.assignmentDetails.status.active",
                                    { defaultValue: "Active" },
                                  )
                                : t(
                                    "templateDetail.assignmentDetails.status.inactive",
                                    { defaultValue: "Inactive" },
                                  )}
                            </Badge>
                          </td>
                          <td className="whitespace-nowrap px-4 py-3 text-[rgb(var(--color-text-900))]">
                            {assignment.start_date
                              ? formatDate(assignment.start_date)
                              : "—"}
                          </td>
                          <td className="whitespace-nowrap px-4 py-3 text-[rgb(var(--color-text-900))]">
                            {assignment.end_date
                              ? formatDate(assignment.end_date)
                              : t("templateDetail.assignmentDetails.ongoing", {
                                  defaultValue: "Ongoing",
                                })}
                          </td>
                          <td className="whitespace-nowrap px-4 py-3 text-[rgb(var(--color-text-900))]">
                            {assignment.po_required
                              ? t("common.labels.yes", { defaultValue: "Yes" })
                              : t("common.labels.no", { defaultValue: "No" })}
                          </td>
                          <td className="px-4 py-3 text-[rgb(var(--color-text-900))]">
                            {assignment.po_required
                              ? assignment.po_number || "—"
                              : t(
                                  "templateDetail.assignmentDetails.notRequired",
                                  { defaultValue: "Not required" },
                                )}
                          </td>
                          <td className="whitespace-nowrap px-4 py-3 text-right text-[rgb(var(--color-text-900))]">
                            {poAmount}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </CardContent>
      </Card>

      {recommendedServices.length > 0 && (
        <Card>
          <CardHeader>
            <CardTitle className="text-base font-semibold text-[rgb(var(--color-text-800))] flex items-center gap-2">
              <ListChecks className="h-4 w-4 text-purple-600" />
              {t("templateDetail.recommendedServices.title", { defaultValue: "Recommended services" })}
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-3">
            {recommendedServices.map((service, index) => (
              <div
                key={`${service.service_id ?? index}`}
                className="border border-[rgb(var(--color-border-200))] rounded-md p-3"
              >
                <p className="font-medium text-[rgb(var(--color-text-900))]">
                  {service.service_name ||
                    service.service_id ||
                    t("templateDetail.recommendedServices.unnamed", { defaultValue: "Unnamed service" })}
                </p>
                {service.notes && (
                  <p className="text-sm text-muted-foreground mt-1">
                    {service.notes}
                  </p>
                )}
              </div>
            ))}
          </CardContent>
        </Card>
      )}

      {showServicesEditor && contract && (
        <TemplateServicesManager
          contractId={contract.contract_id}
          currencyCode={templateCurrency}
          contractLines={templateLines}
          isTemplate={Boolean(contract.is_template)}
          onServicesChanged={() => {
            if (contract.contract_id) {
              void loadTemplate(contract.contract_id).then(() =>
                setPricingReloadToken((token) => token + 1),
              );
            }
          }}
        />
      )}

      {contract?.contract_id && (
        <TemplatePricingSection
          templateId={contract.contract_id}
          reloadToken={pricingReloadToken + templateLines.length}
        />
      )}

      <section className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Layers3 className="h-4 w-4 text-blue-600" />
            <h3 className="text-xl font-semibold text-[rgb(var(--color-text-900))]">
              {t("templateDetail.composition.title", {
                defaultValue: "Template composition",
              })}
            </h3>
          </div>
          <Button
            id="toggle-services-editor"
            size="sm"
            variant={showServicesEditor ? "default" : "ghost"}
            onClick={() => setShowServicesEditor((prev) => !prev)}
            className="px-2 text-xs gap-1.5"
          >
            <Layers3 className="h-3.5 w-3.5" />
            {showServicesEditor
              ? t("templateDetail.composition.closeManager", {
                  defaultValue: "Close manager",
                })
              : t("templateDetail.composition.manageServices", {
                  defaultValue: "Manage services",
                })}
          </Button>
        </div>
        <div
          className={
            showServicesEditor
              ? "space-y-4 transition-opacity duration-200 opacity-40 pointer-events-none"
              : "space-y-4 transition-opacity duration-200"
          }
          aria-hidden={showServicesEditor}
        >
          {(["Fixed", "Hourly", "Usage", "Other"] as const).map((type) => {
            const lines = groupedLines[type];
            if (!lines || lines.length === 0) {
              if (type === "Other") {
                return null;
              }
              return (
                <Card key={type}>
                  <CardHeader>
                    <CardTitle className="text-sm font-semibold">
                      {type === "Fixed"
                        ? t("templateDetail.composition.fixedFeeBundles", {
                            defaultValue: "Fixed fee bundles",
                          })
                        : type === "Hourly"
                          ? t("templateDetail.composition.hourlyPlans", {
                              defaultValue: "Hourly plans",
                            })
                          : t("templateDetail.composition.usageBasedPlans", {
                              defaultValue: "Usage-based plans",
                            })}
                    </CardTitle>
                  </CardHeader>
                  <CardContent>
                    <p className="text-sm text-muted-foreground">
                      {type === "Fixed"
                        ? t("templateDetail.composition.noFixedFeeLines", {
                            defaultValue:
                              "No fixed fee contract lines configured yet.",
                          })
                        : type === "Hourly"
                          ? t("templateDetail.composition.noHourlyLines", {
                              defaultValue:
                                "No hourly contract lines configured yet.",
                            })
                          : t("templateDetail.composition.noUsageLines", {
                              defaultValue:
                                "No usage-based contract lines configured yet.",
                            })}
                    </p>
                  </CardContent>
                </Card>
              );
            }

            return (
              <Card key={type}>
                <CardHeader>
                  <CardTitle className="text-sm font-semibold">
                    {type === "Fixed"
                      ? t("templateDetail.composition.fixedFeeBundles", {
                          defaultValue: "Fixed fee bundles",
                        })
                      : type === "Hourly"
                        ? t("templateDetail.composition.hourlyPlans", {
                            defaultValue: "Hourly plans",
                          })
                        : type === "Usage"
                          ? t("templateDetail.composition.usageBasedPlans", {
                              defaultValue: "Usage-based plans",
                            })
                          : t("templateDetail.composition.additionalPlans", {
                              defaultValue: "Additional plans",
                            })}
                  </CardTitle>
                </CardHeader>
                <CardContent className="space-y-4">
                  {lines.map((line) => (
                    <div
                      key={line.contract_line_id}
                      className="border border-[rgb(var(--color-border-200))] rounded-md p-4 bg-muted"
                    >
                      <div className="flex flex-col md:flex-row md:items-start md:justify-between gap-2">
                        <div>
                          <p className="font-medium text-[rgb(var(--color-text-900))]">
                            {line.contract_line_name}
                          </p>
                          <p className="text-xs text-muted-foreground uppercase tracking-wide">
                            {line.display_kind === "PrepaidBlock"
                              ? t("templateDetail.composition.prepaidBlockKind", {
                                  defaultValue: "Prepaid block",
                                })
                              : serviceTypeLabel(line.contract_line_type, t)}{" "}
                            • {billingFrequencyLabel(line.billing_frequency, billingFrequencyOptions)} •{" "}
                            <span
                              data-testid={`template-composition-line-billing-timing-${line.contract_line_id}`}
                            >
                              {getContractLineBillingTimingLabel(
                                t,
                                line.contract_line_type,
                                line.billing_timing,
                              )}
                            </span>
                            {line.contract_line_type === "Fixed" && (
                              <>
                                {" • "}
                                <span
                                  data-testid={`template-composition-line-proration-${line.contract_line_id}`}
                                >
                                  {t("templateReview.fixed.partialPeriodLabel", {
                                    defaultValue: "Partial-period adjustment:",
                                  })}{" "}
                                  {line.enable_proration
                                    ? t("templateReview.common.enabled", {
                                        defaultValue: "Enabled",
                                      })
                                    : t("templateReview.common.disabled", {
                                        defaultValue: "Disabled",
                                      })}
                                </span>
                              </>
                            )}
                          </p>
                        </div>
                        <Badge variant="outline" className="text-xs">
                          {line.services.length === 1
                            ? t(
                                "templateDetail.composition.serviceCountSingle",
                                {
                                  count: line.services.length,
                                  defaultValue: "{{count}} service",
                                },
                              )
                            : t(
                                "templateDetail.composition.serviceCountPlural",
                                {
                                  count: line.services.length,
                                  defaultValue: "{{count}} services",
                                },
                              )}
                        </Badge>
                      </div>
                      <div className="mt-3 space-y-2">
                        {line.services.length === 0 ? (
                          <p className="text-sm text-muted-foreground italic">
                            {t(
                              "templateDetail.composition.noServicesAssigned",
                              {
                                defaultValue:
                                  "No services assigned to this contract line.",
                              },
                            )}
                          </p>
                        ) : (
                          line.services.map((service) => (
                            <div
                              key={`${line.contract_line_id}-${service.service_id}`}
                              className="flex flex-col md:flex-row md:items-center md:justify-between gap-2 rounded-md bg-card p-3 border border-[rgb(var(--color-border-200))]"
                            >
                              <div>
                                <p className="font-medium text-[rgb(var(--color-text-900))]">
                                  {service.service_name}
                                </p>
                                <p className="text-xs text-muted-foreground">
                                  {service.billing_method
                                    ? serviceTypeLabel(service.billing_method, t)
                                    : t(
                                        "templateDetail.composition.serviceFallback",
                                        { defaultValue: "Service" },
                                      )}
                                  {" • "}
                                  {serviceTypeLabel(service.configuration.configuration_type, t)}
                                </p>
                              </div>
                              <div className="flex flex-wrap gap-3 text-xs text-muted-foreground">
                                {/* Usage configs bill recorded usage; a legacy configured
                                    quantity is inert metadata and must not read as billable. */}
                                {service.quantity != null &&
                                  service.configuration.configuration_type !== "Usage" && (
                                  <span>
                                    {service.pricing_basis === "unit"
                                      ? t(
                                          "templateDetail.composition.recurringQuantityLabel",
                                          { defaultValue: "Recurring quantity:" },
                                        )
                                      : t(
                                          "templateDetail.composition.quantityLabel",
                                          { defaultValue: "Quantity:" },
                                        )}{" "}
                                    <span className="font-medium">
                                      {service.quantity}
                                    </span>
                                  </span>
                                )}
                                {service.pricing_basis === "unit" && (
                                  <span>
                                    {t(
                                      "templateDetail.composition.unitRateLabel",
                                      { defaultValue: "Unit rate:" },
                                    )}{" "}
                                    <span className="font-medium">
                                      {service.unit_rate != null
                                        ? formatTemplateRate(service.unit_rate)
                                        : t(
                                            "templateDetail.composition.unitRateFromCatalog",
                                            { defaultValue: "Catalog price in the client's currency" },
                                          )}
                                    </span>
                                  </span>
                                )}
                                {service.pricing_basis === "unit" &&
                                  service.quantity != null &&
                                  service.unit_rate != null && (
                                  <span data-testid={`template-recurring-amount-${service.service_id}`}>
                                    {t(
                                      "templateDetail.composition.unitAmountLabel",
                                      { defaultValue: "Recurring amount:" },
                                    )}{" "}
                                    <span className="font-medium">
                                      {t(
                                        "templateDetail.composition.unitAmountValue",
                                        {
                                          count: service.quantity,
                                          rate: formatTemplateAmount(service.unit_rate),
                                          amount: formatTemplateAmount(
                                            unitFixedServiceAmountCents(service.quantity, service.unit_rate),
                                          ),
                                          defaultValue: "{{count}} × {{rate}} = {{amount}}",
                                        },
                                      )}
                                    </span>
                                  </span>
                                )}
                                {service.unit_of_measure && (
                                  <span>
                                    {t("templateDetail.composition.unitLabel", {
                                      defaultValue: "Unit:",
                                    })}{" "}
                                    <span className="font-medium">
                                      {service.unit_of_measure}
                                    </span>
                                  </span>
                                )}
                                {templateHourlyMinutes(
                                  line.minimum_billable_time,
                                  service.minimum_billable_time,
                                ) !== null && (
                                  <span>
                                    {t(
                                      "templateDetail.composition.minimumTimeLabel",
                                      {
                                        defaultValue: "Minimum time:",
                                      },
                                    )}{" "}
                                    <span
                                      className="font-medium"
                                      data-testid={`template-composition-minimum-${service.service_id}`}
                                    >
                                      {/* The line's own value wins; a stored 0 is "none", not "0 min". */}
                                      {hourlyTermLabel(
                                        resolveHourlyMinutes(
                                          line.minimum_billable_time,
                                          service.minimum_billable_time,
                                        ),
                                        t("templateDetail.composition.noMinimum", {
                                          defaultValue: "No minimum",
                                        }),
                                      )}
                                    </span>
                                  </span>
                                )}
                                {templateHourlyMinutes(
                                  line.round_up_to_nearest,
                                  service.round_up_to_nearest,
                                ) !== null && (
                                  <span>
                                    {t(
                                      "templateDetail.composition.roundUpLabel",
                                      { defaultValue: "Round up:" },
                                    )}{" "}
                                    <span
                                      className="font-medium"
                                      data-testid={`template-composition-round-up-${service.service_id}`}
                                    >
                                      {hourlyTermLabel(
                                        resolveHourlyMinutes(
                                          line.round_up_to_nearest,
                                          service.round_up_to_nearest,
                                        ),
                                        t("templateDetail.composition.noRounding", {
                                          defaultValue: "No rounding",
                                        }),
                                      )}
                                    </span>
                                  </span>
                                )}
                                {service.bucket_overlay && (
                                  <span className="flex items-center gap-1">
                                    <Package className="h-3 w-3 text-[rgb(var(--color-primary-500))]" />
                                    {t(
                                      "templateDetail.composition.bucketSummary",
                                      {
                                        defaultValue:
                                          "Bucket: {{minutes}} min • Overage {{overage}}",
                                        minutes:
                                          service.bucket_overlay
                                            .total_minutes ?? 0,
                                        // overage_rate is stored in minor units (cents);
                                        // a missing rate renders as a zero amount.
                                        overage: money(
                                          Math.round(
                                            Number(
                                              service.bucket_overlay
                                                .overage_rate ?? 0,
                                            ),
                                          ),
                                          templateCurrency,
                                        ),
                                      },
                                    )}
                                  </span>
                                )}
                              </div>
                            </div>
                          ))
                        )}
                      </div>
                      {line.contract_line_type === "Hourly" && (
                        <TemplatePrepaidBlockPanel
                          templateLineId={line.contract_line_id}
                          currencyCode={templateCurrency}
                          onChanged={(hasConfig) =>
                            setTemplateLines((prev) =>
                              prev.map((candidate) =>
                                candidate.contract_line_id === line.contract_line_id
                                  ? { ...candidate, display_kind: hasConfig ? "PrepaidBlock" : "Hourly" }
                                  : candidate,
                              ),
                            )
                          }
                        />
                      )}
                    </div>
                  ))}
                </CardContent>
              </Card>
            );
          })}
        </div>
      </section>
    </div>
  );
};

type TemplateServicesManagerProps = {
  contractId: string;
  currencyCode: string;
  contractLines: TemplateContractLine[];
  onServicesChanged: () => void;
  isTemplate: boolean;
};

const TemplateServicesManager: React.FC<TemplateServicesManagerProps> = ({
  contractId,
  currencyCode,
  contractLines,
  onServicesChanged,
  isTemplate,
}) => {
  const { t } = useTranslation("msp/contracts");
  const billingFrequencyOptions = useBillingFrequencyOptions();
  const formatTemplateAmount = useTemplateMoney(currencyCode);
  const [editingLine, setEditingLine] = useState<TemplateContractLine | null>(
    null,
  );

  // LEVERAGE: pattern template-minor-unit-formatter — parent and manager each bind money/t/currency around one shared helper
  const formatTemplateRate = (minorUnits?: number | null) =>
    formatTemplateMinorUnits(formatTemplateAmount, t, minorUnits);

  const handleSaveRate = async (
    contractLineId: string,
    rateCents: number,
    billingTiming: "arrears" | "advance",
    invoiceLineDescription: string | null,
    invoiceLineSubtitle?: string | null,
    enableProration?: boolean,
  ) => {
    try {
      const result = await updateContractLineRate(
        contractId,
        contractLineId,
        rateCents,
        billingTiming,
        invoiceLineDescription,
      );
      if (isReturnedActionError(result)) {
        throw new Error(getErrorMessage(result));
      }
      if (invoiceLineSubtitle !== undefined || enableProration !== undefined) {
        // Template-line branch of updateContractLine writes directly to
        // contract_template_lines + contract_template_line_fixed_config.
        const templatePatch: Record<string, unknown> = {};
        if (invoiceLineSubtitle !== undefined) {
          templatePatch.invoice_line_subtitle = invoiceLineSubtitle;
        }
        if (enableProration !== undefined) {
          templatePatch.enable_proration = enableProration;
        }
        const templateLineResult = await updateContractLine(contractLineId, templatePatch);
        if (isReturnedActionError(templateLineResult)) {
          throw new Error(getErrorMessage(templateLineResult));
        }
      }
      setEditingLine(null);
      onServicesChanged();
    } catch (error) {
      console.error("Failed to update template line rate:", error);
      throw error;
    }
  };

  return (
    <Card className="mt-4">
      <CardHeader>
        <CardTitle className="text-base font-semibold text-[rgb(var(--color-text-800))]">
          {t("templateDetail.composition.manageTemplateServices", {
            defaultValue: "Manage template services",
          })}
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-6">
        {contractLines.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            {t("templateDetail.composition.addContractLinesBeforeManaging", {
              defaultValue:
                "Add contract lines to this template before managing services.",
            })}
          </p>
        ) : (
          contractLines.map((line) => (
            <div
              key={line.contract_line_id}
              className="border border-[rgb(var(--color-border-200))] rounded-md p-4"
            >
              <div className="flex flex-col md:flex-row md:items-start md:justify-between gap-2">
                <div>
                  <p className="font-medium text-[rgb(var(--color-text-900))]">
                    {line.contract_line_name}
                  </p>
                  <p className="text-xs text-muted-foreground uppercase tracking-wide">
                    {serviceTypeLabel(line.contract_line_type, t)} •{" "}
                    {billingFrequencyLabel(line.billing_frequency, billingFrequencyOptions)} •{" "}
                    <span data-testid={`template-line-billing-timing-${line.contract_line_id}`}>
                      {getContractLineBillingTimingLabel(
                        t,
                        line.contract_line_type,
                        line.billing_timing,
                      )}
                    </span>
                    {line.contract_line_type === "Fixed" && (
                      <>
                        {" • "}
                        <span data-testid={`template-line-proration-${line.contract_line_id}`}>
                          {t("templateReview.fixed.partialPeriodLabel", {
                            defaultValue: "Partial-period adjustment:",
                          })}{" "}
                          {line.enable_proration
                            ? t("templateReview.common.enabled", {
                                defaultValue: "Enabled",
                              })
                            : t("templateReview.common.disabled", {
                                defaultValue: "Disabled",
                              })}
                        </span>
                      </>
                    )}
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <Badge variant="outline" className="text-xs">
                    {line.services.length === 1
                      ? t("templateDetail.composition.serviceCountSingle", {
                          count: line.services.length,
                          defaultValue: "{{count}} service",
                        })
                      : t("templateDetail.composition.serviceCountPlural", {
                          count: line.services.length,
                          defaultValue: "{{count}} services",
                        })}
                  </Badge>
                  {/* Only a fixed fee line carries a line-level rate; an
                      hourly/usage line prices per service, so its badge shows
                      only when the template actually stored a line rate. */}
                  {(line.contract_line_type === "Fixed" ||
                    line.rate != null) && (
                    <Badge variant="secondary" className="text-xs">
                      {line.contract_line_type === "Hourly"
                        ? t("templateDetail.composition.hourlyRateLabel", {
                            defaultValue: "Hourly rate:",
                          })
                        : line.contract_line_type === "Usage"
                          ? t("templateDetail.composition.unitRateLabel", {
                              defaultValue: "Unit rate:",
                            })
                          : t("templateDetail.composition.fixedFeeRate", {
                              defaultValue: "Fixed fee rate:",
                            })}{" "}
                      {formatTemplateRate(line.rate)}
                    </Badge>
                  )}
                  {line.contract_line_type === "Fixed" && (
                    <Button
                      id={`edit-rate-${line.contract_line_id}`}
                      size="sm"
                      variant="outline"
                      className="text-xs"
                      onClick={() => setEditingLine(line)}
                    >
                      {t("templateDetail.composition.editRate", {
                        defaultValue: "Edit rate",
                      })}
                    </Button>
                  )}
                </div>
              </div>
              {!isAdvanceTimingAllowedForLineType(line.contract_line_type) && (
                <div className="mt-3">
                  <p className="text-xs uppercase tracking-wide text-muted-foreground">
                    {t("billing.labels.timing", {
                      defaultValue: "Billing timing",
                    })}
                  </p>
                  {/* Hourly/Usage template lines have no editor; show the fixed value and why. */}
                  <BillingTimingField
                    id={`template-billing-timing-${line.contract_line_id}`}
                    lineType={line.contract_line_type}
                    value="arrears"
                    onChange={() => {}}
                  />
                </div>
              )}
              <div className="mt-4">
                <GenericPlanServicesList
                  contractLineId={line.contract_line_id}
                  currencyCode={currencyCode}
                  onServicesChanged={onServicesChanged}
                  isTemplate={isTemplate}
                  disableEditing={!isTemplate || line.contract_line_type !== "Fixed"}
                />
              </div>
            </div>
          ))
        )}
      </CardContent>
      {editingLine && (
        <ContractLineEditDialog
          line={{
            contract_line_id: editingLine.contract_line_id,
            contract_line_name: editingLine.contract_line_name,
            rate: editingLine.rate ?? undefined,
            billing_timing: editingLine.billing_timing,
            contract_line_type: editingLine.contract_line_type,
            invoice_line_description: editingLine.invoice_line_description ?? null,
            invoice_line_subtitle: editingLine.invoice_line_subtitle ?? null,
            enable_proration: editingLine.enable_proration ?? false,
          }}
          currencyCode={currencyCode}
          exactMinorUnits
          onClose={() => setEditingLine(null)}
          onSave={handleSaveRate}
        />
      )}
    </Card>
  );
};


export default ContractTemplateDetail;
