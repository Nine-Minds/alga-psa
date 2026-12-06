'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { CheckCircle2, FileText } from 'lucide-react';
import { toCalendarDisplayDate } from '@alga-psa/core';
import { Button } from '@alga-psa/ui/components/Button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@alga-psa/ui/components/Card';
import { useFeatureFlag } from '@alga-psa/ui/hooks';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
  MasterTermsBody,
} from '../../agreements/masterTerms';
import {
  CURRENT_MASTER_TERMS,
  isAcceptableTypedConfirmation,
  resolveScrollCompletion,
  type ScrollCompletionMethod,
} from '@alga-psa/licensing/lib/agreement-terms';
import { CLICKWRAP_RELEASE_FLAG } from '../../agreements/clickwrapFeatureFlag';
import {
  acceptMasterTerms,
  getAgreementAcceptanceState,
  type AcceptanceSummary,
  type AgreementAcceptanceState,
} from '../../actions/client-portal-actions/client-agreement';

/**
 * Client-portal clickwrap: read the agreement in full (scroll to the end, or it
 * counts as read when the content fits without scrolling), type `yes`, and
 * record a durable, version-stamped acceptance.
 *
 * Accessibility: the accept control stays disabled until the reader has
 * demonstrably reached the end. Keyboard scrolling (arrows / space / PageDown)
 * fires the same scroll events as a mouse, and a window/content resize that
 * makes the text fit without scrolling satisfies the gate automatically, so the
 * gate is never a trap for short content or keyboard-only readers.
 *
 * Route: /client-portal/licenses/agreement (server page pre-gates the flag and
 * tenant; this component additionally self-gates on the client flag).
 */
export default function AgreementAcceptancePage() {
  const { t } = useTranslation('client-portal');
  const { formatDate } = useFormatters();
  const { enabled: widgetEnabled } = useFeatureFlag(CLICKWRAP_RELEASE_FLAG, {
    defaultValue: false,
  });

  const [state, setState] = useState<AgreementAcceptanceState | null>(null);
  const [loadingState, setLoadingState] = useState(true);
  const [typed, setTyped] = useState('');
  const [completion, setCompletion] = useState<ScrollCompletionMethod | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [accepted, setAccepted] = useState<AcceptanceSummary | null>(null);
  const regionRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!widgetEnabled) {
      setState(null);
      setLoadingState(false);
      return;
    }
    let cancelled = false;
    getAgreementAcceptanceState()
      .then((result) => {
        if (cancelled) return;
        setState(result);
        // A user who already accepted the current version skips straight to the
        // confirmation view; a stale version falls through to re-acceptance.
        if (result.enabled && result.acceptance?.isCurrent) {
          setAccepted(result.acceptance);
        }
      })
      .catch(() => {
        if (cancelled) return;
        setState({
          enabled: true,
          agreement: null,
          acceptance: null,
          clientId: null,
          clientHasCurrentAcceptance: false,
        });
      })
      .finally(() => {
        if (!cancelled) setLoadingState(false);
      });
    return () => {
      cancelled = true;
    };
  }, [widgetEnabled]);

  const evaluateScrollCompletion = useCallback(() => {
    const el = regionRef.current;
    if (!el) return;
    const method = resolveScrollCompletion({
      scrollTop: el.scrollTop,
      scrollHeight: el.scrollHeight,
      viewportHeight: el.clientHeight,
    });
    setCompletion((prev) => (prev === method ? prev : method));
  }, []);

  useEffect(() => {
    if (!widgetEnabled || accepted || loadingState) return;
    const el = regionRef.current;
    if (!el) return;

    // Initial evaluation must happen after the browser lays the content out.
    const scheduleInitial =
      typeof requestAnimationFrame === 'function'
        ? (fn: () => void) => requestAnimationFrame(fn)
        : (fn: () => void) => setTimeout(fn, 0);
    const initialTimer = scheduleInitial(evaluateScrollCompletion);

    el.addEventListener('scroll', evaluateScrollCompletion, { passive: true });
    window.addEventListener('resize', evaluateScrollCompletion);
    const regionObserver = typeof ResizeObserver !== 'undefined'
      ? new ResizeObserver(evaluateScrollCompletion)
      : null;
    regionObserver?.observe(el);

    return () => {
      if (typeof initialTimer === 'number') cancelAnimationFrame(initialTimer);
      else clearTimeout(initialTimer as ReturnType<typeof setTimeout>);
      el.removeEventListener('scroll', evaluateScrollCompletion);
      window.removeEventListener('resize', evaluateScrollCompletion);
      regionObserver?.disconnect();
    };
  }, [widgetEnabled, accepted, loadingState, evaluateScrollCompletion]);

  if (!widgetEnabled) {
    return null;
  }

  if (loadingState) {
    return (
      <div className="mx-auto w-full max-w-4xl space-y-4 p-6 text-[rgb(var(--color-text-600))]">
        <Card className="border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))]">
          <CardContent className="space-y-4 pt-6">
            <div className="h-4 w-40 animate-pulse rounded bg-[rgb(var(--color-border-200))]" />
            <div className="h-8 w-72 animate-pulse rounded bg-[rgb(var(--color-border-200))]" />
            <div className="h-4 w-full max-w-xl animate-pulse rounded bg-[rgb(var(--color-border-200))]" />
          </CardContent>
        </Card>
      </div>
    );
  }

  const agreement = state?.agreement;

  // Already accepted the current version — show what was accepted and when.
  if (accepted && agreement) {
    return (
      <div className="mx-auto w-full max-w-4xl p-6">
        <Card data-testid="agreement-acceptance-confirmation" className="border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))]">
          <CardHeader>
            <div className="flex items-start gap-4">
              <div className="flex h-12 w-12 flex-shrink-0 items-center justify-center rounded-full bg-emerald-100 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300">
                <CheckCircle2 className="h-6 w-6" aria-hidden="true" />
              </div>
              <div className="space-y-1">
                <CardTitle className="text-2xl text-[rgb(var(--color-text-900))]">
                  {t('agreement.acceptedTitle', {
                    defaultValue: 'Acceptance recorded',
                  })}
                </CardTitle>
                <CardDescription className="text-[rgb(var(--color-text-600))]">
                  {t('agreement.acceptedSubtitle', {
                    defaultValue:
                      'Your acceptance of the {{title}} (version {{version}}) is on record.',
                    title: agreement.title,
                    version: agreement.version,
                  })}
                </CardDescription>
              </div>
            </div>
          </CardHeader>
          <CardContent className="space-y-4">
            <dl className="grid grid-cols-[max-content_1fr] gap-x-6 gap-y-2 text-sm">
              <dt className="font-medium text-[rgb(var(--color-text-500))]">
                {t('agreement.acceptedOn', { defaultValue: 'Accepted on' })}
              </dt>
              <dd className="text-[rgb(var(--color-text-800))]">
                {formatDate(new Date(accepted.acceptedAt), {
                  year: 'numeric',
                  month: 'long',
                  day: 'numeric',
                  hour: 'numeric',
                  minute: '2-digit',
                })}
              </dd>
              <dt className="font-medium text-[rgb(var(--color-text-500))]">
                {t('agreement.acceptedVersion', { defaultValue: 'Version' })}
              </dt>
              <dd className="text-[rgb(var(--color-text-800))]">
                {accepted.version}
              </dd>
              <dt className="font-medium text-[rgb(var(--color-text-500))]">
                {t('agreement.effectiveDate', { defaultValue: 'Effective' })}
              </dt>
              <dd className="text-[rgb(var(--color-text-800))]">
                {/* effectiveDate is a calendar date (YYYY-MM-DD); anchor it so it
                    shows the same day in every timezone. */}
                {formatDate(toCalendarDisplayDate(agreement.effectiveDate) ?? agreement.effectiveDate, {
                  year: 'numeric',
                  month: 'long',
                  day: 'numeric',
                })}
              </dd>
            </dl>
            <p className="text-sm text-[rgb(var(--color-text-500))]">
              {t('agreement.acceptedRecordNote', {
                defaultValue:
                  'This acceptance is permanent and tied to this version of the agreement. When the agreement is updated you will be asked to accept the new version.',
              })}
            </p>
            <div className="flex gap-3">
              <Button id="agreement-view-licenses" variant="outline" asChild>
                <Link href="/client-portal/licenses">
                  {t('agreement.backToLicenses', { defaultValue: 'Back to licenses' })}
                </Link>
              </Button>
              <Button
                id="agreement-read-again"
                variant="ghost"
                onClick={() => setAccepted(null)}
              >
                {t('agreement.readAgain', { defaultValue: 'Read the agreement again' })}
              </Button>
            </div>
          </CardContent>
        </Card>
      </div>
    );
  }

  const currentVersionAccepted = state?.acceptance?.isCurrent === true;
  const hasStaleAcceptance = !!state?.acceptance && state.acceptance.isCurrent === false;
  const reachedEnd = completion !== null;
  const typedValid = isAcceptableTypedConfirmation(typed);
  const canAccept = reachedEnd && typedValid && !submitting;

  async function handleAccept() {
    if (!canAccept) return;
    const el = regionRef.current;
    // Capture measurable completion now; never pair old completion with new metrics.
    if (!el || !agreement) return;
    const metrics = {
      scrollTop: el.scrollTop,
      scrollHeight: el.scrollHeight,
      viewportHeight: el.clientHeight,
    };
    const method = resolveScrollCompletion(metrics);
    setCompletion(method);
    if (!method) return;
    setSubmitting(true);
    setSubmitError(null);
    try {
      const result = await acceptMasterTerms({
        typedConfirmation: typed,
        scrollEvidence: {
          // Use the identity bundled with MasterTermsBody, so an old browser
          // bundle cannot attest to newer terms returned by the state action.
          agreementId: CURRENT_MASTER_TERMS.agreementId,
          version: CURRENT_MASTER_TERMS.version,
          contentHash: CURRENT_MASTER_TERMS.contentHash,
          method,
          reachedEnd: method !== null,
          ...metrics,
          recordedAt: new Date().toISOString(),
        },
      });
      if (result.success) {
        setAccepted(result.acceptance);
        setTyped('');
      } else {
        setSubmitError(
          result.message ??
            t('agreement.errors.generic', {
              defaultValue: 'Acceptance could not be recorded. Please try again.',
            }),
        );
      }
    } catch {
      setSubmitError(
        t('agreement.errors.generic', {
          defaultValue: 'Acceptance could not be recorded. Please try again.',
        }),
      );
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="mx-auto w-full max-w-4xl p-6">
      <Card className="overflow-hidden border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))]">
        <CardHeader className="border-b border-[rgb(var(--color-border-200))]">
          <div className="flex items-start gap-4">
            <div className="flex h-12 w-12 flex-shrink-0 items-center justify-center rounded-xl bg-[rgb(var(--color-primary-50))] text-[rgb(var(--color-primary-600))] dark:bg-[rgb(var(--color-primary-400)/0.18)] dark:text-[rgb(var(--color-primary-300))]">
              <FileText className="h-6 w-6" aria-hidden="true" />
            </div>
            <div className="space-y-1">
              <CardTitle className="text-2xl text-[rgb(var(--color-text-900))]">
                {agreement?.title ?? t('agreement.title', { defaultValue: 'Master Terms' })}
              </CardTitle>
              <CardDescription className="text-[rgb(var(--color-text-600))]">
                {t('agreement.intro', {
                  version: agreement?.version ?? '',
                  defaultValue:
                    'Please read the agreement below in full before continuing. Version {{version}}.',
                })}
              </CardDescription>
            </div>
          </div>
        </CardHeader>

        <CardContent className="space-y-4 pt-6">
          {hasStaleAcceptance ? (
            <div className="rounded-lg border border-amber-200 bg-amber-50 p-4 text-sm text-amber-800 dark:border-amber-700/60 dark:bg-amber-950/40 dark:text-amber-200">
              {t('agreement.newVersionNotice', {
                defaultValue:
                  'A new version of the agreement is in effect. Please review it and accept again.',
              })}
            </div>
          ) : null}

          {currentVersionAccepted ? (
            <div className="flex items-center justify-between gap-3 rounded-lg border border-emerald-200 bg-emerald-50 p-4 text-sm text-emerald-800 dark:border-emerald-700/60 dark:bg-emerald-950/40 dark:text-emerald-200">
              <span>
                {t('agreement.alreadyAccepted', {
                  defaultValue: 'You have already accepted this version.',
                })}
              </span>
              <Button
                id="agreement-go-back-accepted"
                variant="outline"
                size="sm"
                asChild
              >
                <Link href="/client-portal/licenses">
                  {t('agreement.backToLicenses', { defaultValue: 'Back to licenses' })}
                </Link>
              </Button>
            </div>
          ) : null}

          {/* Scrollable agreement text */}
          <div
            ref={regionRef}
            id="agreement-scroll-region"
            data-testid="agreement-scroll-region"
            tabIndex={0}
            role="region"
            aria-label={t('agreement.scrollRegionLabel', {
              defaultValue: 'Agreement text',
            })}
            className="max-h-[65vh] overflow-y-auto overscroll-contain rounded-lg border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-background))] px-6 py-4 outline-none focus-visible:ring-2 focus-visible:ring-[rgb(var(--color-primary-500)/0.35)]"
          >
            <MasterTermsBody />
          </div>

          <div className="flex items-start gap-2 text-sm text-[rgb(var(--color-text-600))]" role="status">
            <span aria-hidden="true">{reachedEnd ? '✓' : '↕'}</span>
            <span>
              {reachedEnd
                ? t('agreement.readStatus.done', {
                    defaultValue: 'You have reached the end of the agreement.',
                  })
                : t('agreement.readStatus.pending', {
                    defaultValue:
                      'Scroll to the end of the agreement to enable acceptance.',
                  })}
            </span>
          </div>

          {submitError ? (
            <div
              className="rounded-lg border border-red-200 bg-red-50 p-4 text-sm text-red-800 dark:border-red-700/60 dark:bg-red-950/40 dark:text-red-200"
              role="alert"
            >
              {submitError}
            </div>
          ) : null}

          <div className="flex flex-col gap-3 rounded-lg border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-border-50))] p-4 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex flex-1 flex-col gap-2 sm:flex-row sm:items-center">
              <label
                htmlFor="agreement-confirm-input"
                className="text-sm font-medium text-[rgb(var(--color-text-700))]"
              >
                {t('agreement.confirmPrompt', {
                  defaultValue: 'Type "yes" to accept',
                })}
              </label>
              <input
                id="agreement-confirm-input"
                data-testid="agreement-confirm-input"
                type="text"
                autoComplete="off"
                autoCapitalize="off"
                spellCheck={false}
                value={typed}
                onChange={(e) => setTyped(e.target.value)}
                className="min-h-10 max-w-[12rem] flex-1 rounded-md border border-[rgb(var(--color-border-300))] bg-[rgb(var(--color-card))] px-3 py-2 text-sm text-[rgb(var(--color-text-900))] placeholder:text-[rgb(var(--color-text-400))] focus:border-[rgb(var(--color-primary-400))] focus:outline-none focus:ring-2 focus:ring-[rgb(var(--color-primary-500)/0.25)]"
                placeholder="yes"
              />
            </div>
            <Button
              id="agreement-accept-button"
              data-testid="agreement-accept-button"
              onClick={handleAccept}
              disabled={!canAccept}
              className="whitespace-nowrap"
            >
              {submitting
                ? t('agreement.actions.accepting', { defaultValue: 'Recording…' })
                : t('agreement.actions.accept', { defaultValue: 'Accept and continue' })}
            </Button>
          </div>
          {!reachedEnd ? (
            <p className="text-xs text-[rgb(var(--color-text-400))]">
              {t('agreement.acceptHint', {
                defaultValue: 'The accept button unlocks after you read to the end.',
              })}
            </p>
          ) : null}
        </CardContent>
      </Card>
    </div>
  );
}
