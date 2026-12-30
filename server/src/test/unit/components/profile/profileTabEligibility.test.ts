import { describe, expect, it } from 'vitest';
import { CO_MANAGED_SEAT_SURFACE, surfaceAllowsProfileSection } from '@shared/services/productSurfaceKinds';
import {
  getEligibleProfileTabIds,
  isAvatarUploadEligible,
  isOnboardingPreferenceEligible,
  resolveEligibleProfileTab,
} from '@/components/settings/profile/profileTabEligibility';

const seat = { surfaceKind: CO_MANAGED_SEAT_SURFACE, isCalendarTabAvailable: true };
const ordinary = { surfaceKind: null, isCalendarTabAvailable: true };

describe('profile tab eligibility', () => {
  it('omits API Keys from a seat technician', () => {
    const tabs = getEligibleProfileTabIds(seat);
    expect(tabs).not.toContain('api-keys');
    expect(tabs[0]).toBe('profile');
  });

  it.each(['api-keys', 'API Keys', 'unknown', '', null, undefined, 'single-sign-on', 'calendar'])(
    'resolves %s to Profile for a seat technician', (requested) => {
      expect(resolveEligibleProfileTab(requested, seat)).toBe('profile');
    });

  it('keeps a tab the seat may use', () => {
    expect(resolveEligibleProfileTab('notifications', seat)).toBe('notifications');
  });

  it('gives an ordinary user API Keys, and the same link opens it', () => {
    expect(getEligibleProfileTabIds(ordinary)).toContain('api-keys');
    expect(resolveEligibleProfileTab('api-keys', ordinary)).toBe('api-keys');
    expect(resolveEligibleProfileTab('API Keys', ordinary)).toBe('api-keys');
    expect(resolveEligibleProfileTab('unknown', ordinary)).toBe('profile');
  });

  it('closes an unregistered kind rather than opening it', () => {
    expect(surfaceAllowsProfileSection('not_a_kind', 'profile')).toBe(false);
    expect(resolveEligibleProfileTab('security', { surfaceKind: 'not_a_kind', isCalendarTabAvailable: false })).toBe('profile');
  });

  it('hides the onboarding preference from a seat only', () => {
    expect(isOnboardingPreferenceEligible(CO_MANAGED_SEAT_SURFACE)).toBe(false);
    expect(isOnboardingPreferenceEligible(null)).toBe(true);
  });

  it('keeps the avatar upload control from a seat only', () => {
    expect(isAvatarUploadEligible(CO_MANAGED_SEAT_SURFACE)).toBe(false);
    expect(isAvatarUploadEligible(null)).toBe(true);
    expect(isAvatarUploadEligible(undefined)).toBe(true);
  });

  it('hides Calendar in CE and opens it in EE for an ordinary user, through the shared calendar helper', () => {
    const ce = { surfaceKind: null, isCalendarTabAvailable: false };
    expect(getEligibleProfileTabIds(ce)).not.toContain('calendar');
    expect(resolveEligibleProfileTab('calendar', ce)).toBe('profile');
    expect(getEligibleProfileTabIds(ordinary)).toContain('calendar');
    expect(resolveEligibleProfileTab('calendar', ordinary)).toBe('calendar');
    expect(resolveEligibleProfileTab('Single Sign-On', ce)).toBe('single-sign-on');
  });

  it('opens MCP connections only when both the product and the principal allow it', () => {
    const enabled = { ...ordinary, isMcpTabAvailable: true };
    expect(resolveEligibleProfileTab('MCP connections', enabled)).toBe('mcp-connections');
    expect(resolveEligibleProfileTab('mcp-connections', ordinary)).toBe('profile');
    expect(resolveEligibleProfileTab('mcp-connections', { ...seat, isMcpTabAvailable: true })).toBe('profile');
  });

  it('shows Equipment for an ordinary MSP user, hides it in AlgaDesk, and omits it for a co-managed seat', () => {
    expect(getEligibleProfileTabIds(ordinary)).toContain('equipment');
    expect(resolveEligibleProfileTab('equipment', ordinary)).toBe('equipment');
    expect(resolveEligibleProfileTab('Equipment', ordinary)).toBe('equipment');

    const algadesk = { surfaceKind: null, isCalendarTabAvailable: false, isEquipmentTabAvailable: false };
    expect(getEligibleProfileTabIds(algadesk)).not.toContain('equipment');
    expect(resolveEligibleProfileTab('equipment', algadesk)).toBe('profile');

    expect(getEligibleProfileTabIds(seat)).not.toContain('equipment');
    expect(resolveEligibleProfileTab('equipment', seat)).toBe('profile');
  });
});
