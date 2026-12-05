import { describe, expect, it } from 'vitest';
import { MAX_LABELS_PER_REQUEST } from '@alga-psa/types';
import { chunkLabelBatches, expandLabelCopies } from './LabelPrintDialog';

const sameFor = (count: number) => () => count;

describe('physical label copies', () => {
  it('keeps copies adjacent and preserves input batch order', () => {
    expect(expandLabelCopies(['A', 'B', 'C'], sameFor(2))).toEqual(['A', 'A', 'B', 'B', 'C', 'C']);
  });

  it('supports single labels and clamps invalid copy counts', () => {
    expect(expandLabelCopies(['A', 'B'], sameFor(1))).toEqual(['A', 'B']);
    expect(expandLabelCopies(['A'], sameFor(0))).toEqual(['A']);
    expect(expandLabelCopies(['A'], sameFor(1000))).toHaveLength(999);
    expect(expandLabelCopies(['A'], sameFor(Number.NaN))).toEqual(['A']);
  });

  it('asks for a count per subject, so a quantity per product is the same mechanism', () => {
    const quantities: Record<string, number> = { A: 3, B: 1, C: 2 };
    expect(expandLabelCopies(['A', 'B', 'C'], (id) => quantities[id])).toEqual([
      'A', 'A', 'A', 'B', 'C', 'C',
    ]);
  });
});

describe('chunkLabelBatches', () => {
  const subjects = (spec: Array<[string, number]>) =>
    spec.flatMap(([recordId, count]) => Array.from({ length: count }, () => ({ recordId })));

  it('sends one request when the job fits the cap', () => {
    const labels = subjects([['a', 120], ['b', 80]]);
    expect(chunkLabelBatches(labels, MAX_LABELS_PER_REQUEST)).toEqual([labels]);
  });

  it('splits past the cap at whole-record boundaries, in order', () => {
    const batches = chunkLabelBatches(subjects([['a', 150], ['b', 100], ['c', 10]]), MAX_LABELS_PER_REQUEST);
    expect(batches.map((batch) => batch.length)).toEqual([150, 110]);
    // No record's labels are spread over two requests, and record order is unchanged.
    expect(batches.map((batch) => [...new Set(batch.map((s) => s.recordId))])).toEqual([['a'], ['b', 'c']]);
  });

  it('splits one record that alone exceeds the cap, because nothing else can print it', () => {
    const batches = chunkLabelBatches(subjects([['a', 2], ['b', 450]]), MAX_LABELS_PER_REQUEST);
    expect(batches.map((batch) => batch.length)).toEqual([2, 200, 200, 50]);
    expect(batches.flat()).toHaveLength(452);
  });

  it('every label is sent exactly once, in order', () => {
    const labels = subjects([['a', 7], ['b', 199], ['c', 1]]);
    expect(chunkLabelBatches(labels, MAX_LABELS_PER_REQUEST).flat()).toEqual(labels);
    expect(chunkLabelBatches([], MAX_LABELS_PER_REQUEST)).toEqual([]);
  });
});
