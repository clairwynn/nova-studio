import { describe, expect, it } from 'vitest';
import { summarizeDatasetHealth } from '../src/datasetHealth.js';
import { mediaModality } from '../src/datasetModes.js';
import { evaluateDatasetHealthCheck } from '../src/preflightDataset.js';

describe('training dataset modality gates',()=>{
  const check=(fields:Parameters<typeof summarizeDatasetHealth>[0])=>
    evaluateDatasetHealthCheck({datasetName:'synthetic',health:summarizeDatasetHealth(fields)!});
  it('separates unpaired, depth and unsupported media failures from corrupt sample counts',()=>{
    expect(check({totalImages:4,unpairedFiles:['synthetic']}).code).toBe('DATASET_UNPAIRED');
    expect(check({totalImages:4,truncatedByDepth:true}).code).toBe('DATASET_SCAN_INCOMPLETE');
    expect(check({totalImages:4,modality:'video'}).code).toBe('DATASET_MODALITY_UNSUPPORTED');
    expect(check({totalImages:4,modality:'pair'}).metrics?.corruptedCount).toBe(0);
    expect(mediaModality([{kind:'image'},{kind:'pair'}])).toBe('mixed');
  });
  it('preserves image advisory thresholds and distinguishes an explicit blocked readiness',()=>{
    expect(check({totalImages:10,missingCaptionFiles:['abc'],readyForTraining:false}).severity).toBe('warning');
    expect(check({totalImages:10,corruptedFiles:[1,2,3]}).code).toBe('DATASET_CORRUPT_RATIO_EXCEEDED');
    expect(check({totalImages:10,readyForTraining:false}).code).toBe('DATASET_NOT_READY');
    expect(check({totalImages:10}).code).toBe('DATASET_OK');
  });
});
