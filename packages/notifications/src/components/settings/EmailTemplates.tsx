'use client';


import { useState, useEffect, useCallback, useLayoutEffect, useMemo, useRef } from "react";
import { createPortal } from "react-dom";
import { useSession } from "next-auth/react";
import { Button } from "@alga-psa/ui/components/Button";
import { FormActions } from "@alga-psa/ui/components/FormActions";
import { Dialog, DialogContent } from "@alga-psa/ui/components/Dialog";
import { Input } from "@alga-psa/ui/components/Input";
import { Label } from "@alga-psa/ui/components/Label";
import { Alert, AlertDescription } from "@alga-psa/ui/components/Alert";
import { ConfirmationDialog } from "@alga-psa/ui/components/ConfirmationDialog";
import { TextArea } from "@alga-psa/ui/components/TextArea";
import { DataTable } from "@alga-psa/ui/components/DataTable";
import { SettingsRow, SettingsSection } from "@alga-psa/ui/components/SettingsSection";
import { ColumnDefinition } from "@alga-psa/types";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@alga-psa/ui/components/Tabs";
import { ChevronDown, ChevronRight, CornerDownRight, MoreVertical, Filter, Check, XCircle, Send, BookOpen } from "lucide-react";
import { useUserPreference } from "@alga-psa/user-composition/hooks";
import {
  getTemplatesAction,
  getEmailBrandingStatusAction,
  applyEmailBrandingAction,
  updateTenantTemplateAction,
  cloneSystemTemplateAction,
  deactivateTenantTemplateAction,
  isNotificationActionError,
  sendTestEmailAction
} from "../../actions";
import {
  SystemEmailTemplate,
  TenantEmailTemplate,
  TenantEmailTemplateView
} from "../../types/notification";
import {
  applyEmailPalette,
  findBrandLogoCid,
  BRAND_LOGO_CIDS,
  BRAND_LOGO_MARKER,
  STOCK_EMAIL_PALETTE,
  type BrandLogoPreviewUrls,
  type EmailPaletteTokens,
} from "@alga-psa/email/branding";
import { EmailTemplatePreview } from "./EmailTemplatePreview";
import type { EmailBrandingStatus } from "../../lib/emailBranding";
import LoadingIndicator from "@alga-psa/ui/components/LoadingIndicator";
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
} from "@alga-psa/ui/components/DropdownMenu";
import { useTranslation } from "@alga-psa/ui/lib/i18n/client";
import { getErrorMessage } from "@alga-psa/ui/lib/errorHandling";
import { templateVariableRegistry, type VariableDef } from "../../lib/templateVariables";
import {
  getTemplateVariableCompletions,
  getTemplateVariableToken,
  TemplateVariablePanel,
  VariableReferenceDialog,
} from "./TemplateVariableReference";
import { measureCaretMenuPosition, revealOffset, type CaretMenuPosition } from "./caretPosition";
import { getTenantLocaleSettingsAction } from "@alga-psa/tenancy/actions/tenant-actions/tenantLocaleActions";
import { collectTemplateLanguages, initialLanguageSelection } from "./emailTemplatesState";
import type { SourceRange } from "./emailTemplateSourceMap";

export { replaceTemplateVariables } from "./EmailTemplatePreview";

// Language names mapping (shared across component)
const LANGUAGE_NAMES: Record<string, string> = {
  'en': 'English',
  'fr': 'French',
  'es': 'Spanish',
  'de': 'German',
  'nl': 'Dutch',
  'it': 'Italian',
  'pl': 'Polish',
  'pt': 'Portuguese',
  'sv': 'Swedish',
  'af': 'Afrikaans'
};

// Row types for flat list
interface CategoryRow {
  id: string;
  type: 'category';
  name: string;
  templateCount: number;
}

interface TemplateRow {
  id: string;
  type: 'template';
  name: string;
  displayName: string;
  category: string;
  systemTemplate: SystemEmailTemplate;
  tenantTemplate?: TenantEmailTemplateView;
  activeTemplate: SystemEmailTemplate | TenantEmailTemplate;
  isCustom: boolean;
  language: string;
  subject: string;
}

type EmailTemplateRow = CategoryRow | TemplateRow;

export function EmailTemplates() {
  const { t } = useTranslation('msp/settings');

  return (
    <SettingsSection
      title={t('notifications.sections.emailTemplates.title', 'Email templates')}
      description={t('notifications.sections.emailTemplates.description', 'Manage email notification templates')}
    >
      <EmailTemplatesContent />
    </SettingsSection>
  );
}

function EmailTemplatesContent() {
  const { t } = useTranslation('msp/settings');
  const { data: session } = useSession();
  const [templates, setTemplates] = useState<{
    systemTemplates: (SystemEmailTemplate & { category: string })[];
    tenantTemplates: TenantEmailTemplateView[];
  } | null>(null);
  // Readiness only: the actions take their tenant from the session server-side.
  const sessionTenant = (session?.user as any)?.tenant as string | undefined;
  const [error, setError] = useState<string | null>(null);
  const [isCloning, setIsCloning] = useState(false);
  const [viewingTemplate, setViewingTemplate] = useState<SystemEmailTemplate | null>(null);
  const [editingTemplate, setEditingTemplate] = useState<TenantEmailTemplate | null>(null);
  const [isVariableReferenceOpen, setIsVariableReferenceOpen] = useState(false);
  const [expandedCategories, setExpandedCategories] = useState<Set<string>>(new Set());
  const [brandingStatus, setBrandingStatus] = useState<EmailBrandingStatus | null>(null);
  // The template a "Reset to standard" click is waiting on a confirmation for, and the outcome of the last reset.
  const [resetCandidate, setResetCandidate] = useState<{ name: string; language: string } | null>(null);
  const [isResetting, setIsResetting] = useState(false);
  const [resetError, setResetError] = useState<string | null>(null);

  // Language filter state - empty means show all languages
  const [selectedLanguages, setSelectedLanguages] = useState<Set<string>>(new Set());
  // Once the tenant touches the filter, the default-language prefill stays out of the way.
  const languageFilterTouched = useRef(false);

  // Pagination state
  const [currentPage, setCurrentPage] = useState(1);

  const {
    value: pageSize,
    setValue: setPageSize
  } = useUserPreference<number>('email_templates_page_size', {
    defaultValue: 10,
    localStorageKey: 'email_templates_page_size',
  });

  const handlePageSizeChange = (newPageSize: number) => {
    setPageSize(newPageSize);
    setCurrentPage(1);
  };

  // Adjust page if current page is out of bounds after data changes (e.g., filtering)
  // Only adjust when filters change, not when expanding/collapsing categories
  useEffect(() => {
    setCurrentPage(1);
  }, [selectedLanguages.size]);

  // Get available languages from templates
  const availableLanguages = useMemo(
    () => (templates ? collectTemplateLanguages(templates) : []),
    [templates],
  );

  // Toggle language in filter
  const handleToggleLanguage = useCallback((languageCode: string) => {
    languageFilterTouched.current = true;
    setSelectedLanguages(prev => {
      const next = new Set(prev);
      if (next.has(languageCode)) {
        next.delete(languageCode);
      } else {
        next.add(languageCode);
      }
      return next;
    });
  }, []);

  // Clear all language filters
  const handleClearLanguageFilters = useCallback(() => {
    languageFilterTouched.current = true;
    setSelectedLanguages(new Set());
  }, []);

  useEffect(() => {
    async function init() {
      try {
        if (!sessionTenant) return;
        const currentTemplates = await getTemplatesAction();
        setTemplates(currentTemplates);

        // Land on the tenant's own language instead of every translation of
        // every template; the filter itself still toggles and clears normally.
        try {
          const localeSettings = await getTenantLocaleSettingsAction();
          const preselected = initialLanguageSelection(
            collectTemplateLanguages(currentTemplates),
            localeSettings?.defaultLocale,
          );
          if (preselected.length > 0 && !languageFilterTouched.current) {
            setSelectedLanguages(new Set(preselected));
          }
        } catch (localeErr) {
          console.error('Failed to load tenant locale settings:', localeErr);
        }
      } catch (err) {
        console.error('Failed to load email templates:', err);
        setError(t('notifications.emailTemplatesUi.errors.loadFailed', 'Failed to load templates'));
      }

      // The panel lives on its own tab now; the editor integration and
      // branded clones still need to know what palette is saved.
      try {
        setBrandingStatus(await getEmailBrandingStatusAction());
      } catch (statusErr) {
        console.error('Failed to load email branding status:', statusErr);
      }
    }
    init();
  }, [session]);

  // The token map a "make this mine" action should write: what the last apply
  // wrote when there is one, otherwise the palette as currently saved.
  const brandingTarget: EmailPaletteTokens | null = brandingStatus?.palette
    ? brandingStatus.palette.appliedPalette ?? brandingStatus.resolved
    : null;

  const refreshTemplates = useCallback(async () => {
    setTemplates(await getTemplatesAction());
  }, []);

  const handleToggleExpand = useCallback((category: string) => {
    setExpandedCategories(prev => {
      const next = new Set(prev);
      if (next.has(category)) {
        next.delete(category);
      } else {
        next.add(category);
      }
      return next;
    });
  }, []);

  const handleCreateCustom = async (template: SystemEmailTemplate) => {
    try {
      setIsCloning(true);
      const result = await cloneSystemTemplateAction(template.id);
      if (isNotificationActionError(result)) {
        setError(getErrorMessage(result));
        return;
      }

      await refreshTemplates();
    } catch (error) {
      console.error("Failed to create custom template:", error);
    } finally {
      setIsCloning(false);
    }
  };

  // Rebuilds one template from the standard one in the tenant's palette, edits and all, and
  // ties it to the standard template again so it follows it from here on. Runs only after the
  // tenant confirmed, because it replaces their edits.
  const handleResetToStandard = async ({ name, language }: { name: string; language: string }) => {
    const noPalette = t(
      'notifications.emailTemplatesUi.resetToStandard.errorNoPalette',
      "This template wasn't reset because no brand palette is saved. Apply email branding first, or choose Use Standard to switch back to the standard template."
    );
    const failedGeneric = t(
      'notifications.emailTemplatesUi.resetToStandard.error',
      "This template wasn't reset and still has your edits. Try again, or choose Use Standard to switch back to the standard template."
    );
    setResetError(null);
    setIsResetting(true);
    try {
      const result = await applyEmailBrandingAction({ names: [name], languages: [language], overwrite: [name] });
      if (result.failed.length > 0) {
        console.error("Failed to reset template to standard:", result.failed);
        setResetError(failedGeneric);
      }
      await refreshTemplates();
    } catch (error) {
      console.error("Failed to reset template to standard:", error);
      setResetError(/palette/i.test(getErrorMessage(error)) ? noPalette : failedGeneric);
    } finally {
      setIsResetting(false);
      setResetCandidate(null);
    }
  };

  const handleUseStandard = async (name: string) => {
    try {
      await deactivateTenantTemplateAction(name);
      // Refresh templates
      const currentTemplates = await getTemplatesAction();
      setTemplates(currentTemplates);
    } catch (error) {
      console.error("Failed to switch to standard template:", error);
    }
  };

  if (error) {
    return <div className="text-red-500">{error}</div>;
  }

  if (!templates || !sessionTenant) {
    return (
      <div className="flex items-center justify-center py-8">
        <LoadingIndicator
          layout="stacked"
          text={t('notifications.emailTemplatesUi.list.loading', 'Loading email templates...')}
          spinnerProps={{ size: 'md' }}
        />
      </div>
    );
  }

  // Group templates by category (filtered by selected languages)
  const templatesByCategory = templates.systemTemplates.reduce((acc, systemTemplate) => {
    const tenantTemplate = templates.tenantTemplates.find(
      t => t.name === systemTemplate.name && t.language_code === systemTemplate.language_code
    );
    const activeTemplate = tenantTemplate || systemTemplate;

    // Apply language filter - if no languages selected, show all
    if (selectedLanguages.size > 0 && !selectedLanguages.has(activeTemplate.language_code)) {
      return acc;
    }

    const category = systemTemplate.category;
    if (!acc[category]) {
      acc[category] = [];
    }

    acc[category].push({
      systemTemplate,
      tenantTemplate,
      activeTemplate,
    });

    return acc;
  }, {} as Record<string, Array<{
    systemTemplate: SystemEmailTemplate & { category: string };
    tenantTemplate?: TenantEmailTemplateView;
    activeTemplate: SystemEmailTemplate | TenantEmailTemplate;
  }>>);

  // Build flat list with categories and templates
  const buildFlatList = (): EmailTemplateRow[] => {
    const rows: EmailTemplateRow[] = [];
    const categories = Object.keys(templatesByCategory).sort();

    categories.forEach(category => {
      const categoryTemplates = templatesByCategory[category];

      // Add category row
      rows.push({
        id: `cat_${category}`,
        type: 'category',
        name: category,
        templateCount: categoryTemplates.length,
      });

      // Add templates if expanded
      if (expandedCategories.has(category)) {
        categoryTemplates.forEach(({ systemTemplate, tenantTemplate, activeTemplate }) => {
          rows.push({
            id: `tpl_${systemTemplate.id}`,
            type: 'template',
            name: systemTemplate.name,
            displayName: formatTemplateName(systemTemplate.name, t),
            category,
            systemTemplate,
            tenantTemplate,
            activeTemplate,
            isCustom: !!tenantTemplate,
            language: t(`notifications.emailTemplatesUi.languages.${activeTemplate.language_code}`, LANGUAGE_NAMES[activeTemplate.language_code] || activeTemplate.language_code.toUpperCase()),
            subject: activeTemplate.subject,
          });
        });
      }
    });

    return rows;
  };

  const flatList = buildFlatList();

  // The minimum widths keep every column on screen in the right half of a settings section.
  const columns: ColumnDefinition<EmailTemplateRow>[] = [
    {
      title: t('notifications.emailTemplatesUi.columns.name', 'Name'),
      dataIndex: 'name',
      // The name carries the template's status and any missing-variable warning; Subject is the
      // column that gives way (it truncates with a tooltip).
      width: '35%',
      render: (value: string, record: EmailTemplateRow) => {
        if (record.type === 'category') {
          const isExpanded = expandedCategories.has(record.name);
          return (
            <div
              className="flex items-center"
              id={`expand-template-category-${record.name}`}
            >
              <div className="p-1 mr-2">
                {isExpanded ? (
                  <ChevronDown className="h-4 w-4" />
                ) : (
                  <ChevronRight className="h-4 w-4" />
                )}
              </div>
              <span className="font-semibold text-gray-700">
                {value === 'Reports' ? t('notifications.templateVariables.enums.categories.reports') : value}
              </span>
              <span className="ml-2 text-sm text-gray-500">
                {t('notifications.emailTemplatesUi.list.templateCount', { defaultValue: '({{templateCount}} templates)', templateCount: (record as CategoryRow).templateCount })}
              </span>
            </div>
          );
        } else {
          const tplRecord = record as TemplateRow;
          return (
            <div className="flex items-center pl-8">
              <CornerDownRight className="h-3 w-3 shrink-0 text-muted-foreground mr-2" />
              {/* The table cell is single-line by default; the status and warning lines must wrap, or the variable name is cut off. */}
              <div className="min-w-0">
                <span className="font-medium text-gray-700">{tplRecord.displayName}</span>
                <div className="text-xs text-gray-500 whitespace-normal">
                  {tplRecord.tenantTemplate?.derived
                    ? t('notifications.emailTemplatesUi.list.followsStandard', 'Standard template in your brand — follows Alga updates')
                    : tplRecord.isCustom
                      ? t('notifications.emailTemplatesUi.list.usingCustom', 'Using custom template')
                      : t('notifications.emailTemplatesUi.list.usingStandard', 'Using standard template')}
                </div>
                {!!tplRecord.tenantTemplate?.missingVariables?.length && (
                  <div
                    id={`missing-variables-${tplRecord.systemTemplate.id}`}
                    className="mt-1 text-xs whitespace-normal text-[rgb(var(--badge-warning-text))]"
                  >
                    {t('notifications.emailTemplatesUi.list.missingVariables', {
                      defaultValue: "The standard template now uses {{variables}}. Your edited copy doesn't.",
                      variables: tplRecord.tenantTemplate.missingVariables!.map((variable) => `{{${variable}}}`).join(', '),
                    })}
                  </div>
                )}
                {templateVariableRegistry[tplRecord.name]?.contractInferred && (
                  <div className="mt-1 text-xs text-[rgb(var(--badge-warning-text))]">
                    {t('notifications.emailTemplatesUi.list.notCurrentlySent', 'Not currently sent')}
                  </div>
                )}
              </div>
            </div>
          );
        }
      },
    },
    {
      title: t('notifications.emailTemplatesUi.fields.language', 'Language'),
      dataIndex: 'language',
      width: '100px',
      minWidth: '90px',
      render: (value: string, record: EmailTemplateRow) => {
        if (record.type === 'category') return null;
        return <span className="text-sm">{(record as TemplateRow).language}</span>;
      },
    },
    {
      title: t('notifications.emailTemplatesUi.fields.subject', 'Subject'),
      dataIndex: 'subject',
      minWidth: '160px',
      render: (value: string, record: EmailTemplateRow) => {
        if (record.type === 'category') return null;
        return <span className="text-sm text-gray-600 break-words">{(record as TemplateRow).subject}</span>;
      },
    },
    {
      title: t('notifications.emailTemplatesUi.columns.actions', 'Actions'),
      dataIndex: 'id',
      // Cells are single-line, so the column must fit its widest row: Edit, Reset to standard
      // and Use Standard on a customized template. A percentage clipped their labels.
      width: '23rem',
      render: (value: string, record: EmailTemplateRow) => {
        if (record.type === 'category') {
          return (
            <div onClick={(e) => e.stopPropagation()}>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button id={`category-${value}-actions`} variant="ghost" className="h-8 w-8 p-0">
                    <MoreVertical className="h-4 w-4" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuItem
                    id={`expand-all-${value}`}
                    onClick={() => handleToggleExpand(record.name)}
                  >
                    {expandedCategories.has(record.name) ? t('notifications.emailTemplatesUi.actions.collapse', 'Collapse') : t('notifications.emailTemplatesUi.actions.expand', 'Expand')}
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
          );
        }

        const tplRecord = record as TemplateRow;
        if (tplRecord.isCustom) {
          return (
            <div className="flex flex-wrap gap-toolbar" onClick={(e) => e.stopPropagation()}>
              <Button
                id={`edit-template-${tplRecord.systemTemplate.id}`}
                size="sm"
                onClick={() => setEditingTemplate(tplRecord.tenantTemplate!)}
              >
                {t('notifications.emailTemplatesUi.actions.edit', 'Edit')}
              </Button>
              {/* Resetting rebuilds the row in the saved palette, so it needs one; without a palette "Use Standard" is the way back. */}
              {brandingStatus?.palette && (tplRecord.tenantTemplate?.derived || !!tplRecord.tenantTemplate?.missingVariables?.length) && (
                <Button
                  id={`reset-to-standard-${tplRecord.systemTemplate.id}`}
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    setResetError(null);
                    setResetCandidate({ name: tplRecord.systemTemplate.name, language: tplRecord.systemTemplate.language_code });
                  }}
                >
                  {t('notifications.emailTemplatesUi.actions.resetToStandard', 'Reset to standard')}
                </Button>
              )}
              <Button
                id={`use-standard-${tplRecord.systemTemplate.id}`}
                variant="outline"
                size="sm"
                onClick={() => handleUseStandard(tplRecord.systemTemplate.name)}
              >
                {t('notifications.emailTemplatesUi.actions.useStandard', 'Use standard')}
              </Button>
            </div>
          );
        } else {
          return (
            <div className="flex flex-wrap gap-toolbar" onClick={(e) => e.stopPropagation()}>
              <Button
                id={`view-template-${tplRecord.systemTemplate.id}`}
                variant="outline"
                size="sm"
                onClick={() => setViewingTemplate(tplRecord.systemTemplate)}
              >
                {t('notifications.emailTemplatesUi.actions.view', 'View')}
              </Button>
              <Button
                id={`customize-template-${tplRecord.systemTemplate.id}`}
                variant="outline"
                size="sm"
                onClick={() => handleCreateCustom(tplRecord.systemTemplate)}
                disabled={isCloning}
              >
                {t('notifications.emailTemplatesUi.actions.customize', 'Customize')}
              </Button>
            </div>
          );
        }
      },
    },
  ];

  return (
    <>
      <p className="text-sm text-muted-foreground">
        {t('notifications.emailTemplatesUi.description', 'Each event type has a standard template that can be customized. You can either use the standard template or create a custom version.')}
      </p>

      <SettingsRow>
        <Button
          id="open-email-template-variable-reference"
          variant="outline"
          size="sm"
          className="flex items-center gap-2 whitespace-nowrap"
          onClick={() => setIsVariableReferenceOpen(true)}
        >
          <BookOpen className="h-4 w-4" />
          {t('notifications.emailTemplatesUi.actions.variableReference', 'Variable reference')}
        </Button>

        {/* Language Filter */}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              id="language-filter-btn"
              variant="outline"
              size="sm"
              className="flex items-center gap-2 whitespace-nowrap"
            >
              <Filter className="h-4 w-4" />
              {t('notifications.emailTemplatesUi.filter.languages', 'Languages')}
              {selectedLanguages.size > 0 && (
                <span className="ml-1 px-1.5 py-0.5 text-xs bg-primary-100 text-primary-700 rounded-full">
                  {selectedLanguages.size}
                </span>
              )}
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-48">
            {availableLanguages.map(langCode => (
              <DropdownMenuItem
                key={langCode}
                id={`filter-language-${langCode}`}
                onClick={(e) => {
                  e.preventDefault();
                  handleToggleLanguage(langCode);
                }}
                className="flex items-center justify-between cursor-pointer"
              >
                <span>{t(`notifications.emailTemplatesUi.languages.${langCode}`, LANGUAGE_NAMES[langCode] || langCode.toUpperCase())}</span>
                {selectedLanguages.has(langCode) && (
                  <Check className="h-4 w-4 text-primary-600" />
                )}
              </DropdownMenuItem>
            ))}
            {selectedLanguages.size > 0 && (
              <>
                <div className="border-t border-gray-200 my-1" />
                <DropdownMenuItem
                  id="clear-language-filter"
                  onClick={(e) => {
                    e.preventDefault();
                    handleClearLanguageFilters();
                  }}
                  className="flex items-center gap-2 text-gray-600 cursor-pointer"
                >
                  <XCircle className="h-4 w-4" />
                  {t('notifications.emailTemplatesUi.filter.reset', 'Reset')}
                </DropdownMenuItem>
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      </SettingsRow>

      {resetError && (
        <Alert id="email-template-reset-error" variant="destructive">
          <AlertDescription>{resetError}</AlertDescription>
        </Alert>
      )}

      <ConfirmationDialog
        id="confirm-reset-to-standard"
        isOpen={resetCandidate !== null}
        onClose={() => setResetCandidate(null)}
        onConfirm={() => resetCandidate ? handleResetToStandard(resetCandidate) : undefined}
        isConfirming={isResetting}
        title={t('notifications.emailTemplatesUi.resetToStandard.title', 'Reset to standard template?')}
        message={t(
          'notifications.emailTemplatesUi.resetToStandard.message',
          'Your edits to this template will be replaced by the standard template in your brand. This cannot be undone.'
        )}
        confirmLabel={t('notifications.emailTemplatesUi.actions.resetToStandard', 'Reset to standard')}
        cancelLabel={t('notifications.emailTemplatesUi.actions.cancel', 'Cancel')}
      />

      <DataTable
        id="email-templates-table"
        persistPageSize={false}
        data={flatList}
        columns={columns}
        pagination={true}
        currentPage={currentPage}
        onPageChange={setCurrentPage}
        pageSize={pageSize}
        onItemsPerPageChange={handlePageSizeChange}
        onRowClick={(row: EmailTemplateRow) => {
          // Only expand/collapse for category rows
          if (row.type === 'category') {
            handleToggleExpand(row.name);
          }
        }}
      />

      <ViewTemplateDialog
        template={viewingTemplate}
        onClose={() => setViewingTemplate(null)}
        brandLogoUrls={brandingStatus?.logoOptions}
      />

      <EditTemplateDialog
        isOpen={!!editingTemplate}
        onClose={() => setEditingTemplate(null)}
        template={editingTemplate}
        onTemplatesChange={setTemplates}
        brandingPalette={brandingTarget}
        appliedPalette={brandingStatus?.palette?.appliedPalette ?? null}
        brandLogoUrls={brandingStatus?.logoOptions}
      />

      <VariableReferenceDialog
        isOpen={isVariableReferenceOpen}
        onClose={() => setIsVariableReferenceOpen(false)}
      />
    </>
  );
}

function ViewTemplateDialog({
  template,
  onClose,
  brandLogoUrls,
}: {
  template: SystemEmailTemplate | null;
  onClose: () => void;
  /** Resolves the embedded-logo reference for the preview iframe. */
  brandLogoUrls?: BrandLogoPreviewUrls;
}) {
  const { t } = useTranslation('msp/settings');
  const [htmlTab, setHtmlTab] = useState<string>('preview');
  const [sendingTest, setSendingTest] = useState(false);
  const [testResult, setTestResult] = useState<{ success: boolean; message: string } | null>(null);

  // Reset tab and test result when dialog opens
  useEffect(() => {
    if (template) {
      setHtmlTab('preview');
      setTestResult(null);
    }
  }, [template]);

  const handleSendTest = async () => {
    if (!template) return;
    setSendingTest(true);
    setTestResult(null);
    try {
      const result = await sendTestEmailAction(template.id, 'system');
      if (result.success) {
        setTestResult({ success: true, message: t('notifications.emailTemplatesUi.test.sentTo', { defaultValue: 'Test email sent to {{recipient}}', recipient: result.sentTo }) });
      } else {
        setTestResult({ success: false, message: result.error || t('notifications.emailTemplatesUi.test.failed', 'Failed to send test email.') });
      }
    } catch {
      setTestResult({ success: false, message: t('notifications.emailTemplatesUi.test.failed', 'Failed to send test email.') });
    } finally {
      setSendingTest(false);
    }
  };

  if (!template) return null;

  const footer = (
    <div className="flex justify-end space-x-2">
      <Button
        id="send-test-email-view-btn"
        type="button"
        variant="outline"
        onClick={handleSendTest}
        disabled={sendingTest}
        className="mr-auto flex items-center gap-2"
      >
        <Send className="h-4 w-4" />
        {sendingTest ? t('notifications.emailTemplatesUi.actions.sending', 'Sending...') : t('notifications.emailTemplatesUi.actions.sendTest', 'Send test email')}
      </Button>
      <Button id="close-view-dialog-btn" type="button" onClick={onClose}>
        {t('notifications.emailTemplatesUi.actions.close', 'Close')}
      </Button>
    </div>
  );

  return (
    <Dialog
      isOpen={!!template}
      onClose={onClose}
      className="max-w-6xl"
      // The `title` prop, not a child DialogTitle: only the prop fills the drag
      // handle, which otherwise shows an empty grab bar above the heading.
      title={t('notifications.emailTemplatesUi.view.title', { defaultValue: 'Standard template: {{name}}', name: formatTemplateName(template.name, t) })}
      footer={footer}
    >
      <DialogContent className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_22rem]">
        <div className="min-w-0 space-y-4">
        <div>
          <Label>{t('notifications.emailTemplatesUi.fields.language', 'Language')}</Label>
          <div className="p-2 bg-gray-50 rounded border">
            {t(`notifications.emailTemplatesUi.languages.${template.language_code}`, LANGUAGE_NAMES[template.language_code] || template.language_code.toUpperCase())}
          </div>
        </div>

        <div>
          <Label>{t('notifications.emailTemplatesUi.fields.subject', 'Subject')}</Label>
          <div className="p-2 bg-gray-50 rounded border">{template.subject}</div>
        </div>

        <div>
          <Label>{t('notifications.emailTemplatesUi.fields.htmlContent', 'HTML content')}</Label>
          <Tabs value={htmlTab} onValueChange={setHtmlTab}>
            <TabsList>
              <TabsTrigger value="source">{t('notifications.emailTemplatesUi.tabs.source', 'Source')}</TabsTrigger>
              <TabsTrigger value="preview">{t('notifications.emailTemplatesUi.tabs.preview', 'Preview')}</TabsTrigger>
            </TabsList>
            <TabsContent value="source">
              <div className="p-2 bg-gray-50 rounded border whitespace-pre-wrap font-mono text-sm max-h-48 overflow-y-auto mt-2">
                {template.html_content}
              </div>
            </TabsContent>
            <TabsContent value="preview">
              <div className="mt-2">
                <EmailTemplatePreview
                  htmlContent={template.html_content}
                  brandLogoUrls={brandLogoUrls}
                  templateName={template.name}
                  subject={template.subject}
                />
              </div>
            </TabsContent>
          </Tabs>
        </div>

        {htmlTab !== 'preview' && (
          <div>
            <Label>{t('notifications.emailTemplatesUi.fields.textContent', 'Text content')}</Label>
            <div className="p-2 bg-gray-50 rounded border whitespace-pre-wrap font-mono text-sm max-h-48 overflow-y-auto">
              {template.text_content}
            </div>
          </div>
        )}

        {testResult && (
          <div className={`p-3 rounded text-sm ${testResult.success ? 'bg-green-50 text-green-700 border border-green-200' : 'bg-red-50 text-red-700 border border-red-200'}`}>
            {testResult.message}
          </div>
        )}
        </div>
        <TemplateVariablePanel templateName={template.name} />
      </DialogContent>
    </Dialog>
  );
}

function useDebouncedValue<T>(value: T, delay: number): T {
  const [debounced, setDebounced] = useState(value);

  useEffect(() => {
    const timer = window.setTimeout(() => setDebounced(value), delay);
    return () => window.clearTimeout(timer);
  }, [value, delay]);

  return debounced;
}

function EditTemplateDialog({
  isOpen,
  onClose,
  template,
  onTemplatesChange,
  brandingPalette,
  appliedPalette,
  brandLogoUrls,
}: {
  isOpen: boolean;
  onClose: () => void;
  template: TenantEmailTemplate | null;
  onTemplatesChange: (templates: { systemTemplates: (SystemEmailTemplate & { category: string })[]; tenantTemplates: TenantEmailTemplateView[] }) => void;
  /** Token map to rewrite into the editor, null when no palette is saved. */
  brandingPalette: EmailPaletteTokens | null;
  /** What the last apply wrote, so its tokens are recognized too. */
  appliedPalette: EmailPaletteTokens | null;
  /** Resolves the embedded-logo reference for the live preview. */
  brandLogoUrls?: BrandLogoPreviewUrls;
}) {
  type EditableField = 'subject' | 'html_content' | 'text_content';
  const { t } = useTranslation('msp/settings');
  const [formData, setFormData] = useState<Partial<TenantEmailTemplate>>({
    name: template?.name ?? "",
    subject: template?.subject ?? "",
    html_content: template?.html_content ?? "",
    text_content: template?.text_content ?? "",
    language_code: template?.language_code ?? "en"
  });
  const [sidePanel, setSidePanel] = useState<string>('preview');
  const [caretOffset, setCaretOffset] = useState<number | null>(null);
  const [sendingTest, setSendingTest] = useState(false);
  const [testResult, setTestResult] = useState<{ success: boolean; message: string } | null>(null);
  const subjectRef = useRef<HTMLInputElement>(null);
  const htmlRef = useRef<HTMLTextAreaElement>(null);
  const textRef = useRef<HTMLTextAreaElement>(null);
  const lastFocusedField = useRef<EditableField>('html_content');
  const pendingCaret = useRef<{ field: EditableField; offset: number } | null>(null);
  const [autocomplete, setAutocomplete] = useState<{
    field: EditableField;
    query: string;
    opening: number;
    position: CaretMenuPosition;
  } | null>(null);

  // Update form data when template changes
  useEffect(() => {
    if (template) {
      setFormData({
        name: template.name,
        subject: template.subject,
        html_content: template.html_content,
        text_content: template.text_content,
        language_code: template.language_code
      });
      setSidePanel('preview');
      setCaretOffset(null);
      setTestResult(null);
      setAutocomplete(null);
    }
  }, [template]);
  const [isSaving, setIsSaving] = useState(false);

  // The preview re-renders a whole iframe, so it follows the draft one pause behind.
  const previewHtml = useDebouncedValue(formData.html_content ?? '', 300);
  const previewSubject = useDebouncedValue(formData.subject ?? '', 300);

  const getFieldRef = (field: EditableField) => {
    if (field === 'subject') return subjectRef.current;
    if (field === 'html_content') return htmlRef.current;
    return textRef.current;
  };

  useLayoutEffect(() => {
    if (!pendingCaret.current) return;
    const { field, offset } = pendingCaret.current;
    pendingCaret.current = null;
    const timeout = window.setTimeout(() => {
      const element = getFieldRef(field);
      element?.focus();
      element?.setSelectionRange(offset, offset);
    }, 0);
    return () => window.clearTimeout(timeout);
  }, [formData.subject, formData.html_content, formData.text_content]);

  const replaceSelection = (
    field: EditableField,
    replacement: string,
    replacementStart?: number,
  ) => {
    const element = getFieldRef(field);
    const currentValue = String(formData[field] ?? '');
    const selectionStart = replacementStart ?? element?.selectionStart ?? currentValue.length;
    const selectionEnd = element?.selectionEnd ?? selectionStart;
    const nextValue = `${currentValue.slice(0, selectionStart)}${replacement}${currentValue.slice(selectionEnd)}`;
    pendingCaret.current = { field, offset: selectionStart + replacement.length };
    setFormData((previous) => ({ ...previous, [field]: nextValue }));
    lastFocusedField.current = field;
    setAutocomplete(null);
  };

  const insertVariable = (token: string) => replaceSelection(lastFocusedField.current, token);

  const trackCaret = (element: HTMLTextAreaElement) => setCaretOffset(element.selectionStart);

  // Preview click -> select the markup it was rendered from.
  const selectSourceRange = (range: SourceRange) => {
    const element = htmlRef.current;
    if (!element) return;
    lastFocusedField.current = 'html_content';
    element.focus();
    element.setSelectionRange(range.start, range.end);
    // The mirror image of the preview's own scrollIntoView when the caret moves.
    revealOffset(element, range.start);
    setCaretOffset(range.start);
  };

  const detectAutocomplete = (
    field: EditableField,
    element: HTMLInputElement | HTMLTextAreaElement,
  ) => {
    lastFocusedField.current = field;
    const caret = element.selectionStart ?? element.value.length;
    const match = element.value.slice(0, caret).match(/\{\{([a-zA-Z0-9._]*)$/);
    setAutocomplete(match ? {
      field,
      query: match[1],
      opening: caret - match[0].length,
      position: measureCaretMenuPosition(element, caret),
    } : null);
  };

  const repositionAutocomplete = (
    field: EditableField,
    element: HTMLInputElement | HTMLTextAreaElement,
  ) => {
    setAutocomplete((current) => current?.field === field ? {
      ...current,
      position: measureCaretMenuPosition(
        element,
        element.selectionStart ?? element.value.length,
      ),
    } : current);
  };

  const completeVariable = (field: EditableField, variable: VariableDef) => {
    const element = getFieldRef(field);
    const value = String(formData[field] ?? '');
    const caret = element?.selectionStart ?? value.length;
    const opening = autocomplete?.field === field
      ? autocomplete.opening
      : value.slice(0, caret).lastIndexOf('{{');
    replaceSelection(field, getTemplateVariableToken(variable), opening >= 0 ? opening : caret);
  };

  const autocompleteChoices = autocomplete && template
    ? getTemplateVariableCompletions(template.name, autocomplete.query)
    : [];

  const handleAutocompleteKeyDown = (event: React.KeyboardEvent, field: EditableField) => {
    if (autocomplete?.field !== field || autocompleteChoices.length === 0) return;
    if (event.key === 'Enter' || event.key === 'Tab') {
      event.preventDefault();
      completeVariable(field, autocompleteChoices[0]);
    } else if (event.key === 'Escape') {
      setAutocomplete(null);
    }
  };

  const autocompleteMenu = (field: EditableField) => typeof document !== 'undefined' && autocomplete?.field === field && autocompleteChoices.length > 0 ? createPortal(
    <div
      className="fixed z-[100] max-h-64 w-80 overflow-y-auto rounded-md border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] p-1 shadow-lg"
      style={{ left: autocomplete.position.left, top: autocomplete.position.top }}
      role="listbox"
      aria-label={t('notifications.emailTemplatesUi.edit.variableSuggestions', 'Template variable suggestions')}
    >
      {autocompleteChoices.map((variable) => (
        <button
          id={`autocomplete-${field}-${variable.path.replace(/[^a-zA-Z0-9]+/g, '-')}`}
          key={variable.path}
          type="button"
          className="flex w-full items-center justify-between rounded px-2 py-1.5 text-left text-xs hover:bg-[rgb(var(--color-primary-50))] dark:hover:bg-[rgb(var(--color-primary-400)/0.2)]"
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => completeVariable(field, variable)}
        >
          <code>{variable.path}</code>
          <span className="text-[rgb(var(--color-text-500))]">{variable.type}</span>
        </button>
      ))}
    </div>,
    document.body,
  ) : null;

  // Rewrites the draft in place so the tenant reviews it in the Preview tab and
  // saves normally: no row is touched until they do.
  const applyPaletteToEditor = () => {
    if (!brandingPalette) return;
    const sources = appliedPalette ? [appliedPalette, STOCK_EMAIL_PALETTE] : [STOCK_EMAIL_PALETTE];
    setFormData((previous) => ({
      ...previous,
      html_content: applyEmailPalette(previous.html_content ?? '', sources, brandingPalette),
    }));
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setIsSaving(true);
    try {
      await updateTenantTemplateAction(template!.id, formData);
      // Refresh templates
      const currentTemplates = await getTemplatesAction();
      onTemplatesChange(currentTemplates);
      onClose();
    } catch (error) {
      console.error("Failed to save template:", error);
    } finally {
      setIsSaving(false);
    }
  };

  const handleSendTest = async () => {
    if (!template) return;
    setSendingTest(true);
    setTestResult(null);
    try {
      // Send the current draft content (not the saved version)
      const result = await sendTestEmailAction(template.id, 'tenant', {
        subject: formData.subject,
        html_content: formData.html_content,
        text_content: formData.text_content,
      });
      if (result.success) {
        setTestResult({ success: true, message: t('notifications.emailTemplatesUi.test.sentTo', { defaultValue: 'Test email sent to {{recipient}}', recipient: result.sentTo }) });
      } else {
        setTestResult({ success: false, message: result.error || t('notifications.emailTemplatesUi.test.failed', 'Failed to send test email.') });
      }
    } catch {
      setTestResult({ success: false, message: t('notifications.emailTemplatesUi.test.failed', 'Failed to send test email.') });
    } finally {
      setSendingTest(false);
    }
  };

  const footer = (
    <FormActions
      id="email-template"
      cancelId="cancel-edit-dialog-btn"
      saveId="save-template-btn"
      mode="edit"
      isSaving={isSaving}
      onCancel={onClose}
      onSave={() => (document.getElementById('edit-template-form') as HTMLFormElement | null)?.requestSubmit()}
    >
      <Button
        id="send-test-email-edit-btn"
        type="button"
        variant="outline"
        onClick={handleSendTest}
        disabled={sendingTest}
        className="mr-auto flex items-center gap-2"
      >
        <Send className="h-4 w-4" />
        {sendingTest ? t('notifications.emailTemplatesUi.actions.sending', 'Sending...') : t('notifications.emailTemplatesUi.actions.sendTest', 'Send test email')}
      </Button>
    </FormActions>
  );

  return (
    <Dialog
      isOpen={isOpen}
      onClose={onClose}
      className="max-w-[92rem]"
      // The `title` prop, not a child DialogTitle: only the prop fills the drag
      // handle, which otherwise shows an empty grab bar above the heading.
      title={t('notifications.emailTemplatesUi.edit.title', { defaultValue: 'Edit custom template: {{name}}', name: formatTemplateName(template?.name ?? '', t) })}
      footer={footer}
    >
      <form id="edit-template-form" onSubmit={handleSubmit}>
        <DialogContent className="grid gap-5 lg:grid-cols-2">
          {/* Each pane scrolls inside itself, so the source never pushes the
              preview off the bottom of the dialog. */}
          <div
            className="min-w-0 max-h-[34rem] space-y-4 overflow-y-auto pr-2"
            onScroll={() => setAutocomplete(null)}
          >
          <div>
            <Label>{t('notifications.emailTemplatesUi.fields.language', 'Language')}</Label>
            <div className="p-2 bg-gray-50 rounded border text-gray-700">
              {formData.language_code ? t(`notifications.emailTemplatesUi.languages.${formData.language_code}`, LANGUAGE_NAMES[formData.language_code] || formData.language_code.toUpperCase()) : t('notifications.emailTemplatesUi.common.notAvailable', 'N/A')}
            </div>
          </div>

          <div>
            <Label htmlFor="subject">{t('notifications.emailTemplatesUi.fields.subject', 'Subject')}</Label>
            <Input
              id="subject"
              ref={subjectRef}
              value={formData.subject}
              onFocus={() => { lastFocusedField.current = 'subject'; }}
              onChange={(e) => {
                setFormData(prev => ({ ...prev, subject: e.target.value }));
                detectAutocomplete('subject', e.currentTarget);
              }}
              onScroll={(event) => repositionAutocomplete('subject', event.currentTarget)}
              onKeyDown={(event) => handleAutocompleteKeyDown(event, 'subject')}
              required
            />
            {autocompleteMenu('subject')}
          </div>

          <div>
            <div className="flex items-center justify-between">
              <Label htmlFor="html-content">{t('notifications.emailTemplatesUi.fields.htmlContent', 'HTML content')}</Label>
              {brandingPalette && (
                <Button
                  id="apply-palette-to-template"
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={applyPaletteToEditor}
                >
                  {t('notifications.emailBranding.actions.applyToTemplate', 'Apply my palette')}
                </Button>
              )}
            </div>
            <TextArea
              id="html-content"
              ref={htmlRef}
              value={formData.html_content}
              onFocus={() => { lastFocusedField.current = 'html_content'; }}
              onChange={(e) => {
                setFormData(prev => ({ ...prev, html_content: e.target.value }));
                detectAutocomplete('html_content', e.currentTarget);
                trackCaret(e.currentTarget);
              }}
              onSelect={(event) => trackCaret(event.currentTarget)}
              onClick={(event) => trackCaret(event.currentTarget)}
              onScroll={() => setAutocomplete(null)}
              onKeyDown={(event) => handleAutocompleteKeyDown(event, 'html_content')}
              required
              rows={18}
              className="mt-2 font-mono text-xs"
            />
            {autocompleteMenu('html_content')}
            {formData.html_content?.includes(BRAND_LOGO_MARKER) && (
              <p id="inline-logo-hint" className="mt-1 text-xs text-gray-400">
                {t('notifications.emailTemplates.editor.inlineLogoHint', {
                  defaultValue: 'Your logo is embedded in the message when it is sent. Keep the src="cid:{{cid}}" reference as it is — replacing it with a URL makes recipients approve an image download first.',
                  // The wide variant travels under its own content-id, so the
                  // hint quotes whichever one this template carries.
                  cid: findBrandLogoCid(formData.html_content) ?? BRAND_LOGO_CIDS.default,
                })}
              </p>
            )}
          </div>

          <div>
            <Label htmlFor="text-content">{t('notifications.emailTemplatesUi.fields.textContent', 'Text content')}</Label>
            <TextArea
              id="text-content"
              ref={textRef}
              value={formData.text_content}
              onFocus={() => { lastFocusedField.current = 'text_content'; }}
              onChange={(e) => {
                setFormData(prev => ({ ...prev, text_content: e.target.value }));
                detectAutocomplete('text_content', e.currentTarget);
              }}
              onScroll={() => setAutocomplete(null)}
              onKeyDown={(event) => handleAutocompleteKeyDown(event, 'text_content')}
              required
              rows={8}
            />
            {autocompleteMenu('text_content')}
          </div>

          {testResult && (
            <div className={`p-3 rounded text-sm ${testResult.success ? 'bg-green-50 text-green-700 border border-green-200' : 'bg-red-50 text-red-700 border border-red-200'}`}>
              {testResult.message}
            </div>
          )}
          </div>

          <div className="min-w-0">
            <Tabs value={sidePanel} onValueChange={setSidePanel}>
              <TabsList>
                <TabsTrigger value="preview">{t('notifications.emailTemplatesUi.tabs.preview', 'Preview')}</TabsTrigger>
                <TabsTrigger value="variables">{t('notifications.emailTemplatesUi.tabs.variables', 'Variables')}</TabsTrigger>
              </TabsList>
              <TabsContent value="preview">
                <div className="mt-2 space-y-2">
                  {/* The iframe grows to its content, so the scroll belongs here. */}
                  <div className="max-h-[30rem] overflow-y-auto pr-1">
                    <EmailTemplatePreview
                      id="edit-template-preview"
                      htmlContent={previewHtml}
                      brandLogoUrls={brandLogoUrls}
                      templateName={template?.name ?? ''}
                      subject={previewSubject}
                      sourceMap
                      highlightOffset={caretOffset}
                      onSelectSource={selectSourceRange}
                    />
                  </div>
                  <p className="text-xs text-gray-400">
                    {t('notifications.emailTemplatesUi.preview.sourceSyncNote', 'Click anything in the preview to select the markup behind it; moving the cursor in the source outlines it here.')}
                  </p>
                </div>
              </TabsContent>
              <TabsContent value="variables">
                <div className="mt-2">
                  <TemplateVariablePanel
                    templateName={template?.name ?? ''}
                    onInsert={insertVariable}
                  />
                </div>
              </TabsContent>
            </Tabs>
          </div>
        </DialogContent>
      </form>
    </Dialog>
  );
}

function formatTemplateName(name: string, t: (key: string) => string): string {
  if (name === 'scheduled-report') return t('notifications.templateVariables.scheduledReport.title');
  return name
    .split('-')
    .map((word): string => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
}
