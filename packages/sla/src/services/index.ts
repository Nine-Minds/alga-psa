/**
 * @alga-psa/sla - Services
 *
 * Core SLA services for timer management, business hours calculations,
 * and pause handling.
 */

// Business hours calculation utilities
export {
  isWithinBusinessHours,
  getNextBusinessHoursStart,
  calculateElapsedBusinessMinutes,
  calculateDeadline,
  getRemainingBusinessMinutes,
  formatRemainingTime,
  segmentSpanByBusinessHours,
  type BusinessTimeResult,
  type BusinessHourSegment,
  type BusinessHoursScheduleInput
} from './businessHoursCalculator';

// Main SLA lifecycle service
export {
  startSlaForTicket,
  recordFirstResponse,
  recordResolution,
  getSlaStatus,
  handlePriorityChange,
  handlePolicyChange,
  type StartSlaResult,
  type RecordSlaEventResult
} from './slaService';

// Backend actions returned by the SLA write functions; dispatch after commit
export {
  dispatchSlaBackendActions,
  type SlaBackendAction
} from './slaBackendActions';

// SLA correction records: append-only, written in the ticket update transaction, once per operation
export {
  recordSlaCorrection,
  readSlaCorrections,
  SlaCorrectionOperationConflictError,
  SLA_CORRECTION_EVENT_TYPE,
  SLA_CORRECTION_PHASES,
  type RecordSlaCorrectionInput,
  type RecordSlaCorrectionResult,
  type SlaCorrectionRecord,
  type SlaCorrectionPhase,
  type SlaCorrectionValues
} from '@alga-psa/shared/lib/sla/slaCorrections';

// Per-ticket SLA write serialization
export { acquireTicketSlaLock } from './slaLock';

// SLA pause/resume service
export {
  pauseSla,
  resumeSla,
  handleStatusChange,
  handleResponseStateChange,
  shouldSlaBePaused,
  syncPauseState,
  getPauseStats,
  type PauseResult
} from './slaPauseService';

// Answers `reevaluateSlaPause` for packages that contribute a pause condition (registers on load)
export { reevaluateSlaPauseState } from './slaPauseReevaluation';

// SLA notification service
export {
  sendSlaNotification,
  sendSlaResponseMetNotification,
  sendSlaResolutionMetNotification,
  checkAndSendThresholdNotifications,
  findCrossedThresholds,
  type SlaNotificationContext,
  type NotificationResult
} from './slaNotificationService';

// ITIL SLA auto-configuration service
export {
  createItilStandardSlaPolicy,
  assignSlaPolicyToBoard,
  configureItilSlaForBoard,
  type CreateItilSlaPolicyResult
} from './itilSlaService';

// Escalation service
export {
  escalateTicket,
  ensureEscalationManagerOnTicket,
  getEscalationManagerForTicket,
  checkEscalationNeeded,
  type EscalationResult,
  type EscalationManagerTicketResourceResult
} from './escalationService';

// SLA backend interface and factory
export type { ISlaBackend } from './backends';
export { SlaBackendFactory, PgBossSlaBackend } from './backends';
