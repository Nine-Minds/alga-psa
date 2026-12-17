import { expect, it } from 'vitest';
import { extractTechnicianIdentity, lookupMappedTechnicianUserId } from './technicianUserMapping';

it('requires an explicit mapping for the identity shown in Configure', () => {
  const tech = { technician_email: ' Staff@Example.org ', technician_external_identifier: 'A42', technician_name: 'Jo' };
  expect(extractTechnicianIdentity(tech).key).toBe('staff@example.org');
  expect(lookupMappedTechnicianUserId({ Jo: 'other', A42: 'another' }, tech)).toBeNull();
  expect(lookupMappedTechnicianUserId({ 'staff@example.org': 'active' }, tech)).toBe('active');
  expect(lookupMappedTechnicianUserId({ A42: 'active' }, { ...tech, technician_email: null })).toBe('active');
  expect(lookupMappedTechnicianUserId({}, { technician_name: '__proto__' })).toBeNull();
  expect(lookupMappedTechnicianUserId({}, {})).toBeNull();
});
