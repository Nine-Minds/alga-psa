// @vitest-environment jsdom
import React from 'react';
import { render, screen, within } from '@testing-library/react';
import { expect, it } from 'vitest';
import { MetricCard } from './reportPrimitives';
import { BucketList } from './modules/reportShared';

it('links zero counts and includes the entire bucket bar in the link', () => {
  const metric = '/msp/tickets?reportScope=client&reportWhere=created';
  const bucket = '/msp/tickets?reportScope=client&reportWhere=older';
  render(<>
    <MetricCard label="Created" value={0} href={metric} />
    <MetricCard label="Other metric" value={0} />
    <BucketList title="Aging" buckets={[{ label: 'Older tickets', count: 0, href: bucket }]} emptyText="Empty" />
  </>);
  expect(screen.getByRole('link', { name: 'Created 0' }).getAttribute('href')).toBe(metric);
  const link = screen.getByRole('link', { name: 'Older tickets 0' });
  expect(link.getAttribute('href')).toBe(bucket);
  expect(within(link).getByText('0')).toBeTruthy();
  expect(link.querySelector('[aria-hidden="true"]')).toBeTruthy();
  expect(screen.queryByRole('link', { name: 'Other metric 0' })).toBeNull();
});
