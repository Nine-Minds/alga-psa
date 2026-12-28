import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ list: vi.fn(), get: vi.fn() }));
vi.mock('@alga-psa/list-views/actions', () => ({ listListViews: mocks.list, getListView: mocks.get }));
import { loadInitialListView } from './loadInitialListView';

const known = '11111111-2222-4333-8444-555555555555';
const absent = '99999999-2222-4333-8444-555555555555';
const collection = { views: [{ view_id: known, list_key: 'clients', settings: {} }], defaultViewId: null, canShare: false };

beforeEach(() => { mocks.list.mockReset().mockResolvedValue(collection); mocks.get.mockReset(); });

describe('loadInitialListView', () => {
  it('finds a requested view in the collection without a second lookup', async () => {
    const result = await loadInitialListView('clients', known);
    expect(result.view?.view_id).toBe(known);
    expect(mocks.get).not.toHaveBeenCalled();
  });

  it('treats a canonical id absent from a successful collection as invalid, without a second lookup', async () => {
    const result = await loadInitialListView('clients', absent);
    expect(result).toMatchObject({ view: null, invalidView: true });
    expect(mocks.get).not.toHaveBeenCalled();
  });

  it('still looks up ids of another shape, and list errors', async () => {
    mocks.get.mockResolvedValue({ view_id: 'Custom', list_key: 'clients', settings: {} });
    const odd = await loadInitialListView('clients', 'Custom');
    expect(odd.view?.view_id).toBe('Custom');
    expect(mocks.get).toHaveBeenCalledTimes(1);

    mocks.list.mockResolvedValue({ permissionError: 'no' });
    mocks.get.mockResolvedValue({ view_id: absent, list_key: 'clients', settings: {} });
    const afterError = await loadInitialListView('clients', absent);
    expect(afterError.view?.view_id).toBe(absent);
    expect(mocks.get).toHaveBeenCalledTimes(2);
  });

  it('opens with the personal default, unless the address says what to show', async () => {
    mocks.list.mockResolvedValue({ ...collection, defaultViewId: known });
    expect((await loadInitialListView('clients')).view?.view_id).toBe(known);
    expect(await loadInitialListView('clients', undefined, false)).toMatchObject({ view: null, invalidView: false });
  });

  it('rejects a looked-up view that belongs to another list', async () => {
    mocks.get.mockResolvedValue({ view_id: 'Custom', list_key: 'contacts', settings: {} });
    const result = await loadInitialListView('clients', 'Custom');
    expect(result).toMatchObject({ view: null, invalidView: true });
  });
});
