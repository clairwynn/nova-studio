import { describe, expect, it } from 'vitest';
import { datasetSelectionKey, makeTrainingPayload, readTrainerDraft } from '../src/trainerDraft.js';
import { getUsableDraftCu } from '../src/useTrainerDraftEstimate.js';

const dataset = { id: 'ds-1', name: 'Offline fixture', providerId: 'stelaxis.dataset-mock' };
const incoming = {
  jobName: 'next_lora', datasetId: dataset.id, datasetProviderId: dataset.providerId, engineId: 'non-default',
  profileId: 'profile', learningRate: 1e-4, loraRank: 32, steps: 1000, hardware: 'L4',
  storageFavorite: 'source', storageFavoriteIdentity: 'a'.repeat(64), reuseSession: 's-1',
  expectedAccountId: 'acct-expected', resumeCheckpointPath: 'C:/offline/resume.safetensors',
};
const receive = () => readTrainerDraft({
  id: 10, kind: 'trainer.workflow-draft', payload: { mode: 'queue', draft: incoming, estimatedCu: 1.25 },
});

describe('P17 trainer draft isolation', () => {
  it('builds an independent queue payload after the incoming draft is discarded', () => {
    const inherited = receive();
    expect(inherited).not.toBeNull();
    const selected = { learningRate: 1e-4, loraRank: 32, steps: 1000 };
    expect(makeTrainingPayload(inherited, dataset, 'non-default', selected)).toMatchObject(incoming);
    expect(makeTrainingPayload(null, dataset, 'default-engine', selected)).toEqual({
      ...selected, engineId: 'default-engine', datasetId: dataset.id, datasetProviderId: dataset.providerId,
    });
  });

  it('uses the imported estimate only for the matching dataset, hardware and single original parameter combination', () => {
    const inherited = receive();
    const exact = { datasetKey: datasetSelectionKey(dataset), learningRates: [1e-4], loraRanks: [32], stepsList: [1000] };
    expect(getUsableDraftCu(inherited, exact)).toBe(1.25);
    expect(getUsableDraftCu(inherited, { ...exact, datasetKey: 'another-dataset' })).toBeNull();
    expect(getUsableDraftCu(inherited, { ...exact, hardware: 'A100' })).toBeNull();
    expect(getUsableDraftCu(inherited, { ...exact, loraRanks: [16] })).toBeNull();
    expect(getUsableDraftCu(inherited, { ...exact, stepsList: [1000, 2000] })).toBeNull();
    expect(getUsableDraftCu(inherited, { ...exact, learningRates: [2e-4] })).toBeNull();
  });

  it('blocks an unpinned favorite draft instead of inheriting a mutable model identifier', () => {
    const { storageFavoriteIdentity: _, ...draft } = incoming;
    expect(readTrainerDraft({ id: 12, kind: 'trainer.workflow-draft', payload: { mode: 'grid', draft } })).toBeNull();
  });
});
