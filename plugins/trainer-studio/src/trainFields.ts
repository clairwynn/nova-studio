import { trainingOptimizers as fallbackOptimizers } from '@stelaxis/plugin-sdk';
export { fallbackOptimizers };
export type { OptimizerDescriptor, OptimizerField } from '@stelaxis/plugin-sdk';
export const optimizerIds = new Set(fallbackOptimizers.map(item=>item.id));
export const samplerOptions=['euler','flowmatch','flowmatch_euler'];
export const attentionOptions={sdpa:'SDPA',flash:'Flash',xformers:'xFormers',sage:'Sage',math:'数学计算'};
export const scheduleOptions=['constant','constant_with_warmup','linear','cosine','cosine_with_warmup','cosine_with_restarts',
  'polynomial','inverse_sqrt','rex','piecewise'];
