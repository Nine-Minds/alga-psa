/**
 * What a builder host has to supply.
 *
 * The designer itself knows nothing about service requests or surveys: a host
 * says where a schema is saved, whether it can be published, which palette
 * entries and appearance controls it offers, and which elements the author is
 * not allowed to remove. Everything else — the panes, undo, Try it, the
 * debounced save, the draft backup — is the same for every host.
 */
import type { BasicFormField, FormAppearanceKey } from '@alga-psa/forms';

import type { FormBuilderDocument } from './formBuilderState';
import type { FormPaletteEntry } from './formBuilderPalette';
import type { BackToKey } from '@alga-psa/ui/components/BackNav';

/** What the author may do to one element. Absent means "everything". */
export interface FormElementConstraints {
  /** A survey's rating block is the form's reason to exist; it cannot be removed. */
  canDelete: boolean;
  /** …nor made conditional, nor optional. */
  canCondition: boolean;
  canMakeOptional: boolean;
  /**
   * A block the form may only hold once cannot be copied either — offering the
   * button would only produce a document the host refuses to save.
   */
  canDuplicate: boolean;
}

export const UNCONSTRAINED_ELEMENT: FormElementConstraints = {
  canDelete: true,
  canCondition: true,
  canMakeOptional: true,
  canDuplicate: true,
};

export interface FormBuilderPublishHost {
  /** Pre-flight, in the host's own words. */
  validate: () => Promise<{ errors?: string[] | null } | null | undefined>;
  run: () => Promise<unknown>;
  /**
   * What to say when `validate` refused, in the host's own wording. The
   * designer's default sentence points at a service-request definition page,
   * which a survey has none of.
   */
  blockedMessage?: string;
}

export interface FormBuilderHost {
  /** The i18n namespace every string in the builder is read from. */
  i18nNamespace: string;
  /** Keeps one host's draft backups and pane widths apart from another's. */
  storageNamespace: string;
  /** Where the back arrow goes. */
  backHref: string;
  /** Names that destination in the tooltip of the back control. */
  backTo: BackToKey;
  /** Writes the whole schema. Throwing shows the message to the author. */
  persist: (document: FormBuilderDocument) => Promise<void>;
  /** Omitted by a host with nothing to publish. */
  publish?: FormBuilderPublishHost | null;
  /** Defaults to the whole vocabulary; a public form leaves out what it cannot serve. */
  paletteEntries?: readonly FormPaletteEntry[];
  /**
   * Keys that something outside the form reads — a ticket subject template, a
   * survey email token — so renaming an answer can warn about it.
   */
  tokenKeys?: ReadonlySet<string>;
  /**
   * Per-element edit rules. Defaults to unconstrained. The whole document is
   * passed as well, because a rule may be about *which* element this is — a
   * survey's obligatory rating block is the first one, and a second one the
   * author somehow landed has to stay removable.
   */
  constraintsFor?: (
    element: BasicFormField,
    elements: readonly BasicFormField[],
  ) => FormElementConstraints;
  /**
   * Whether the palette still offers an entry, given what the form already
   * holds. A block the form may only hold once disappears from the palette
   * once it is there, so the author is never handed an unsavable document.
   */
  paletteEntryAvailable?: (
    entry: FormPaletteEntry,
    elements: readonly BasicFormField[],
  ) => boolean;
  /**
   * Appearance controls this host honours. A host that does not own the page
   * never offers a page background, because it would do nothing.
   */
  appearanceControls?: readonly FormAppearanceKey[];
}

export function hostConstraintsFor(
  host: FormBuilderHost,
  element: BasicFormField | null | undefined,
  elements: readonly BasicFormField[] = [],
): FormElementConstraints {
  if (!element) return UNCONSTRAINED_ELEMENT;
  return host.constraintsFor?.(element, elements) ?? UNCONSTRAINED_ELEMENT;
}

/** The palette entries this host still offers, given what the form already holds. */
export function hostPaletteEntries(
  host: FormBuilderHost,
  entries: readonly FormPaletteEntry[],
  elements: readonly BasicFormField[],
): readonly FormPaletteEntry[] {
  const available = host.paletteEntryAvailable;
  if (!available) return entries;
  return entries.filter((entry) => available(entry, elements));
}
