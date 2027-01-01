'use client';

import React, { createContext, useContext, useEffect, useRef, useState } from 'react';
import { ChevronDown, Headset, Phone, PhoneCall, PhoneForwarded, PhoneOutgoing } from 'lucide-react';
import { useTranslation } from '../lib/i18n/client';
import { formatPhoneForDisplay, formatPhoneLabel } from '@alga-psa/validation';
import { Tooltip } from './Tooltip';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from './DropdownMenu';

/**
 * How long a call button stays disabled after a successful dial.
 *
 * Three clicks in nine seconds placed three calls: the PBX accepts every one,
 * and the person on the other end gets rung three times. Nothing about the
 * button said it had worked, so the cool-down is both a guard and feedback.
 */
export const CALL_BUTTON_COOLDOWN_MS = 5_000;

/**
 * Click-to-call affordances.
 *
 * `tel:` always works (softphone, desk phone bridge, mobile). The Teams deep
 * link is only offered when the tenant actually has Teams, because a dead
 * teams.microsoft.com link is worse than no link at all.
 */

export interface CallIntentTarget {
  ticketId: string;
}

export interface ThreecxCallLinkState {
  connected: boolean;
  extension: string | null;
}

/** Same shape as 3CX: the provider is connected and the user has an extension. */
export type YeastarCallLinkState = ThreecxCallLinkState;

export type PlaceThreecxCall = (
  input: { phoneNumber: string; ticketId?: string | null },
) => void | Promise<void>;

export type PlaceYeastarCall = PlaceThreecxCall;
export const TELEPHONY_CONNECTION_CHANGED = 'telephony-connection-changed';

interface CallLinkContextValue {
  teamsCallEnabled: boolean;
  teamsPhoneConnected: boolean;
  zoomPhoneConnected?: boolean;
  recordCallIntent?: (input: CallIntentTarget & { phoneNumber: string; provider?: 'zoom-phone' }) => void | Promise<void>;
  threecx: ThreecxCallLinkState;
  placeThreecxCall?: PlaceThreecxCall;
  yeastar: YeastarCallLinkState;
  placeYeastarCall?: PlaceYeastarCall;
}

const NO_THREECX: ThreecxCallLinkState = { connected: false, extension: null };
const NO_YEASTAR: YeastarCallLinkState = { connected: false, extension: null };

const CallLinkContext = createContext<CallLinkContextValue>({
  teamsCallEnabled: false,
  teamsPhoneConnected: false,
  threecx: NO_THREECX,
  yeastar: NO_YEASTAR,
});

export function CallLinkProvider({
  teamsCallEnabled,
  teamsPhoneConnected = false,
  zoomPhoneConnected = false,
  recordCallIntent,
  threecx = NO_THREECX,
  placeThreecxCall,
  yeastar = NO_YEASTAR,
  placeYeastarCall,
  children,
}: {
  teamsCallEnabled: boolean;
  teamsPhoneConnected?: boolean;
  zoomPhoneConnected?: boolean;
  recordCallIntent?: CallLinkContextValue['recordCallIntent'];
  threecx?: ThreecxCallLinkState;
  placeThreecxCall?: PlaceThreecxCall;
  yeastar?: YeastarCallLinkState;
  placeYeastarCall?: PlaceYeastarCall;
  children: React.ReactNode;
}) {
  return (
    <CallLinkContext.Provider
      value={{
        teamsCallEnabled, zoomPhoneConnected,
        teamsPhoneConnected,
        recordCallIntent,
        threecx,
        placeThreecxCall,
        yeastar,
        placeYeastarCall,
      }}
    >
      {children}
    </CallLinkContext.Provider>
  );
}

export function useCallLinkContext(): CallLinkContextValue {
  return useContext(CallLinkContext);
}

/** `tel:` target — dialers want digits and a leading '+', nothing else. */
export function buildTelHref(phoneNumber: string | null | undefined): string | null {
  if (typeof phoneNumber !== 'string') return null;
  const trimmed = phoneNumber.trim();
  if (!trimmed) return null;
  const hasPlus = trimmed.startsWith('+');
  const digits = trimmed.replace(/\D+/g, '');
  if (!digits) return null;
  return `tel:${hasPlus ? '+' : ''}${digits}`;
}

/** Teams PSTN call deep link; `4:` is Teams' phone-number identity prefix. */
export function buildTeamsCallDeepLink(phoneNumber: string | null | undefined): string | null {
  const tel = buildTelHref(phoneNumber);
  if (!tel) return null;
  return `https://teams.microsoft.com/l/call/0/0?users=4:${encodeURIComponent(tel.slice('tel:'.length))}`;
}

export function CallLink({
  phoneNumber,
  id,
  className,
  children,
  callIntent,
  extension,
  defaultCountry,
}: {
  phoneNumber: string | null | undefined;
  id: string;
  className?: string;
  children?: React.ReactNode;
  callIntent?: CallIntentTarget;
  extension?: string | null;
  defaultCountry?: string | null;
}) {
  const { t } = useTranslation('common');
  const { teamsCallEnabled, zoomPhoneConnected, recordCallIntent, threecx, placeThreecxCall, yeastar, placeYeastarCall } =
    useCallLinkContext();
  const formatted = formatPhoneForDisplay(phoneNumber, extension, defaultCountry);
  const displayText = formatPhoneLabel(formatted, t('phone.extension', { defaultValue: 'ext.' }));
  const dialPhoneNumber = formatted.e164 || phoneNumber;
  const telHrefBase = buildTelHref(dialPhoneNumber);
  const telHref = telHrefBase && formatted.extension ? `${telHrefBase};ext=${formatted.extension}` : telHrefBase;
  const teamsHref = teamsCallEnabled ? buildTeamsCallDeepLink(dialPhoneNumber) : null;
  const teamsCallLabel = t('callLink.teamsCall', { defaultValue: 'Call in Microsoft Teams' });
  const threecxCallLabel = t('callLink.threecxCall', { defaultValue: 'Call via 3CX' });
  const threecxEnabled = threecx.connected && Boolean(threecx.extension) && Boolean(placeThreecxCall);
  const yeastarCallLabel = t('callLink.yeastarCall', { defaultValue: 'Call via Yeastar' });
  const yeastarEnabled = yeastar.connected && Boolean(yeastar.extension) && Boolean(placeYeastarCall);

  // One guard for every way of dialling this number, so the menu's items are
  // as un-double-clickable as the single button.
  const dial = useDialGuard();

  if (!telHref) {
    return <span className={className}>{(children ?? displayText) || phoneNumber || ''}</span>;
  }

  const dialTargets: DialTarget[] = [];
  if (threecxEnabled) {
    dialTargets.push({
      key: 'threecx',
      label: threecxCallLabel,
      icon: <PhoneForwarded className="h-3.5 w-3.5" aria-hidden="true" />,
      place: () =>
        placeThreecxCall?.({ phoneNumber: dialPhoneNumber ?? phoneNumber!, ticketId: callIntent?.ticketId ?? null }),
    });
  }
  if (yeastarEnabled) {
    dialTargets.push({
      key: 'yeastar',
      label: yeastarCallLabel,
      icon: <Headset className="h-3.5 w-3.5" aria-hidden="true" />,
      place: () =>
        placeYeastarCall?.({ phoneNumber: dialPhoneNumber ?? phoneNumber!, ticketId: callIntent?.ticketId ?? null }),
    });
  }

  return (
    <span className={`inline-flex items-center gap-1 ${className ?? ''}`}>
      <a id={id} href={telHref} className="hover:underline">
        {children ?? displayText}
      </a>
      {/* One button per provider reads as three near-identical phone icons, so
          several providers collapse into one call button with a menu. */}
      {dialTargets.length === 1 ? (
        <DialButton
          id={`${id}-${dialTargets[0].key}`}
          target={dialTargets[0]}
          disabled={!phoneNumber}
          dial={dial}
        />
      ) : dialTargets.length > 1 ? (
        <DropdownMenu>
          <Tooltip content={t('callLink.callMenu', { defaultValue: 'Call this number' })}>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                id={`${id}-call-menu`}
                aria-label={t('callLink.callMenu', { defaultValue: 'Call this number' })}
                aria-busy={dial.busy}
                disabled={dial.busy || !phoneNumber}
                className="inline-flex items-center text-[rgb(var(--color-text-500))] hover:text-[rgb(var(--color-primary-600))] disabled:opacity-50"
              >
                <PhoneOutgoing className="h-3.5 w-3.5" aria-hidden="true" />
                <ChevronDown className="h-3 w-3" aria-hidden="true" />
              </button>
            </DropdownMenuTrigger>
          </Tooltip>
          <DropdownMenuContent align="start">
            {dialTargets.map((target) => (
              <DropdownMenuItem
                key={target.key}
                id={`${id}-${target.key}`}
                disabled={dial.busy}
                onSelect={() => {
                  if (phoneNumber) void dial.run(target.place);
                }}
              >
                <span className="mr-2">{target.icon}</span>
                {target.label}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}
      {zoomPhoneConnected && (
        <ZoomPhoneCallLink
          id={`${id}-zoom-phone`}
          phoneNumber={dialPhoneNumber}
          callIntent={callIntent}
          className="text-[rgb(var(--color-text-500))] hover:text-[rgb(var(--color-primary-600))]"
        />
      )}
      {teamsHref ? (
        <Tooltip content={teamsCallLabel}>
          <a
            id={`${id}-teams`}
            href={teamsHref}
            target="_blank"
            rel="noreferrer"
            aria-label={teamsCallLabel}
            className="text-[rgb(var(--color-text-500))] hover:text-[rgb(var(--color-primary-600))]"
            onClick={() => {
              if (callIntent && phoneNumber) {
                void recordCallIntent?.({ ...callIntent, phoneNumber: dialPhoneNumber ?? phoneNumber });
              }
            }}
          >
            <PhoneCall className="h-3.5 w-3.5" aria-hidden="true" />
          </a>
        </Tooltip>
      ) : null}
    </span>
  );
}

interface DialTarget {
  key: 'threecx' | 'yeastar';
  label: string;
  icon: React.ReactNode;
  place: () => void | Promise<void>;
}

interface DialGuard {
  busy: boolean;
  run: (place: () => void | Promise<void>) => Promise<void>;
}

/**
 * One in-flight guard for every way of dialling a number.
 *
 * Three clicks in nine seconds placed three calls, and the menu is just as
 * clickable as the button — so the guard belongs to the number, not to one
 * control. Dialling is blocked while the request is in flight and for a short
 * while after it succeeds; a failure releases it at once, because then there
 * is something to retry.
 */
function useDialGuard(): DialGuard {
  const [busy, setBusy] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const inFlight = useRef(false);

  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current);
  }, []);

  const run = async (place: () => void | Promise<void>) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    try {
      await place();
      timer.current = setTimeout(() => {
        inFlight.current = false;
        setBusy(false);
      }, CALL_BUTTON_COOLDOWN_MS);
    } catch {
      inFlight.current = false;
      setBusy(false);
    }
  };

  return { busy, run };
}

function DialButton({
  id,
  target,
  disabled,
  dial,
}: {
  id: string;
  target: DialTarget;
  disabled?: boolean;
  dial: DialGuard;
}) {
  return (
    <Tooltip content={target.label}>
      <button
        type="button"
        id={id}
        aria-label={target.label}
        aria-busy={dial.busy}
        disabled={dial.busy || disabled}
        className="text-[rgb(var(--color-text-500))] hover:text-[rgb(var(--color-primary-600))] disabled:opacity-50"
        onClick={() => {
          if (!disabled) void dial.run(target.place);
        }}
      >
        {target.icon}
      </button>
    </Tooltip>
  );
}

/** A labelled Teams-only action, used where a `tel:` link would be ambiguous. */
export function TeamsCallLink({
  phoneNumber,
  id,
  className,
  children,
  callIntent,
}: {
  phoneNumber: string | null | undefined;
  id: string;
  className?: string;
  children?: React.ReactNode;
  callIntent?: CallIntentTarget;
}) {
  const { t } = useTranslation('common');
  const { teamsPhoneConnected, recordCallIntent } = useCallLinkContext();
  const href = teamsPhoneConnected ? buildTeamsCallDeepLink(phoneNumber) : null;
  const teamsCallLabel = t('callLink.teamsCall', { defaultValue: 'Call in Microsoft Teams' });

  if (!href) return null;

  return (
    <Tooltip content={teamsCallLabel}>
      <a
        id={id}
        href={href}
        target="_blank"
        rel="noreferrer"
        aria-label={teamsCallLabel}
        className={className}
        onClick={() => {
          if (callIntent && phoneNumber) {
            void recordCallIntent?.({ ...callIntent, phoneNumber });
          }
        }}
      >
        {children ?? <Phone className="h-3.5 w-3.5" />}
      </a>
    </Tooltip>
  );
}

export function ZoomPhoneCallLink({ id, phoneNumber, className, callIntent, children }: React.ComponentProps<typeof TeamsCallLink>) {
  const { t } = useTranslation('common');
  const { zoomPhoneConnected, recordCallIntent } = useCallLinkContext();
  const number = buildTelHref(phoneNumber)?.slice(4);
  if (!zoomPhoneConnected || !number) return null;
  const label = t('callLink.zoomPhoneCall', { defaultValue: 'Call via Zoom Phone' });
  return (
    <Tooltip content={label}>
      <a
        id={id}
        href={`zoomphonecall://${number}`}
        aria-label={label}
        className={className}
        onClick={() => {
          if (callIntent) void recordCallIntent?.({ ...callIntent, provider: 'zoom-phone', phoneNumber: number });
        }}
      >
        {children ?? <PhoneOutgoing className="h-3.5 w-3.5" />}
      </a>
    </Tooltip>
  );
}
