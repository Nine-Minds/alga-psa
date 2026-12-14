import { describe, expect, it } from 'vitest';
import { TICKET_ORIGINS } from '@alga-psa/types';
import {
  AUTOMATED_OR_MONITORING_TICKET_SOURCES,
  isAutomatedOrMonitoringTicket,
} from '../ticketSourceClassification';

describe('isAutomatedOrMonitoringTicket (F007 / T002)', () => {
  describe('RMM and monitoring alert sources', () => {
    const knownRmmAndMonitoringSources = [
      'ninjaone',
      'tacticalrmm',
      'datto',
      'levelio',
      'huntress',
      'xcitium',
      'tanium',
      'unifi',
      'connectwise_automate',
      'rmm',
      'rmm_alert',
      'rmm-alert',
      'rmm_alerts',
      'rmm-alerts',
      'monitoring',
      'alert',
      'alerts',
      'nagios',
      'zabbix',
      'prometheus',
      'datadog',
      'pagerduty',
      'auvik',
      'kaseya',
    ];

    it.each(knownRmmAndMonitoringSources)(
      'returns true for automated/monitoring source "%s"',
      (source) => {
        expect(AUTOMATED_OR_MONITORING_TICKET_SOURCES.has(source)).toBe(true);
        expect(isAutomatedOrMonitoringTicket({ source })).toBe(true);
      }
    );

    it('matches source tokens case-insensitively with surrounding whitespace', () => {
      expect(isAutomatedOrMonitoringTicket({ source: '  NinjaOne  ' })).toBe(true);
      expect(isAutomatedOrMonitoringTicket({ source: 'HUNTRESS' })).toBe(true);
      expect(isAutomatedOrMonitoringTicket({ source: '\tConnectWise_Automate\n' })).toBe(true);
      expect(isAutomatedOrMonitoringTicket({ source: '  DataDog ' })).toBe(true);
    });
  });

  describe('recurring ticket origin', () => {
    it('returns true when ticket_origin or ticketOrigin is recurring', () => {
      expect(
        isAutomatedOrMonitoringTicket({ ticket_origin: TICKET_ORIGINS.RECURRING })
      ).toBe(true);
      expect(
        isAutomatedOrMonitoringTicket({ ticketOrigin: TICKET_ORIGINS.RECURRING })
      ).toBe(true);
      expect(
        isAutomatedOrMonitoringTicket({ ticket_origin: '  RECURRING  ' })
      ).toBe(true);
      expect(
        isAutomatedOrMonitoringTicket({ ticketOrigin: 'Recurring' })
      ).toBe(true);
    });
  });

  describe('automated inbound email metadata', () => {
    it('returns true when email_metadata or emailMetadata has automated.isAutomated === true (object)', () => {
      expect(
        isAutomatedOrMonitoringTicket({
          ticket_origin: TICKET_ORIGINS.INBOUND_EMAIL,
          email_metadata: {
            messageId: '<auto-1@example.com>',
            automated: {
              isAutomated: true,
              reason: 'auto-submitted',
              detail: 'auto-generated',
            },
          },
        })
      ).toBe(true);

      expect(
        isAutomatedOrMonitoringTicket({
          ticketOrigin: TICKET_ORIGINS.INBOUND_EMAIL,
          emailMetadata: {
            automated: {
              isAutomated: true,
              reason: 'list-header',
              detail: 'list-id: <alerts.example.com>',
            },
          },
        })
      ).toBe(true);
    });

    it('returns true when email_metadata or emailMetadata is a JSON string with automated.isAutomated === true', () => {
      const serialized = JSON.stringify({
        automated: {
          isAutomated: true,
          reason: 'precedence-bulk',
          detail: 'bulk',
        },
      });

      expect(isAutomatedOrMonitoringTicket({ email_metadata: serialized })).toBe(true);
      expect(isAutomatedOrMonitoringTicket({ emailMetadata: `  ${serialized}  ` })).toBe(true);
    });
  });

  describe('genuine customer and technician tickets', () => {
    it('returns false for customer inbound email without automated.isAutomated === true', () => {
      expect(
        isAutomatedOrMonitoringTicket({
          source: 'email',
          ticket_origin: TICKET_ORIGINS.INBOUND_EMAIL,
          email_metadata: {
            messageId: '<human-1@customer.com>',
            automated: { isAutomated: false, reason: null, detail: null },
          },
        })
      ).toBe(false);

      expect(
        isAutomatedOrMonitoringTicket({
          ticket_origin: TICKET_ORIGINS.INBOUND_EMAIL,
          email_metadata: { messageId: '<human-2@customer.com>' },
        })
      ).toBe(false);

      expect(
        isAutomatedOrMonitoringTicket({
          ticketOrigin: TICKET_ORIGINS.INBOUND_EMAIL,
          emailMetadata: JSON.stringify({
            automated: { isAutomated: false, reason: null, detail: null },
          }),
        })
      ).toBe(false);
    });

    it.each([
      { label: 'client_portal origin', ticket: { ticket_origin: TICKET_ORIGINS.CLIENT_PORTAL } },
      { label: 'internal origin', ticket: { ticket_origin: TICKET_ORIGINS.INTERNAL } },
      { label: 'manual source', ticket: { source: 'manual', ticket_origin: TICKET_ORIGINS.INTERNAL } },
      { label: 'web_app source', ticket: { source: 'web_app', ticket_origin: TICKET_ORIGINS.INTERNAL } },
      { label: 'plain api origin', ticket: { source: 'api', ticket_origin: TICKET_ORIGINS.API } },
      { label: 'crm integration api ticket', ticket: { source: 'hubspot', ticket_origin: TICKET_ORIGINS.API } },
    ])('returns false for genuine ticket: $label', ({ ticket }) => {
      expect(isAutomatedOrMonitoringTicket(ticket)).toBe(false);
    });

    it('uses exact token matching rather than loose substrings on source', () => {
      expect(isAutomatedOrMonitoringTicket({ source: 'customer_monitoring_request' })).toBe(false);
      expect(isAutomatedOrMonitoringTicket({ source: 'alert_feedback' })).toBe(false);
      expect(isAutomatedOrMonitoringTicket({ source: 'rmm_onboarding' })).toBe(false);
      expect(isAutomatedOrMonitoringTicket({ source: 'ninjaone_support_question' })).toBe(false);
    });

    it('returns false safely for null, undefined, empty, non-boolean flags, and malformed JSON metadata', () => {
      expect(isAutomatedOrMonitoringTicket(null)).toBe(false);
      expect(isAutomatedOrMonitoringTicket(undefined)).toBe(false);
      expect(isAutomatedOrMonitoringTicket({})).toBe(false);
      expect(
        isAutomatedOrMonitoringTicket({
          source: null,
          ticket_origin: null,
          ticketOrigin: undefined,
          email_metadata: null,
          emailMetadata: undefined,
        })
      ).toBe(false);
      expect(
        isAutomatedOrMonitoringTicket({ email_metadata: '{not-valid-json' })
      ).toBe(false);
      expect(
        isAutomatedOrMonitoringTicket({ emailMetadata: '   ' })
      ).toBe(false);
      expect(
        isAutomatedOrMonitoringTicket({ email_metadata: '["array", "not", "object"]' })
      ).toBe(false);
      expect(
        isAutomatedOrMonitoringTicket({
          email_metadata: { automated: { isAutomated: 'true' } },
        })
      ).toBe(false);
      expect(
        isAutomatedOrMonitoringTicket({
          email_metadata: { automated: { isAutomated: 1 } },
        })
      ).toBe(false);
      expect(
        isAutomatedOrMonitoringTicket({ email_metadata: 42 })
      ).toBe(false);
    });
  });
});
