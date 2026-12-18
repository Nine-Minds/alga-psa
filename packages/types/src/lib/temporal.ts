import type { Temporal } from '@js-temporal/polyfill';

export type ISO8601String = string;

export interface TemporalDate {
    toJSON(): string;
    toString(): string;
}

// Type guard to check if a value is a Temporal.PlainDate without pulling
// @js-temporal/polyfill into every client bundle that imports @alga-psa/types.
export function isTemporalDate(value: unknown): value is Temporal.PlainDate {
    return (
        typeof value === 'object' &&
        value !== null &&
        (value as { [Symbol.toStringTag]?: unknown })[Symbol.toStringTag] === 'Temporal.PlainDate'
    );
}

// Helper type for dates that can be either Temporal.PlainDate or ISO string
export type DateValue = Temporal.PlainDate | ISO8601String;