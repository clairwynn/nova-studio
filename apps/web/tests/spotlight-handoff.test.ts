import { expect, it } from 'vitest';
import { createMemoryRouter } from 'react-router-dom';
import { matchingVisit, prepareHandoff } from '../src/lib/pluginHandoff.js';

const providerId = 'stelaxis.dataset-studio';
const path = '/p/' + providerId;
const data = { kind: 'spotlight.dataset', payload: { providerId, datasetId: '相册 B' } };

it('does not replay a cancelled result on normal navigation, but keeps confirmed navigation intact', async () => {
  const router = createMemoryRouter([{ path: '*' }], { initialEntries: ['/settings'] });
  try {
    const first = prepareHandoff(path, providerId, 1, 1, data);
    const dirty = () => true;
    router.getBlocker('draft', dirty);
    await router.navigate(path, { state: { stelaxisVisit: first.visit } });
    const blocked = router.getBlocker('draft', dirty);
    expect(blocked.state).toBe('blocked');
    blocked.reset!();
    router.deleteBlocker('draft');
    await router.navigate(path);
    expect(matchingVisit(first, path, router.state.location.state)).toBeNull();
    await router.navigate('/settings');
    const next = prepareHandoff(path, providerId, 1, 2, data);
    router.getBlocker('draft', dirty);
    await router.navigate(path, { state: { stelaxisVisit: next.visit } });
    router.getBlocker('draft', dirty).proceed!();
    await Promise.resolve();
    const location = router.state.location;
    expect(location.pathname).toBe(path);
    expect(location.state).toEqual({ stelaxisVisit: next.visit });
    expect(matchingVisit(first, path, location.state)).toBeNull();
    expect(matchingVisit(next, path, location.state)?.handoff.payload).toEqual(data.payload);
    expect(matchingVisit(next, '/settings', location.state)).toBeNull();
  } finally { router.dispose(); }
});

it('does not put names in the URL or history, and ignores stale same-path requests', () => {
  const prior = prepareHandoff(path, providerId, null, 1, data);
  const later = prepareHandoff(path, providerId, null, 1, data);
  const state = { stelaxisVisit: prior.visit };
  expect(JSON.stringify(state)).not.toContain(data.payload.datasetId);
  expect(matchingVisit(later, path, state)).toBeNull();
  expect(matchingVisit(null, path, state)).toBeNull();
  expect(matchingVisit(prior, path, state)).toBe(prior);
});
