import { z } from 'zod';
import { ScriptModeSchema } from '../config/schema.js';
import { identifier, required } from '../config/fields.js';
import { DEFAULT_TEMPLATE_REGEXES } from '../telemetry/safeRegex.js';

export const UserTemplateSchema = z.object({
  id: identifier, name: required.max(80), description: z.string().max(300).default(''),
  scriptMode: ScriptModeSchema,
}).strict();
export type ScriptTemplate = z.infer<typeof UserTemplateSchema> & { isBuiltin: boolean; isSimulation: boolean };
export const DEBUG_TEMPLATE = 'python-debug-sim';

function builtin(id: string, name: string, description: string, launchCommand: string): ScriptTemplate {
  return {
    id, name, description, isBuiltin: true, isSimulation: id === DEBUG_TEMPLATE,
    scriptMode: ScriptModeSchema.parse({ templateId: id, launchCommand,
      ...(id === DEBUG_TEMPLATE ? {} : DEFAULT_TEMPLATE_REGEXES), env: id === DEBUG_TEMPLATE
      ? {} : { TRAIN_ENTRYPOINT: '', BASE_MODEL: '' } }),
  };
}

export const BUILTIN_TEMPLATES = [
  builtin('diffusers-entrypoint', 'Diffusers', '填写已有的训练入口和底模路径。',
    'python "$TRAIN_ENTRYPOINT" --pretrained_model_name_or_path "$BASE_MODEL" --instance_data_dir "$STELAXIS_DATASET_DIR" ' +
    '--output_dir "$STELAXIS_OUTPUT_DIR" "$STELAXIS_LIMIT_FLAG" "$STELAXIS_LIMIT_VALUE" --learning_rate "$STELAXIS_LR" ' +
    '--rank "$STELAXIS_RANK" --resolution "$STELAXIS_RESOLUTION"'),
  builtin('kohya-entrypoint', 'Kohya', '使用已有的脚本环境、入口和底模。',
    'python "$TRAIN_ENTRYPOINT" --pretrained_model_name_or_path "$BASE_MODEL" --train_data_dir "$STELAXIS_DATASET_DIR" ' +
    '--output_dir "$STELAXIS_OUTPUT_DIR" --network_dim "$STELAXIS_RANK" "$STELAXIS_LIMIT_FLAG" "$STELAXIS_LIMIT_VALUE" ' +
    '--learning_rate "$STELAXIS_LR" --resolution "$STELAXIS_RESOLUTION"'),
  builtin(DEBUG_TEMPLATE, 'Python 调试', '隔离目录内验证脚本环境，跳过安装脚本和全部钩子，不生成模型。', 'python -V'),
] as const;
