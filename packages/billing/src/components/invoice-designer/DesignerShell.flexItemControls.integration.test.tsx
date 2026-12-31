// @vitest-environment jsdom

import React from 'react';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import i18n from 'i18next';
import { initReactI18next } from 'react-i18next';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { useInvoiceDesignerStore } from './state/designerStore';

vi.mock('./palette/ComponentPalette', () => ({
  ComponentPalette: () => <div data-automation-id="component-palette-mock" />,
}));

vi.mock('./canvas/DesignCanvas', () => ({
  DesignCanvas: () => <div data-automation-id="design-canvas-mock" />,
}));

vi.mock('./toolbar/DesignerToolbar', () => ({
  DesignerToolbar: () => <div data-automation-id="designer-toolbar-mock" />,
}));

vi.mock('./inspector/DesignerSchemaInspector', () => ({
  DesignerSchemaInspector: () => <div data-automation-id="designer-schema-inspector-mock" />,
}));

vi.mock('./inspector/widgets/DocumentImagePickerWidget', () => ({
  default: () => <div data-automation-id="document-image-picker-mock" />,
}));

// The shared test setup echoes default values; the sentence check needs the real German file.
vi.mock('@alga-psa/ui/lib/i18n/client', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useTranslation: (await import('react-i18next')).useTranslation,
}));

import { DesignerShell } from './DesignerShell';

// Read, not imported: a static JSON import from server/ closes a project dependency cycle.
const invoicing = (locale: string) =>
  JSON.parse(readFileSync(
    path.resolve(__dirname, `../../../../../server/public/locales/${locale}/msp/invoicing.json`),
    'utf8',
  ));

const seedSelectedFlexChild = (flexDirection: 'row' | 'column' = 'row') => {
  act(() => {
    const store = useInvoiceDesignerStore.getState();
    store.loadWorkspace({
      nodes: [
        {
          id: 'doc-1',
          type: 'document',
          props: { name: 'Document' },
          position: { x: 0, y: 0 },
          size: { width: 816, height: 1056 },
          parentId: null,
          children: ['page-1'],
          allowedChildren: ['page'],
        },
        {
          id: 'page-1',
          type: 'page',
          props: { name: 'Page' },
          position: { x: 0, y: 0 },
          size: { width: 816, height: 1056 },
          parentId: 'doc-1',
          children: ['section-1'],
          allowedChildren: ['section'],
        },
        {
          id: 'section-1',
          type: 'section',
          props: {
            name: 'Header Row',
            layout: {
              display: 'flex',
              flexDirection,
              gap: '16px',
              padding: '16px',
              justifyContent: 'flex-start',
              alignItems: 'stretch',
            },
            metadata: {},
            style: { width: '520px', height: '160px' },
          },
          position: { x: 24, y: 24 },
          size: { width: 520, height: 160 },
          parentId: 'page-1',
          children: ['field-1'],
          allowedChildren: ['field'],
        },
        {
          id: 'field-1',
          type: 'field',
          props: {
            name: 'Invoice Number',
            metadata: { bindingKey: 'invoice.number' },
            style: { width: '180px', height: '48px' },
          },
          position: { x: 0, y: 0 },
          size: { width: 180, height: 48 },
          parentId: 'section-1',
          children: [],
          allowedChildren: [],
        },
      ],
      snapToGrid: true,
      gridSize: 8,
      showGuides: true,
      showRulers: true,
      canvasScale: 1,
    } as any);
    store.selectNode('field-1');
  });
};

afterEach(() => {
  cleanup();
});

describe('DesignerShell flex item controls', () => {
  beforeAll(async () => {
    await i18n.use(initReactI18next).init({
      lng: 'en',
      fallbackLng: 'en',
      ns: ['msp/invoicing'],
      resources: Object.fromEntries(['en', 'de', 'pl'].map((locale) => [locale, { 'msp/invoicing': invoicing(locale) }])),
      interpolation: { escapeValue: false },
      react: { useSuspense: false },
    });
  });

  beforeEach(async () => {
    await i18n.changeLanguage('en');
    useInvoiceDesignerStore.getState().resetWorkspace();
    // Layout, size and flex controls live on the inspector's "Layout & size" tab.
    useInvoiceDesignerStore.getState().setInspectorTab('layout');
  });

  it('applies share preset and advanced preferred size edits for flex children', () => {
    seedSelectedFlexChild();

    render(<DesignerShell />);

    expect(screen.getByText('Flex item')).toBeTruthy();
    expect(screen.getByText(/shares width with its siblings/i)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Width behavior: Share' }));

    let updated = useInvoiceDesignerStore.getState().nodesById['field-1'];
    expect((updated.props as any)?.style?.flexGrow).toBe(1);
    expect((updated.props as any)?.style?.flexShrink).toBe(1);
    expect((updated.props as any)?.style?.flexBasis).toBe('0%');

    fireEvent.click(screen.getByText('Advanced flex values'));
    const preferredSizeInput = screen.getByPlaceholderText('auto | 240px | 50%') as HTMLInputElement;
    fireEvent.change(preferredSizeInput, { target: { value: '320px' } });
    fireEvent.blur(preferredSizeInput);

    updated = useInvoiceDesignerStore.getState().nodesById['field-1'];
    expect((updated.props as any)?.style?.flexBasis).toBe('320px');
  });

  it.each([
    ['en', 'row', 'In this horizontal stack, these settings control how the item shares width with its siblings.'],
    ['en', 'column', 'In this vertical stack, these settings control how the item shares height with its siblings.'],
    ['de', 'row', /horizontalen Stapel .* die Breite mit/],
    ['de', 'column', /vertikalen Stapel .* die Höhe mit/],
    ['pl', 'row', /szerokość .* poziomego stosu/],
    ['pl', 'column', /wysokość .* pionowego stosu/],
  ] as const)('writes the stack direction in the reader\'s language (%s, %s)', async (locale, direction, hint) => {
    await i18n.changeLanguage(locale);
    seedSelectedFlexChild(direction);

    render(<DesignerShell />);

    expect(screen.getByText(hint)).toBeTruthy();
  });
});
