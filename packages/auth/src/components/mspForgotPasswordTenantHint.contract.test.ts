import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// Source-level contract for the MSP tenant hint (T008): the scoped sign-in
// links to the scoped forgot-password page, which hands the slug to
// recoverPassword. Resolution itself is covered by the subject-module tests and
// the DB-backed integration suite.
const read = (rel: string) => readFileSync(path.resolve(__dirname, rel), 'utf8');

describe('MSP forgot-password tenant hint', () => {
  it('scoped sign-in links to /auth/msp/forgot-password?tenant=<slug>; unscoped stays bare', () => {
    const source = read('./MspLoginForm.tsx');
    expect(source).toContain('`/auth/msp/forgot-password?tenant=${encodeURIComponent(tenantSlug)}`');
    expect(source).toContain(": '/auth/msp/forgot-password'");
  });

  it('the forgot-password page reads ?tenant and passes it as the tenantSlug hint', () => {
    const source = read('../../../../server/src/app/auth/msp/forgot-password/page.tsx');
    expect(source).toContain("useSearchParams().get('tenant')");
    expect(source).toContain("recoverPassword(formData.email, 'msp', { tenantSlug })");
  });

  it('every in-repo caller passes hints through the options form', () => {
    expect(read('../../../../server/src/app/auth/client-portal/forgot-password/ClientPortalForgotPassword.tsx'))
      .toContain("recoverPassword(formData.email, 'client', { portalDomain })");
    expect(read('../../../../server/src/app/auth/check-email/CheckEmailClient.tsx'))
      .toContain("portal === 'client' ? { portalDomain } : { tenantSlug }");
  });

  it('a limited result keeps the requester on the form with an Alert: no sent toast, no navigation', () => {
    for (const [file, key] of [
      ['../../../../server/src/app/auth/msp/forgot-password/page.tsx', 'forgotPassword.rateLimited'],
      ['../../../../server/src/app/auth/client-portal/forgot-password/ClientPortalForgotPassword.tsx', 'auth.forgotPasswordPage.rateLimited'],
    ] as const) {
      const source = read(file);
      const limitedBranch = source.indexOf("result.status === 'rate_limited'");
      expect(limitedBranch).toBeGreaterThan(-1);
      // The early return sits before the success toast and the router.push.
      expect(source.indexOf('return;', limitedBranch)).toBeLessThan(source.indexOf('toast.success'));
      expect(source.indexOf('return;', limitedBranch)).toBeLessThan(source.indexOf('router.push'));
      expect(source).toContain('<Alert variant="destructive"');
      expect(source).toContain(key);
    }
  });

  it('"Request Another Link" shows a non-success toast with the wait and no "Email sent!" toast when limited', () => {
    const source = read('../../../../server/src/app/auth/check-email/CheckEmailClient.tsx');
    const limitedBranch = source.indexOf("result.status === 'rate_limited'");
    expect(limitedBranch).toBeGreaterThan(-1);
    expect(source.indexOf('toast.error', limitedBranch)).toBeLessThan(source.indexOf('toast.success'));
    expect(source.indexOf('return;', limitedBranch)).toBeLessThan(source.indexOf('toast.success'));
    expect(source).toContain('auth.checkEmail.rateLimited');
  });

  it('"Find my organization" surfaces (MSP sign-in offer, client discovery) show the limited message instead of the sent text', () => {
    const msp = read('./MspLoginForm.tsx');
    expect(msp).toContain("result?.status === 'rate_limited'");
    expect(msp).toContain('signIn.tenantRequired.rateLimited');
    const client = read('../../../client-portal/src/components/auth/ClientPortalTenantDiscovery.tsx');
    const limitedBranch = client.indexOf("result.status === 'rate_limited'");
    expect(limitedBranch).toBeGreaterThan(-1);
    expect(limitedBranch).toBeLessThan(client.indexOf('setIsSubmitted(true)'));
    expect(client).toContain('auth.tenantDiscovery.rateLimited');
  });

  it('no reset path looks a user up with the unscoped first() lookup', () => {
    for (const file of ['../actions/useRegister.tsx', '../lib/passwordReset/resolveResetSubjects.ts', '../lib/passwordReset/resolveResetSubjectFromToken.ts']) {
      expect(read(file)).not.toContain('findUserByEmailAndType');
    }
  });
});
