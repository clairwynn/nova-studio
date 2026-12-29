# 07 · ComfyUI、存储、任务队列与 `provider-colab` 整改

本文档覆盖 `workload-comfyui`、`storage-cloud`、`workflow-automation` 与 `provider-colab`（含 WSL `google-colab-cli 0.8.2.dev8` 实机只读核查结果）。抢卡策略与云端选模专章分别见 [09](./09-GPU-GRABBING-AND-ACCOUNT-STRATEGY.md) 与 [10](./10-CLOUD-MODEL-SELECTION-AND-TRANSFERS.md)。

## 1. 消除两大后台风暴（P0）

1. **ComfyUI WebSocket 1 秒无限重连风暴**（`plugins/workload-comfyui/src/monitor.ts:52,89,100`）：
   - 根因：`channel.onclose` 无条件 `arm(1000)`；1 秒后 HTTP `/system_stats` 成功即把 `state.attempts` 清零（`:89`），重开 `/ws` 若再断即形成每 1 秒狂刷 `provider.getOverview({ bypassCache: true })`（WSL + Colab API）与远端 Python 探测的风暴。
   - 修复：拆出独立的 **`wsAttempts` 指数退避**（`1s → 2s → 5s → 15s → 30s` + 抖动），仅在 `/ws` 稳定维持 `>= 30s` 后重置；HTTP 存活探测与 WS 重连解耦，WS 失败不再触发 `bypassCache` 刷算力总览。
2. **任务队列 5 秒 WSL/Colab API 风暴**（`plugins/workflow-automation/src/server.ts:288`、`dispatch.ts:44-50`）：
   - 根因：非 `lowBalance` 阻断（如 `算力账号余额未知` 或提供方断连）只调 `api.block(...)` 而不挂起/退避，每 5 秒 `tick()` 重新调用 `evaluateComputeGate()` → `usage.refreshAll(true)`。
   - 修复：非 `lowBalance` 阻断引入指数退避冷却（`15s → 30s → 60s → 300s`），仅在收到 `compute.changed` / `settings.changed` 或用户手动重试时立即重检。

## 2. `workload-comfyui` 整改要点

| 文件与行号 | 缺陷 | 修复要求 |
| :--- | :--- | :--- |
| `src/workflowInspection.ts:55,126-127,138,156-160` | 180ms 防抖内无缓存同步重算多 GB SHA-256；内置 `nodeSnapshot.json` 覆盖用户更新的 `extension-node-map.json`；`local.id` 含 `mtimeMs` 致 `touch` 后 `relaunch` 失败；同步 `readFileSync` `16 MiB` JSON | 按 `(path, size, mtimeMs)` 缓存哈希；用户映射覆盖内置快照；`relaunch` 身份解耦 `mtimeMs`；改异步读取 |
| `src/backup.ts:17,89,121,158`、`fleet.ts:158` | 初始 `workflows`/`nodes` 为空误报脏状态；`>220` 产物后每次 tick 全量重哈希；`stop(id, 'discard')` 仍跑 `idle()` 被非空队列阻断 | 启动时记录初始基线快照；保留全量已备份哈希映射（不截断 220）；`discard` 模式跳过 `idle()` 校验直接停卡 |
| `src/fleet.ts:76-81` | 复用已有运行会话时写死 `__outputRoot: '/content/ComfyUI/output'` | 从运行进程参数/API 解析真实 `--output-directory` |
| `src/hotInstall.ts:27,47` | `target.exists()` 对损坏软链返回 `false`，`os.link` 抛出 `FileExistsError` | 统一改 `os.path.lexists` 碰撞判定 |
| `src/fleetRoutes.ts:95-114` | `cleanup-disk` 检查期未持 `slot.busy = true`（TOCTOU） | 全程持 `slot.busy` 并阻断并发 `stop`/`hotInstall` |
| `src/monitor.ts:79-85` | `probe(next)` 失败后抛错未关闭新开转发端口 | `probe` 失败即回滚关闭新开转发并恢复 `state.port` |
| `src/server.ts:154-263`、`client.tsx:86`、`comfyScripts.ts:118-127` | 保留旧单机双轨接口与旧 `ComfyRunningPanel`（无热装/备份/指标）；旧进度推送无节流 | 统一迁入 v3 实例模型并退场旧面板（Batch 4）；下载进度按 `200ms` 节流 |
| `src/localDesktopReader.ts:116-134` | `readInstallationsJsonReadOnly` 只读顶层或数组第 0 项（严守只读不改文件） | 遍历全部安装条目并兼容包装结构；对齐 `stelaxis.plugin.json:31,66` 描述 |
| `src/ui/*`、`fleetRoutes.ts:52` | `GET /local-models` 后端已实现但前端零调用；`FleetPanel` 用时冻结且显存只显已用；`ComfyRunningPanel.tsx:67` 定时器卸载未清；`driveSubdir` 默认残留 `'ai-toolkit'` | 接入 `/local-models`；用本地 `1s` 计时与 `used/total`；卸载清 timer；默认值统一 `'stelaxis'` |

## 3. `storage-cloud` 整改要点（云端选模详见 [10](./10-CLOUD-MODEL-SELECTION-AND-TRANSFERS.md)）

- **同步哈希冻结（P0）**：
  - `src/routes.ts:74-75`（`GET /sources`）取消事件循环同步 `verifyCacheEntry(..., { verifySha256: true })`；
  - `src/cacheOperations.ts:80-85` + `runtimeContext.ts:80`（`GET /cache?live=1`）消除双重同步 `inspectCacheVolume` 扫描及 `entryCount`/`totalBytes` 与 `entries` 口径不一致；
  - `src/server.ts:78-80` `listCachedModels` 改异步缓存索引；`cacheIndex.ts:123` 与 `artifactArchiver.ts:142` 消除同步 `fs.copyFileSync`。
- **源校验、产物库与契约修复**：
  - `sourceDraft.ts:44,62` 与 `urlGuard.ts:206,208` 对齐（强制 `https:`、拦全部敏感 query 参数），新增源弹窗补 `approxBytes` 输入；
  - `artifacts.ts:162` `push-comfy` 不再写死 `kind: 'lora'`，按产物类型路由至正确目录；
  - `ArtifactsTab.tsx:110,121` 改结构化超参摘要表，按钮与文案对齐 `用作续训断点`（带 `resumeStatePath` 或明确仅权重）；
  - `storageRoutesV3.ts:70` 放开受控断点上传目标路径（允许 `/content/` 与 `/root/.stelaxis/` 内受管子目录）；
  - `routes.ts:60-205` 旧路由统一 `{ ok: false, code, message }` 错误契约；`CacheTab.tsx:48-58` 补请求序号防竞态；`runtimeContext.ts:58` 在 `ephemeral` 模式不漏出默认 Drive 路径；`client.tsx:37,177-187` 移除重复进度条或加关闭按钮；`ArtifactsTab` 接通服务端分页筛选；`TransferTab` 虚拟化。

## 4. `workflow-automation` 整改要点

- `src/pipelineSchema.ts:25-30`：平面 `mode: 'engine'` 阶段覆盖 `stage.config` 丢弃 `estimatedCu`/`providerId`/`hardware`/`datasetProviderId`（绕过预算预占）→ 保留并合并字段。
- `src/server.ts:181,194`：`/grid-preview` 与 `/grid-enqueue` 统一扣减 `store.heldCu()`（与 `scheduler.ts:103` 一致）。
- `src/PipelineEditor.tsx:48-51,99`：开启 `pushFinalToComfy` 且存在 ≥2 活跃实例时提供目标实例选择器。
- `src/server.ts:69-71,151,159,177`：读路由等待启动对账完成（消除返回未恢复队列）。
- `src/QueueSettings.tsx`：接入后端已有的 `POST /notify-test`（`workflowOptions.ts:69`）测试通知按钮。
- `src/experiment.ts:59-61`：网格扫描 `resolution` 跳过 `isReg: true` 正则数据集；`dispatch.ts:25` 移除 `limit: 500` 截断；`QueueCards.tsx:52-53` 补充余额状态与复制键盘交互。

## 5. `provider-colab` 深度整改与 `Colab CLI` 补丁重构（实测归档）

### 5.1 截图 `3 项 unrecognized` 误报根因（WSL 实测确证）

在 `Ubuntu-24.04` 实机只读核查结果：
- 已装 `google-colab-cli == 0.8.2.dev8+gc8e05b653`（METADATA 要求 `jupyter-kernel-client==0.9.0`），但**实装 `jupyter-kernel-client == 0.8.0`**（版本错配！）；
- 3 个目标文件（`wsclient.py:593`、`execution.py:297,300`、`automation.py:211`）**已包含全部 3 项补丁**，但标记为更名前的 **`NOVA-PATCH`**，且旁路备份为 **`.nova-orig`**（其中 `wsclient.py.nova-orig:593` 自身还是 `NOVA-PATCH-V2`）；
- `scripts/patch_colab_cli.py:14,157-176` 改为仅查 `STELAXIS-PATCH` 与 `.stelaxis-orig`，导致既未命中新标记也匹配不到原版字符串，全部误报 `unrecognized`（UI 文案还误导为用户以为是「上游 CLI 有变动」）。

### 5.2 `patch_colab_cli.py` 缺陷与重构规格

| 缺陷 | 位置 | 重构要求 |
| :--- | :--- | :--- |
| 忽略 `NOVA-PATCH` 与 `.nova-orig` | `patch_colab_cli.py:14,163-176` | 识别双标记；仅当 `.nova-orig` 不含补丁标记时回滚原版，否则从 `NOVA-PATCH` 平滑迁至 `STELAXIS-PATCH` |
| 整段死字符串匹配 | `PATCHES` | 改用 AST / 语义特征检测（`start_channels` 含 daemon+retry+timeout、`execution` bootstrap 传 `timeout=timeout` 且异常 `runtime.stop()`、`automation` 在 `dryrun="false"` 后重刷 XSRF） |
| `WS_NEW` 丢弃保活参数与首轮守卫 | `patch_colab_cli.py:27-47` | `_s.run_forever()` 补传 `ping_interval`/`reconnect`，补 `BaseException` 日志，所有轮次统一守卫 `on_open`/`on_close`/`on_message` 防旧 socket 串扰 |
| `DRIVE_NEW` 静默吞异常、编译吞错 | `patch_colab_cli.py:119-120,194-197,212-213` | 记录 XSRF 刷新失败原因；失败不静默退出 `0` |
| 探测时偷改 `site-packages` 且无回滚 | `wslHost.ts:139` | 拆出只读 `--status` 与 `--rollback`；`probeWslEnvironment` 仅读状态不写盘，修复由用户显式点击或安装后执行 |
| 未锁版本、忽略依赖错配 | `wslRuntime.ts:29-43`、`wslHost.ts:194-200` | 锁定经测试版本范围（禁 `uv tool install --upgrade` 盲拉 dev 版）；检测并上报 `jupyter-kernel-client` 与 `METADATA` 错配 |
| 状态展示失真 | `driverPool.ts:132,198`、`client.tsx:138-140` | 拆出独立 `legacy_active` 与 `degraded` 状态（不再压成 `ok: true`），展示每项影响、CLI 与依赖版本、可复制修复/回退命令 |

### 5.3 `provider-colab` 其余安全与 UX 缺陷

- **独占锁与强类型**：`server.ts:68-171` 中 `/extend`、`/sessions/set-auto-stop`、`/sessions/cancel-auto-stop`、`/forward`、`/exec` 补齐 `getSessionLockOwner` / `claimManualSession`；`server.ts` 与 `serverRoutes.ts` 全部 `req.body as` 强转改 Zod 校验。
- **`GuardDefaultsTab.tsx:54-84`**：`0`/负数/非法文本静默变 `null`（**无限制计费**）或回退旧值且零报错 → 改为行内硬校验，明确区分「开启上限（正数）」与「显式不限（开关）」。
- **`accountLogin.ts:228-234`、`accountStore.ts:195-209`**：`finish-add` 先删 `pending-add` 再 `rememberIdentity`，失败时丢失原槽位与孤儿 keyring → 改为两阶段提交或失败回滚备份；`accountLogin.ts:123` 避免每 chunk 重扫 32 KB 丢早期错误。
- **探测、安装与代理**：`serverRoutes.ts:40-41` 与 `driver.ts:204-206` 消除双次 `getEnvironment(true)`；`removeAccount`（`driver.ts:175-178`）网络错误时禁回退缓存误判无活跃 VM；`installColabCliInWsl` 补超时、锁版本与 WSL 进程取消；`wslHost.ts:26-44` 稳健解析 JSON；`wslProxyBridge.ts:132,142` 禁把 `forceProbe` 并入非强制探测；`proxyProbe.ts` 探测真实 `colab.research.google.com` 与 CONNECT 隧道；`proxySubprocess.ts` 保留 stderr 脱敏尾行；统一经 `runWslScript` 封装复用。
- **UI 细节**：`TopbarWidget.tsx` 修多余 `$`、拉取失败不再退回「云端检测中」、`degraded` 不显绿点；统一 `TopbarWidget` 与 `AccountsTab` 的 `auto-select` 预览确认；`AccountsTab` 补显示 OAuth 链接、Enter 提交、`starting` 超时取消、别名/复制邮箱/原位重登；`SetupChecklist` 禁用不可用 `uv`/`pip`、补 `keyringBroken` 操作按钮、断网禁用登录与认领、版本解析兜底；`SessionsTab` 补筛选排序、G4/`lockOwner` 禁用原因 Tooltip、显示续期分钟数、`watchdogArmed` 警告、`recentlyEnded` 分页与类型映射、隧道中文状态；`NewSessionModal` 补显存标签、名称校验、`idleTimeoutSec` 与 G4 禁编辑 `maxSpendCu`；`QuickExecDrawer` 补 `/exec/cancel` 与实时输出。
