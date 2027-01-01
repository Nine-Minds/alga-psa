import { expect, type Locator, type Page } from '@playwright/test';
import { resolvePlaywrightBaseUrl } from '../integration/helpers/playwrightAuthSessionHelper';

export class WorkflowDesignerPage {
  readonly page: Page;
  readonly header: Locator;
  readonly listHeader: Locator;
  readonly workflowsTab: Locator;
  readonly designerTab: Locator;
  readonly workflowListCreateButton: Locator;
  readonly newWorkflowButton: Locator;
  readonly schedulesButton: Locator;
  readonly saveDraftButton: Locator;
  readonly publishButton: Locator;
  readonly nameInput: Locator;
  readonly versionInput: Locator;
  readonly descriptionInput: Locator;
  readonly payloadSchemaSelectButton: Locator;
  readonly payloadSchemaAdvancedToggle: Locator;
  readonly payloadSchemaInput: Locator;
  readonly triggerTypeInput: Locator;
  readonly triggerEventCategoryInput: Locator;
  readonly triggerInput: Locator;
  readonly oneTimeRunAtInput: Locator;
  readonly recurringCronInput: Locator;
  readonly recurringTimezoneInput: Locator;
  readonly paletteSearchInput: Locator;

  // Contract section locators
  readonly contractSection: Locator;
  readonly contractAdvancedToggle: Locator;
  readonly contractModeToggle: Locator;
  readonly schemaPreviewToggle: Locator;
  readonly schemaViewButton: Locator;
  readonly pinToPublishedButton: Locator;
  readonly schemaClearButton: Locator;
  readonly triggerMappingJumpToContract: Locator;
  readonly emptyPipeline: Locator;
  readonly listCreateButton: Locator;
  readonly emptyStateCreateButton: Locator;

  constructor(page: Page) {
    this.page = page;
    this.header = page.getByRole('heading', { name: /Workflow (Editor|Designer|Automation)/ });
    this.listHeader = page.getByRole('heading', { name: 'Workflow editor' });
    this.workflowsTab = page.getByRole('tab', { name: 'Workflows' });
    this.designerTab = page.getByRole('tab', { name: 'Designer' });
    this.workflowListCreateButton = page.locator('#workflow-list-create-btn');
    this.listCreateButton = page.locator('#create-workflow-btn');
    this.emptyStateCreateButton = page.locator('#create-first-workflow-btn');
    this.newWorkflowButton = page.locator('#workflow-designer-create');
    this.schedulesButton = page.locator('#workflow-designer-open-schedules');
    this.saveDraftButton = page.locator('#workflow-designer-save');
    this.publishButton = page.locator('#workflow-designer-publish');
    this.nameInput = page.locator('#workflow-designer-name');
    this.versionInput = page.locator('#workflow-designer-version');
    this.descriptionInput = page.locator('#workflow-designer-description');
    // SearchableSelect renders both a div wrapper and a button with same ID - use the button
    this.payloadSchemaSelectButton = page.locator('#workflow-designer-schema-ref-select[role="combobox"]');
    this.payloadSchemaAdvancedToggle = page.locator('#workflow-designer-schema-advanced');
    this.payloadSchemaInput = page.locator('#workflow-designer-schema');
    this.triggerTypeInput = page.locator('#workflow-designer-trigger-type[role="combobox"]');
    this.triggerEventCategoryInput = page.locator('#workflow-designer-trigger-event-category[role="combobox"]');
    // Trigger is now a SearchableSelect (combobox), use the button with role="combobox"
    this.triggerInput = page.locator('#workflow-designer-trigger-event[role="combobox"]');
    this.oneTimeRunAtInput = page.locator('#workflow-designer-trigger-run-at');
    this.recurringCronInput = page.locator('#workflow-designer-trigger-cron');
    this.recurringTimezoneInput = page.locator('#workflow-designer-trigger-timezone[role="combobox"]');
    this.paletteSearchInput = page.locator('#workflow-designer-search');

    // Contract section locators
    this.contractSection = page.locator('#workflow-designer-contract-section');
    this.contractAdvancedToggle = page.locator('#workflow-designer-contract-advanced-toggle');
    this.contractModeToggle = page.locator('#workflow-designer-contract-mode');
    this.schemaPreviewToggle = page.locator('#workflow-designer-schema-preview-toggle');
    this.schemaViewButton = page.locator('#workflow-designer-schema-view');
    this.pinToPublishedButton = page.locator('#workflow-designer-pin-to-published-contract');
    this.schemaClearButton = page.locator('#workflow-designer-schema-clear');
    this.triggerMappingJumpToContract = page.locator('#workflow-designer-trigger-mapping-jump-to-contract');

    this.emptyPipeline = page.locator('[data-testid="empty-pipeline"]');
  }

  /**
   * Clicks Publish. The first publish of a workflow asks for confirmation (it starts reacting to
   * live events); confirm it when it appears.
   */
  async publish(): Promise<void> {
    await this.publishButton.click();
    const confirmButton = this.page.locator('#workflow-designer-first-publish-dialog-confirm');
    const appeared = await confirmButton
      .waitFor({ state: 'visible', timeout: 1500 })
      .then(() => true)
      .catch(() => false);
    if (appeared) {
      await confirmButton.click();
    }
  }

  async goto(baseUrl?: string): Promise<void> {
    const targetBaseUrl = baseUrl ?? resolvePlaywrightBaseUrl();
    const url = `${targetBaseUrl}/msp/workflow-editor`;

    const startedAt = Date.now();
    let lastError: unknown = null;

    // The Playwright webServer helper sometimes reports "ready" a beat before the dev server
    // stabilizes (especially after a cold boot + heavy DB migrations). Retry on connection errors.
    while (Date.now() - startedAt < 90_000) {
      try {
        await this.page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 });
        await this.waitForLoaded();
        return;
      } catch (error) {
        lastError = error;
        const message = error instanceof Error ? error.message : String(error);
        const isStartupRace =
          message.includes('ERR_CONNECTION_REFUSED') ||
          message.includes('ECONNREFUSED') ||
          message.includes('net::ERR_ABORTED');
        if (!isStartupRace) throw error;
        await this.page.waitForTimeout(1000);
      }
    }

    throw lastError instanceof Error ? lastError : new Error(String(lastError ?? 'Failed to load workflow designer'));
  }

  async waitForLoaded(): Promise<void> {
    await expect.poll(
      async () => {
        if (await this.header.isVisible().catch(() => false)) {
          return true;
        }
        for (const candidate of this.getCreateWorkflowButtonCandidates()) {
          if (await candidate.isVisible()) {
            return true;
          }
        }
        return false;
      },
      { timeout: 30_000 }
    ).toBe(true);
  }

  async waitForReady(): Promise<void> {
    await this.waitForLoaded();
    await expect.poll(
      async () => {
        for (const candidate of this.getCreateWorkflowButtonCandidates()) {
          if (await candidate.isVisible()) {
            return await candidate.isEnabled();
          }
        }
        return false;
      },
      { timeout: 30_000 }
    ).toBe(true);
  }

  async waitForPipelineReady(): Promise<void> {
    // The designer can render a skeleton while `activeDefinition` is null/loading. Steps can't be added until the pipeline is ready.
    const firstStepCard = this.page.locator('[data-testid^="step-card-"]').first();
    await expect(this.emptyPipeline.or(firstStepCard)).toBeVisible({ timeout: 60_000 });
  }

  addButtonFor(stepType: string): Locator {
    return this.page.locator(`[id="workflow-designer-add-${stepType}"]`);
  }

  async clickNewWorkflow(): Promise<void> {
    await this.waitForReady();

    let createButton: Locator | null = null;
    for (const candidate of this.getCreateWorkflowButtonCandidates()) {
      if (await candidate.isVisible()) {
        createButton = candidate;
        break;
      }
    }

    if (!createButton) {
      throw new Error('No workflow creation button is available.');
    }

    await expect(createButton).toBeEnabled({ timeout: 20_000 });
    await createButton.click();
    const nameInputVisible = await this.nameInput
      .isVisible({ timeout: 10_000 })
      .catch(() => false);

    if (!nameInputVisible) {
      const currentUrl = new URL(this.page.url());
      await this.page.goto(`${currentUrl.origin}/msp/workflow-editor/new`, {
        waitUntil: 'domcontentloaded',
        timeout: 30_000,
      });
    }

    await expect(this.nameInput).toBeVisible({ timeout: 30_000 });
    await this.waitForPipelineReady();
    await expect.poll(
      async () => {
        return this.page.locator('[id^="workflow-designer-add-"]').evaluateAll((nodes) => {
          return nodes.some((node) => node.getAttribute('aria-disabled') !== 'true');
        });
      },
      { timeout: 30_000 }
    ).toBe(true);
  }

  private getCreateWorkflowButtonCandidates(): Locator[] {
    return [
      this.newWorkflowButton,
      this.listCreateButton,
      this.workflowListCreateButton,
      this.emptyStateCreateButton,
    ];
  }

  async saveDraft(): Promise<void> {
    const beforeUrl = this.page.url();
    const beforeParams = new URL(beforeUrl).searchParams;
    const hadWorkflowId = Boolean(beforeParams.get('workflowId'));

    await this.saveDraftButton.click();

    // Saving can be slow on a cold dev server; rely on button state/text (EE layout doesn't always render toasts).
    await expect(this.saveDraftButton).toHaveText(/Saving\.\.\./, { timeout: 30_000 });
    await expect(this.saveDraftButton).toHaveText(/Save draft/, { timeout: 90_000 });
    await expect(this.saveDraftButton).toBeEnabled({ timeout: 90_000 });

    // New workflow creation should route from /new to the specific workflow path.
    if (!hadWorkflowId) {
      await expect(this.page).toHaveURL(/\/msp\/workflow-editor\/[0-9a-fA-F-]{36}/, { timeout: 90_000 });
    }
  }

  async clickSaveDraft(): Promise<void> {
    await this.saveDraft();
  }

  async setName(value: string): Promise<void> {
    await this.nameInput.fill(value);
  }

  async selectPayloadSchemaRef(schemaRef: string): Promise<void> {
    await expect(this.payloadSchemaSelectButton).toBeVisible({ timeout: 60_000 });
    await this.payloadSchemaSelectButton.click();
    const option = this.page.getByRole('option', {
      name: new RegExp(schemaRef.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    }).first();
    const optionVisible = await option
      .isVisible({ timeout: 5_000 })
      .catch(() => false);

    if (!optionVisible) {
      const searchInput = this.page
        .locator('#workflow-designer-schema-ref-select-search')
        .or(this.page.getByPlaceholder(/search select schema/i));
      const searchInputVisible = await searchInput
        .first()
        .isVisible({ timeout: 5_000 })
        .catch(() => false);

      if (searchInputVisible) {
        await searchInput.first().fill(schemaRef);
      } else {
        const expandedCombobox = this.page.locator('[role="combobox"][aria-expanded="true"]').last();
        await expect(expandedCombobox).toBeVisible({ timeout: 30_000 });
        await expandedCombobox.focus();
        await this.page.keyboard.type(schemaRef);
      }
    }

    await expect(option).toBeVisible({ timeout: 30_000 });
    await option.click();
  }

  async setPayloadSchemaRefAdvanced(schemaRef: string): Promise<void> {
    await this.setContractModePinned();
    if (!(await this.payloadSchemaInput.isVisible())) {
      await this.payloadSchemaAdvancedToggle.click();
    }
    await expect(this.payloadSchemaInput).toBeVisible({ timeout: 10_000 });
    await this.payloadSchemaInput.fill(schemaRef);
  }

  async searchPalette(value: string): Promise<void> {
    await this.paletteSearchInput.fill(value);
  }

  async selectWorkflowByName(name: string): Promise<void> {
    const workflowLink = this.page.getByRole('link', { name, exact: true });
    await expect(workflowLink.first()).toBeVisible({ timeout: 30_000 });
    await workflowLink.first().click();

    await expect(this.page).toHaveURL(/\/msp\/workflow-editor\/[0-9a-fA-F-]{36}/, { timeout: 60_000 });
    await expect(this.nameInput).toHaveValue(name, { timeout: 60_000 });
  }

  async waitForWorkflowInList(name: string): Promise<void> {
    const workflowLink = this.page.getByRole('link', { name, exact: true });
    await expect(workflowLink.first()).toBeVisible({ timeout: 30_000 });
  }

  async selectStepById(stepId: string): Promise<void> {
    await this.stepSelectButton(stepId).click();
  }

  async getFirstStepId(): Promise<string> {
    const stepSelect = this.page.locator('[id^="workflow-step-select-"]').first();
    await expect(stepSelect).toBeVisible({ timeout: 10_000 });
    const id = await stepSelect.getAttribute('id');
    if (!id) {
      throw new Error('Missing step select id');
    }
    return id.replace('workflow-step-select-', '');
  }

  stepSelectButton(stepId: string): Locator {
    return this.page.locator(`#workflow-step-select-${stepId}`);
  }

  stepDeleteButton(stepId: string): Locator {
    return this.page.locator(`#workflow-step-delete-${stepId}`);
  }

  stepDuplicateButton(stepId: string): Locator {
    return this.page.locator(`#workflow-step-duplicate-${stepId}`);
  }

  dropStepsHereText(): Locator {
    // Kept for backward compatibility with older pipeline UI, but prefer `emptyPipeline`.
    return this.page.getByText('Drop steps here');
  }

  // Trigger event helpers
  async selectTriggerType(triggerType: 'No trigger' | 'Event'): Promise<void> {
    await expect(this.triggerTypeInput).toBeVisible({ timeout: 60_000 });
    await this.triggerTypeInput.click();
    await this.page.getByRole('option', { name: triggerType, exact: true }).click();
  }

  private inferTriggerEventCategory(eventName: string): string | null {
    if (eventName.startsWith('TICKET_')) return 'Tickets';
    if (eventName.startsWith('PROJECT_')) return 'Projects';
    if (eventName.includes('EMAIL')) return 'Email Processing';
    if (eventName === 'CUSTOM_EVENT' || eventName.startsWith('CUSTOM_')) return 'Testing';
    if (eventName.startsWith('INVOICE_') || eventName.startsWith('PAYMENT_')) return 'Billing';
    return null;
  }

  async selectTriggerEvent(eventName: string, eventCategory?: string): Promise<void> {
    const triggerVisible = await this.triggerInput
      .isVisible({ timeout: 5_000 })
      .catch(() => false);
    const triggerEnabled = triggerVisible
      ? await this.triggerInput.isEnabled().catch(() => false)
      : false;

    if (!triggerVisible || !triggerEnabled) {
      await this.selectTriggerType('Event');
    }

    if (!(await this.triggerInput.isEnabled().catch(() => false))) {
      const categoryName = eventCategory ?? this.inferTriggerEventCategory(eventName);
      if (!categoryName) {
        throw new Error(`Trigger event "${eventName}" requires an explicit event category in the Playwright helper.`);
      }

      await expect(this.triggerEventCategoryInput).toBeVisible({ timeout: 60_000 });
      await this.triggerEventCategoryInput.click();
      await this.page.getByRole('option', { name: new RegExp(`^${categoryName}$`, 'i') }).click();
    }

    await expect(this.triggerInput).toBeVisible({ timeout: 60_000 });
    await expect(this.triggerInput).toBeEnabled({ timeout: 60_000 });
    await this.triggerInput.click();
    const searchInput = this.page.locator('#workflow-designer-trigger-event-search');
    if (await searchInput.isVisible()) {
      await searchInput.fill(eventName);
    }
    await this.page.getByRole('option', { name: new RegExp(eventName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i') }).first().click();
  }

  async clearTriggerEvent(): Promise<void> {
    await this.selectTriggerType('No trigger');
  }

  async setOneTimeRunAt(localDateTimeValue: string): Promise<void> {
    await expect(this.oneTimeRunAtInput).toBeVisible({ timeout: 30_000 });
    await this.oneTimeRunAtInput.fill(localDateTimeValue);
  }

  async setRecurringCron(cron: string): Promise<void> {
    await expect(this.recurringCronInput).toBeVisible({ timeout: 30_000 });
    await this.recurringCronInput.fill(cron);
  }

  async selectRecurringTimezone(timezone: string): Promise<void> {
    await expect(this.recurringTimezoneInput).toBeVisible({ timeout: 30_000 });
    await this.recurringTimezoneInput.click();
    const searchInput = this.page.locator('#workflow-designer-trigger-timezone-search');
    if (await searchInput.isVisible()) {
      await searchInput.fill(timezone);
    }
    await this.page.getByRole('option', { name: timezone, exact: true }).click();
  }

  // Contract mode helpers
  async ensureContractAdvancedOpen(): Promise<void> {
    await expect(this.contractAdvancedToggle).toBeVisible({ timeout: 30_000 });
    const toggleText = (await this.contractAdvancedToggle.textContent()) ?? '';
    if (!toggleText.toLowerCase().includes('hide advanced')) {
      await this.contractAdvancedToggle.click();
    }
    await expect(this.contractModeToggle).toBeVisible({ timeout: 30_000 });
  }

  async isContractModeInferred(): Promise<boolean> {
    await this.ensureContractAdvancedOpen();
    const checked = await this.contractModeToggle.getAttribute('aria-checked');
    return checked !== 'true';
  }

  async isContractModePinned(): Promise<boolean> {
    await this.ensureContractAdvancedOpen();
    const checked = await this.contractModeToggle.getAttribute('aria-checked');
    return checked === 'true';
  }

  async setContractModePinned(): Promise<void> {
    await this.ensureContractAdvancedOpen();
    await expect(this.contractModeToggle).toBeVisible({ timeout: 30_000 });
    const isInferred = await this.isContractModeInferred();
    if (isInferred) {
      await this.contractModeToggle.click();
      await expect(this.contractModeToggle).toHaveAttribute('aria-checked', 'true', { timeout: 10_000 });
    }
  }

  async setContractModeInferred(): Promise<void> {
    await this.ensureContractAdvancedOpen();
    const isPinned = await this.isContractModePinned();
    if (isPinned) {
      await this.contractModeToggle.click();
      await expect(this.contractModeToggle).toHaveAttribute('aria-checked', 'false', { timeout: 10_000 });
    }
  }

  async getEffectiveSchemaRef(): Promise<string | null> {
    const inferredIndicator = this.page.locator('#workflow-designer-contract-section .font-identifier');
    if (await inferredIndicator.count() > 0) {
      return await inferredIndicator.first().textContent();
    }
    return null;
  }

  contractSectionLabel(): Locator {
    return this.page.locator('#workflow-designer-contract-section').getByText('Workflow input data');
  }

  inferredModeIndicator(): Locator {
    return this.page.locator('#workflow-designer-contract-section').getByText('Auto-selected from trigger');
  }

  effectiveBadge(): Locator {
    return this.page.locator('#workflow-designer-contract-section').getByText('Auto', { exact: true });
  }

  contractSchemaPreviewLabel(): Locator {
    return this.page.locator('#workflow-designer-contract-section').getByText('Available fields preview');
  }

  unknownSchemaWarning(): Locator {
    return this.page.locator('#workflow-designer-contract-section').getByText(/Unknown schema ref/);
  }

  inferenceErrorMessage(): Locator {
    return this.page.locator('#workflow-designer-contract-section').getByText(/No schema is available for|could not load schema information/i);
  }

  contractDiffersWarning(): Locator {
    return this.page.locator('#workflow-designer-contract-section').getByText('Draft contract differs from published');
  }

  contractSectionSkeleton(): Locator {
    return this.page.locator('#workflow-designer-contract-section .animate-pulse, #workflow-designer-contract-section [class*="skeleton"]');
  }
}
