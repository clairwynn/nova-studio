# 10 · 云端模型选择、鉴权镜像、免下载校验与传输整改

本文档覆盖 `plugins/storage-cloud`、`plugins/trainer-studio/src/v3/{favorite,stageFiles,prepare,catalog}.ts`、`ModelBinding.tsx`、`plugins/workload-comfyui/src/{remote,launchPlan,comfyRunner,hotInstall,workflowInspection}.ts` 与 `plugins/training-engine/src/packs/`。

## 1. 严重缺陷修复（P0）

| # | 位置 | 缺陷与后果 | 修复要求 |
| :---: | :--- | :--- | :--- |
| 1 | `storage-cloud/src/transfers.ts:43`、`downloadScript.ts:203-239`、`pythonDownloader.ts:19,209`、`rangedDownload.ts:40-44`、`trainer-studio/src/assetPrep.ts:172`、`workload-comfyui/src/comfyRunner.ts:176,183` | 全局 `HF_TOKEN` 无视 `requiresAuth === false` 一律附加，导致**所有公开仓库在配置了 Token 后也被强行剥离 `hf-mirror.com`**；`POST /check-access` 与运行时下载行为相反 | `downloadScript.ts` 序列化 `requiresAuth`；仅 `requiresAuth === true`（或 401/403 重试）才附带对应平台 Token；当受限仓因保密不发 Token 至镜像时在 UI 明确展示「受限仓库仅使用官方源」 |
| 2 | `trainer-studio/src/v3/prepare.ts:109-118`、`workload-comfyui/src/comfyRunner.ts:164`、`storage-cloud/src/sources.ts:227`、`publicProbe.ts:16,22` | 开卡前**未调用 `checkSourceAccess`** 验证鉴权/受限/404；`publicProbe` 仅发 `HEAD` 且不跟重定向、丢弃所有响应头，把 302 `/login` 误判 `ok: true`、把不支持 `HEAD` 的源误判失败 | 开卡前强制执行预检探测；有界重定向（DNS 绑定、跨源剥 Token、识别 `/login` 重定向）；`HEAD` 遇 `403/405` 自动回退 `GET Range: bytes=0-0`；保留并返回 `Content-Length`、`X-Linked-Size`、`X-Repo-Commit`、`ETag`、`Content-Type`、`Content-Disposition` |
| 3 | `storage-cloud/src/sources.ts:68,100`、`cacheTypes.ts:168,175` | 粘贴完整 HF / ModelScope 文件链接（含 `/resolve/<rev>/<path>` 或 `/blob/<rev>/<path>`）时，`extractRepoFromUrl` 丢弃路径并变为 **`downloadMode: 'repo'`（拉取整个百 GB 仓库）** | 自动解析为 `{ repoId, revision, filename }`；若用户确实添加整仓则在 UI 显著标注 `整仓模式` 与文件数/体积 |
| 4 | `storage-cloud/src/pythonDownloader.ts:102-117,153-172`、`rangedDownload.ts:85-109` | 缺 `sha256` 时接受任意非空文件，导致 **Civitai HTTP 200 HTML 登录页或截断响应被当成合法 `.safetensors` 落盘并写入缓存** | 拒收 `text/html` 等非二进制响应；缺 `sha256` 时落盘后必须校验 `safetensors` 8 字节头长度与 JSON 结构（或 `model.safetensors.index.json` 全部声明分片齐全） |
| 5 | `storage-cloud/src/cacheTypes.ts:204`、`pythonCacheScript.ts:81,186,227`、`cacheIndex.ts:201-235` | `revision: 'main'` 缓存键不含 `sha256`/commit/`ETag` 且跳过 `expectedSha256` 校验，**一旦缓存即永久陈旧** | 按解析后的 `commit SHA` 或强 `ETag` 判定新旧；调用方传新 `expectedSha256` 时允许覆盖更新；缓存页与下载弹框提供「强制刷新」开关 |
| 6 | `trainer-studio/src/v3/stageFiles.ts:110`、`v3/favorite.ts:57,68` | 磁盘预检把 `job.favorite?.bytes` 叠加在已含主权重的 `assets` 上（**26 GB 模型误算需 ~79 GB**）；`fromFavorite` 硬链接后从不删除 `/selected-model`（**双倍占盘**） | 扣除重复计入的 `favorite.bytes`；硬链接/原子发布完成后立即删除临时 `/selected-model` |
| 7 | `workload-comfyui/src/ui/comfyTypes.ts:242-254` | `buildCloudModelOptions` 丢弃 `sourceType`/`filename`/`revision`/`sha256`/`role`/`targetSubdir`，**写死 `transformer`/`checkpoints`/`main`**，把缓存 VAE/LoRA 塞进 `checkpoints/` 并错失单文件缓存 | 完整透传缓存条目的全部元数据字段 |

## 2. 传输续传、防碰撞与 ComfyUI 细节修复（P1）

- **稳定 `.part` 续传路径**（`rangedDownload.ts:52,55,69,89-96,113,125`、`downloadScript.ts:248`、`sessionParts.ts:56`）：
  - 将分片目录锚定在稳定路径 `/content/.stelaxis/parts/<cacheKey>`（解耦每次重跑变化的 `remoteRunDir`），使重试/掉卡续跑复用已有 `.part`；
  - 支持 `segment 0` 断点续传；服务端忽略 `Range` 返回 HTTP 200 时显式标明单线程流式；
  - 仅在传输错误 / 5xx 时切镜像（401/403/404 不盲切），跨镜像**清除 `If-Range` / 旧源 `ETag`**（防 ETag 失配报错）；
  - 修复 `open(stamp)` 缺失 `with` 的文件句柄泄漏；
  - 扩展 `sessionParts.ts` 识别并清理 `.failed-*.part` 与仓库暂存 `.stage.*`。
- **文件名防碰撞与漏传参数**：
  - `storage-cloud/src/sources.ts:155`：无模型 ID 的 Civitai 或 `/` 结尾直链不再退化为易碰撞的 `civitai-${role}.safetensors` / `${role}.bin`，改为附加 URL 短哈希或读取 `Content-Disposition`；
  - `workload-comfyui/src/ui/curatedAssets.ts:18`：由 `sourceType: 'direct_url'` 改为 `huggingface`（恢复镜像开关与收藏缓存共享）；
  - `workload-comfyui/src/workflowInspection.ts:158-159`：改按 `(类别/子目录, 文件名)` 匹配，同名多候选弹选择消歧而非静默置 `unknown`；
  - `workload-comfyui/src/launchPlan.ts:74,83,97`、`remote.ts:70,84,91`：探测收藏项 `approxBytes`，当 `unknown.length > 0` 时明确提示无法保证空间充足；对齐 `?download=true` 规则；补扫 `clip`/`unet`/`embeddings`/`upscale_models` 与残留 `.part`；
  - `workload-comfyui/src/hotInstall.ts:84,109`、`comfyRunner.ts:176,183,195`：支持分片/仓库收藏热装，透传 `preferMirror` 与 `useRemoteCache`，按需写入 `MODELSCOPE_TOKEN` 与 `CIVITAI_TOKEN`；
  - `storage-cloud/src/pythonDownloader.ts:20,215,226`：`hf_transfer` 按实际安装探测启用（缺失或失败自动回退普通下载）；`modelscope` 补重试；支持独立文件并发拉取；
  - `storage-cloud/src/cacheOperations.ts:82,119`：切换 `cacheMode` 后仍允许清理旧目录孤儿条目。

## 3. 在线搜索浏览器、免下载头校验与三源模型选择器

### 3.1 HF / ModelScope / Civitai 搜索与文件树 API（`storage-cloud`）

- `GET /catalog/search?source=<hf|modelscope|civitai>&q=<kw>&kind=<base|lora|vae|te>&limit=20`：按关键词搜索模型仓库（经 SSRF 白名单域名与可选密文 Token）。
- `GET /catalog/files?source=...&repo=...&revision=...`：返回分支列表、文件树、文件字节数、LFS `sha256`、`requiresAuth` / gated 标志，以及从文件名与头校验推断的 `precision` 与 `role`（选中即自动回填 `approxBytes`、`sha256`、`requiresAuth`、`filename`）。

### 3.2 HTTP Range 免下载 `safetensors` 头文件与分片检查

不把 10–30 GB 文件下载到创作者本机即可识别真实精度与完整性：
1. 发送 `GET` + `Range: bytes=0-7`，解析小端 `uint64` 得到 `headerLen`（上限 `64 MiB`，超限或返回 `text/html` 立即拒收）；
2. 发送 `GET` + `Range: bytes=8-${7 + headerLen}`，解析 JSON 头文件；
3. 提取并展示：**实际精度占比**（`BF16 / FP16 / F8_E4M3 / F32`）、张量数、估计层数、架构特征（判断是否为 LoRA/适配器、GGUF 或完整底模）；
4. 若为分片仓，拉取 `model.safetensors.index.json` 校验远端文件树中声明的分片是否齐全，缺片即阻断启动。

### 3.3 第 4 种位置徽章与三源统一模型选择器

- **位置徽章（4 态）**：`仅云端链接` / `本机缓存` / `云盘缓存` / **`会话临时盘`**（查询活跃会话 `fastCache: /content/.stelaxis/model-cache`，按内存缓存与事件失效，禁止在 `GET /sources` 同步全量哈希）。
- **扩展元数据**：`ModelSourceEntrySchema` 与 `favoriteSummary` 补齐 `precision`、`family`、`variant`、`architecture`、`approxBytes`、`requiresAuth`、`pairedAssets[]`（关联的 TE / VAE / Tokenizer）。
- **三源统一模型选择器**（接入 `trainer-studio/src/workbench/ModelBinding.tsx` 与 `workload-comfyui/src/ui/ComfyLauncher.tsx`）：
  - 每个组件角色（主干 / 文本编码器 / VAE / 分词器 / 调度器）同框呈现：预期文件名、架构要求、**精度徽章**、估算体积与来源徽章；
  - 下拉统一聚合 3 类来源：**`已登记模型源（storage-cloud）`** / **`内置模型包仓库文件`** / **`本机已扫描文件`**；
  - 本机扫描目录自动匹配各角色文件并读取 `safetensors` 头文件显示实际精度，不再依赖文件名猜测。
