# 09 · 验证、切换清理与分工计划

本文档定义 `Stelaxis` 3.x 全量验收检查表、`scripts/audit-ui-copy.mjs` 静态扫描规则、安全与视觉核对项、干净切换清理表，以及多开发者并行分工排期。

## 1. 自动化测试范围

### 1.1 单元与契约测试

- **`stelaxis.training-engine`**：
  - `StelaxisTrainConfig` v3 12 大域 Zod 解析与 JSON/YAML/TOML 双向互转无损性；
  - 硬拦截边界（语法错、`lr<=0`、`steps<=0`、路径穿越、注入字符、明文密钥）与启动页客观风险项分离；
  - `ParamGroupPreset` 跨模型合并与不覆盖 `datasets` / `mode`；
  - 模型包 `pack.json` 校验、本地/zip/Git 导入拒绝软链与越界、禁止覆盖内置包；
  - `stelaxis_train` 核心 Python 测试：多数据集/正则图/分桶、LoRA/LoKr/Full 注入、梯度健康度计算与告警阈值、6 节点钩子超时与 `warn/abort`、`save_now`/`sample_now`/`pause`/`patch_params`/`graceful_stop` 原子控制指令；
  - 自定义脚本模式：环境变量脱敏预览、伴随配置文件落盘、真实产出权重扫描严格排除优化器/RNG/状态目录（绝不造假路径）。
- **`stelaxis.trainer-studio`**：
  - 4 步自由跳转与自动草稿、`训练引擎 / 自定义脚本` 双草稿隔离、源码锁定禁止表单覆盖、预设套用 3 秒撤销；
  - `shouldAutoStopAfterFinish()`：SHA-256 校验失败、未归档完成、G4 受保护、复用会话 4 类情况必须返回 `false`；
  - 暂停与优雅停止、急停脚本均保持 `ignoreCancel: true`；
  - 旧版已退役引擎 `runs` 记录标记只读且不报错。
- **`stelaxis.workload-comfyui`**：
  - 工作流 JSON 节点与模型依赖解析准确性；
  - 磁盘空间核算与未备份变更检测；
  - 仅绑 `127.0.0.1` 与端口冲突避让；
  - 同名热装冲突要求显式选择 `skip` / `rename`；
  - 本机 `Comfy Desktop\installations.json` 只读解析测试（断言运行前后 SHA-256 与修改时间不变）。
- **`stelaxis.storage-cloud`**：
  - `ephemeral` / `local` / `remote_drive` 三模式切换、无云盘模式零 Drive 告警；
  - `.part` 断点续传、失败自动切镜像、SHA-256 校验失败禁止落盘可用；
  - SSRF 重定向拦截（内网/回环/元数据地址/明文 token）；
  - `run_manifest.json` 密钥脱敏扫描（零 `hf_`、`Bearer `）；
  - 产物库星标/备注/引用保护删阻断。
- **`stelaxis.dataset-studio` / `dataset-tagger` / `dataset-collector`**：
  - `_` 开头目录全链忽略、移除移入 `_已移除/` 与恢复、透明底先备份 `_原图/` 再转白底（失败回滚）；
  - 读错标注锁定只读、训练引用中禁用破坏性修改、视频/配对图解析；
  - 打标 API Key 脱敏与取消时不损坏原 `.txt`；
  - 采集限速、字典别名转换、`pathSafety` 拦截。
- **`stelaxis.workflow-automation` & `provider-colab`**：
  - 流水线多阶段权重交接、对比实验 12 组上限与总 CU 预算阻断；
  - 无云盘断点接力与连续失败/余额不足熔断暂停；
  - 余额未知返回 `null` / `stale` 不显示为 `0`；
  - 会话独占锁冲突拦截；`idempotencyKey` 防双击重复开卡。

### 1.2 全站 9 实插件联动与降级集成测试

必须覆盖以下拓扑组合，全部断言 `0` 控制台报错、`0` 未捕获异常、`0` 个意外 `4xx/5xx`：

1. `0` 插件启用（仅总控台、插件、设置正常加载）。
2. 仅启用 `trainer-studio`（无引擎/无算力/无数据集 → 各自明确状态与跳转按钮，可直填路径）。
3. 启用 `dataset-studio`，分别停用 `dataset-tagger` 与 `dataset-collector`（对应入口即时消失，手动功能完整）。
4. 启用 `trainer-studio` + `training-engine` + `provider-colab`，停用 `storage-cloud` 与 `workflow-automation`（单次训练走引擎拉取，队列入口隐藏）。
5. 仅启用 `workload-comfyui` + `provider-colab`（停用全部训练与数据集插件，ComfyUI 完全可用）。
6. 全部 9 实装插件启用：验证 `数据集 → 训练 → 队列/流水线 → 产物库 → ComfyUI 热装` 完整流程通畅。

## 2. 文案与静态检查规则（`scripts/audit-ui-copy.mjs`）

CI 强制运行 `node scripts/audit-ui-copy.mjs`（退出码 `0` 才可合入）：

1. 页面 `<h1>` 长度 `<= 12` 字符；按钮文字长度 `<= 10` 字符（动态变量除外）。
2. 禁止页面顶部出现用 `·` 拼接 3 项及以上技术特性的副标题。
3. 禁止 `setInterval` 轮询 `/api/`。
4. 禁止 `any`、跨插件内部路径导入、插件导入 `@stelaxis/core`。
5. 禁止硬编码裸色值背景（统一走 `--stelaxis-*` CSS 变量）。
6. **禁止 AI 套话词**（扫描 UI 文案、错误消息、提示与注释）：`赋能`、`闭环`、`生态`、`矩阵`（线性代数白名单 `B/A 矩阵`、`TF32 矩阵` 除外）、`全景`、`战役`、`底座`、`抓手`、`革命性`、`极致`、`一站式`、`无感`、`无缝`、`全链路`、`智能化`、`智能`、`魔法`、`炼丹`、`星枢`。
7. **禁止说教/建议词**（扫描 UI 文案、错误消息、Tooltip 与诊断输出）：`建议`、`推荐`、`试试`、`你可以`、`请先尝试`、`最好`、`优先选择`、`小贴士`、`注意不要`、`recommended`、`suggested`。
8. 排除上述第 6、7 条扫描规则自身定义文件、品牌更名对照表（`README.md` §1、`01` §1）及归档历史目录 `docs/roadmap/`，避免误报。

## 3. 安全、视觉与性能核对表

- **安全**：全部写路由经 Zod 校验；密钥不进日志、`run_manifest.json`、诊断包或 Git；PowerShell 5.1 脚本无 `&&`/`||`；WSL2 传输无裸双引号拼接；`Comfy Desktop\installations.json` 哈希与时间戳未变；转发端口仅绑定 `127.0.0.1`。
- **视觉与动效**：在 `1280×800` 与 `1920×1080`、浅色与深色模式下走查全部主页面、抽屉与弹窗；确认无横向溢出、无截断重叠、对比度合格、开屏动画正常且在 `prefers-reduced-motion` 下静止淡入；确认 `16 / 24 / 32px` 任务栏与托盘单色镂空图标清晰。
- **性能基准**：运行 `node scripts/bench-runtime.mjs`，核验冷启动 `< 1,500ms`、EOF 退出 `< 200ms`、10,000 条日志 RSS 增量 `< 40MB`、热重载 20 轮 0 残留、Web 主包 gzip `< 150KB`、梯度健康采集 `< 2%`。

## 4. 干净切换与旧内容清理核对表

执行代码重构时，按以下清单一次性完成清理：

- [ ] 全局替换旧命名空间：`@nova/*` → `@stelaxis/*`、`nova.*` → `stelaxis.*`、`__NOVA_*__` → `__STELAXIS_*__`、`--nova-*` → `--stelaxis-*`、`NOVA_*` → `STELAXIS_*`（含 `NOVA_KERNEL_READY`、`NOVA_DESKTOP_NONINTERACTIVE`、`NOVA_DRIVE_*`、`NOVA_POLL:`、`NOVA_GRACEFUL_STOP_STATUS=`、`nova_check_safetensors`、`nova_is_model_rel`）、`data/nova.db` → `data/stelaxis.db`、`studio.nova.desktop` → `app.stelaxis.desktop`（`tauri.conf.json:5`）、`nova.plugin.json` → `stelaxis.plugin.json`、`User-Agent: Nova-Studio-2.0` → `Stelaxis/3.0`（原 `engine-headless-lora/src/server.ts:105`）、`apps/server/src/serverVersion.ts:7` 的 `'nova-studio' | 'nova-studio-runtime'`。
- [ ] 切换远端与本地状态路径：`/content/.nova_graceful_stop` → `/content/.stelaxis_graceful_stop`、`/root/.nova-studio/...` → `/root/.stelaxis/...`、`[nova-studio]` 日志前缀（含 `provisionerOps.ts:20`）→ `[stelaxis]`、Stelaxis 自有 XDG 目录 `${XDG_DATA_HOME:-$HOME/.local/share}/nova-studio/accounts/...` → `stelaxis/accounts/...`（严禁改动外部 `google-colab-cli` 自有状态目录如 `~/.local/share/colab-playground/`）。
- [ ] 删除目录：`plugins/engine-headless-lora`、`plugins/engine-custom-script`。
- [ ] 更新 `pnpm-workspace.yaml`、`package.json`（保留 P19 已有 `plugin:create` / `plugin:verify` / `plugin:pack`，补齐 `build:icons` / `audit:copy` / `bench` / `release`）、`scripts/stage-desktop-resources.mjs`（确保 9 实装插件的 `dist/*.mjs`、`runtime/stelaxis_train/` 与内置模型包全部随包打包，缺关键脚本立即报错退出）。
- [ ] 更新 `apps/desktop/src-tauri/tauri.conf.json`（第 `3/5/15` 行）、`main.rs`（第 `22/23/58/65/72/80-85/91/108/114-115/148/166/178/201/238/266/269/272/289` 行）与 `sidecar.rs`（第 `17/75/84/90/170/193/210-214/225/283/286/291` 行），维持极薄壳原则。
- [ ] 核对 9 实装插件清单：`apiVersion` 全部为 `"3"`，`dataset-tagger` 与 `dataset-collector` 的 `category` 为 `"dataset"`（与 `01` §3.1、`06` §1 一致）。
- [ ] 更新 `ARCHITECTURE.md`、`README.md`、`README_EN.md`、`CONTRIBUTING.md`、`DISCLAIMER.md`、`docs/PLUGIN_DEVELOPMENT.md`（同步去除 AI 套话与说教词）；将 `docs/roadmap/` 下 8 份 3.0 阶段文档标记为「历史基线参考」，与 `docs/stelaxis-3x/` 明确隔离。
- [ ] 确认代码库中无旧预设/旧模板/旧画像/旧设置迁移代码；仅保留首次启动若存在 `data/nova.db` 时只读导入 `runs` 与 `run_events`（退役 `engineId` 标记 `legacyReadOnly: true`）。
- [ ] 确认 08 号文档 §4 所列全部 **36 个**超 300 行文件（`plugins/` 28 个 + `packages/` 4 个 + `apps/` 4 个）均已拆至 `< 300` 行，全仓 0 个业务源码文件超限。

## 5. 多开发者并行分工排期

按物理目录拆分任务包，避免多人改同一文件造成冲突：

| 阶段 | 并行工作流 | 负责范围 | 产出与依赖 |
| :---: | :--- | :--- | :--- |
| **M1** | A（核心与更名） | `packages/*`、`apps/server`、`apps/desktop`、`scripts/` | 完成 `stelaxis` 全量更名、SDK v3 契约、会话独占锁、引用保护锁、图标构建脚本与开屏骨架 |
| **M2** | B（训练内核） | `plugins/training-engine/`（TS 宿主 + `runtime/stelaxis_train/`） | 完成配置 schema、自定义脚本模式、钩子、遥测与控制协议、模型包热导入及 **W1** 模型包 |
| **M2** | C（数据集 3 拆分） | `plugins/dataset-studio`、`dataset-tagger`、`dataset-collector` | 依赖 M1 契约，三插件可并行开发并验证停用降级 |
| **M2** | D（存储与 ComfyUI） | `plugins/storage-cloud`、`plugins/workload-comfyui` | 依赖 M1 契约，完成无云盘模式、产物库、ComfyUI 4 项运行机制与热装 |
| **M2** | E（算力与大文件拆分） | `plugins/provider-colab`、`plugins/workflow-automation` | 依赖 M1 契约，拆瘦 `provider-colab` 9 个与 `workflow-automation` 4 个大文件，完成任务队列 3 标签与熔断接力 |
| **M3** | F（训练工作台前端） | `plugins/trainer-studio/` | 依赖 M2-B 引擎契约，拆瘦 7 个大文件，落地 4 步页、专注监控台与只读历史 |
| **M3** | B-扩展（模型包队列） | `runtime/stelaxis_train/model_packs/builtin/` | 并行交付 **W2 → W3 → W4 → W5** 全部模型包 |
| **M4** | G（工具链与验收） | `examples/hello-plugin/`、测试套件、文案/性能脚本、发布打包 | 执行本文件第 1–4 节全部验收与 `pnpm release` 正式构建 |
