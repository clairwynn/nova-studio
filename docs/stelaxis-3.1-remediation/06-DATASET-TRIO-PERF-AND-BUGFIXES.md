# 06 · 数据集三插件性能、体检与安全整改

本文档覆盖 `plugins/dataset-studio`、`plugins/dataset-tagger` 与 `plugins/dataset-collector`。

## 1. P0 性能与体检阻断问题

### 1.1 `pair` 与 `video` 体检/去重全面失效

- `plugins/dataset-studio/src/analyzer.ts:132-190` 仅遍历 `walked.images`（完全忽略 `walked.videos`），标注仅查 `<imgDir>/<stem>.txt`：
  - `pair` 模式 1（`source/<id>.png` + `target/<id>.png` + `captions/<id>.txt`）被计为 `2N` 张图片、`captionCoverage: 0`、`readyForTraining: false`；
  - `video` 数据集被计为 `totalImages: 0`、`readyForTraining: false`；
  - `GET /datasets/:id/health`（`albumRoutes.ts:113`）展开两套不同结构的汇总字段，产生 `totalImages` vs `total`、`missingCaptionFiles` vs `missing` 矛盾；
  - `dedupe.ts` 未按配对分组，可能把 `source/x.png` 与 `target/x.png` 判为近似重复。
- **整改**：统一 `analyzer.ts` 与 `dedupe.ts` 读取 `albumIndex` 规范化条目（`image / video / pair`），输出单一权威体检 Schema，同步对齐 `provider.getDatasetHealth` 与 `trainer-studio` 预检。

### 1.2 `O(N²)` 全盘重扫与缓存抖动

- `albumService.ts:49-61` (`saveCaption`) 先清缓存再重扫全专辑（图片头 + Alpha + 标注 + `mediabunny` 视频），只写 1 个 `.txt`，随后再清缓存并发 `dataset.changed`；`dataset-tagger/src/job.ts:88` 逐图循环调用导致 1,000 图触发 ~1,000,000 次检测；`collectMedia`（`albumService.ts:78`）同样逐张清缓存。
- `albumRoutes.ts:70` 对所有非 `GET`（含 `dryRun: true` 预览及 `400/404/409` 失败请求）无条件调用 `service.changed(root)`。
- `albumIndex.ts:107` LRU 仅 `6` 项，≥7 个数据集时首页刷新即抖动；`GET /datasets` 逐个全量扫图；`preview()` 无 in-flight 去重。
- **整改**：
  - `saveCaption` / `collectMedia` 实现 **`O(1)` 增量索引更新**（仅重读被改条目），批处理打标/采集支持结束时合并推送 `dataset.changed`（中间走进度 SSE）；
  - `albumRoutes.ts:70` 仅在真实落盘成功的写操作后失效；
  - LRU 扩至 **`64` 项**，增加 `inFlight` Promise 合并，首页摘要维护独立轻量统计索引（不扫全图）。

### 1.3 受管缩略图与视频首帧缓存接口

- 现状：`VirtualTiles.tsx:42-44`、`client.tsx:96`、`CleanPane.tsx:74` 直接请求原图/原视频，`albumRoutes.ts:168` 返回 `Cache-Control: no-store`，滚动千图相册反复拉取解码多 MB 原图。
- **整改**：新增 `GET /datasets/:id/thumb?key=<key>&size=256`（图片转 WebP 缩略图、视频抽首帧 WebP，按 `(key, mtime, size)` 缓存在受管缓存目录），响应附 **`ETag` + `Cache-Control: private, max-age=31536000, immutable`**；仅编辑抽屉放大或原图查看时加载原文件。

### 1.4 WD14 常驻 Python Worker

- 现状：`plugins/dataset-tagger/src/local.ts:19,74-75` 每张图重启 1 次 Python 进程、重新读取/编译最高 `2 GiB` ONNX 权重（仅 CPU），且 `stderr` 设为 `ignore` 丢弃全部报错。
- **整改**：改为 **JSONL 长驻 Worker 进程**（模型仅加载 1 次，逐行收请求吐结果；按 `DirectML / CUDA → CPU` 自动选择 ExecutionProvider 并显式上报当前后端；保留脱敏 `stderr` 尾行；空闲 `120s` 自动退出回收内存；取消任务立即 `terminate` 清理）。

## 2. 异步化、前端滚动与安全防线（P1）

| 位置 | 缺陷 | 修复要求 |
| :--- | :--- | :--- |
| `whiteBackground.ts:16,69,75,84-107` | 同步加载 WebP WASM、`PNG.sync` 阻塞事件循环（可达 40 MP），单图 6–7 次同步 `readFileSync` | 迁入 `worker_threads` 池，改异步流式读写与校验；`publishNew` 失败时兼容不支持硬链接的 FAT32/exFAT 外置盘（安全原子 `copy → fsync → rename`） |
| `whiteBackground.ts:31,68` | `hasAlpha` 忽略 `bytesRead` 且只读前 `4 KiB`（漏长 metadata 后的 `tRNS`）；APNG `acTL` 仅前 `4 KiB` 裸子串匹配（漏检+误报） | 按 PNG chunk 格式遍历 length/type 直至 `IDAT`/`IEND` |
| `albumIndex.ts:33`、`dedupe.ts:61,90,149,189` | 索引阶段同步 `hasAlpha`；`dedupe` 同步读 `16 MiB` + `inflateSync` 且 `MAX_BUCKET_PAIRWISE=400` 静默漏判 | 异步化并在 `worker_threads` 计算；超出 400 的同尺寸桶改用感知哈希（pHash/dHash）分桶替代静默丢弃 |
| `captionFs.ts:178`、`recycle.ts:29,55,93` | `.txt` 读取无大小上限；`removed()` 每次全量重读并 Zod 校验所有 `receipt.json`；`trash()` 双次同步 SHA-256（大视频极慢） | `.txt` 限 `2 MiB`（超限标记异常不 OOM）；缓存 `receipt.json`；`trash()` 单次流式哈希 |
| `archiveImport.ts:67-68,97-103` | tar 校验用 `walkDatasetFiles` 忽略 `_`/`.` 与深度 `>32`；zip 先 `entry.getData()` 再判真实体积（可 OOM） | tar/zip 均按流式解压累计真实写入字节，超 `MAX_ARCHIVE_BYTES` 立即中断并清理临时目录 |
| `VirtualTiles.tsx:32`、`CleanPane.tsx:61,68,74`、`InsideAlbum.tsx:42` | `onScroll` 每像素 `setRect`；`CleanPane` 未虚拟化；进入相册等待全部 `limit=500` 页拉完才显示首屏 | `VirtualTiles` 改 `rAF` 节流并仅可见行号变更才 `setState`；`CleanPane` 虚拟化并把 `移入 _已移除` 按钮吸顶固定；`InsideAlbum` 首屏第 1 页返回立即渲染 |

## 3. 三插件功能与边界 Bug 清单

### `stelaxis.dataset-studio`
- **旧路由安全漏洞**：`datasetRoutes.ts:212-243`（`GET /:name/image`）未拦截 `_` 开头保留目录（泄露 `_原图/`、`_已移除/`），且整文件读入内存；迁移完毕后退场该旧路由（或加 `_` 拦截与流式发送）。
- `pathSafety.ts:39` `sanitizeDatasetName` 允许前导 `_`/`.` 导致导入后被隐藏；统一拒绝前导 `_`/`.`。
- `albumIndex.ts:97` `pair` 模式 1 当 `captions/<id>.txt` 为坏链/不可读时误回退 `source/<id>.txt` 且新建标注错写 `source/`；改为仅当确认 `ENOENT` 时只读兼容，写入一律落盘 `captions/<id>.txt`。
- `albumIndex.ts:32` `pair` 低分辨率检查漏判 `peer`（目标图）；`albumIndex.ts:66-71` 损坏 `.clip.json` 污染整条视频为 `corrupted: true`（拆开独立提示）。
- `CaptionEditor.tsx:20,29,78,91,98`：字典防抖 `120ms` 内回车未按规范化匹配别名；`pair` 左右对比抽屉未用宽抽屉；漏传 `captionError` 原因码；补键盘重排与去除命令式提示文案。
- `albumRoutes.ts:17,30-34,53,68`：`/datasets/import` 补 `/import-zip` 别名；`fail()` 区分 `400/404/409/422`；**`dryRun: true` 豁免训练引用锁**；UI 按引用状态预禁用危险操作并列明引用任务名；`import-folder` 复制模式拒收内部软链。
- 杂项：统一 `.gif` 支持口径（`pathSafety.ts:5`）；词频统计 `summarize` 大小写归一化且区分自然语言句段；`alpha-to-white` 按去重计 `skipped` 且取消 10,000 硬上限改分批；`restore(all)` 改逐项容错并返回冲突明细；`VirtualTiles.tsx:47` 不再用 `unpaired` 遮盖 `只读` 徽章；统一 `移除` 用语；`CleanPane.tsx:79` 去 `建议保留`。

### `stelaxis.dataset-tagger`
- `settings.ts:88`：已存配置损坏时 `save()` 先调 `get()` 报错导致用户无法覆盖修复 → 允许通过校验后的新配置直接覆写。
- `job.ts:52,60,87`：`wd14` 对 `pair` 仅打标左图丢弃右图 → 分别处理或明示；`append` 模式把 `triggerPrefix` 误插在原词与新词中间 → 统一前置；`hybrid` 可选并发/单次多模态请求；`rewrite` 按句界截断（不腰斩单词）；补多任务队列或明确单任务说明。
- `ProfileEditor.tsx:18`：Python 文件选择器写死 `extensions: ['exe']`（仅 Windows），改按平台切换；`client.tsx` 避免将 `zod` 打包进浏览器；直访 `/p/stelaxis.dataset-tagger` 补返回 `数据集` 链接；数值输入防空值变 `null`。

### `stelaxis.dataset-collector`
- `danbooru.ts:8,46,73-85`：匿名请求自动附加 `order:<sort>` 消耗 Danbooru 2 标签上限导致 HTTP 422 → 显式展示当前标签配额并提示 `order:` 计入数量，补可选只读 API Key 或本地排序，补 `429` 退避与请求互斥锁。
- `job.ts:48-50,61,65`：`readMedia` 读本机已有文件出错时误记为远端帖子失败（区分本机/远端错误归属）；`counts` 持久化避免重启归零。
- `client.tsx:19,34,76`：`POST /jobs` 立即记录 `jobId` 消除 SSE 启动竞态；4 个分级全未勾选时显式说明禁用原因。
- `dictionary.ts:44` + `lexicon.json`（仅 246 条静态 JSON）：升级为**可更新本地索引词典**（SQLite FTS5 或倒排前缀索引，支持导入/更新 CSV/JSON 词库与别名映射，替代每次全表 Damerau-Levenshtein 线性扫）。
