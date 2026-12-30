import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const repoRoot = path.resolve(__dirname, '../../../../../..');
const localesRoot = path.resolve(repoRoot, 'server/public/locales');

const REQUIRED_DIAGNOSTICS_KEYS = [
  'title',
  'description',
  'run',
  'running',
  'sendTest',
  'sending',
  'disabled',
  'completedAt',
  'lastSuccess',
  'lastFailure',
  'noneRecorded',
  'recommendations',
  'status.pass',
  'status.warn',
  'status.fail',
  'status.skip',
  'errors.run',
  'errors.testMessage',
  'steps.integrationStatus',
  'steps.capabilities',
  'steps.microsoftProfile',
  'steps.recordingPermissions',
  'steps.packageMetadata',
  'steps.botConnector',
  'steps.userLinkage',
  'steps.conversationReference',
  'steps.recentDeliveryHealth',
  'recommendation.activate',
  'recommendation.capabilities',
  'recommendation.profile',
  'recommendation.activeProfile',
  'recommendation.profileCredentials',
  'recommendation.meetingOrganizer',
  'recommendation.meetingOrganizerObjectId',
  'recommendation.package',
  'recommendation.baseUrl',
  'recommendation.botEnv',
  'recommendation.botProfile',
  'recommendation.botProfileManifest',
  'recommendation.userLinkage',
  'recommendation.conversationReference',
  'recommendation.deliveryFailure',
] as const;

const TEST_RESULT_REASON_KEYS = [
  'sent',
  'failed',
  'integrationInactive',
  'capabilityDisabled',
  'botNotConfigured',
  'missingUserLinkage',
  'missingConversationReference',
  'skipped',
] as const;

const REQUIRED_MEETINGS_KEYS = [
  'title',
  'description',
  'organizer.label',
  'organizer.placeholder',
  'organizer.help',
  'organizer.resolved',
  'sendMeetingInvites.label',
  'sendMeetingInvites.description',
  'downloadRecordings.label',
  'downloadRecordings.description',
  'exposeRecordingsInPortal.label',
  'exposeRecordingsInPortal.description',
] as const;

const REQUIRED_CHANNEL_SETTINGS_AND_DIAGNOSTICS_KEYS = [
  'notifications.newTicket.label',
  'notifications.newTicket.description',
  'actions.changeStatus.label',
  'actions.changeStatus.description',
  'capabilities.channelBot.description',
  'deliveryLog.category.new_ticket',
  'wizard.validate.channelDiscoveryTitle',
  'diagnostics.channelReadiness.title',
  'diagnostics.channelReadiness.description',
  'diagnostics.channelReadiness.check',
  'diagnostics.channelReadiness.checking',
  'diagnostics.channelReadiness.error',
  'diagnostics.channelReadiness.channelBotEnabled',
  'diagnostics.channelReadiness.channelBotDisabled',
  'diagnostics.channelReadiness.installedChannels',
  'diagnostics.channelReadiness.noInstalledChannels',
  'diagnostics.channelReadiness.permissionsTitle',
  'diagnostics.channelReadiness.remediationTitle',
  'diagnostics.channelTest.loadChannels',
  'diagnostics.channelTest.refreshChannels',
  'diagnostics.channelTest.loadingChannels',
  'diagnostics.channelTest.channelLabel',
  'diagnostics.channelTest.channelPlaceholder',
  'diagnostics.channelTest.unnamedChannel',
  'diagnostics.channelTest.sendButton',
  'diagnostics.channelTest.sending',
  'diagnostics.channelTest.botInstalledBadge',
  'diagnostics.channelTest.notInstalledBadge',
  'diagnostics.channelTest.notInstalledHint',
  'diagnostics.channelTest.empty',
  'diagnostics.channelTest.errors.loadChannels',
  'diagnostics.channelTest.errors.sendCard',
  'diagnostics.channelTest.result.sent',
  'diagnostics.channelTest.result.sentToChannel',
  'diagnostics.channelTest.result.failed',
  'diagnostics.channelTest.result.integrationInactive',
  'diagnostics.channelTest.result.capabilityDisabled',
  'diagnostics.channelTest.result.missingChannelId',
  'diagnostics.channelTest.result.duplicateDelivery',
  'diagnostics.channelTest.result.eeUnavailable',
  'diagnostics.channelTest.result.skipped',
] as const;

function readJson(filePath: string): unknown {
  return JSON.parse(fs.readFileSync(filePath, 'utf8')) as unknown;
}

function getPathValue(source: unknown, dottedPath: string): unknown {
  return dottedPath.split('.').reduce<unknown>((current, segment) => {
    if (!current || typeof current !== 'object' || !(segment in current)) {
      return undefined;
    }
    return (current as Record<string, unknown>)[segment];
  }, source);
}

function listIntegrationLocaleFiles(): string[] {
  return fs.readdirSync(localesRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => path.resolve(localesRoot, entry.name, 'msp/integrations.json'))
    .filter((filePath) => fs.existsSync(filePath));
}

describe('TeamsIntegrationSettings diagnostics i18n coverage', () => {
  it('defines all diagnostics keys in every integrations locale file', () => {
    const localeFiles = listIntegrationLocaleFiles();
    expect(localeFiles.length).toBeGreaterThan(0);

    for (const filePath of localeFiles) {
      const locale = readJson(filePath);

      for (const key of REQUIRED_DIAGNOSTICS_KEYS) {
        const value = getPathValue(locale, `integrations.teams.settings.diagnostics.${key}`);
        expect(value, `${filePath} is missing diagnostics.${key}`).toEqual(expect.any(String));
        expect(value).not.toBe(`integrations.teams.settings.diagnostics.${key}`);
      }
    }
  });

  it('defines every test-message skip/fail reason key', () => {
    for (const filePath of listIntegrationLocaleFiles()) {
      const locale = readJson(filePath);

      for (const key of TEST_RESULT_REASON_KEYS) {
        const value = getPathValue(locale, `integrations.teams.settings.diagnostics.test.${key}`);
        expect(value, `${filePath} is missing diagnostics.test.${key}`).toEqual(expect.any(String));
        expect(value).not.toBe(`integrations.teams.settings.diagnostics.test.${key}`);
      }
    }
  });

  it('defines all online-meetings keys in every integrations locale file', () => {
    const localeFiles = listIntegrationLocaleFiles();
    expect(localeFiles.length).toBeGreaterThan(0);

    for (const filePath of localeFiles) {
      const locale = readJson(filePath);

      for (const key of REQUIRED_MEETINGS_KEYS) {
        const value = getPathValue(locale, `integrations.teams.settings.meetings.${key}`);
        expect(value, `${filePath} is missing meetings.${key}`).toEqual(expect.any(String));
        expect(value).not.toBe(`integrations.teams.settings.meetings.${key}`);
      }
    }
  });

  it('defines all channel settings, channel readiness, and test ticket card keys in every integrations locale file', () => {
    const localeFiles = listIntegrationLocaleFiles();
    expect(localeFiles.length).toBeGreaterThanOrEqual(11);

    for (const filePath of localeFiles) {
      const locale = readJson(filePath);

      for (const key of REQUIRED_CHANNEL_SETTINGS_AND_DIAGNOSTICS_KEYS) {
        const value = getPathValue(locale, `integrations.teams.settings.${key}`);
        expect(value, `${filePath} is missing settings.${key}`).toEqual(expect.any(String));
        expect((value as string).length, `${filePath} has empty settings.${key}`).toBeGreaterThan(0);
        expect(value).not.toBe(`integrations.teams.settings.${key}`);
      }
    }
  });
});
