import Link from 'next/link';
import { Button } from '@alga-psa/ui/components/Button';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { getServerTranslation } from '@alga-psa/ui/lib/i18n/serverOnly';
import { PublicPage } from '@alga-psa/ui/components/PublicPage';

export default async function VerifyPage() {
  const { t } = await getServerTranslation(undefined, 'common');

  return (
    <PublicPage>
      <div className="space-y-block">
        <div>
          <h2 className="text-center text-3xl font-bold tracking-tight">
            {t('auth.verify.title', { defaultValue: 'Email verification no longer available' })}
          </h2>
          <p className="mt-title text-center text-gray-600">
            {t('auth.verify.selfRegistrationRemoved', {
              defaultValue:
                'Self-registration via email domain is no longer supported for security reasons.',
            })}
          </p>
          <p className="mt-block text-center text-gray-600">
            {t('auth.verify.existingContactsOnly', {
              defaultValue:
                'Registration is now only available for existing contacts. Please contact your administrator to be added as a contact first.',
            })}
          </p>
        </div>
        <Alert>
          <AlertDescription>
            {t('auth.verify.registerFromSignIn', {
              defaultValue:
                'If you are an existing contact, you can register directly from the sign-in page using your contact email address.',
            })}
          </AlertDescription>
        </Alert>
        <div className="text-center">
          <Link href="/auth/msp/signin">
            <Button
              id="return-to-signin-button"
              variant="outline"
              className="mt-block"
            >
              {t('auth.verify.returnToSignIn', { defaultValue: 'Return to sign in' })}
            </Button>
          </Link>
        </div>
      </div>
    </PublicPage>
  );
}
