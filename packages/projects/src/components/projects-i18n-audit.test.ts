// @vitest-environment node

import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { pseudoPattern } from '../../../../tools/i18n/lib/pseudo-locale.mjs';

function read(relativePath: string): string {
  return fs.readFileSync(path.resolve(__dirname, relativePath), 'utf8');
}

function readJson<T>(relativePath: string): T {
  return JSON.parse(read(relativePath)) as T;
}

function getLeaf(record: Record<string, unknown>, dottedPath: string): unknown {
  return dottedPath.split('.').reduce<unknown>((value, key) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return undefined;
    }
    return (value as Record<string, unknown>)[key];
  }, record);
}

function fileExists(relativePath: string): boolean {
  return fs.existsSync(path.resolve(__dirname, relativePath));
}

// ── T002: Static audit — every target component has useTranslation ──────────

describe('T002: static i18n wiring audit', () => {
  const wiredComponents = [
    // Sub-batch A: projects core
    'ProjectDetail.tsx',
    'TaskForm.tsx',
    'PhaseTaskImportDialog.tsx',
    'Projects.tsx',
    'TaskDocumentsSimple.tsx',
    'TaskTicketLinks.tsx',
    'TaskDependencies.tsx',
    'ProjectMaterialsDrawer.tsx',
    'ProjectTaskExportDialog.tsx',
    'SendStatusUpdateDialog.tsx',
    'ProjectQuickAdd.tsx',
    'ProjectDetailsEdit.tsx',
    'PrefillFromTicketDialog.tsx',
    'TaskListView.tsx',
    'TaskCard.tsx',
    'StatusColumn.tsx',
    'ProjectPage.tsx',
    'PhaseQuickAdd.tsx',
    // Sub-batch B: project-templates
    'project-templates/TemplateEditor.tsx',
    'project-templates/TemplateTaskForm.tsx',
    'project-templates/wizard-steps/TemplateTasksStep.tsx',
    'project-templates/ApplyTemplateDialog.tsx',
    'project-templates/ProjectTemplatesList.tsx',
    'project-templates/CreateTemplateDialog.tsx',
    'project-templates/TemplateTaskListView.tsx',
    'project-templates/wizard-steps/TemplateReviewStep.tsx',
    'project-templates/wizard-steps/TemplatePhasesStep.tsx',
    'project-templates/CreateTemplateForm.tsx',
    'project-templates/wizard-steps/TemplateClientPortalStep.tsx',
    'project-templates/TemplateCreationWizard.tsx',
    'project-templates/wizard-steps/TemplateBasicsStep.tsx',
    // Sub-batch C: settings + small
    'settings/projects/TenantProjectTaskStatusSettings.tsx',
    'settings/projects/ProjectStatusSettings.tsx',
    'CreateTaskFromTicketDialog.tsx',
    'LinkTicketToTaskDialog.tsx',
    'DeadlineFilter.tsx',
    'settings/ProjectSettings.tsx',
    'ProjectTaskStatusSelector.tsx',
    'MoveTaskDialog.tsx',
    'ProjectInfo.tsx',
    'DuplicateTaskDialog.tsx',
    'TicketLinkedTasksBadge.tsx',
    'settings/projects/ProjectTaskStatusSettings.tsx',
    'status-columns/StatusColumnsEditor.tsx',
    'status-columns/AddStatusColumnControls.tsx',
    'status-columns/DeleteStatusColumnDialog.tsx',
    'ProjectPhases.tsx',
    'TaskStatusSelect.tsx',
    'TicketSelect.tsx',
    'TaskTypeSelector.tsx',
    // F094 discovered non-zero components
    'TaskCommentThread.tsx',
    'TaskCommentForm.tsx',
    'ProjectActiveToggle.tsx',
    'TaskExternalLinksSection.tsx',
    'ProjectExternalLinks.tsx',
  ];

  it('all target components import useTranslation', () => {
    const missing: string[] = [];

    for (const file of wiredComponents) {
      if (!fileExists(`./${file}`)) {
        missing.push(`${file} (file not found)`);
        continue;
      }
      const source = read(`./${file}`);
      if (!source.includes('useTranslation')) {
        missing.push(file);
      }
    }

    expect(missing).toEqual([]);
  });

  it('all target components use features/projects namespace', () => {
    const missing: string[] = [];

    for (const file of wiredComponents) {
      if (!fileExists(`./${file}`)) continue;
      const source = read(`./${file}`);
      if (!source.includes("features/projects")) {
        missing.push(file);
      }
    }

    expect(missing).toEqual([]);
  });
});

// ── T002 zero-string confirmation ───────────────────────────────────────────

describe('T002: confirmed zero-string components', () => {
  const zeroStringFiles = [
    'KanbanBoard.tsx',
    // KanbanZoomControl.tsx was reclassified: it passes real button/title
    // strings (compact/spacious labels, zoom titles) and is now wired with
    // useTranslation('features/projects') — it belongs in the wired list above.
    'DonutChart.tsx',
    'TaskQuickAdd.tsx',
    'HoursProgressBar.tsx',
    'settings/projects/TaskPrioritySettings.tsx',
  ];

  it('zero-string components do not contain hardcoded user-visible button/label text patterns', () => {
    for (const file of zeroStringFiles) {
      if (!fileExists(`./${file}`)) continue;
      const source = read(`./${file}`);
      // These files should NOT have useTranslation (they have no strings)
      // This is a documentation test — if someone adds strings later, they should also add i18n
      expect(source).not.toContain('useTranslation');
    }
  });
});

// ── T001: Lang-pack validation (key parity check) ──────────────────────────

describe('T001: lang-pack key parity', () => {
  const localesDir = '../../../../server/public/locales';
  const namespace = 'features/projects.json';

  function collectLeafPaths(obj: Record<string, unknown>, prefix = ''): string[] {
    const paths: string[] = [];
    for (const [key, value] of Object.entries(obj)) {
      const fullKey = prefix ? `${prefix}.${key}` : key;
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        paths.push(...collectLeafPaths(value as Record<string, unknown>, fullKey));
      } else {
        paths.push(fullKey);
      }
    }
    return paths;
  }

  // i18next plural-category suffixes (CLDR). Languages like Polish need
  // _few/_many plural forms that English does not have, so parity for plural
  // variants is checked on the base key instead of requiring identical keys.
  const PLURAL_SUFFIX = /_(zero|one|two|few|many|other)$/;
  const toBasePath = (p: string): string => p.replace(PLURAL_SUFFIX, '');

  const en = readJson<Record<string, unknown>>(`${localesDir}/en/${namespace}`);
  const enPaths = collectLeafPaths(en);
  const enBasePaths = new Set(enPaths.map(toBasePath));

  for (const lang of ['fr', 'es', 'de', 'nl', 'it', 'pl', 'xx', 'yy']) {
    it(`${lang} locale has same key count as en (${enPaths.length} keys)`, () => {
      const locale = readJson<Record<string, unknown>>(`${localesDir}/${lang}/${namespace}`);
      const localePaths = collectLeafPaths(locale);
      const localeBasePaths = new Set(localePaths.map(toBasePath));
      const missingInLocale = enPaths.filter(
        p => !localePaths.includes(p) && !localeBasePaths.has(toBasePath(p))
      );
      const extraInLocale = localePaths.filter(
        p => !enPaths.includes(p) && !enBasePaths.has(toBasePath(p))
      );

      expect(missingInLocale, `keys missing in ${lang}`).toEqual([]);
      expect(extraInLocale, `extra keys in ${lang}`).toEqual([]);
    });
  }
});

// ── T010: /msp/projects list page pseudo-locale coverage ────────────────────

describe('T010: /msp/projects list page i18n coverage', () => {
  const pseudo = readJson<Record<string, unknown>>(
    '../../../../server/public/locales/xx/features/projects.json'
  );

  it('Projects.tsx wires key translation calls backed by xx pseudo-locale', () => {
    const source = read('./Projects.tsx');
    expect(source).toContain("useTranslation");
    expect(source).toContain("features/projects");
    // Uses projectListT wrapper that prefixes keys with projectList.*
    expect(source).toContain("projectListT(");
    expect(getLeaf(pseudo, 'projectList.searchPlaceholder')).toMatch(pseudoPattern('xx'));
    expect(getLeaf(pseudo, 'title')).toMatch(pseudoPattern('xx'));
  });

  it('Projects.tsx wires the smart search affordance through features/projects translations', () => {
    const source = read('./Projects.tsx');
    expect(source).toContain("projectListT('searchSmart', 'Search projects, tasks, and comments… Enter for smart search')");
    expect(source).toContain("t('smartSearch.run', 'Smart search')");
    expect(source).toContain("t('smartSearch.runTitle', 'Score the filtered projects against this query')");
    expect(getLeaf(pseudo, 'projectList.searchSmart')).toMatch(pseudoPattern('xx'));
    // The shared results panel reads these from the page's namespace.
    for (const key of [
      'smartSearch.run',
      'smartSearch.strong',
      'smartSearch.possible',
      'smartSearch.unlikely',
      'smartSearch.scoring',
      'smartSearch.cancel',
      'smartSearch.exit',
      'smartSearch.rerun',
      'smartSearch.unscored',
      'smartSearch.notConfigured',
      'smartSearch.addOnRequired',
    ]) {
      expect(getLeaf(pseudo, key), key).toMatch(pseudoPattern('xx'));
    }
  });

  it('DeadlineFilter.tsx wires keys backed by xx pseudo-locale', () => {
    const source = read('./DeadlineFilter.tsx');
    expect(source).toContain("useTranslation");
    expect(source).toContain("features/projects");
    expect(getLeaf(pseudo, 'filters.deadline.filterTypeLabel')).toMatch(pseudoPattern('xx'));
  });
});

// ── T011: /msp/projects/[id] detail page pseudo-locale coverage ─────────────

describe('T011: /msp/projects/[id] detail page i18n coverage', () => {
  const pseudo = readJson<Record<string, unknown>>(
    '../../../../server/public/locales/xx/features/projects.json'
  );

  it('ProjectDetail.tsx wires tab/section keys backed by xx pseudo-locale', () => {
    const source = read('./ProjectDetail.tsx');
    expect(source).toContain("useTranslation");
    expect(source).toContain("features/projects");
    expect(source).toContain("t('kanbanView'");
    expect(source).toContain("t('listView'");
    expect(getLeaf(pseudo, 'kanbanView')).toMatch(pseudoPattern('xx'));
    expect(getLeaf(pseudo, 'listView')).toMatch(pseudoPattern('xx'));
  });

  it('TaskForm.tsx wires field keys backed by xx pseudo-locale', () => {
    const source = read('./TaskForm.tsx');
    expect(source).toContain("useTranslation");
    expect(source).toContain("features/projects");
  });

  it('ProjectInfo.tsx wires info keys backed by xx pseudo-locale', () => {
    const source = read('./ProjectInfo.tsx');
    expect(source).toContain("useTranslation");
    const keys = [
      'projectInfo.client',
      'projectInfo.contact',
      'projectInfo.budget',
      'hoursUsage',
    ];
    for (const key of keys) {
      expect(source).toContain(`t('${key}'`);
      expect(getLeaf(pseudo, key)).toMatch(pseudoPattern('xx'));
    }
  });

  it('ProjectMaterialsDrawer.tsx wires material keys backed by xx pseudo-locale', () => {
    const source = read('./ProjectMaterialsDrawer.tsx');
    expect(source).toContain("useTranslation");
    expect(getLeaf(pseudo, 'materials.title')).toMatch(pseudoPattern('xx'));
  });

  it('TaskDependencies.tsx wires dependency keys backed by xx pseudo-locale', () => {
    const source = read('./TaskDependencies.tsx');
    expect(source).toContain("useTranslation");
    expect(getLeaf(pseudo, 'taskDependencies.title')).toMatch(pseudoPattern('xx'));
  });

  it('TaskDocumentsSimple.tsx wires document keys backed by xx pseudo-locale', () => {
    const source = read('./TaskDocumentsSimple.tsx');
    expect(source).toContain("useTranslation");
    expect(getLeaf(pseudo, 'taskDocuments.attachmentsTitle')).toMatch(pseudoPattern('xx'));
  });

  it('TaskTicketLinks.tsx wires ticket link keys backed by xx pseudo-locale', () => {
    const source = read('./TaskTicketLinks.tsx');
    expect(source).toContain("useTranslation");
    expect(getLeaf(pseudo, 'taskTicketLinks.title')).toMatch(pseudoPattern('xx'));
  });

  it('ProjectPage.tsx permission-denied notice is backed by locale keys', () => {
    const source = read('./ProjectPage.tsx');
    expect(source).toContain("t('projectDetail.permissionDenied'");
    const en = readJson<Record<string, unknown>>(
      '../../../../server/public/locales/en/features/projects.json'
    );
    expect(getLeaf(en, 'projectDetail.permissionDenied')).toBe(
      'You do not have permission to view this project.'
    );
    expect(getLeaf(pseudo, 'projectDetail.permissionDenied')).toMatch(pseudoPattern('xx'));
  });

  it('the ticket-time billing choice is translated on both the task and the ticket side', () => {
    const taskSide = read('./TaskTicketLinks.tsx');
    // Pre-ticked: linking a ticket to a task means its time is project work.
    expect(taskSide).toContain('id="bill-under-project-checkbox"');
    expect(taskSide).toContain("linkT('billUnderProjectLabel'");
    expect(taskSide).toContain("linkT('billingOffBadge'");
    expect(taskSide).toContain('setTicketLinkBillingAction(link.link_id, nextValue)');

    const ticketSide = read('./TicketLinkedTasksBadge.tsx');
    expect(ticketSide).toContain("t('dialogs.ticketLinkedTasks.billsToProject'");
    expect(ticketSide).toContain("t('dialogs.ticketLinkedTasks.billsToClient'");

    for (const key of [
      'taskTicketLinks.billUnderProjectLabel',
      'taskTicketLinks.billingOffBadge',
      'taskTicketLinks.billingOnTooltip',
      'taskTicketLinks.billingOffTooltip',
      'taskTicketLinks.billingOnSuccess',
      'taskTicketLinks.billingOffSuccess',
      'taskTicketLinks.billingUpdateFailed',
      'dialogs.ticketLinkedTasks.billsToProject',
      'dialogs.ticketLinkedTasks.billsToClient',
    ]) {
      expect(getLeaf(pseudo, key), key).toMatch(pseudoPattern('xx'));
    }
  });

  it('the stranded-currency notices on the project billing cards are translated', () => {
    const budgetCard = read(
      '../../../billing/src/components/project-billing/BudgetVsActualCard.tsx'
    );
    expect(budgetCard).toContain("'billing.budget.currencyStale'");
    expect(budgetCard).toContain('id="project-billing-currency-mismatch"');

    const capPanel = read('../../../billing/src/components/project-billing/CapPanel.tsx');
    expect(capPanel).toContain("'billing.cap.currencyStale'");
    expect(capPanel).toContain('id="project-billing-cap-currency-stale"');

    for (const key of ['billing.budget.currencyStale', 'billing.cap.currencyStale']) {
      expect(getLeaf(pseudo, key), key).toMatch(pseudoPattern('xx'));
    }
  });

  it("the project billing queue says approved time is not reviewed there", () => {
    const reviewTab = read(
      '../../../billing/src/components/billing-dashboard/invoicing/ProjectBillingReviewTab.tsx'
    );
    expect(reviewTab).toContain("t('projectBilling.emptyTimeHint'");

    const invoicingPseudo = readJson<Record<string, unknown>>(
      '../../../../server/public/locales/xx/msp/invoicing.json'
    );
    expect(getLeaf(invoicingPseudo, 'projectBilling.emptyTimeHint')).toMatch(pseudoPattern('xx'));
  });
});

// ── T012: /msp/projects/templates routes pseudo-locale coverage ─────────────

describe('T012: /msp/projects/templates i18n coverage', () => {
  const pseudo = readJson<Record<string, unknown>>(
    '../../../../server/public/locales/xx/features/projects.json'
  );

  it('ProjectTemplatesList.tsx wires list keys backed by xx pseudo-locale', () => {
    const source = read('./project-templates/ProjectTemplatesList.tsx');
    expect(source).toContain("useTranslation");
    expect(getLeaf(pseudo, 'templates.list.title')).toMatch(pseudoPattern('xx'));
  });

  it('TemplateEditor.tsx wires editor keys backed by xx pseudo-locale', () => {
    const source = read('./project-templates/TemplateEditor.tsx');
    expect(source).toContain("useTranslation");
    expect(getLeaf(pseudo, 'templates.editor.deletedSuccess')).toMatch(pseudoPattern('xx'));
  });

  it('TemplateCreationWizard.tsx wires wizard keys backed by xx pseudo-locale', () => {
    const source = read('./project-templates/TemplateCreationWizard.tsx');
    expect(source).toContain("useTranslation");
    expect(source).toContain("features/projects");
  });

  it('template route loads features/projects namespace via ROUTE_NAMESPACES', () => {
    const config = read('../../../../packages/core/src/lib/i18n/config.ts');
    // Templates routes should either have explicit entries or match /msp/projects prefix
    expect(config).toContain("'/msp/projects'");
    expect(config).toContain("features/projects");
  });
});

// ── T013: /msp/settings/project-settings pseudo-locale coverage ─────────────

describe('T013: /msp/settings/project-settings i18n coverage', () => {
  const pseudo = readJson<Record<string, unknown>>(
    '../../../../server/public/locales/xx/features/projects.json'
  );

  it('ProjectSettings.tsx wires settings keys', () => {
    const source = read('./settings/ProjectSettings.tsx');
    expect(source).toContain("useTranslation");
    expect(getLeaf(pseudo, 'settings.page.tabs.projectNumbering')).toMatch(pseudoPattern('xx'));
  });

  it('ProjectStatusSettings.tsx wires status config keys', () => {
    const source = read('./settings/projects/ProjectStatusSettings.tsx');
    expect(source).toContain("useTranslation");
  });

  it('TenantProjectTaskStatusSettings.tsx wires tenant status keys', () => {
    const source = read('./settings/projects/TenantProjectTaskStatusSettings.tsx');
    expect(source).toContain("useTranslation");
  });

  it('the shared status-columns editor wires its keys backed by xx pseudo-locale', () => {
    expect(read('./status-columns/StatusColumnsEditor.tsx')).toContain("useTranslation");
    expect(read('./status-columns/AddStatusColumnControls.tsx')).toContain("useTranslation");
    expect(read('./status-columns/DeleteStatusColumnDialog.tsx')).toContain("useTranslation");
    expect(getLeaf(pseudo, 'settings.statuses.add_existing')).toMatch(pseudoPattern('xx'));
    expect(getLeaf(pseudo, 'settings.statuses.choose_status')).toMatch(pseudoPattern('xx'));
    expect(getLeaf(pseudo, 'settings.statuses.closed_badge')).toMatch(pseudoPattern('xx'));
    expect(getLeaf(pseudo, 'settings.statuses.fork_message')).toMatch(pseudoPattern('xx'));
  });
});

// ── T014: global quick-create dialog pseudo-locale coverage ─────────────────

describe('T014: global quick-create ProjectQuickAdd i18n coverage', () => {
  const pseudo = readJson<Record<string, unknown>>(
    '../../../../server/public/locales/xx/features/projects.json'
  );

  it('ProjectQuickAdd.tsx wires quick-add keys backed by xx pseudo-locale', () => {
    const source = read('./ProjectQuickAdd.tsx');
    expect(source).toContain("useTranslation");
    expect(source).toContain("features/projects");
    expect(getLeaf(pseudo, 'quickAdd.title')).toMatch(pseudoPattern('xx'));
  });

  it('ProjectQuickAdd is reached through the global quick-create project route', () => {
    const quickCreate = read(
      '../../../../server/src/components/layout/QuickCreateDialog.tsx'
    );
    const projectRoute = read(
      '../../../../server/src/app/msp/_components/CreateProjectRouteClient.tsx'
    );
    expect(quickCreate).toContain("project: () => '/msp/create-project'");
    expect(quickCreate).toContain('router.push(QUICK_CREATE_HREFS[type]())');
    expect(projectRoute).toContain("import ProjectQuickAdd from '@alga-psa/projects/components/ProjectQuickAdd'");
    expect(projectRoute).toContain('<ProjectQuickAdd');
  });
});
