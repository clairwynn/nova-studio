import type { RemoteTrainContext } from '@stelaxis/plugin-sdk';
import type { ScriptConfig } from '../config/schema.js';
import { sensitiveKey } from '../config/fields.js';
import { checkedContext } from '../runtime/security.js';
import { DEBUG_TEMPLATE } from './builtinTemplates.js';
import { scriptInputFilename } from './configInputs.js';

function variables(root: string, dataset: string, id: string, config: ScriptConfig): Record<string, string> {
  const file = config.scriptMode.configFile;
  const debug = config.scriptMode.templateId === DEBUG_TEMPLATE;
  const resolutions = config.datasets.filter(item => !item.isReg).flatMap(item => item.resolution);
  const uniqueResolutions = [...new Set(resolutions)];
  const byEpoch = config.horizonMode === 'epochs';
  return {
    ...config.scriptMode.env,
    STELAXIS_RUN_ID: id,
    STELAXIS_JOB_NAME: config.jobName,
    STELAXIS_RUN_DIR: root,
    STELAXIS_DATASET_DIR: dataset,
    STELAXIS_OUTPUT_DIR: root + (debug ? '/.stelaxis-debug-sim' : '/output'),
    STELAXIS_MODELS_DIR: root + '/models',
    STELAXIS_TRIGGER_WORD: config.triggerWord,
    STELAXIS_STEPS: byEpoch ? '0' : String(config.steps),
    STELAXIS_EPOCHS: String(config.epochs),
    STELAXIS_HORIZON_MODE: config.horizonMode,
    STELAXIS_LIMIT_FLAG: byEpoch
      ? config.scriptMode.templateId === 'kohya-entrypoint' ? '--max_train_epochs' : '--num_train_epochs'
      : '--max_train_steps',
    STELAXIS_LIMIT_VALUE: String(byEpoch ? config.epochs : config.steps),
    STELAXIS_BATCH_SIZE: String(config.batchSize),
    STELAXIS_GRAD_ACCUM: String(config.gradAccum),
    STELAXIS_SEED: config.seed === null ? '' : String(config.seed),
    STELAXIS_DETERMINISTIC: config.deterministic ? '1' : '0',
    STELAXIS_OUTPUT_FORMAT: config.outputFormat,
    STELAXIS_LR: String(config.optimizer.lr),
    STELAXIS_RANK: String(config.network.linearDim),
    STELAXIS_RESOLUTION: String(uniqueResolutions[0] ?? 1024),
    STELAXIS_RESOLUTIONS: uniqueResolutions.length ? uniqueResolutions.join(',') : '1024',
    STELAXIS_RESUME_PATH: config.resumeStatePath || config.initWeightsPath,
    STELAXIS_CONFIG_FILE: file ? root + '/' + scriptInputFilename.parse(file.filename) : '',
    STELAXIS_CONTROL_DIR: root + '/control',
    STELAXIS_GRACEFUL_STOP_FILE: root + '/.stelaxis_graceful_stop',
  };
}

export function scriptEnvironment(context: RemoteTrainContext, config: ScriptConfig): Record<string, string> {
  const { remoteRunDir, remoteDatasetDir, runId } = checkedContext(context);
  return variables(remoteRunDir, remoteDatasetDir, runId, config);
}

export function previewEnvironment(config: ScriptConfig, context?: RemoteTrainContext): Record<string, string> {
  const example = context ? scriptEnvironment(context, config)
    : variables('/content/runs/<id>', '/content/runs/<id>/dataset', '<id>', config);
  for (const key of Object.keys(example)) {
    if (sensitiveKey(key) || /(?:TOKEN|PASSWORD|SECRET|KEY|COOKIE|CREDENTIAL|AUTH)/i.test(key)) example[key] = '__REDACTED__';
  }
  return example;
}
