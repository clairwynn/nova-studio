# 05 · 模型与存储升级规格

本文档定义 `stelaxis.storage-cloud`（显示名：`模型与存储`）的 4 标签重构、完整无云盘运行方式、下载队列容错与产物库规格。

> 明确不做：不内置一键发布到 HuggingFace / Civitai，不做 `模型套装` 打包概念，不接入 S3 / R2 / WebDAV 等外部对象存储后端。

## 1. 四标签界面结构

采用与全站一致的顶部单层标签栏（无嵌套侧栏）：

1. **`模型源`**
2. **`传输队列`**
3. **`缓存`**
4. **`产物库`**

右上角常驻：`刷新` 与 `添加模型源`（位于 `模型源` 标签时为主按钮）。

## 2. 完整无云盘模式（核心场景）

软件必须在不挂载 Google Drive 或任何网盘的情况下 100% 正常工作：

- **缓存位置三选一**（设置项 `cacheMode`）：
  - `ephemeral`（仅云端临时盘，不使用云盘）
  - `local`（本机目录缓存，配合直传云端）
  - `remote_drive`（云盘持久化缓存）
- **零假告警**：当 `cacheMode !== 'remote_drive'` 时，界面与日志完全隐藏云盘未挂载警告，训练与 ComfyUI 启动流程自动跳过 Drive 挂载。
- **模型来源位置徽章**：列表每项明确标注当前可用位置（`仅链接` / `本机` / `云盘`），不混淆。
- **自动极速选源与镜像回退**：云端下载时按配置并发拉取（默认 `8`，上限 `16`）；当 HuggingFace 官方源超时、限速或失败时，自动切换可用镜像源（`hf-mirror`）延续已下载 `.part` 进度重试。
- **本机私有模型/权重分片直传云端**：支持选择本机 `.safetensors` / `.ckpt` / `.pt` 文件，通过 `uploadLocalToSession` 分片（`12 MiB`）上传至活跃云端会话（支持断线续传、进度条推送与两端 SHA-256 校验）。
- **无云盘产物直回本机与临时盘清理**：
  - 训练检查点、完训权重、ComfyUI 成图/视频默认直传回本机输出目录；
  - 全部文件先写 `.part` / 临时目录，核验 SHA-256 100% 通过后再原子 `rename` 落盘，随后才放行 `shouldAutoStopAfterFinish()` 停卡；
  - 自动清理云端已回传且过期的临时分片与多余旧中间权重，防止临时盘溢出。

## 3. 四标签详细规格

### 3.1 `模型源`

- 支持源类型：`huggingface`、`modelscope`、`civitai`、`direct_url`（校验 HTTPS、禁内网/回环/元数据 SSRF、禁 URL 明文携带账号密码或 `token` 查询参数）。
- 顶部筛选：资源筛选输入框（仅过滤模型源条目名称/仓库/标签；与 `训练 → 训练参数` 禁止搜索框互不冲突）、分类筛选（底模 / VAE / LoRA / 文本编码器 / ControlNet / 其他）、目标活跃会话下拉、`HF 国内镜像` 开关。
- 卡片/行操作：`检测可达`、`下载到会话`（加入传输队列）、`删除`（先查引用保护锁，二次确认默认焦点 `取消`）。
- 凭据管理：HF / ModelScope / Civitai Token 一律密文保存，接口返回 `__REDACTED__`。

### 3.2 `传输队列`

- 集中展示所有云端下载、本机直传云端与产物回传任务（通过 `storage.download.progress` 与 `storage.queue.updated` SSE 实时更新，零轮询）。
- 支持多任务排队与单任务控制：`暂停`、`继续`、`取消`、`失败重试`。
- 限速设置：全局可选最大下载/上传速率（MB/s，`0` 为不限）。
- 每行展示：角色标签、文件名、源站或 `缓存命中` 徽章、已传/总大小、实时速度、状态（`检查缓存 / 排队中 / 传输中 / 校验中 / 已完成 / 已暂停 / 失败`）与客观失败原因。
- 完整性保证：所有任务完成后自动执行 SHA-256 校验（若声明校验值则严格比对；失败直接标记 `校验不通过` 并保留 `.part` 供重下，绝不标为可用）。

### 3.3 `缓存`

- 顶部展示当前 `cacheMode` 切换胶囊（`仅临时盘 / 本机目录缓存 / 云盘缓存`）、已占空间与文件数。
- 列表展示已缓存条目（名称、来源、大小、路径、最后命中时间、完整性状态 `有效 / 损坏`）。
- 支持单条删除与清理损坏条目（先查引用保护锁，二次确认默认焦点 `取消`）；`ephemeral` 模式下仅显示当前活跃会话临时盘中的模型文件。

### 3.4 `产物库`（只管落盘成品文件）

与 `训练 → 历史`（只管运行过程）严格分工：

- 顶部切换栏：`训练权重` | `ComfyUI 作品`。
- 视图：干净卡片网格（预览图、文件名、大小、日期、底模标签），支持**星标收藏**与**简短备注**。
- 右侧滑出详情抽屉：
  - 读取随权重落盘的 `run_manifest.json`（强制脱敏，不含任何 Token/Cookie）；
  - 展示：任务名、训练完成步数、最终 Loss、模型包/引擎版本、关键超参摘要、文件大小、完整 SHA-256。
- 仅保留 4 个动作：
  1. `打开文件夹`
  2. `推送到 ComfyUI`（仅 `workload-comfyui` 存在活跃实例时显示，调用 `hotInstallAsset`）
  3. `用作续训断点`（带路径跳转至 `训练` 页面）
  4. `删除`（校验真实路径位于受管输出根目录内、查询引用保护锁并弹二次确认，默认焦点 `取消`；严禁删除受管根目录外的任意文件）

## 4. `run_manifest.json` 规范

```json
{
  "schemaVersion": 3,
  "runId": "run_xxx",
  "jobName": "style_v1",
  "mode": "engine",
  "engineId": "stelaxis.training-engine",
  "modelPackId": "anima",
  "datasetNames": ["chars_01"],
  "completedSteps": 2000,
  "finalLoss": 0.0342,
  "config": {},
  "artifacts": [
    { "file": "style_v1.safetensors", "bytes": 152043520, "sha256": "..." }
  ],
  "deliveredAt": "2026-12-25T10:00:00Z"
}
```

写入前必须运行统一密钥脱敏器，扫描并清除 `hf_`、`Bearer `、URL 凭据与所有 `is_secret` 字段。

## 5. 并发与原子写入要求

- 队列状态文件与模型源库采用「写临时文件 → `fsync` → 原子 `rename`」。
- 本机传输与下载操作全部支持 `AbortSignal` 透传，避免关闭任务后残留后台子进程。
- 所有出站下载在每次重定向时重复执行 SSRF 与协议校验。

## 6. 后端 HTTP 路由契约

挂载前缀：`/api/plugins/stelaxis.storage-cloud/`（所有写路由经 Zod 校验；错误统一返回 `{ ok: false, code, message, detail? }`）：

| 方法与路径 | 说明 |
| :--- | :--- |
| `GET /sources` / `POST /sources` / `DELETE /sources/:id` | 模型源增删查（凭据字段脱敏返回 `__REDACTED__`） |
| `POST /sources/:id/probe` / `POST /sources/:id/enqueue` | 源站可达性检测、加入传输队列 |
| `GET /queue` | 获取当前下载、直传与回传任务队列 |
| `POST /queue/:id/pause` / `resume` / `cancel` / `retry` | 单任务控制（支持 `AbortSignal` 透传） |
| `POST /upload-to-session` | 本机模型或断点分片直传至活跃云端会话（`12 MiB` 分片 + 两端 SHA-256） |
| `GET /cache` / `PATCH /cache/mode` | 查看缓存条目、切换 `ephemeral / local / remote_drive` |
| `DELETE /cache/:id` / `POST /cache/purge-corrupt` | 删除单条缓存或清理损坏条目（先查引用保护锁） |
| `GET /artifacts` | 按类型、星标与筛选词列出受管目录产物 |
| `GET /artifacts/:id/manifest` / `PATCH /artifacts/:id/meta` | 读取脱敏 `run_manifest.json`、更新星标与备注 |
| `POST /artifacts/:id/open-folder` / `POST /artifacts/:id/push-comfy` | 打开所在目录、调用 `ComfyWorkloadPort.hotInstallAsset` |
| `DELETE /artifacts/:id` | 删除受管根目录内产物（引用保护锁 + `realpath` 边界校验） |
