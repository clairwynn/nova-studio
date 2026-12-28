# 卷 5：战役 III — 两大全新核心插件独立开发（Phase 11–13）

> **历史基线参考** · 本文保留早期阶段的设计与验收口径。当前实现见[项目入口](../../README.md)和[3.x 设计参考](../stelaxis-3x/README.md)。

本卷从零独立设计与实现两个高价值全新插件：
1. **`nova.storage-cloud`**（Phase 11–12）：云端存储与多源模型下载/缓存复用/产物归档分发引擎，服务于炼丹与 ComfyUI 两条主线。
2. **`nova.workflow-automation`**（Phase 13）：工作流自动化、排队续训、多配方网格对比实验与通知引擎。

两个新插件均严格遵守 `docs/PLUGIN_DEVELOPMENT.md` 规范：独立目录、独立 `nova.plugin.json`、仅依赖 `@nova/plugin-sdk` 与 `@nova/ui`、支持运行时热启停与卸载。

---

## Phase 11：新插件 `nova.storage-cloud`（上）— 多源云端直下与镜像加速

### 1. 阶段目标与边界
- **目标**：创建官方新插件 `plugins/storage-cloud`，注册 `StorageCloudProvider`，实现面向 HuggingFace、ModelScope、Civitai 与通用直链的**云端并发直下**（直接由云端 VM 拉取，不经本机带宽中转），支持国内镜像加速、`hf_transfer` / `aria2c` 断点续传与 SHA-256 完整性校验。
- **不做**：不在此阶段实现 Google Drive / 远端持久化缓存复用与产物多目标归档（在 Phase 12 完成）。
- **前置依赖**：Phase 02（`StorageCloudProvider` 槽位与 `storage` 插件分类）。

### 2. 涉及文件与插件清单
- `[NEW]` `plugins/storage-cloud/nova.plugin.json`（`id: "nova.storage-cloud"`, `category: "storage"`, `contributes.group: "storage"`, `navItems: [{ id: "storage-cloud", label: "模型与存储", path: "/p/nova.storage-cloud", icon: "HardDrive", section: "storage" }]`）
- `[NEW]` `plugins/storage-cloud/package.json` & `tsconfig.json`
- `[NEW]` `plugins/storage-cloud/src/sources.ts`（4 大源站 URL 解析器与鉴权头构造：HuggingFace / HF-Mirror、ModelScope、Civitai、直链；强校验防 SSRF/命令注入）
- `[NEW]` `plugins/storage-cloud/src/remoteDownloader.ts`（生成云端 Python/Bash 并发下载脚本：优先 `hf_transfer` + `huggingface_hub` / `modelscope` / `aria2c -x 8 -s 8 -c`，实时输出结构化 `__NOVA_DL__` 进度 JSONL）
- `[NEW]` `plugins/storage-cloud/src/modelLibrary.ts`（持久化用户收藏的常用底模/VAE/LoRA 源清单，支持分类标签与一键检测源站可达性）
- `[NEW]` `plugins/storage-cloud/src/server.ts`（注册 `StorageCloudProvider` + REST 路由：`GET /sources`、`POST /sources`、`DELETE /sources/:id`、`POST /check-access`、`POST /download-to-session`）
- `[NEW]` `plugins/storage-cloud/src/client.tsx`（极简模型源管理页：收藏模型清单、源站可达性/Token 状态胶囊、常用镜像开关）
- `[NEW]` `plugins/storage-cloud/tests/storage.test.ts`

### 3. 数据模型与接口契约
- 插件设置项（`nova.plugin.json -> contributes.settings`）：
  - `hfEndpoint`：HuggingFace 端点（默认 `https://huggingface.co`，可选镜像 `https://hf-mirror.com`）
  - `civitaiToken`：`password` 密钥类型（仅以 `0600` 临时文件注入云端并退出即毁，绝不入日志）
  - `modelscopeToken`：`password` 密钥类型（选填）
  - `downloadConcurrency`：并发连接数（默认 `8`，范围 `1–16`）
- 云端下载进度协议（stdout JSONL）：
  ```json
  __NOVA_DL__ {"role":"transformer","downloaded":12884901888,"total":23800000000,"speed":419430400,"stage":"downloading"}
  ```
- 鉴权文件注入铁律：云端下载脚本一律读取 `/tmp/.nova_dl_secrets_<id>`（`chmod 0600`），脚本 `trap 'rm -f ...' EXIT` 保证无论成功失败均瞬间销毁密钥文件。

### 4. 核心流程与状态机
1. 接收 `EnsureAssetsRequest`（来自 `trainer-studio`、`workload-comfyui` 或本插件手动测试）。
2. 校验每个 `ModelAssetSource` 的 `sourceType` 与 `repoOrUrl`（禁止 shell 元字符、禁止非 `http/https` 直链）。
3. 在云端 VM 通过 `ComputeProvider.exec` 启动下载器：
   - HF Repo：启用 `HF_HUB_ENABLE_HF_TRANSFER=1` 并支持单文件过滤（`allow_patterns`）避免拉下无用权重副本；
   - ModelScope：调用 `modelscope` Python API 或直链；
   - Civitai / 直链：使用 `aria2c --continue=true --max-connection-per-server=8` 断点续传。
4. 实时解析 `__NOVA_DL__` 行并通过 `ctx.events.emit({ type: 'storage.download.progress', ... })` 推送前端进度条。
5. 若资产声明 `sha256`，下载完毕强制执行 `sha256sum` 校验，不匹配则删除损坏文件并报错。

### 5. 交互与极简 UI 规范
- 主标题仅留 `模型与存储`；首屏展示 2 个标签页：`模型源`（底模/VAE/节点源清单 + 添加/测速）与 `云端缓存`（Phase 12 启用）。
- 源站状态用 3 枚极简徽章表达：`HF 就绪` / `ModelScope 就绪` / `Civitai 未配置 Token`。

### 6. 跨插件联动与降级行为
- 通过 `ctx.registry.registerStorageProvider(...)` 暴露标准能力；不直接 `import` 任何其他插件。
- `checkSourceAccess` 在本机直接对源站做轻量 `HEAD` 探测（自动遵循环境代理），供 Phase 14 训练前预检秒级拦截无权限受限底模。

### 7. 硬验收门禁
- `plugins/storage-cloud/tests/storage.test.ts`：4 类源站 URL 合法性/注入拦截单测、`__NOVA_DL__` 解析单测、密钥文件 `trap` 清理脚本断言、SHA256 校验脚本生成断言。
- `node scripts/build-plugins.mjs` 自动发现并编译 `storage-cloud`；`pnpm verify` 全绿；浏览器验证「模型与存储」页面 0 报错。

---

## Phase 12：新插件 `nova.storage-cloud`（下）— 云端缓存复用与产物多目标归档

### 1. 阶段目标与边界
- **目标**：彻底解决云端每次重开卡都要重复下载 15–30GB 底模与训练结束后手工搬运权重的两大痛点——实现 **Google Drive / 云端持久化卷缓存索引与秒级复用**，以及**训练产物多目标原子归档分发**（本机目录 + 云盘归档 + 本机 ComfyUI LoRA 目录）。
- **不做**：不强行自动开启 Google Drive 挂载（严格尊重用户显式开关）。
- **前置依赖**：Phase 11。

### 2. 涉及文件与插件清单
- `[NEW]` `plugins/storage-cloud/src/cacheIndex.ts`（云端底模缓存清单管理：以 `cacheKey = sha256(sourceType|repoOrUrl|revision|filename)` 建索引，记录云盘路径、体积、最近命中时间与清理策略）
- `[NEW]` `plugins/storage-cloud/src/artifactArchiver.ts`（训练产物的多目标归档引擎：本机输出目录规范化归档、按任务名隔离拷贝至本机 ComfyUI `models/loras/nova/<jobName>/`、可选上传归档至云端 Drive）
- `[MODIFY]` `plugins/storage-cloud/src/remoteDownloader.ts`（下载前先查云端缓存目录 `/content/drive/MyDrive/NovaCache/models/<cacheKey>`：命中并核验文件完整则直接软链/高速复制到 `/content/models/`，实现 **0 网络流量秒级就绪**；未命中且开启「写回缓存」时，下载完成后原子写入云端缓存）
- `[MODIFY]` `plugins/storage-cloud/src/server.ts` & `client.tsx`（实现 `listCachedModels`、`evictCacheEntry`、`archiveArtifacts`；补齐「云端缓存」标签页与缓存空间可视化清理按钮）

### 3. 数据模型与接口契约
- 缓存目录结构（云端持久化卷内）：
  ```text
  /content/drive/MyDrive/NovaCache/
    ├── index.json
    └── models/<cacheKey>/
        ├── .complete.json   # {"sha256": "...", "bytes": 23800000000, "ts": 1797...}
        └── <model files...>
  ```
- `ArchiveArtifactRequest` 执行原子策略：
  1. 先校验源目录存在至少 1 个 `.safetensors` 或目标产物文件；
  2. 目标路径按 `jobName` 建独立子目录防止覆盖历史权重；
  3. 严禁写入或修改 `Comfy Desktop\installations.json`，ComfyUI LoRA 目录仅由用户配置或只读解析结果指定。

### 4. 核心流程与状态机
```mermaid
flowchart LR
    A["请求底模资产"] --> B{"启用云端缓存且卷已挂载?"}
    B -- 否 --> D["多源并发直下至 /content/models"]
    B -- 是 --> C{"查 cacheKey + .complete.json"}
    C -- 命中 --> E["秒级软链/复制 · cacheHit=true"]
    C -- 未命中 --> D
    D --> F["SHA256 完整性校验"]
    F --> G{"开启缓存写回?"}
    G -- 是 --> H["原子落盘至 NovaCache"]
    G -- 否 --> I["就绪返回 resolvedPaths"]
    H --> I
    E --> I
```

### 5. 交互与极简 UI 规范
- 「云端缓存」标签页展示已缓存模型卡片（模型名 / 占用 GB / 上次使用时间 / 删除缓存按钮），顶部显示缓存总占用体积，零多余说明。

### 6. 跨插件联动与降级行为
- `trainer-studio` 与 `workload-comfyui` 通过 `StorageCloudProvider.ensureAssetsOnSession` 透明享受缓存加速，无需感知底层是命中缓存还是新下载；`EnsureAssetsResult.cacheHits` 用于在 UI 上点亮 `缓存命中` 绿色小胶囊。

### 7. 硬验收门禁
- `plugins/storage-cloud/tests/storage.test.ts` 补测：`cacheKey` 确定性、`.complete.json` 缺失视为未完成不误命中、`artifactArchiver` 多目标落盘与同名防覆盖、`evictCacheEntry` 清理。
- 运行 `pnpm verify` 全绿。

---

## Phase 13：新插件 `nova.workflow-automation` — 排队续训、批量对比实验与定时通知

### 1. 阶段目标与边界
- **目标**：创建官方新插件 `plugins/workflow-automation`，注册 `WorkflowAutomationPort`，实现无人值守的**排队续训引擎**（掉卡/超限自动接力抢新卡续训 + 多账号 CU 余额自动切号）、**多配方参数网格批量对比实验**（同一数据集自动串行跑多组 LR/Rank 并汇总 Loss 与采样对比）及**桌面/Webhook 完成通知**。
- **不做**：不做复杂拖拽式 DAG 节点画布（坚持极简、高实用、低维护成本）。
- **前置依赖**：Phase 02（`WorkflowAutomationPort` 槽位与 `automation` 插件分类）。

### 2. 涉及文件与插件清单
- `[NEW]` `plugins/workflow-automation/nova.plugin.json`（`id: "nova.workflow-automation"`, `category: "automation"`, `contributes.group: "automation"`, `navItems: [{ id: "workflow-automation", label: "自动化", path: "/p/nova.workflow-automation", icon: "ListChecks", section: "automation" }]`）
- `[NEW]` `plugins/workflow-automation/package.json` & `tsconfig.json`
- `[NEW]` `plugins/workflow-automation/src/queueStore.ts`（原子持久化队列与实验批次 JSON 状态，支持重启恢复未完成队列）
- `[NEW]` `plugins/workflow-automation/src/gridExpander.ts`（参数网格展开纯函数：例如 `lr: [5e-5, 1e-4, 2e-4] × rank: [16, 32]` 自动展开为上限 ≤12 个有序子任务并命名防冲突）
- `[NEW]` `plugins/workflow-automation/src/scheduler.ts`（串行调度器：按 `scheduleAt` 定时触发、监听 `run.updated` 终态自动推进下一任务、在 `autoRelayOnDisconnect` 开启且检测到非人工中断+已有最新 Checkpoint 时自动排队接力续训、支持低 CU 自动请求算力池切号）
- `[NEW]` `plugins/workflow-automation/src/notifier.ts`（通知分发器：内置系统桌面通知事件 + 可选自定义 Webhook POST，支持飞书/钉钉/Discord/通用 JSON，Webhook URL 强校验仅允许 `https://` 且不泄露任何 Token）
- `[NEW]` `plugins/workflow-automation/src/server.ts` & `client.tsx`（队列列表、暂停/恢复/取消/置顶、批量对比实验结果汇总矩阵、通知设置）
- `[NEW]` `plugins/workflow-automation/tests/workflow.test.ts`

### 3. 数据模型与接口契约
- `GridSweepRequest`（Zod 强校验）：
  ```ts
  {
    baseJobSpec: Record<string, unknown>;
    axes: {
      learningRates?: number[]; // 最多 4 项
      loraRanks?: number[];     // 最多 4 项
      stepsList?: number[];     // 最多 3 项
    };
    maxCombinations: number;    // 硬上限 12，防止误操作烧光额度
    maxTotalCuBudget?: number;  // 达到总预算自动暂停剩余队列
  }
  ```
- 防死循环接力守卫：单个任务掉卡自动接力续训硬上限 `maxAutoRelays = 3`；若连续 2 次在 5 分钟内同一原因失败（如 OOM/Token 失效），立即熔断暂停队列并推送错误通知，严禁无限烧卡。

### 4. 核心流程与状态机
```mermaid
stateDiagram-v2
    [*] --> queued
    queued --> waiting_schedule: 设置了定时启动
    waiting_schedule --> running: 到达计划时间
    queued --> running: 调度器空闲且未超 CU 总预算
    running --> completed: 收到 run.updated(completed)
    running --> relay_pending: 异常掉卡 && 有 Checkpoint && relayCount < 3
    relay_pending --> running: 自动续训发车
    running --> failed: 不可恢复错误或超熔断上限
    queued --> paused: 人工暂停或达 CU 预算上限
    paused --> queued: 人工恢复
```

### 5. 交互与极简 UI 规范
- 主标题仅留 `自动化`；顶部 3 枚状态胶囊：`运行中` / `排队中` / `已完成` + 全局「暂停队列 / 恢复队列」开关。
- 批量对比实验完成后，在卡片内并排展示每组参数的 `LR / Rank / 最终 Loss / 耗时 / 采样缩略图`，一眼选出最优权重。

### 6. 跨插件联动与降级行为
- 所有触发炼丹动作均通过微内核标准事件或 HTTP/Capability 契约调用，绝不直接 `import` `trainer-studio` 或 `provider-colab`。
- 若 `trainer-studio` 被停用，调度器自动挂起待执行队列并标注「等待炼丹插件启用」，不崩溃、不丢队列记录。

### 7. 硬验收门禁
- `plugins/workflow-automation/tests/workflow.test.ts`：网格展开上限 12 拦截、总 CU 预算熔断、连续快速失败防烧卡熔断、`maxAutoRelays` 上限、Webhook HTTPS 校验与密钥脱敏。
- 运行 `pnpm verify` 全绿；浏览器验证自动化队列创建、暂停/恢复与网格实验预览 0 报错。
