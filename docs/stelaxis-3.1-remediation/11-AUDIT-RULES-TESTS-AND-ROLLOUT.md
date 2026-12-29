# 11 · 静态检查规则、分批排期、回归测试与性能基准

本文档汇总 `scripts/audit-ui-copy.mjs` 需新增的 CI 静态检查、4 批实施排期、自动化回归用例与硬性能验收指标。

## 1. `scripts/audit-ui-copy.mjs` 强化规则

在既有文案检查基础上新增以下阻断项（退出码 `0` 才允许合入）：

1. **零禁用词与零说教词全量覆盖**（修正漏检 `CleanPane.tsx:79` `建议保留` 与 `DatasetImportModal.tsx` `零拷贝联接`）：扫描所有活跃 `.tsx`/`.ts`（含 `Badge`、`SegmentedControl`、Tooltip、错误文案），禁用：
   - AI 套话：`赋能`、`闭环`、`生态`、`矩阵`（线性代数 `B/A 矩阵`、`TF32 矩阵` 白名单除外）、`全景`、`战役`、`底座`、`抓手`、`革命性`、`极致`、`一站式`、`无感`、`无缝`、`全链路`、`智能化`、`智能`、`魔法`、`炼丹`、`星枢`；
   - 说教/指导词：`建议`、`推荐`、`试试`、`你可以`、`请先尝试`、`最好`、`优先选择`、`小贴士`、`注意不要`、`recommended`、`suggested`；
   - 规则定义自身、旧名对照表及历史归档目录排除误报。
2. **禁止非 Portal 底部通知占位**：禁止 `ToastProvider` 以 flex 文档流渲染在 `<AppShell>` 外层缩放视口。
3. **禁止异步请求热路径同步重 I/O**：检查服务端路由与列表接口中未豁免的 `readSync`/`copyFileSync`/`inflateRawSync`/`PNG.sync`/`new AdmZip`。
4. **禁止 `req.body as` 强转**：所有插件 HTTP 写路由必须经 Zod `.parse`/`.safeParse` 校验（覆盖 `provider-colab`）。
5. **禁止全屏 `backdrop-filter: blur`** / `backdrop-blur-*` 覆盖模态背景层。
6. **禁止 Python 内嵌脚本调用裸 `"bash"`**：统一使用 `shutil.which("bash") or "bash"`。
7. **禁止跨文件残留死目录**：断言不存在已退役目录 `plugins/trainer-studio/src/ui/`（Batch 4 完成启用）及已移除路由 `diagnostic-fix`。

## 2. 4 批整改排期与并行分工

| 批次 | 优先级 | 并行工作包 | 负责范围与依赖 |
| :---: | :---: | :--- | :--- |
| **Batch 1** | P0 止血 | 1A 通知与壳层 | `apps/web/src/lib/toast.tsx`、`QuitGuardModal`、`PluginsPage`、`TopbarWidget`（多余 `$`） |
| **Batch 1** | P0 止血 | 1B 风暴与同步冻结 | `comfyui/monitor.ts`（1s WS）、`workflow-automation/dispatch.ts`（5s API）、`storage-cloud`（`GET /sources`、`GET /cache`） |
| **Batch 1** | P0 止血 | 1C 漏卡与补丁 | `patch_colab_cli.py`（`NOVA-PATCH` 迁移）、`deployment.ts` 复用保护、`v3/compute.ts` 泄漏回收、`wslTransport.ts` 强杀、`pendingAllocations` 路由/UI、`sidecar.rs` `300ms` 探活 |
| **Batch 1** | P0 止血 | 1D 体检与误杀 | `dataset-studio/analyzer.ts`（`pair`/`video`）、`artifactScanner.ts:5` 正则、公开仓误带 `HF_TOKEN` 与完整文件 URL 解析 |
| **Batch 2** | P1 核心 | 2A 训练内核 | `plugins/training-engine/runtime/stelaxis_train/`（单样本缓存+卸载、量化、损失/优化器、`anima`/`moss`、`LoCon`、`loraPrecision`/`numWorkers`、Kohya 导出、空转项） |
| **Batch 2** | P1 核心 | 2B 引擎与脚本 | 开放模型包、纯云端三类证明、异步钩子与 stderr、持久化授权、模型包原地升级与管理页 |
| **Batch 2** | P1 核心 | 2C 创作者工作台 | 「核心」页签、吸顶显存条、全量优化器（含 `automagic3`）动态表单、粘贴导入、三源模型选择器、`paused` 保护、Step 1–4/监控/历史 |
| **Batch 2** | P1 核心 | 2D 数据集性能 | 增量索引、`ETag` 缩略图、WD14 常驻 Worker、`worker_threads` WebP、`archiveImport`、`dryRun` 豁免 |
| **Batch 3** | P1 加固 | 3A 启动与微内核 | 原生并行开屏、动态端口、`kernel_log`/诊断包脱敏、SQLite 索引与批量 `appendLog`、微内核异步化、SSE 批处理与指数退避 |
| **Batch 3** | P1 加固 | 3B 抢卡与云端 | `(accountId, tier)` 持久化冷却、并发余量打分、降级备选档位、`nvidia-smi` 重试、HF/MS/Civitai 搜索与文件树、HTTP Range `safetensors` 头校验、`.part` 稳定续传 |
| **Batch 3** | P1 加固 | 3C 队列/存储/Colab | `pipelineSchema`/`heldCu()`/`push-comfy`、`GuardDefaultsTab`、`accountLogin` 回滚、独占锁与 Zod、`comfyTypes` 元数据与 `backup`/`hotInstall` |
| **Batch 4** | P2 清理 | 4A 清理与验收 | 移除 `trainer-studio/src/ui/*`、`diagnosticFixRoute.ts`、旧 `ComfyRunningPanel`、旧 `datasetRoutes.ts`；`SidebarVisitor` 懒加载/剥离；扩充 `audit-ui-copy.mjs`；全量回归与基准 |

## 3. 核心自动化回归用例（测试范围）

1. **通知与弹窗**：`QuitGuardModal` 停卡失败时错误可见、不被遮罩遮盖、不自动消失；连弹 3 条 error 不丢 success 反馈；窗口聚焦时不触发系统原生通知。
2. **启动与端口**：占用 `8675` 时自动切换空闲端口并正常进入主界面；模拟 `300ms` 探活超时不误报 `InvalidData`；诊断包内含脱敏后最近 500 行日志且零密钥泄露。
3. **补丁迁移与抢卡**：构造含 `NOVA-PATCH` + `.nova-orig` 的夹具目录验证平滑迁至 `STELAXIS-PATCH` 与 `--rollback`；验证 `exit 77` 不写 pending、`exit 78` 写 pending；验证 ComfyUI 复用经过 `protectReusedSession`；验证 Trainer v3 分配后中止会释放非 G4 新卡；验证 `is503` 遵守 `maxAttempts` 与退避；验证队列 `503`/`412` 不触发崩溃熔断；验证 `GuardDefaultsTab` 填 `0`/非法值不静默变无限制。
4. **云端选模与传输**：验证公开仓带全局 `HF_TOKEN` 仍走 `hf-mirror`；验证 HF `/resolve/main/file.safetensors` 不拉整仓；验证 HTTP 200 HTML 被拒收不进缓存；验证 `main` 换新 `expectedSha256` 触发刷新；验证 Trainer v3 磁盘预检不双计且删 `/selected-model`；验证 Range `safetensors` 头解析与分片缺片拦截；验证 `.part` 重试跨 `remoteRunDir` 续传。
5. **训练内核与工作台**：验证单样本 `TensorCache` 在 `batchSize=2 + shuffle` 下高命中并释放 VAE/TE；验证 `loraPrecision=fp32` + `mixedPrecision=bf16`；验证 `automagic3` 与 `Automagic` 乘法缩放；验证 `anima` `batchSize=2`；验证 `artifactScanner` 放行 `training_lora.safetensors`；验证 `paused` 切回第 2 步不丢续训状态；验证 `ParamGroupPreset` 跨模式禁用；验证 `CodeDrawer` 语法错不静默关闭；验证粘贴 30 行样本参数表字段映射与未识别行明示。
6. **数据集**：验证 `pair` 模式 1/2 与 `video` 体检计数正确；验证 1,000 图单条改标注为 `O(1)` 不全盘重扫；验证缩略图带 `ETag` 与强缓存；验证 WD14 连续打标只启动 1 次 Worker；验证 `dryRun: true` 在训练引用锁期间可预览；验证 `archiveImport` 拦截伪造 `declaredSize` zip 炸弹。
7. **风暴与性能**：模拟 ComfyUI `/ws` 断开维持 HTTP 存活 60s，断言 `getOverview` 调用次数受退避约束（非 60 次）；模拟队列余额未知挂起 60s，断言 `usage.refreshAll` 不按 5s 狂刷；断言 `TopbarWidget` 无字面量 `$`。

## 4. 硬性能验收基准

| 指标 | 目标值 |
| :--- | :--- |
| 首屏 JS gzip（不含按需 chunk） | `< 150 KB gz`（目标 `<= 135 KB gz`） |
| 冷启动原生开屏首帧可见 | `< 400 ms` |
| 微内核就绪至 `/api/core/health` 200 | `< 1,500 ms` |
| 10,000 行训练日志渲染 DOM 节点数 | 恒定（虚拟滚动） |
| `GET /sources`（10 个已缓存大权重）响应时间 | `< 100 ms`（零同步全文件哈希） |
| 1,000 图相册单条标注保存 | `< 30 ms`（`O(1)` 增量更新） |
| WD14 连续打标 100 图 Python 启动次数 | `1` 次（常驻 Worker） |
| `stelaxis_train` 缓存命中后读图/解码次数 | `0` 次 |
| 单次启动 `runtime.pack` 压缩构建次数 | `1` 次（复用 Bundle） |
| 插件连续热重载 20 轮后残留定时器/监听器 | `0` 增量 |
