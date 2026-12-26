import { CONTROL_CHAR_RE } from './fieldGuards.js';
import type { ParseResult, StartTrainPayload } from './requestSchemas.js';

type SourceFields = Pick<StartTrainPayload, 'datasetId' | 'datasetProviderId' | 'localDatasetPath'>;

export function parseTrainingDatasetInput(input: Record<string, unknown>, required = true): ParseResult<SourceFields> {
  const datasetId = typeof input.datasetId === 'string' ? input.datasetId.trim() : '';
  const datasetProviderId = typeof input.datasetProviderId === 'string' ? input.datasetProviderId.trim() || undefined : undefined;
  if (input.localDatasetPath === undefined) {
    if (required && !datasetId) return { success: false, error: '缺少数据集 datasetId 或本机文件夹' };
    return { success: true, data: { datasetId, datasetProviderId } };
  }
  const raw = input.localDatasetPath;
  if (typeof raw !== 'string' || !raw.trim() || raw.length > 1024 || CONTROL_CHAR_RE.test(raw)) {
    return { success: false, error: '本机数据文件夹路径无效' };
  }
  if (datasetId || datasetProviderId) return { success: false, error: '只能选择一种数据来源' };
  return { success: true, data: { datasetId: '', localDatasetPath: raw.trim() } };
}
