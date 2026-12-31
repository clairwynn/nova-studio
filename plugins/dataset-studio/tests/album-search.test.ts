import { describe, expect, it } from 'vitest';
import { AlbumSearch, finishEditing } from '../src/albumSearch.js';

const provider = 'stelaxis.dataset-studio';
const request = (id: number, datasetId: unknown, providerId = provider) => ({
  id, kind: 'spotlight.dataset', payload: { providerId, datasetId },
});
const rows = [{ id: '图形 07' }, { id: '图形 07 训练' }];

describe('album search navigation', () => {
  it('resolves the exact catalog entry once across remount checks, back and refresh', () => {
    const search = new AlbumSearch();
    const hit = request(1, '图形 07 训练');
    search.receive(hit, provider, null);
    search.receive(hit, provider, null);
    expect(search.resolve(rows, false)).toEqual({ open: rows[1]!.id });
    search.receive(hit, provider, null);
    expect(search.resolve(rows, false)).toBeUndefined();
    search.receive(request(2, rows[1]!.id), provider, rows[1]!.id);
    expect(search.pending).toBe(false);
    search.receive(request(3, rows[0]!.id), provider, rows[1]!.id);
    expect(search.resolve(rows, false)).toEqual({ open: rows[0]!.id });
  });

  it('retains edits made during refresh, and ignores results after explicit cancellation', () => {
    const search = new AlbumSearch();
    search.receive(request(1, rows[0]!.id), provider, rows[1]!.id);
    expect(search.resolve(rows, true)).toEqual({ warning: finishEditing });
    expect(search.resolve(rows, false)).toBeUndefined();
    search.receive(request(2, rows[1]!.id), provider, null);
    search.cancel();
    search.receive(request(2, rows[1]!.id), provider, null);
    expect(search.resolve(rows, false)).toBeUndefined();
  });

  it('accepts only the latest matching provider and an available album', () => {
    const search = new AlbumSearch();
    let i = 0;
    for (const wrong of ['.', '..', '_original', 'x/y', 'x\\y', ' ', 7, null]) {
      search.receive(request(++i, wrong), provider, null);
      expect(search.pending).toBe(false);
    }
    search.receive(request(++i, rows[0]!.id), provider, null);
    search.receive(request(++i, rows[1]!.id, 'other.provider'), provider, null);
    expect(search.resolve(rows, false)).toBeUndefined();
    for (const list of [[], [{ id: 'A', broken: true }], [{ id: 'A', unreadable: true }]]) {
      search.receive(request(++i, 'A'), provider, null);
      expect(search.resolve(list, false)).toHaveProperty('warning');
    }
    search.receive(request(++i, rows[0]!.id), provider, null);
    search.receive(request(++i, rows[1]!.id), provider, null);
    expect(search.resolve(rows, false)).toEqual({ open: rows[1]!.id });
  });

  it('never redirects a legacy catalog entry to another name after trimming', () => {
    const search = new AlbumSearch();
    const legacy = [{ id: '相册' }, { id: '　相册' }];
    search.receive(request(1, '　相册'), provider, null);
    expect(search.resolve(legacy, false)).toHaveProperty('warning');
    search.receive(request(2, '相册'), provider, null);
    expect(search.resolve(legacy, false)).toEqual({ open: '相册' });
  });
});
