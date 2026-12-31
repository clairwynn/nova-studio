const summaries = {
  SERVER_READY: '本机服务已就绪',
  SERVER_REQUEST_FAILED: '本机请求未完成',
  PLUGIN_HANDLER_FAILED: '插件处理请求失败',
  CONTROL_HANDLER_FAILED: '算力插件处理控制请求失败',
  LEGACY_IMPORT_FAILED: '旧版历史导入未完成',
  STARTUP_FAILED: '本机后端启动失败',
  SHUTDOWN_FAILED: '本机后端退出时清理失败',
  EADDRINUSE: '环回端口已占用',
  EACCES: '本机文件或端口权限不足',
  EPERM: '本机系统拒绝此操作',
  ECONNREFUSED: '连接被目标服务拒绝',
  ECONNRESET: '服务连接已中断',
  ETIMEDOUT: '等待服务响应超时',
  EBUSY: '文件或设备正被使用',
  ERR_MODULE_NOT_FOUND: '本机后端缺少依赖模块',
  SQLITE_BUSY: '本机数据库正在使用',
  SQLITE_CORRUPT: '本机数据库完整性检查失败',
  ENOSPC: '磁盘剩余空间不足',
  ENOENT: '本机后端所需文件不存在',
  RUNS_RECONCILED: '任务状态已核对',
  RUN_LOG_WRITE_FAILED: '本机日志批次暂未落库',
  RUN_RECOVERY_FAILED: '任务状态核对未完成',
  KERNEL_READY: '本机后端已就绪',
  DISCOVERY_WARNING: '插件目录扫描遇到无效或重复的清单',
  PLUGIN_OUTPUT: '插件产生本机诊断输出',
  RUNTIME_WARNING: '运行环境发出警告',
  KERNEL_OUTPUT: '本机后端返回诊断输出',
  SHELL_STATUS: '桌面组件记录了状态变更',
} as const;

export type LogFactCode = keyof typeof summaries;
export type LogLevel = 'info' | 'warn' | 'error';

// Never persist or export the exception, stack, path, arbitrary reason or request.
export function logFact(at: unknown, level: unknown, code: unknown, cause?: unknown) {
  if (typeof at !== 'number' || !Number.isSafeInteger(at) || at < 0) return null;
  if (level !== 'info' && level !== 'warn' && level !== 'error') return null;
  if (typeof code !== 'string' || !Object.hasOwn(summaries, code)) return null;
  const summary = summaries[code as LogFactCode];
  if (typeof cause === 'string' && Object.hasOwn(summaries, cause) && cause !== code &&
      /^(?:E[A-Z_]+|SQLITE_[A-Z_]+)$/.test(cause)) {
    return { at, level, code, cause, summary: summary + '（' + summaries[cause as LogFactCode] + '）' };
  }
  return { at, level, code, summary };
}

const modules = new Set(['shell', 'kernel', 'plugins', 'runtime', 'server', 'storage']);

export function logFactFromLine(line: string) {
  try {
    const parsed: unknown = JSON.parse(line);
    if (!parsed || typeof parsed !== 'object') return null;
    const { at, level, code, module, cause } = parsed as Record<string, unknown>;
    const fact = logFact(at, level, code, cause);
    return fact && typeof module === 'string' && modules.has(module) ? { ...fact, module } : fact;
  } catch { return null; }
}
