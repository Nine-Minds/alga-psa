'use client';

/* eslint-disable custom-rules/no-feature-to-feature-imports -- Client portal password settings intentionally call user feature actions for self-service credential management. */

import React, { useState, useEffect } from 'react';
import { Card, CardContent, CardHeader, CardTitle } from '@alga-psa/ui/components/Card';
import { Input } from '@alga-psa/ui/components/Input';
import { Label } from '@alga-psa/ui/components/Label';
import { Button } from '@alga-psa/ui/components/Button';
import { Eye, EyeOff } from 'lucide-react';
import { changeOwnPassword, checkPasswordResetStatus } from '@alga-psa/users/actions/user-actions/userActions';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { PasswordResetWarning } from '@alga-psa/ui/components/PasswordResetWarning';

interface ClientPasswordChangeFormProps {
  onSuccess?: () => void;
  className?: string;
}

export default function ClientPasswordChangeForm({ onSuccess, className }: ClientPasswordChangeFormProps) {
  const { t } = useTranslation('client-portal');
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showCurrentPassword, setShowCurrentPassword] = useState(false);
  const [showNewPassword, setShowNewPassword] = useState(false);
  const [showConfirmPassword, setShowConfirmPassword] = useState(false);
  const [passwordError, setPasswordError] = useState<string | null>(null);
  const [passwordSuccess, setPasswordSuccess] = useState<string | null>(null);
  const [needsPasswordReset, setNeedsPasswordReset] = useState(false);

  useEffect(() => {
    const checkStatus = async () => {
      try {
        const status = await checkPasswordResetStatus();
        setNeedsPasswordReset(!status.hasResetPassword);
      } catch (error) {
        console.error('Error checking password reset status:', error);
        // Default to not showing warning if there's an error
        setNeedsPasswordReset(false);
      }
    };
    checkStatus();
  }, []);

  const handleChangePassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setPasswordError(null);
    setPasswordSuccess(null);

    if (newPassword !== confirmPassword) {
      setPasswordError(t('profile.changePassword.passwordMismatch', 'New passwords do not match'));
      return;
    }

    if (newPassword.length < 8) {
      setPasswordError(t('profile.changePassword.requirements', 'Password must be at least 8 characters'));
      return;
    }

    try {
      const result = await changeOwnPassword(currentPassword, newPassword);
      if (result.success) {
        setPasswordSuccess(t('profile.changePassword.success', 'Password updated successfully'));
        setCurrentPassword('');
        setNewPassword('');
        setConfirmPassword('');
        setNeedsPasswordReset(false);
        onSuccess?.();
      } else {
        setPasswordError(result.error || t('profile.changePassword.error', 'Failed to update password'));
      }
    } catch (err) {
      setPasswordError(t('profile.changePassword.unknownError', 'An error occurred while changing password'));
    }
  };

  return (
    <Card className={className}>
      <CardHeader>
        <CardTitle>{t('profile.changePassword.title', { defaultValue: 'Change password' })}</CardTitle>
      </CardHeader>
      <CardContent>
        {needsPasswordReset && (
          <PasswordResetWarning className="mb-block" />
        )}
        <form onSubmit={handleChangePassword} className="space-y-field">
          <div>
            <Label htmlFor="client-current-password">{t('profile.changePassword.current', {
              defaultValue: 'Current password',
            })}</Label>
            <div className="relative">
              <Input
                id="client-current-password"
                type={showCurrentPassword ? "text" : "password"}
                value={currentPassword}
                onChange={(e) => setCurrentPassword(e.target.value)}
                className="pr-10"
                required
              />
              <button
                type="button"
                id="toggle-current-password-visibility"
                onClick={() => setShowCurrentPassword(!showCurrentPassword)}
                className="absolute inset-y-0 right-0 pr-3 flex items-center"
              >
                {showCurrentPassword ? (
                  <Eye className="h-5 w-5 text-gray-400" />
                ) : (
                  <EyeOff className="h-5 w-5 text-gray-400" />
                )}
              </button>
            </div>
          </div>
          <div>
            <Label htmlFor="client-new-password">{t('profile.changePassword.new', { defaultValue: 'New password' })}</Label>
            <div className="relative">
              <Input
                id="client-new-password"
                type={showNewPassword ? "text" : "password"}
                value={newPassword}
                onChange={(e) => setNewPassword(e.target.value)}
                className="pr-10"
                required
              />
              <button
                type="button"
                id="toggle-new-password-visibility"
                onClick={() => setShowNewPassword(!showNewPassword)}
                className="absolute inset-y-0 right-0 pr-3 flex items-center"
              >
                {showNewPassword ? (
                  <Eye className="h-5 w-5 text-gray-400" />
                ) : (
                  <EyeOff className="h-5 w-5 text-gray-400" />
                )}
              </button>
            </div>
          </div>
          <div>
            <Label htmlFor="client-confirm-password">{t('profile.changePassword.confirm', {
              defaultValue: 'Confirm new password',
            })}</Label>
            <div className="relative">
              <Input
                id="client-confirm-password"
                type={showConfirmPassword ? "text" : "password"}
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
                className="pr-10"
                required
              />
              <button
                type="button"
                id="toggle-confirm-password-visibility"
                onClick={() => setShowConfirmPassword(!showConfirmPassword)}
                className="absolute inset-y-0 right-0 pr-3 flex items-center"
              >
                {showConfirmPassword ? (
                  <Eye className="h-5 w-5 text-gray-400" />
                ) : (
                  <EyeOff className="h-5 w-5 text-gray-400" />
                )}
              </button>
            </div>
          </div>
          {passwordError && (
            <div className="text-red-500 text-sm">{passwordError}</div>
          )}
          {passwordSuccess && (
            <div className="text-green-500 text-sm">{passwordSuccess}</div>
          )}
          <Button id="change-password-button" type="submit" variant="default">
            {t('profile.changePassword.title', { defaultValue: 'Change password' })}
          </Button>
        </form>
      </CardContent>
    </Card>
  );
}
