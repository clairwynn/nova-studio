# 06 · 数据集三插件拆分规格

本文档定义原 `dataset-studio` 拆分为 3 个职责单一的插件：**`stelaxis.dataset-studio`**（纯本地素材库）、**`stelaxis.dataset-tagger`**（打标）、**`stelaxis.dataset-collector`**（采集）。参考实现功能范围对齐 `wangjue520/wwy-lora-trainer`，界面按两级相册风格设计，主侧栏依然只占 1 项 **`数据集`**。

## 1. 三插件边界与权限

| 插件 ID | 显示名 | 侧栏 | 权限 | 核心边界 |
| :--- | :--- | :---: | :--- | :--- |
| `stelaxis.dataset-studio` | `数据集` | 显示 | `fs.datasets`、`fs.external` | **零网络、零外部 AI 依赖、零密钥**；管理本地图片、视频与修图配对素材 |
| `stelaxis.dataset-tagger` | `打标` | 隐藏 | `process.exec`、`network.local`、`network.remote` | 主打**本机运行 + 外部 OpenAI 兼容 API**（不为打标额外开云卡）；自动向数据集页挂载 `打标` 标签与 `AI 改写` 按钮 |
| `stelaxis.dataset-collector` | `采集` | 隐藏 | `network.remote`、`fs.datasets` | Danbooru 拉图与过滤预设 + 中英标签字典；自动向数据集首页挂载 `采集` 按钮、向编辑器提供词典补全 |

三者清单均声明 `category = "dataset"`、`contributes.group = "training"` 与 `apiVersion = "3"`（与 [01](./01-ARCHITECTURE-AND-SDK-CONTRACTS.md) §3.1 保持一致）。停用 `dataset-tagger` 或 `dataset-collector` 时，对应挂载入口立即消失，手动管理与编辑 100% 正常。

## 2. `stelaxis.dataset-studio`（数据集）

### 2.1 通用目录与安全规则

- **下划线子目录自动忽略**：任意以 `_` 开头的子目录（如 `_原图`、`_参考`、`_已移除`）在扫描素材、健康体检、分桶统计与训练上传时全部自动忽略。
- **可逆移除（`_已移除/`）**：用户移出重复图、坏图或任意选中素材时，一律原子移动到该数据集下的 `_已移除/` 目录（绝不直接永久删除原文件），可在 `清理` 标签页折叠区一键恢复。
- **透明底转白底安全备份与幂等性**：发现含 Alpha 透明通道的图片时，点击 `透明底转白底` 必须先将原图原子备份至 `_原图/`，校验备份成功后才将白底合成图写回原路径；任一步失败回滚不损原图。若 `_原图/<relPath>` 已存在且原路径文件已无 Alpha 通道（或已记录转换完成 SHA-256），自动跳过转换，严禁覆盖 `_原图/` 中的原始备份。
- **读取异常只读锁**：某个 `.txt` 标注文件编码异常或读取失败时，锁定该条只读并禁止保存空字符串覆盖原件。
- **训练引用锁**：数据集被活跃或排队中的训练任务引用时（通过引用保护表校验），禁用删除、移入 `_已移除/` 与批量覆盖写操作，并列出引用任务名。
- **路径与解压安全**：保持 NTFS Junction 零拷贝联接与安全解压防 Zip-Slip、软链、Windows 保留名（`CON`/`PRN`/`NUL` 等）与 Zip-Bomb。
- **源路径失效检测**：外部本地源文件夹被移动/删除时，卡片标注 `源路径已失效` 并阻断用于训练。

### 2.2 三类素材支持

- `image`（静态图片）：`.png` / `.jpg` / `.jpeg` / `.webp` / `.bmp`。
- `video`（视频片段）：`.mp4` / `.webm` / `.mov`，支持时长与分辨率读取、时间轴抽帧缩略预览与简易片段时间起止标注。
- `pair`（修图 / 编辑配对图）：锁定两种固定目录/命名约定（扫描器按此精确配对，未成对文件计入 `清理` 标签页 `未配对` 统计，不静默丢弃）：
  1. 子目录模式：`source/<id>.<ext>` + `target/<id>.<ext>` + `captions/<id>.txt`（兼容缺失时回退 `source/<id>.txt`）；
  2. 同目录后缀模式：`<id>_src.<ext>` + `<id>_tgt.<ext>` + `<id>.txt`；
  在画廊与编辑抽屉内提供左右对照视图与统一指令文本标注。

### 2.3 两级相册界面

#### 第一层 · 数据集首页

- 顶栏：左 `数据集`；右 **`导入`**（若 `dataset-collector` 启用，则并排显示 **`采集`**）。
- 主体：圆角相册封面卡片网格（封面缩略图、名称、类型徽章 `图片 / 视频 / 配对`、素材数、体积、健康圆点）。
- 卡片悬停或点击 `用于训练`：发射 `dataset.ready_for_train` 并跳转 `/p/stelaxis.trainer-studio?dataset=<id>`（仅 `trainer-studio` 启用时显示）。

#### 第二层 · 单个数据集内

- 顶栏：左 `‹ 数据集` 返回 + 数据集名称；右 **`用于训练`**。
- 顶部单层标签栏：**`素材`** | **`标注`** | **`清理`**（若 `dataset-tagger` 启用，自动追加 **`打标`**）。
- **`素材` 标签**：
  - 虚拟滚动缩略图网格（支持筛选：`全部 / 缺标注 / 小图 / 透明底 / 重复`）。
  - 多选模式：勾选 1 张及以上时，底部浮出轻操作条（`移入 _已移除` / `批量加词` / `打标选中`（仅 `dataset-tagger` 启用时显示））。
  - 点单张图右侧滑出编辑抽屉，顶部切换 **`标签 | 自然语言`**：
    - `标签` 模式：逗号分隔标签胶囊，可增删与拖拽排序；启用 `dataset-collector` 时接入中英双语字典补全、别名转正式词与拼写纠错。
    - `自然语言` 模式：按句拆分为独立卡片，支持逐句删改与拖拽重排；启用 `dataset-tagger` 时显示 `AI 改写` 按钮。
    - 视频显示抽帧条；配对图显示左右对照。
- **`标注` 标签**：
  - 词频统计胶囊云，自动高亮出现频次最高的主触发词与常见角色/服装特征词。
  - 批量操作：统一添加/移除触发词、全局查找替换、删除指定词、撤销最近一次批量修改。
- **`清理` 标签**：
  - 一屏客观体检统计：总素材数、主分辨率（`dominantResolution`）、缺标注数、空标注数、读错只读数、损坏数、小图数、透明底数、重复/近似组数。
  - 操作：一键 `透明底转白底`（自动备份 `_原图/`）；重复/近似组并排对比并勾选移入 `_已移除/`。
  - 底部折叠区：`已移除` 列表，支持单条或全部恢复。

## 3. `stelaxis.dataset-tagger`（打标）

### 3.1 运行架构

- **主打本机运行 + 外部 API**（不在本插件内编排云端 GPU 开卡）：
  - 本机后端：轻量 `WD14`（ONNX / Python 子进程）以及本机已启动的 `Ollama` / `vLLM` / `llama.cpp` 视觉接口。
  - 外部 API 后端：任意 OpenAI 兼容视觉/文本接口（自定义 `baseUrl`、`model`、`apiKey`）。
- 支持模式：
  - `tags`（经典 WD14 标签流，支持阈值与禁用词过滤）
  - `natural`（自然语言描述，支持 `JoyCaption` / `Qwen-VL` / `ToriiGate` 提示词模板或兼容 API）
  - `hybrid`（标签 + 自然语言合并写入）
  - `video_frames`（按固定间隔抽取视频关键帧后送多模态接口生成描述）
- 支持**自然语言改写**（供 `dataset-studio` 抽屉调用）：润色、去冗词、精简为指定长度。
- 密钥安全：`apiKey` 写入密文设置项，接口永不回传明文，诊断日志剥离 Authorization 头。
- 进度通信：经 `dataset.tagger.progress` SSE 推送完成数/总数/当前阶段，支持中途取消（取消时不覆盖未处理文件的原 `.txt`）。

### 3.2 挂载的 `打标` 标签页

- 选择后端、打标模式、目标范围（`缺标注 / 当前选中 / 全部`）、覆盖策略（`跳过已有 / 追加 / 覆盖`）、触发词前缀。
- 底部显示实时进度条、已处理数与失败明细列表（可重试失败项）。

## 4. `stelaxis.dataset-collector`（采集）

### 4.1 能力范围

- **Danbooru 标签拉取**：按输入标签组合拉取图片，同步生成同名 `.txt` 标签文件，直接写入 `dataset-studio` 目标数据集目录。
- **中英双语标签字典**：
  - 本地索引字典文件（支持中文、英文与别名查询），自动将别名转换为正式标签，拼写错误给出匹配词；
  - 通过 `DatasetCollectorProvider.searchDictionary` 共享给 `dataset-studio` 的标签编辑器。
- **内置过滤预设**：
  - `人物`（过滤保留单人图）
  - `画风`（过滤草图、线稿、截图等干扰项）
  - `通用去噪`
  - 额外筛选参数：按分数 / 收藏量排序、最小分辨率、分级范围、最大数量。
- **安全与限速**：遵守请求间隔限速、支持中途取消、校验图片 MIME 与大小上限、写入前经 `pathSafety` 校验文件名；透明底拉取后交由 `dataset-studio` 统一标记。
- **合规披露**：在采集界面底部注明第三方站点条款与版权责任由使用者自行承担。

## 5. 跨插件发现与 HTTP 路由契约

- **运行时能力发现**：服务端一律经 `ctx.registry` 查询 `DatasetTaggerProvider` / `DatasetCollectorProvider`；前端经 `/api/core/capabilities` 并在收到 `plugin.changed` SSE 事件后 300ms 内刷新挂载状态。三插件之间严禁互相 `import` 内部源码。
- **路由前缀与接口**（所有写路由经 Zod 校验）：

| 插件 | 方法与路径 | 说明 |
| :--- | :--- | :--- |
| `stelaxis.dataset-studio` | `GET /datasets` / `POST /datasets/import` / `GET /datasets/:id` / `DELETE /datasets/:id` | 数据集列表、安全导入/联接、详情与引用锁删除 |
| `stelaxis.dataset-studio` | `GET /datasets/:id/items` / `PUT /datasets/:id/items/:file/caption` | 虚拟网格分页查询、单条标注保存（读错只读锁阻断空覆盖） |
| `stelaxis.dataset-studio` | `POST /datasets/:id/batch-caption` / `POST /datasets/:id/batch-caption/undo` | 批量增删替换词与最近一次撤销 |
| `stelaxis.dataset-studio` | `GET /datasets/:id/health` / `POST /datasets/:id/alpha-to-white` | 体检统计（含 `未配对`、`读错只读`）、幂等透明底转白底 |
| `stelaxis.dataset-studio` | `POST /datasets/:id/trash` / `POST /datasets/:id/restore` | 原子移入 `_已移除/` 与单条/全部恢复 |
| `stelaxis.dataset-tagger` | `GET /backends` / `GET /settings` / `PUT /settings` | 后端就绪态与脱敏配置（`apiKey` 永不回传明文） |
| `stelaxis.dataset-tagger` | `POST /jobs` / `POST /jobs/:jobId/cancel` / `POST /rewrite` | 发起/取消打标任务、单条自然语言改写 |
| `stelaxis.dataset-collector` | `GET /dictionary` / `POST /jobs` / `POST /jobs/:jobId/cancel` | 双语标签字典查询、发起/取消拉图任务 |

以上路由统一挂载于 `/api/plugins/<插件ID>/` 下。
