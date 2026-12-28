import type { RemoteTrainContext } from '@stelaxis/plugin-sdk';
import type { ScriptConfig } from '../config/schema.js';
import { sensitiveKey } from '../config/fields.js';
import { checkedContext } from '../runtime/security.js';
import { DEBUG_TEMPLATE } from './builtinTemplates.js';

function variables(root: string, dataset: string, id: string, config: ScriptConfig): Record<string, string> {
  const file = config.scriptMode.configFile;
  const debug = config.scriptMode.templateId === DEBUG_TEMPLATE;
  return {
    ...config.scriptMode.env,
    STELAXIS_RUN_ID: id,
    STELAXIS_JOB_NAME: config.jobName,
    STELAXIS_RUN_DIR: root,
    STELAXIS_DATASET_DIR: dataset,
    STELAXIS_OUTPUT_DIR: root + (debug ? '/.stelaxis-debug-sim' : '/output'),
    STELAXIS_MODELS_DIR: root + '/models',
    STELAXIS_TRIGGER_WORD: config.triggerWord,
    STELAXIS_STEPS: String(config.steps),
    STELAXIS_LR: String(config.optimizer.lr),
    STELAXIS_RANK: String(config.network.linearDim),
    STELAXIS_RESOLUTION: String(config.datasets[0]?.resolution[0] ?? 1024),
    STELAXIS_RESUME_PATH: config.resumeStatePath || config.initWeightsPath,
    STELAXIS_CONFIG_FILE: file ? root + '/user_config.' + file.format : '',
    STELAXIS_CONTROL_DIR: root + '/control',
    STELAXIS_GRACEFUL_STOP_FILE: root + '/.stelaxis_graceful_stop',
  };
}

export function scriptEnvironment(context: RemoteTrainContext, config: ScriptConfig): Record<string, string> {
  const { remoteRunDir, remoteDatasetDir, runId } = checkedContext(context);
  return variables(remoteRunDir, remoteDatasetDir, runId, config);
}

export function previewEnvironment(config: ScriptConfig): Record<string, string> {
  const example = variables('/content/runs/<id>', '/content/runs/<id>/dataset', '<id>', config);
  for (const key of Object.keys(example)) {
    if (sensitiveKey(key) || /(?:TOKEN|PASSWORD|SECRET|KEY|COOKIE|CREDENTIAL|AUTH)/i.test(key)) example[key] = '__REDACTED__';
  }
  return example;
}
