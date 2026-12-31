import { describe, expect, it } from 'vitest';
import {
  buildTicketDescription,
  buildTicketTitle,
} from '../../lib/service-requests/providers/builtins/ticketOnlyExecutionProvider';

const ASSET_REF = 'asset:22222222-2222-4222-8222-222222222222';
const PRODUCT_REF = 'product:33333333-3333-4333-8333-333333333333';
const formSchema = {
  fields: [
    { key: 'laptop', type: 'equipment', label: 'Equipment' },
    { key: 'notes', type: 'long-text', label: 'Notes' },
  ],
};
const format = { locale: 'en', yes: 'Yes', no: 'No' };
const ctx = (payload: Record<string, unknown>, schema: Record<string, unknown> | undefined = formSchema) => ({
  formSchema: schema,
  payload,
  format,
});
const DEF = 'abcdef12-0000-4000-8000-000000000000';
const allText = (json: string) => JSON.stringify(JSON.parse(json));

describe('buildTicketTitle with Equipment answers', () => {
  it.each([
    ['asset', ASSET_REF, 'Latitude 5440 (LT-1)'],
    ['product', PRODUCT_REF, 'Tin Man USB-C Dock'],
  ])('uses the resolved %s name in the fallback chain', (_kind, ref, name) => {
    const payload = { laptop: ref, __equipment_names: { [ref]: name } };
    expect(buildTicketTitle(ctx(payload), DEF, {})).toBe(name);
  });

  it.each([ASSET_REF, PRODUCT_REF])('skips an unresolved equipment answer (%s)', (ref) => {
    const title = buildTicketTitle(ctx({ laptop: ref, notes: 'Need it Monday' }), DEF, {});
    expect(title).toBe('Need it Monday');
    expect(buildTicketTitle(ctx({ laptop: ref }), DEF, {})).toBe('Service Request abcdef12');
  });

  it('never uses the names map itself as a title', () => {
    const payload = { __equipment_names: { [ASSET_REF]: 'Latitude' } };
    expect(buildTicketTitle(ctx(payload), DEF, {})).toBe('Service Request abcdef12');
  });

  it('gives an Equipment field named by titleFieldKey its name, or falls through without one', () => {
    const named = { laptop: ASSET_REF, notes: 'Hello', __equipment_names: { [ASSET_REF]: 'Latitude 5440' } };
    expect(buildTicketTitle(ctx(named), DEF, { titleFieldKey: 'laptop' })).toBe('Latitude 5440');
    expect(buildTicketTitle(ctx({ laptop: ASSET_REF, notes: 'Hello' }), DEF, { titleFieldKey: 'laptop' })).toBe('Hello');
  });
});

describe('buildTicketTitle with free text outside an Equipment field', () => {
  const textSchema = { fields: [{ key: 'summary', type: 'short-text', label: 'Summary' }] };

  it.each(["asset: laptop won't boot", 'product: need a new dock', ASSET_REF])(
    'uses %s as plain text',
    (answer) => {
      expect(buildTicketTitle(ctx({ summary: answer }, textSchema), DEF, {})).toBe(answer);
    },
  );

  it('still resolves a valid reference that has a recorded name', () => {
    const payload = { summary: ASSET_REF, __equipment_names: { [ASSET_REF]: 'Latitude 5440' } };
    expect(buildTicketTitle(ctx(payload, textSchema), DEF, {})).toBe('Latitude 5440');
  });
});

describe('buildTicketDescription with Equipment answers', () => {
  it.each([
    ['asset', ASSET_REF, 'Latitude 5440 (LT-1)'],
    ['product', PRODUCT_REF, 'Tin Man USB-C Dock'],
  ])('shows the %s by name and no names row or raw reference', (_kind, ref, name) => {
    const text = allText(
      buildTicketDescription(ctx({ laptop: ref, __equipment_names: { [ref]: name } }), {}),
    );
    expect(text).toContain(name);
    expect(text).not.toContain('__equipment_names');
    expect(text).not.toContain(ref);
  });

  it('shows no raw reference when the name is missing, and still no names row', () => {
    const text = allText(buildTicketDescription(ctx({ laptop: ASSET_REF, __equipment_names: {} }), {}));
    expect(text).not.toContain(ASSET_REF);
    expect(text).not.toContain('__equipment_names');
  });
});
