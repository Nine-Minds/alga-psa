import { describe, expect, it } from 'vitest';
import { isPermissionEditLocked } from './permissionEditPolicy';

const portalAdmin = { role_name: 'Admin', client: true, msp: false };
const report = { resource: 'service_summary_report', action: 'read', client: true, msp: false };
describe('explicit portal Admin report opt-in', () => {
  it('allows both granting and revoking the opt-in permission', () => {
    expect(isPermissionEditLocked(portalAdmin, report)).toBe(false);
  });
  it('keeps every other Admin grant and the MSP Admin locked', () => {
    expect(isPermissionEditLocked(portalAdmin, { ...report, resource: 'ticket' })).toBe(true);
    expect(isPermissionEditLocked({ ...portalAdmin, client: false, msp: true }, report)).toBe(true);
    expect(isPermissionEditLocked(portalAdmin, undefined)).toBe(true);
  });
});
