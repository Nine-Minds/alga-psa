import React, { isValidElement } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { TranslatedUnsavedChangesProvider } from '@alga-psa/ui/context/UnsavedChangesContext';
import { AssetFormClient } from '@alga-psa/assets/components';
import AssetEditPage from '../../../app/msp/assets/[asset_id]/edit/page';

vi.mock('@alga-psa/assets/components', () => ({ AssetFormClient: () => null }));
vi.mock('@alga-psa/ui/lib/i18n/serverOnly', () => ({
  getServerTranslation: async () => ({ t: (key: string) => key }),
}));

/** The element types from the page's root down to `target`, or null when the page does not render it. */
function pathTo(node: React.ReactNode, target: React.ElementType): React.ElementType[] | null {
  if (Array.isArray(node)) {
    for (const child of node) {
      const path = pathTo(child, target);
      if (path) return path;
    }
    return null;
  }
  if (!isValidElement<{ children?: React.ReactNode }>(node)) return null;
  const type = node.type as React.ElementType;
  if (type === target) return [type];
  const path = pathTo(node.props.children, target);
  return path && [type, ...path];
}

describe('asset edit page', () => {
  it('provides the unsaved-changes guard above the form', async () => {
    const page = await AssetEditPage({ params: Promise.resolve({ asset_id: 'asset-1' }) });

    // AssetForm reads the context itself, so the provider has to be an ancestor.
    expect(pathTo(page, AssetFormClient)).toContain(TranslatedUnsavedChangesProvider);
  });
});
