'use client';

import React from 'react';
import type { LucideIcon } from 'lucide-react';
import { SettingsPart, SettingsRow, SettingsSection } from '@alga-psa/ui/components/SettingsSection';

export type EntraSectionTone = 'default' | 'blocking' | 'warning' | 'success';

/**
 * Colour here is semantic, never decorative: the tone of a section is the tone
 * of what it contains. A neutral section is the overwhelming default, which is
 * what makes a toned one worth noticing.
 */
const TONE_BORDER: Record<EntraSectionTone, string | undefined> = {
  default: undefined,
  blocking: 'border-destructive/40',
  warning: 'border-warning/40',
  success: undefined,
};

const InsideSection = React.createContext(false);

interface EntraSectionProps {
  id?: string;
  /** Not drawn: a setting group has no icon. Kept so that the callers name their subject. */
  icon?: LucideIcon;
  title: string;
  /** The state of what the section is about, beside its title. */
  badges?: React.ReactNode;
  /** What the section is for. Every section has one. */
  description?: React.ReactNode;
  /** Controls that act on the section as a whole, beside its title. */
  action?: React.ReactNode;
  tone?: EntraSectionTone;
  /** The heading above the content, for a table that does not fit at the right. */
  wide?: boolean;
  children?: React.ReactNode;
}

/**
 * A setting group of the Entra screens. Inside another one (the contact preview
 * in a setup step, for example) it is a part of that group and not a card in a card.
 */
export function EntraSection({
  id,
  title,
  badges,
  description,
  action,
  tone = 'default',
  wide,
  children,
}: EntraSectionProps): React.JSX.Element {
  if (React.useContext(InsideSection)) {
    return (
      <div id={id}>
        <SettingsPart title={title} help={description}>
          {badges || action ? <SettingsRow>{badges}{action}</SettingsRow> : null}
          {children}
        </SettingsPart>
      </div>
    );
  }

  return (
    <InsideSection.Provider value>
      <SettingsSection
        id={id}
        title={title}
        badges={badges}
        description={description}
        actions={action}
        wide={wide}
        className={TONE_BORDER[tone]}
      >
        {children}
      </SettingsSection>
    </InsideSection.Provider>
  );
}

export default EntraSection;
